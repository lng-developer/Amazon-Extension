import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { sendTrackingResult, sha256, validateTrackingPayload } from '../amazonTrackingUpload.js';
import { extractFeedHistoryIds, findNewFeedRow, findFeedRow, readTrackingFeedReport, terminalFeedResult } from '../amazonFeedHistory.js';

const tsv = 'order-id\tship-date\tcarrier-code\ttracking-number\tship-method\r\n114-1234567-1234567\t2026-09-28\tUSPS\t9400\tStandard\r\n';

test('accepts only an exact checksum-bound tracking TSV', async () => {
  await assert.doesNotReject(validateTrackingPayload({ tsv, checksum: await sha256(tsv), rowCount: 1 }));
  await assert.rejects(validateTrackingPayload({ tsv, checksum: '0'.repeat(64), rowCount: 1 }), /checksum/);
});

test('extracts stable candidate ids from Feed History rows', () => {
  assert.deepEqual(extractFeedHistoryIds(['Feed ID 123456789 complete', '123456789 duplicate']), ['123456789']);
});

test('waits when Feed History has no unique new row and recognizes terminal results', () => {
  assert.equal(findNewFeedRow(['123456789 DONE', '987654321 PROCESSING'], ['123456789']), '987654321 PROCESSING');
  assert.equal(findNewFeedRow(['123456789 DONE', '987654321 PROCESSING'], []), null);
  assert.equal(findFeedRow(['123456789 DONE', '987654321 PROCESSING'], { amazonBatchId: '987654321' }), '987654321 PROCESSING');
  assert.equal(terminalFeedResult('987654321 DONE'), null);
  assert.equal(terminalFeedResult('987654321 DONE', '   '), null);
  assert.equal(terminalFeedResult('987654321 DONE', '<html>Sign in</html>'), null);
  assert.equal(terminalFeedResult('987654321 DONE', 'Access denied'), null);
  assert.equal(terminalFeedResult('987654321 DONE Number of records that were activated: 0 Number of records with errors: 0'), null);
  assert.equal(findNewFeedRow(['123456789 CANCELLED', '987654321 PROCESSING'], ['123456789']), '987654321 PROCESSING');
  assert.equal(terminalFeedResult('987654321\tDec 11, 2026\tCANCELLED').status, 'FAILED');
  assert.equal(findFeedRow(['9876543210 DONE', '123456789 DONE'], { amazonBatchId: '987654321' }), null);
  assert.equal(terminalFeedResult('Status: Done Number of records processed from this upload: 1 Number of records that were activated: 1 Number of records with errors: 0').status, 'SUCCEEDED');
});

test('waits for the uploaded filename when history contains unrelated files', () => {
  const other = 'inventory-1765470000000.txt\t123456789 DONE';
  const intended = 'shipping-confirmation-1765470000000.txt\t987654321 DONE';
  const watch = { filename: 'shipping-confirmation-1765470000000.txt', beforeBatchIds: ['111111111'] };

  assert.equal(findFeedRow([other], watch), null);
  assert.equal(findFeedRow(['987654321 DONE'], { ...watch, awaitingUpload: true }), null);
  assert.equal(findFeedRow(['987654321 DONE'], { ...watch, uploadStartedAt: Date.now() - 6 * 60 * 1000 }), null);
  assert.equal(findFeedRow([intended], { ...watch, uploadStartedAt: Date.now() - 6 * 60 * 1000 }), intended);
  assert.equal(findFeedRow([other, intended], watch), intended);
  assert.deepEqual(extractFeedHistoryIds([intended]), ['987654321']);
  assert.equal(findFeedRow([other, intended], { amazonBatchId: '1765470000000' }), null);
});

test('reads the processing report link for the exact watched batch', async (t) => {
  const wrongUrl = 'https://sellercentral.amazon.com/order-reports-and-feeds/feeds/details';
  const reportUrl = 'https://sellercentral.amazon.com/feeds/processing-report';
  const rows = [
    { innerText: '9876543210 DONE', querySelectorAll: () => [] },
    { innerText: '987654321 DONE', querySelectorAll: () => [
      { innerText: 'View upload details', href: wrongUrl },
      { innerText: 'Download processing report', href: reportUrl },
    ] },
  ];
  const report = 'Number of records processed\t1\nNumber of records successful\t1';
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { scripting: { executeScript: async ({ func, args }) => {
    if (args) {
      assert.deepEqual(args, [reportUrl]);
      return [{ result: report }];
    }
    const result = vm.runInNewContext(`(${func})()`, { document: { querySelectorAll: () => rows } });
    return [{ result }];
  } } };
  t.after(() => {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
  });

  const result = await readTrackingFeedReport(1, { amazonBatchId: '987654321' });
  assert.equal(result.amazonBatchId, '987654321');
  assert.equal(result.terminal.result.processingReport, report);
  assert.equal(await readTrackingFeedReport(1, { amazonBatchId: '999999999' }), null);
});

test('retries a transient terminal failure using the same submitted result', async () => {
  const callbackBody = '{"status":"FAILED","result":{"importedCount":10,"failedCount":1}}';
  let calls = 0;
  const result = await sendTrackingResult('http://example.test/terminal', { body: callbackBody }, async (_url, options) => {
    assert.equal(options.body, callbackBody);
    calls += 1;
    if (calls === 1) return { ok: false, status: 500 };
    return { ok: true, json: async () => ({ data: { status: 'PARTIAL_FAILED' } }) };
  });
  assert.equal(calls, 2);
  assert.equal(result.status, 'PARTIAL_FAILED');
});
