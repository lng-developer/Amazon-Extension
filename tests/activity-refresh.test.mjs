import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildActivityRuns, formatVietnamTime } from '../extensionLogger.js';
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

test('Activity shows a queued report after the extension order command succeeds', async () => {
  const source = fs.readFileSync(new URL('../options.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function renderLogs()');
  const end = source.indexOf('function activateTab', start);
  const createElement = () => ({ children: [], append(...nodes) { this.children.push(...nodes); } });
  const container = { ...createElement(), replaceChildren() { this.children = []; } };
  const events = [{
    timestamp: '2026-12-10T00:00:00.000Z',
    level: 'info',
    message: 'Command task completed',
    context: { taskType: 'IMPORT_NEW_ORDERS', commandId: 'order-1', activityStatus: 'SUCCEEDED' },
  }];

  await vm.runInNewContext(`${source.slice(start, end)}; renderLogs()`, {
    ORDER_REPORT_QUEUED_MESSAGE,
    $: () => container, document: { createElement },
    extensionLogger: { getEvents: async () => events },
    buildActivityRuns, formatVietnamTime,
    activityCommands: [{ id: 'order-1', status: 'SUCCEEDED' }],
  });

  const [title, status] = container.children[0].children[0].children;
  assert.equal(title.textContent, 'Orders');
  assert.equal(status.textContent, 'Report queued');
});
