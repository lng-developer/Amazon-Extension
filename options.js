import { DEFAULT_ENVIRONMENTS, normalizeBaseUrl, resolveDevelopmentApiUrl } from './config.js';
import { buildActivityRuns, createExtensionLogger, formatVietnamTime } from './extensionLogger.js';
import { ORDER_IMPORT_PROGRESS_KEY, ORDER_REPORT_QUEUED_MESSAGE } from './orderImportProgress.js';
import { ADS_PREVIEW_KEY, mountAdsPreview } from './adsPreview.js';

const $ = (selector) => document.querySelector(selector);
const log = (message) => { $('#log').textContent = message; };
const today = () => new Date().toISOString().slice(0, 10);
const readConfig = (all) => ({ ...DEFAULT_ENVIRONMENTS.development, ...(all.ingestEnvironments?.development || {}), ingestUrl: resolveDevelopmentApiUrl(all.ingestEnvironments?.development?.ingestUrl) });
const tabs = [...document.querySelectorAll('[data-tab]')];
const panels = [...document.querySelectorAll('[data-panel]')];
const extensionLogger = createExtensionLogger({ storage: chrome.storage.local });
const connectionStatusKey = 'extensionConnectionStatus';
const MESSAGE_TIMEOUT_MS = 30000;
function sendMessageWithTimeout(message) {
  return Promise.race([
    chrome.runtime.sendMessage(message),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Extension background service did not respond within 30 seconds')), MESSAGE_TIMEOUT_MS)),
  ]);
}
let activityCommands = [];
let activityRefreshPending = false;
async function refreshActivityCommands() {
  if (activityRefreshPending) return;
  activityRefreshPending = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_ACTIVITY_COMMANDS' });
    if (!response?.ok) throw new Error('Command history unavailable');
    activityCommands = response.commands || [];
  } catch {
    activityCommands = activityCommands.filter(command => ['SUCCEEDED', 'FAILED'].includes(command.status));
  }
  finally { activityRefreshPending = false; await renderLogs(); }
}
async function renderOrderImportProgress() {
  const stored = await chrome.storage.local.get(ORDER_IMPORT_PROGRESS_KEY);
  const progress = stored[ORDER_IMPORT_PROGRESS_KEY];
  const status = $('#orderProgress');
  const message = progress?.state === 'COMPLETED' ? ORDER_REPORT_QUEUED_MESSAGE : progress?.message;
  status.dataset.state = progress?.state || 'IDLE';
  status.textContent = progress
    ? `${message}${progress.attempt ? ` · check ${progress.attempt}/${progress.maxAttempts}` : ''}${Number.isFinite(progress.rows) ? ` · ${progress.rows} rows` : ''}${progress.error ? ` · ${progress.error}` : ''}`
    : 'No import in progress.';
}
function relativeTime(target) { const seconds = Math.max(0, Math.ceil((target - Date.now()) / 1000)); return seconds ? `in ${seconds}s` : 'now'; }
async function renderConnectionStatus() {
  const stored = await chrome.storage.local.get([connectionStatusKey, 'clientId']);
  const state = stored[connectionStatusKey];
  const agent = stored.clientId ? `Ext …${stored.clientId.slice(-6)} · ` : '';
  $('#beConnection').textContent = state?.state === 'CONNECTED'
    ? `${agent}BE: Connected · last heartbeat ${new Date(state.lastHeartbeatAt).toLocaleTimeString()}`
    : state?.state === 'NOT_CONFIGURED'
      ? 'BE: Not configured · API Base URL and token required'
    : `${agent}BE: Last poll failed`;
  $('#bePoll').textContent = `Next poll: ${state?.nextPollAt ? relativeTime(state.nextPollAt) : '-'}`;
}

async function renderLogs() {
  const events = await extensionLogger.getEvents();
  const container = $('#logEntries');
  const runs = buildActivityRuns(events, { commands: activityCommands });
  container.replaceChildren();
  if (!runs.length) {
    container.textContent = 'No activity yet.';
    return;
  }
  [...runs].reverse().forEach((run) => {
    const card = document.createElement('article');
    card.className = `activity-run is-${run.status.toLowerCase()}`;
    const header = document.createElement('div');
    header.className = 'activity-run-header';
    const title = document.createElement('strong');
    title.textContent = run.label;
    const status = document.createElement('span');
    status.className = 'activity-status';
    status.textContent = run.type === 'IMPORT_NEW_ORDERS' && run.status === 'SUCCEEDED'
      ? ORDER_REPORT_QUEUED_MESSAGE
      : ({
        UNKNOWN: 'Không xác định', WAITING_AMAZON: 'Đang chờ Amazon', PARTIAL_FAILED: 'Thất bại một phần',
      })[run.status] || run.status;
    header.append(title, status);
    const meta = document.createElement('p');
    const batchId = run.events[0]?.context?.batchId;
    const progress = run.totalDays ? ` · ${run.processedDays}/${run.totalDays} days` : '';
    const queuedReport = run.type === 'IMPORT_NEW_ORDERS' && run.status !== 'SUCCEEDED'
      && run.events.some(event => event.context?.orderReportQueued === true) ? ` · ${ORDER_REPORT_QUEUED_MESSAGE}` : '';
    meta.textContent = `${formatVietnamTime(run.startedAt)}${batchId ? ` · ${batchId}` : ''}${progress}${queuedReport}`;
    card.append(header, meta);
    if (run.error) {
      const error = document.createElement('p');
      error.className = 'activity-error';
      error.textContent = run.error;
      card.append(error);
    }
    const details = document.createElement('details');
    details.className = 'activity-details';
    const summary = document.createElement('summary');
    summary.textContent = 'Technical details';
    const raw = document.createElement('pre');
    raw.textContent = run.events.map((event) => `${event.timestamp} ${event.level.toUpperCase()} ${event.message}${event.context ? ` ${JSON.stringify(event.context)}` : ''}`).join('\n');
    details.append(summary, raw);
    card.append(details);
    container.append(card);
  });
}

function activateTab(name) {
  tabs.forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  panels.forEach((panel) => {
    const active = panel.dataset.panel === name;
    panel.classList.toggle('is-active', active);
    panel.hidden = !active;
  });
  if (name === 'logs') { void renderLogs(); void refreshActivityCommands(); }
}

function fill(config) {
  $('#ingestUrl').value = config.ingestUrl || '';
  $('#ingestToken').value = config.ingestToken || '';
  $('#marketplaceCode').value = config.marketplaceCode || 'US';
}

async function save() {
  const environment = 'development';
  const requestedUrl = normalizeBaseUrl($('#ingestUrl').value);
  const ingestUrl = resolveDevelopmentApiUrl(requestedUrl);
  if (requestedUrl && requestedUrl !== ingestUrl) {
    log('API Base URL must be https://ecomatrix.lngmerch.co, https://dev-api.lngmerch.co, http://localhost:3000 or http://127.0.0.1:3000.');
    return;
  }
  const config = { ingestUrl, ingestToken: $('#ingestToken').value.trim(), marketplaceCode: $('#marketplaceCode').value.trim().toUpperCase() || 'US' };
  await chrome.storage.local.remove('shopId');
  await chrome.storage.local.set({ ...config, activeEnvironment: environment, ingestEnvironments: { [environment]: config } });
  log('Checking connection…');
  try {
    const result = await sendMessageWithTimeout({ type: 'HEARTBEAT_NOW' });
    log(result?.ok ? 'Connected. Heartbeat received.' : `Heartbeat failed: ${result?.error || 'Unknown error'}`);
  } catch (error) {
    log(`Heartbeat failed: ${error?.message || String(error)}`);
  }
}

async function send(type, payload = {}) {
  const button = document.activeElement;
  if (button?.tagName === 'BUTTON') button.disabled = true;
  log('Starting…');
  try {
    const result = await chrome.runtime.sendMessage({ type, payload });
    log(result?.ok === false
      ? `Failed: ${result.error || 'Unknown error'}`
      : result?.skipped
        ? `Skipped: ${result.reason || 'Already handled'}`
        : result?.preview ? 'Preview ready. No Ads data imported.' : 'Started.');
  } catch (error) {
    log(`Failed: ${error?.message || String(error)}`);
  } finally {
    if (button?.tagName === 'BUTTON') button.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const all = await chrome.storage.local.get(['activeEnvironment', 'ingestEnvironments', ADS_PREVIEW_KEY]);
  const environment = 'development';
  $('#environment').value = environment;
  fill(readConfig(all));
  $('#adsDateFrom').value = all[ADS_PREVIEW_KEY]?.dateFrom || today();
  $('#adsDateTo').value = all[ADS_PREVIEW_KEY]?.dateTo || today();
  const adsPreview = mountAdsPreview(document, chrome.storage.local);
  await adsPreview.refresh();
  chrome.storage.onChanged.addListener((changes) => { if (changes[ADS_PREVIEW_KEY]) void adsPreview.refresh(); });
  tabs.forEach((tab) => tab.addEventListener('click', () => activateTab(tab.dataset.tab)));
  $('#btnSave').addEventListener('click', () => void save());
  $('#btnCheckNow').addEventListener('click', async () => { try { await sendMessageWithTimeout({ type: 'HEARTBEAT_NOW' }); } catch (error) { log(`Heartbeat failed: ${error?.message || String(error)}`); } await renderConnectionStatus(); });
  $('#btnImportNew').addEventListener('click', () => void send('AUTO_RUN_NOW'));
  const adsRange = () => ({ dateFrom: $('#adsDateFrom').value, dateTo: $('#adsDateTo').value });
  $('#btnPreviewAds').addEventListener('click', () => void send('PREVIEW_ADS_SPEND', adsRange()));
  $('#btnDryRunAds').addEventListener('click', () => void send('DRY_RUN_ADS_SPEND', adsRange()));
  $('#btnExportAds').addEventListener('click', () => void send('RUN_ADS_SPEND', adsRange()));
  $('#btnImportTransactions').addEventListener('click', () => void send('RUN_TRANSACTIONS_IMPORT', { dateFrom: $('#transactionsDateFrom').value, dateTo: $('#transactionsDateTo').value }));
  $('#btnImportSettlements').addEventListener('click', () => void send('RUN_SETTLEMENTS_IMPORT', { dateFrom: $('#settlementsDateFrom').value, dateTo: $('#settlementsDateTo').value }));
  $('#btnCopyLogs').addEventListener('click', async () => {
    const events = await extensionLogger.getEvents();
    await navigator.clipboard.writeText([...events].reverse().map((event) => `${event.timestamp} ${event.level.toUpperCase()} ${event.message}${event.context ? ` ${JSON.stringify(event.context)}` : ''}`).join('\n'));
    log('Logs copied.');
  });
  $('#btnClearLogs').addEventListener('click', async () => {
    await extensionLogger.clear();
    await renderLogs();
    log('Logs cleared.');
  });
  await renderConnectionStatus();
  await renderOrderImportProgress();
  chrome.storage.onChanged.addListener((changes) => { if (changes.extensionLogs) void renderLogs(); });
  window.setInterval(() => {
    if (!document.querySelector('[data-panel="logs"]')?.hidden) void refreshActivityCommands();
  }, 30000);
  window.setInterval(() => { void renderConnectionStatus(); void renderOrderImportProgress(); }, 1000);
});
