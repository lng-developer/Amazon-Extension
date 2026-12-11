import assert from 'node:assert/strict';
import test from 'node:test';
import { sendTrackingResult, sha256, validateTrackingPayload } from '../amazonTrackingUpload.js';
import { extractFeedHistoryIds, findNewFeedRow, findFeedRow, terminalFeedResult } from '../amazonFeedHistory.js';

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
  assert.equal(terminalFeedResult('987654321 DONE').status, 'SUCCEEDED');
  assert.equal(terminalFeedResult('987654321 DONE').result.importedCount, 0);
  assert.equal(terminalFeedResult('Status: Done Number of records processed from this upload: 1 Number of records that were activated: 1 Number of records with errors: 0').status, 'SUCCEEDED');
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
