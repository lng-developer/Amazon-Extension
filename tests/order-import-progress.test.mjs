import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { postOrderImport } from '../backendApi.js';
import { deriveApiUrls } from '../config.js';
import { ORDER_IMPORT_PROGRESS_KEY, ORDER_REPORT_QUEUED_MESSAGE, createOrderImportProgress } from '../orderImportProgress.js';
import { parseTSV } from '../orderReportParser.js';

test('stores a durable order-import progress snapshot', () => {
  const progress = createOrderImportProgress('WAITING_FOR_REPORT', 'Waiting for Amazon report', { attempt: 2 });

  assert.equal(progress.state, 'WAITING_FOR_REPORT');
  assert.equal(progress.message, 'Waiting for Amazon report');
  assert.equal(progress.attempt, 2);
  assert.equal(typeof progress.updatedAt, 'number');
});

test('shows that an order report is queued after LNG accepts the upload', async (t) => {
  const background = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const progressStart = background.indexOf('async function setOrderImportProgress');
  const progressEnd = background.indexOf('const log =', progressStart);
  const importStart = background.indexOf('async function runImportNewOrders');
  const importEnd = background.indexOf('async function ensureAdsTab', importStart);
  const snapshots = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(url, 'https://lng.example/api/integration/external-order-imports/manual-excel');
    assert.equal(body.get('file').name, 'orders-new-report-1.txt');
    assert.equal(snapshots.at(-1).state, 'UPLOADING_TO_BE');
    return Response.json({ success: true, data: { jobId: 'batch-1' } }, { status: 202 });
  });
  const result = await vm.runInNewContext(`${background.slice(progressStart, progressEnd)}
    ${background.slice(importStart, importEnd)}
    runImportNewOrders('report-1')`, {
    ORDER_IMPORT_PROGRESS_KEY, ORDER_REPORT_QUEUED_MESSAGE, createOrderImportProgress,
    chrome: { storage: { local: { set: async item => snapshots.push(item[ORDER_IMPORT_PROGRESS_KEY]) } } },
    getCfg: async () => ({ ingestUrl: 'https://lng.example', ingestToken: 'test-token' }),
    pollUntilReady: async () => ({ direct: true, tsv: 'order-id\norder-1' }),
    REPORT_POLL_MAX_ATTEMPTS: 18,
    postOrderImport, deriveApiUrls, parseTSV, FormData, Blob, URL, extensionLogger: null,
  });

  assert.equal(result.ingest.data.jobId, 'batch-1');
  assert.equal(snapshots.at(-1).message, 'Report queued');
  assert.equal(snapshots.at(-1).rows, 1);
});

test('shows a queued report for an order upload completed by a previous extension version', async () => {
  const options = fs.readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const start = options.indexOf('async function renderOrderImportProgress');
  const end = options.indexOf('function relativeTime', start);
  const status = { dataset: {} };
  const progress = { state: 'COMPLETED', message: 'Order import completed', rows: 1 };

  await vm.runInNewContext(`${options.slice(start, end)}; renderOrderImportProgress()`, {
    ORDER_IMPORT_PROGRESS_KEY, ORDER_REPORT_QUEUED_MESSAGE,
    chrome: { storage: { local: { get: async () => ({ [ORDER_IMPORT_PROGRESS_KEY]: progress }) } } },
    $: () => status,
  });

  assert.equal(status.textContent, 'Report queued · 1 rows');
});
