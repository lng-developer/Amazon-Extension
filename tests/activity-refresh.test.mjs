import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildActivityRuns, createExtensionLogger, formatVietnamTime } from '../extensionLogger.js';
import { postOrderImport } from '../backendApi.js';
import { pollExtensionCommand } from '../extensionCommandClient.js';
import { ORDER_REPORT_QUEUED_MESSAGE } from '../orderImportProgress.js';

test('failed history refresh discards cached nonterminal authority but retains final states', async () => {
  const source = fs.readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function refreshActivityCommands()');
  const end = source.indexOf('async function renderOrderImportProgress()', start);
  for (const response of [async () => ({ ok: false }), async () => { throw new Error('Offline'); }]) {
    const context = vm.createContext({
      activityRefreshPending: false,
      activityCommands: [{ id: 'a', status: 'RUNNING' }, { id: 'b', status: 'FAILED' }],
      chrome: { runtime: { sendMessage: response } }, renderLogs: async () => {},
    });
    await vm.runInContext(`${source.slice(start, end)}; refreshActivityCommands()`, context);
    assert.deepEqual(Array.from(context.activityCommands, x => x.id), ['b']);
    assert.equal(context.activityRefreshPending, false);
  }
});

async function renderActivity(events, commands = []) {
  const source = fs.readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function renderLogs()');
  const end = source.indexOf('function activateTab', start);
  const createElement = () => ({ children: [], append(...nodes) { this.children.push(...nodes); } });
  const container = { ...createElement(), replaceChildren() { this.children = []; } };

  await vm.runInNewContext(`${source.slice(start, end)}; renderLogs()`, {
    ORDER_REPORT_QUEUED_MESSAGE,
    $: () => container, document: { createElement },
    extensionLogger: { getEvents: async () => events },
    buildActivityRuns, formatVietnamTime, activityCommands: commands,
  });
  return container.children[0];
}

test('Activity shows a queued report after the extension order command succeeds', async () => {
  const events = [{
    timestamp: '2026-12-10T00:00:00.000Z',
    level: 'info',
    message: 'Command task completed',
    context: { taskType: 'IMPORT_NEW_ORDERS', commandId: 'order-1', activityStatus: 'SUCCEEDED' },
  }];

  const card = await renderActivity(events, [{ id: 'order-1', status: 'SUCCEEDED' }]);
  const [title, status] = card.children[0].children;
  assert.equal(title.textContent, 'Orders');
  assert.equal(status.textContent, 'Report queued');
});

test('Activity keeps the v2 label for partial tracking failures', async () => {
  const events = [{
    timestamp: '2026-12-10T00:00:00.000Z',
    level: 'info',
    message: 'Tracking upload partially failed',
    context: { taskType: 'UPLOAD_TRACKING', commandId: 'tracking-1', activityStatus: 'PARTIAL_FAILED' },
  }];
  const card = await renderActivity(events, [{ id: 'tracking-1', status: 'PARTIAL_FAILED' }]);
  assert.equal(card.children[0].children[1].textContent, 'Thất bại một phần');
});

test('Activity retains a report accepted with HTTP 202 when command completion returns 409', async (t) => {
  const data = {};
  const logger = createExtensionLogger({ storage: {
    get: async key => ({ [key]: data[key] }),
    set: async values => Object.assign(data, values),
  } });
  const uploadUrl = 'https://be.test/api/integration/external-order-imports/manual-excel';
  const fetchUpload = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, uploadUrl);
    return new Response(JSON.stringify({ success: true, data: { jobId: 'import-job', status: 'PENDING' } }), { status: 202 });
  });
  const recordedBeforeCompletion = [];
  const errorMessage = 'Command is no longer completable';
  await assert.rejects(pollExtensionCommand({
    base: 'https://be.test',
    token: 'test-token',
    client: { clientId: 'test-client', label: 'Test' },
    logger,
    runImport: async () => {
      const ingest = await postOrderImport({ url: uploadUrl, token: 'test-token', formData: new FormData() });
      return { result: { rows: 1, ingest } };
    },
    fetchImpl: async url => {
      if (url.endsWith('/complete')) {
        recordedBeforeCompletion.push((await logger.getEvents()).some(event => event.message === ORDER_REPORT_QUEUED_MESSAGE));
        return { ok: false, status: 409, json: async () => ({ error: { message: errorMessage } }) };
      }
      const data = url.endsWith('/claim')
        ? { command: { id: 'order-1', type: 'IMPORT_NEW_ORDERS' }, leaseToken: 'lease' } : {};
      return { ok: true, json: async () => ({ data }) };
    },
  }), /Command is no longer completable/);

  const events = await logger.getEvents();
  const card = await renderActivity(events, [{ id: 'order-1', status: 'FAILED', errorMessage }]);
  assert.equal(fetchUpload.mock.callCount(), 1);
  assert.equal(recordedBeforeCompletion[0], true);
  assert.equal(card.children[0].children[1].textContent, 'FAILED');
  assert.match(card.children[1].textContent, /Report queued/);
  assert.equal(card.children[2].textContent, errorMessage);

  const staleCard = await renderActivity(events, [{
    id: 'order-1', status: 'RUNNING', leaseExpiresAt: '2000-01-01T00:00:00.000Z',
  }]);
  assert.equal(staleCard.children[0].children[1].textContent, 'Không xác định');
  assert.match(staleCard.children[1].textContent, /Report queued/);
  assert.equal(staleCard.children[2].textContent, errorMessage);
});
