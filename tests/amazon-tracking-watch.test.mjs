import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { sha256, validateTrackingPayload } from '../amazonTrackingUpload.js';
import { pollExtensionCommand } from '../extensionCommandClient.js';
import { createTrackingWatch } from '../amazonTrackingWatch.js';

const connection = { base: 'https://example.test', token: 'token', clientId: 'rdc-1', label: 'RDC 1' };
const batch = { commandId: 'cmd', submissionId: 'submission', leaseToken: 'lease', beforeBatchIds: ['123456789'] };
const report = '\tNumber of records processed\t\t2\n\tNumber of records successful\t\t1\noriginal-record-number\terror-type\terror-message\n2\tError\tTracking update rejected';

function createFixture() {
  const records = {};
  const calls = [];
  let reportText = '';
  let rejectTerminal = false;
  const options = {
    storage: {
      get: async key => ({ [key]: structuredClone(records[key]) }),
      set: async values => Object.assign(records, structuredClone(values)),
      remove: async key => { delete records[key]; },
    },
    readReport: async watch => {
      assert.equal(watch.submissionId, batch.submissionId);
      return {
        amazonBatchId: '987654321',
        evidence: { feedHistory: '987654321 DONE', ...(reportText && { processingReport: reportText }) },
      };
    },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.leaseToken, batch.leaseToken);
      assert.equal(body.clientId, connection.clientId);
      assert.equal(options.headers.Authorization, 'Bearer token');
      const action = url.split('/').at(-1);
      calls.push({ action, body });
      if (action === 'terminal') {
        assert.equal(body.status, undefined);
        assert.equal(body.result.importedCount, undefined);
        assert.equal(body.result.failedCount, undefined);
        if (rejectTerminal) return { ok: false, status: 409 };
        if (!body.result.processingReport) {
          return { ok: true, json: async () => ({ data: { status: 'WAITING_AMAZON' } }) };
        }
      }
      return { ok: true, json: async () => ({ data: { status: 'PARTIAL_FAILED', result: { importedCount: 1, failedCount: 1 } } }) };
    },
  };
  return { records, calls, options, setReport: value => { reportText = value; }, rejectResult: value => { rejectTerminal = value; } };
}

test('a reportless DONE is kept across an extension restart and a later poll applies the full report', async () => {
  const fixture = createFixture();
  const uploader = createTrackingWatch(fixture.options);
  await uploader.prepare(connection, batch);
  await uploader.start(connection);

  const beforeReport = createTrackingWatch(fixture.options);
  assert.equal(await beforeReport.resume(connection), null);
  assert.deepEqual(fixture.calls.map(call => call.action), ['submitted', 'waiting', 'batch', 'terminal']);
  assert.deepEqual(fixture.calls.at(-1).body.result, { feedHistory: '987654321 DONE' });
  assert.equal(Object.keys(fixture.records).length, 1);

  fixture.setReport(report);
  const afterReport = createTrackingWatch(fixture.options);
  const result = await afterReport.resume(connection);
  assert.equal(result.id, batch.commandId);
  assert.equal(result.status, 'PARTIAL_FAILED');
  assert.equal(fixture.calls.at(-1).body.result.processingReport, report);
  assert.deepEqual(fixture.calls.map(call => call.action), ['submitted', 'waiting', 'batch', 'terminal', 'terminal']);
  assert.deepEqual(fixture.records, {});
  assert.equal(await afterReport.resume(connection), null);
});

test('a 409 result keeps the watch for a later report and a different connection never uses its lease', async () => {
  const fixture = createFixture();
  const tracking = createTrackingWatch(fixture.options);
  await tracking.prepare(connection, batch);
  await tracking.start(connection);
  const requestCount = fixture.calls.length;

  assert.equal(await tracking.resume({ ...connection, base: 'https://other.test' }), null);
  assert.equal(await tracking.resume({ ...connection, token: 'another-token' }), null);
  assert.equal(fixture.calls.length, requestCount);

  fixture.setReport(report);
  fixture.rejectResult(true);
  assert.equal(await tracking.resume(connection), null);
  assert.equal(Object.keys(fixture.records).length, 1);
  const completeReport = report.replace('Tracking update rejected', 'Corrected report');
  fixture.setReport(completeReport);
  fixture.rejectResult(false);
  assert.equal((await tracking.resume(connection)).status, 'PARTIAL_FAILED');
  assert.equal(fixture.calls.at(-1).body.result.processingReport, completeReport);
  assert.equal(fixture.calls.filter(call => call.action === 'waiting').length, 1);
  assert.deepEqual(fixture.records, {});
});

test('a restart before parking waits for evidence of an upload before updating the backend', async () => {
  const fixture = createFixture();
  let feedAppeared = false;
  const options = {
    ...fixture.options,
    readReport: watch => {
      assert.equal(watch.awaitingUpload, true);
      return feedAppeared ? fixture.options.readReport(watch) : null;
    },
  };
  await createTrackingWatch(options).prepare(connection, batch);
  const restarted = createTrackingWatch(options);
  assert.equal(await restarted.resume(connection), null);
  assert.deepEqual(fixture.calls, []);

  feedAppeared = true;
  fixture.setReport(report);
  assert.equal((await restarted.resume(connection)).status, 'PARTIAL_FAILED');
  assert.deepEqual(fixture.calls.map(call => call.action), ['submitted', 'waiting', 'batch', 'terminal']);
  assert.deepEqual(fixture.records, {});
});

test('a temporary waiting callback failure retries with the same lease on the next poll', async () => {
  const fixture = createFixture();
  let failWaiting = true;
  const options = {
    ...fixture.options,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/waiting') && failWaiting) {
        failWaiting = false;
        return { ok: false, status: 503 };
      }
      return fixture.options.fetchImpl(url, init);
    },
  };
  const tracking = createTrackingWatch(options);
  await tracking.prepare(connection, batch);
  await assert.rejects(tracking.start(connection), /waiting callback returned HTTP 503/);
  assert.equal(Object.values(fixture.records)[0].leaseToken, batch.leaseToken);
  fixture.setReport(report);
  assert.equal((await createTrackingWatch(options).resume(connection)).status, 'PARTIAL_FAILED');
  assert.deepEqual(fixture.calls.map(call => call.action), ['submitted', 'submitted', 'waiting', 'batch', 'terminal']);
});

test('the extension command poll retrieves the report after worker restart without uploading a second feed', async () => {
  const background = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const source = background.slice(background.indexOf('const TRACKING_FEEDS_URL'), background.indexOf('async function queueManualOrderImport'));
  const fixture = createFixture();
  const tsv = 'order-id\tship-date\tcarrier-code\ttracking-number\tship-method\norder-1\t2026-12-11\tUSPS\t9400\tStandard';
  const payload = { submissionId: batch.submissionId, tsv, filename: 'tracking.tsv', checksum: await sha256(tsv), rowCount: 1 };
  const requests = [];
  const openedTabs = [];
  const closedTabs = [];
  let uploads = 0;
  let historyReads = 0;
  let claimed = false;
  const reply = data => ({ ok: true, json: async () => ({ data }) });
  const fetchImpl = async (url, options) => {
    const action = url.split('/').at(-1);
    requests.push(action);
    if (action === 'claim') {
      if (claimed) return reply(null);
      claimed = true;
      return reply({ command: { id: batch.commandId, type: 'UPLOAD_TRACKING' }, leaseToken: batch.leaseToken });
    }
    if (action === 'tracking-payload') return reply(payload);
    if (action === 'heartbeat' || action === 'start' || action === 'renew') return reply({});
    assert.notEqual(action, 'complete');
    return fixture.options.fetchImpl(url, options);
  };
  function loadWorker() {
    return vm.runInNewContext(`${source}; pollExtensionCommands`, {
      SC_BASE: 'https://sellercentral.amazon.com',
      AbortSignal,
      cleanupListingImageTabs: async () => {},
      getBaseShopAndIdentity: async () => ({ base: connection.base, clientId: connection.clientId, clientLabel: connection.label }),
      runImportTransactions: () => assert.fail('Unexpected transaction import'),
      validateTrackingPayload,
      fetch: fetchImpl,
      setTimeout: callback => callback(),
      extensionLogger: { logTaskProcessing: async () => {} },
      chrome: {
        runtime: { getManifest: () => ({ version: 'test' }) },
        storage: { local: fixture.options.storage },
        tabs: {
          query: async () => [],
          create: async options => { const id = openedTabs.length + 1; openedTabs.push(options); return { id }; },
          remove: async id => { closedTabs.push(id); },
        },
      },
      waitForSellerCentralFeedsUIRendered: async () => {},
      snapshotFeedHistory: async () => batch.beforeBatchIds,
      submitNativeTrackingFeed: async () => {
        assert.equal(Object.values(fixture.records)[0]?.awaitingUpload, true);
        uploads++;
        return { acknowledged: true };
      },
      readTrackingFeedReport: (_tabId, watch) => {
        historyReads++;
        return historyReads <= 2 ? null : fixture.options.readReport(watch);
      },
      createTrackingWatch: options => createTrackingWatch({ ...options, fetchImpl }),
      pollExtensionCommand: options => pollExtensionCommand({ ...options, fetchImpl }),
    });
  }

  assert.equal((await loadWorker()({ ingestToken: connection.token })).status, 'WAITING_AMAZON');
  assert.equal(await loadWorker()({ ingestToken: connection.token }), null);
  assert.equal(requests.filter(action => action === 'terminal').length, 1);
  assert.equal(Object.keys(fixture.records).length, 1);
  assert.ok(historyReads > 2, 'the same tab must allow time for Feed History to render');
  fixture.setReport(report);
  assert.equal((await loadWorker()({ ingestToken: connection.token })).status, 'PARTIAL_FAILED');
  assert.equal(uploads, 1);
  assert.equal(requests.filter(action => action === 'terminal').length, 2);
  assert.deepEqual(openedTabs.map(tab => tab.active), [true, false, false]);
  assert.deepEqual(closedTabs, [1, 2, 3]);
});
