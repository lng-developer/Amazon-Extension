import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { ADS_PREVIEW_KEY, ADS_PREVIEW_MAX_ROWS, summarizeAdsPreview } from '../adsPreview.js';
import { formatCampaignSpendCsv, listAdsReportDates } from '../adsReporting.js';

test('seller filtering sums cents, preserves zero days and uses the backend seller pattern', () => {
  const preview = { dates: ['2026-11-01', '2026-11-02'], rows: [
    { date: '2026-11-01', campaignName: 'j2608-one', spend: 0.1 },
    { date: '2026-11-01', campaignName: 'J2608-two', spend: 0.2 },
    { date: '2026-11-02', campaignName: 'J2608-zero', spend: 0 },
    { date: '2026-11-02', campaignName: 'J26080-not-a-seller', spend: 99 },
  ] };
  const view = summarizeAdsPreview(preview, 'J2608');
  assert.equal(view.totalAmount, 30);
  assert.equal(view.rows.length, 3);
  assert.equal(view.days[1].spendAmount, 0);
  assert.deepEqual(view.sellers, ['J2608', 'UNASSIGNED']);
  assert.equal(summarizeAdsPreview(preview, 'J9999').rows.length, 0);
});

const background = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const wrapper = background.slice(background.indexOf('async function runExportAdsSpend('), background.indexOf('async function fetchTransactionsCsvFromAmazon('));
const locked = background.slice(background.indexOf('async function runExportAdsSpendLocked('), background.indexOf('async function getBaseShopAndIdentity('));

function harness(fetchRows) {
  const stored = {};
  const uploads = [];
  const logger = Object.fromEntries(['logInfo', 'logTaskProcessing', 'logTaskCompleted', 'logTaskFailed'].map((key) => [key, async () => {}]));
  const context = vm.createContext({
    ADS_PREVIEW_KEY, ADS_PREVIEW_MAX_ROWS, listAdsReportDates, formatCampaignSpendCsv,
    DEFAULT_ENVIRONMENTS: { development: { ingestUrl: 'https://example.test' } },
    getCfg: async () => ({ ingestUrl: 'https://example.test', marketplaceCode: 'US' }),
    withAdsApiLock: async (name, fn) => fn({}), extensionLogger: logger,
    deriveApiUrls: () => ({ adsSpendUrl: 'https://example.test/ads' }),
    ensureFreshAdsReportingHeaders: async () => {}, fetchAllCampaignSpend: fetchRows,
    chrome: { storage: { local: { set: async (value) => Object.assign(stored, value) } } },
    postFileTo: async (...args) => { uploads.push(args); return { data: { rowCount: 1 } }; },
    sha256Key: async () => 'key', performance: {},
  });
  vm.runInContext(`${locked}\n${wrapper}`, context);
  return { run: context.runExportAdsSpend, stored, uploads };
}

test('preview stores all days and rows without uploading any Ads file', async () => {
  const h = harness(async (date) => [{ date, campaignId: '123', campaignName: 'J2608-campaign', spend: 18.63, state: 'PAUSED' }]);
  const result = await h.run({ dateFrom: '2026-11-01', dateTo: '2026-11-02', preview: true });
  assert.equal(result.rows, 2);
  assert.equal(h.uploads.length, 0);
  assert.equal(h.stored[ADS_PREVIEW_KEY].state, 'READY');
  assert.equal(h.stored[ADS_PREVIEW_KEY].rows.length, 2);
  assert.equal(summarizeAdsPreview(h.stored[ADS_PREVIEW_KEY]).totalAmount, 3726);
});

test('failed second day discards partial preview and never uploads', async () => {
  const h = harness(async (date) => {
    if (date.endsWith('02')) throw new Error('Amazon unavailable');
    return [{ date, campaignId: '123', campaignName: 'J2608-campaign', spend: 1 }];
  });
  await assert.rejects(h.run({ dateFrom: '2026-11-01', dateTo: '2026-11-02', preview: true }), /Amazon unavailable/);
  assert.equal(h.stored[ADS_PREVIEW_KEY].state, 'FAILED');
  assert.equal(h.stored[ADS_PREVIEW_KEY].rows, undefined);
  assert.equal(h.uploads.length, 0);
});

test('empty reports still complete with zero daily totals', async () => {
  const h = harness(async () => []);
  await h.run({ dateFrom: '2026-11-01', dateTo: '2026-11-02', preview: true });
  const view = summarizeAdsPreview(h.stored[ADS_PREVIEW_KEY]);
  assert.equal(view.days.length, 2);
  assert.equal(view.totalAmount, 0);
});

test('normal imports continue uploading and do not overwrite the saved preview', async () => {
  const h = harness(async (date) => [{ date, campaignId: '123', campaignName: 'J2608-campaign', spend: 0 }]);
  await h.run({ dateFrom: '2026-11-01', dateTo: '2026-11-01' });
  assert.equal(h.uploads.length, 1);
  assert.match(h.uploads[0][1].file, /Campaign ID/);
  assert.equal(h.stored[ADS_PREVIEW_KEY], undefined);
});

test('oversized previews fail without storing a misleading partial result', async () => {
  const h = harness(async (date) => Array.from({ length: ADS_PREVIEW_MAX_ROWS + 1 }, (_, i) => ({ date, campaignId: String(i + 1), campaignName: 'J2608-campaign', spend: 0 })));
  await assert.rejects(h.run({ dateFrom: '2026-11-01', dateTo: '2026-11-01', preview: true }), /shorter date range/);
  assert.equal(h.stored[ADS_PREVIEW_KEY].state, 'FAILED');
  assert.equal(h.uploads.length, 0);
});

test('incomplete Amazon pagination fails instead of returning partial spend', async () => {
  const source = background.slice(background.indexOf('async function fetchAllCampaignSpend('), background.indexOf('async function adsReportingViaContentScript('));
  let page = 0;
  const context = vm.createContext({
    buildCampaignSpendPayload: (input) => input,
    fetchAdsJsonCS: async () => ({ report: { numberOfRecords: '2', data: page++ === 0 ? [{ campaignId: '1', campaignName: 'J2608-one', spend: 1 }] : [] } }),
    delayMs: async () => {},
  });
  vm.runInContext(source, context);
  await assert.rejects(context.fetchAllCampaignSpend('2026-11-01', '2026-11-01', 1), /incomplete report/);
});

test('fetchAllCampaignSpend sorts spend DESC, stops early at zero spend, and deduplicates', async () => {
  const payloadSource = background.slice(background.indexOf('function buildCampaignSpendPayload('), background.indexOf('async function fetchAllCampaignSpend('));
  const fetchSource = background.slice(background.indexOf('async function fetchAllCampaignSpend('), background.indexOf('async function adsReportingViaContentScript('));
  const calls = [];
  const context = vm.createContext({
    fetchAdsJsonCS: async (payload) => {
      calls.push(payload);
      return {
        report: {
          numberOfRecords: 1308,
          data: [
            { campaignId: 'c1', campaignName: 'J2608-one', spend: 12.5, state: 'ENABLED' },
            { campaignId: 'c1', campaignName: 'J2608-one', spend: 12.5, state: 'ENABLED' },
            { campaignId: 'c2', campaignName: 'J2608-zero', spend: 0, state: 'PAUSED' },
          ],
        },
      };
    },
    delayMs: async () => {},
  });
  vm.runInContext(`${payloadSource}\n${fetchSource}`, context);
  const rows = await context.fetchAllCampaignSpend('2026-11-01', '2026-11-01', 300);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reportConfig.sort.sortField, 'spend');
  assert.equal(calls[0].reportConfig.sort.sortOrder, 'DESC');
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [{ campaignId: 'c1', campaignName: 'J2608-one', date: '2026-11-01', spend: 12.5, state: 'ENABLED' }]);
});

test('normal imports pass reconcileMissingToZero and reportDate to backend', async () => {
  const h = harness(async (date) => [{ date, campaignId: '123', campaignName: 'J2608-campaign', spend: 0 }]);
  await h.run({ dateFrom: '2026-11-01', dateTo: '2026-11-01' });
  assert.equal(h.uploads[0][1].reconcileMissingToZero, true);
  assert.equal(h.uploads[0][1].reportDate, '2026-11-01');
  assert.equal(h.uploads[0][1].file, 'Date,Campaign ID,Campaign Name,Status,Spend');
});
