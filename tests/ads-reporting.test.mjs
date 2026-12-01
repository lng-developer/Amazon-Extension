import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOneOffReportConfig,
  formatCampaignSpendCsv,
  isTerminalReportStatus,
  shouldFailReportStatus,
} from '../adsReporting.js';

const template = {
  reportConfigurationId: 'template-id',
  creationDateTime: '2026-08-24T00:00:00Z',
  latestScheduledReportStatus: 'COMPLETED',
  linkedQuery: { reportingQuery: { fields: ['date.value', 'campaign.name', 'metric.totalCost'] } },
  format: 'CSV',
  linkedAccounts: [{ advertiserAccountId: 'account-id' }],
  period: { datePeriod: { startDate: '2026-08-01', endDate: '2026-08-01' } },
};

test('campaign CSV preserves stable IDs, escaped names and zero-spend corrections', () => {
  const csv = formatCampaignSpendCsv([{ date: '2026-11-08', campaignId: '12345678901234567890', campaignName: 'J2608-"new",name', state: 'PAUSED', spend: 0 }]);
  assert.equal(csv, 'Date,Campaign ID,Campaign Name,Status,Spend\n2026-11-08,"12345678901234567890","J2608-""new"",name","PAUSED",0.00');
});

test('campaign CSV fails rather than uploading unstable or imprecise identities', () => {
  for (const campaignId of [undefined, '', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => formatCampaignSpendCsv([{ campaignId, spend: 1 }]), /campaign ID/);
  }
  assert.throws(() => formatCampaignSpendCsv([{ campaignId: '123', spend: NaN }]), /invalid spend/);
});

test('builds a bounded CSV report without retained report state', () => {
  const report = buildOneOffReportConfig(template, '2026-08-20', '2026-08-23');

  assert.equal(report.period.datePeriod.startDate, '2026-08-20');
  assert.equal(report.period.datePeriod.endDate, '2026-08-23');
  assert.equal(report.format, 'CSV');
  assert.equal(report.reportConfigurationId, undefined);
  assert.equal(report.latestScheduledReportStatus, undefined);
  assert.equal(report.scheduleType, 'NOW');
});

test('rejects an inverted CSV report range before Amazon is called', () => {
  assert.throws(() => buildOneOffReportConfig(template, '2026-08-23', '2026-08-20'), /dateFrom must not be after dateTo/);
});

test('recognizes report terminal states', () => {
  assert.equal(isTerminalReportStatus('COMPLETED'), true);
  assert.equal(isTerminalReportStatus('SCHEDULED'), false);
  assert.equal(shouldFailReportStatus('FAILED'), true);
  assert.equal(shouldFailReportStatus('COMPLETED'), false);
});
