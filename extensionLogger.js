export const EXTENSION_LOG_STORAGE_KEY = 'extensionLogs';

const SENSITIVE_KEY = /token|cookie|authorization|password|secret|header|body|email|address|phone|url/i;

function redactText(value) {
  return String(value ?? '')
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|key|secret|password)=[^&\s]+)/gi, '$1[REDACTED]')
    .slice(0, 500);
}

function redactValue(value, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return redactText(value);
  if (depth >= 2) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SENSITIVE_KEY.test(key))
      .map(([key, item]) => [key, redactValue(item, depth + 1)]),
  );
}

const ACTIVITY_TYPES = {
  SYNC_LISTING_IMAGES: 'Listing Images',
  IMPORT_ADS_SPEND: 'Ads Spend',
  IMPORT_NEW_ORDERS: 'Orders',
  IMPORT_SETTLEMENTS: 'Settlements',
  IMPORT_TRANSACTIONS: 'Transactions',
  UPLOAD_TRACKING: 'Upload Tracking',
};
const terminalStatuses = ['SUCCEEDED', 'PARTIAL_FAILED', 'FAILED'];

function activityType(event) {
  const taskType = event?.context?.taskType;
  if (ACTIVITY_TYPES[taskType]) return taskType;
  const text = `${event?.message || ''} ${event?.context?.function || ''}`.toUpperCase();
  if (text.includes('TRACKING') || text.includes('UPLOAD_TRACKING')) return 'UPLOAD_TRACKING';
  if (text.includes('ADS') || text.includes('CAMPAIGN')) return 'IMPORT_ADS_SPEND';
  if (text.includes('SETTLEMENT')) return 'IMPORT_SETTLEMENTS';
  if (text.includes('TRANSACTION')) return 'IMPORT_TRANSACTIONS';
  return 'IMPORT_NEW_ORDERS';
}

export function formatVietnamTime(timestamp) {
  return `${new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(timestamp))} ICT`;
}

export function buildActivityRuns(events = [], { now = Date.now(), commands = [] } = {}) {
  const runs = events.reduce((runs, event) => {
    const type = activityType(event);
    const context = event.context || {};
    const strongKey = context.commandId || context.runId;
    const key = strongKey || context.taskId;
    const latest = [...runs].reverse().find((item) => item.type === type);
    const startsRun = context.activityStatus === 'RUNNING' || /task started|requesting new orders report|acquired import_ads_spend/i.test(event.message || '');
    const withinRunWindow = latest && new Date(event.timestamp).getTime() - new Date(latest.events.at(-1).timestamp).getTime() <= 60_000;
    let run = key ? [...runs].reverse().find(item => item.type === type && item.key === key)
      : latest && (!startsRun || latest.commandId) && (latest.status === 'RUNNING' || withinRunWindow) ? latest : null;
    // Legacy task IDs were date ranges, not attempt IDs. A new start is a new attempt.
    if (key && !strongKey && startsRun) run = null;
    if (!run) {
      if (!key && !startsRun && !context.taskType) return runs;
      run = { id: `${key || type}-${event.timestamp}-${runs.length}`, key, commandId: context.commandId, type, label: ACTIVITY_TYPES[type], status: 'RUNNING', startedAt: event.timestamp, dateFrom: context.dateFrom || null, dateTo: context.dateTo || null, dates: [], error: null, events: [] };
      runs.push(run);
    }
    if (context.date && !run.dates.includes(context.date)) run.dates.push(context.date);
    if (context.dateFrom) run.dateFrom = context.dateFrom;
    if (context.dateTo) run.dateTo = context.dateTo;
    run.events.push(event);
    if (run.type === 'IMPORT_NEW_ORDERS' && context.orderReportQueued === true) run.orderReportQueued = true;
    if (context.backendConfirmed && terminalStatuses.includes(context.activityStatus)) run.confirmedStatus = context.activityStatus;
    if (context.activityStatus === 'FAILED' || event.level === 'error') {
      run.status = 'FAILED';
      const error = event?.context?.errorMessage || event.message;
      if (!run.error || !/^\[ADS-LOCK\] Released error [^:]+$/.test(error)) run.error = error;
    } else if (context.activityStatus === 'PARTIAL_FAILED') {
      run.status = 'PARTIAL_FAILED';
      run.error = event.message;
    } else if (context.activityStatus === 'SUCCEEDED' || /task completed|upload completed|hoàn thành/i.test(event.message || '')) {
      run.status = 'SUCCEEDED';
      run.error = null;
    }
    return runs;
  }, []);
  const byId = new Map(commands.map(command => [command.id, command]));
  return runs.map(run => {
    run.processedDays = run.dates?.length || 0;
    run.totalDays = run.dateFrom && run.dateTo
      ? Math.floor((Date.parse(`${run.dateTo}T00:00:00Z`) - Date.parse(`${run.dateFrom}T00:00:00Z`)) / 86400000) + 1
      : null;
    const command = byId.get(run.commandId);
    if (run.confirmedStatus && !terminalStatuses.includes(command?.status)) {
      run.status = run.confirmedStatus;
      if (run.status === 'SUCCEEDED') run.error = null;
    } else if (command) {
      run.status = [...terminalStatuses, 'QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_AMAZON'].includes(command.status) ? command.status : 'UNKNOWN';
      if (['RUNNING', 'CLAIMED'].includes(run.status) && !(Date.parse(command.leaseExpiresAt) > now)) run.status = 'UNKNOWN';
      const orderCompletionError = run.orderReportQueued && run.status !== 'SUCCEEDED'
        && run.events.at(-1)?.context?.activityStatus === 'FAILED' ? run.error : null;
      run.error = command.errorMessage || orderCompletionError;
    } else if (run.status === 'RUNNING' && now - Date.parse(run.events.at(-1).timestamp) > 7 * 60_000) {
      run.status = 'UNKNOWN';
    }
    return run;
  });
}

export function createExtensionLogger({ storage, maxEntries = 200 }) {
  let writeQueue = Promise.resolve();

  const append = (level, message, context) => {
    const event = {
      timestamp: new Date().toISOString(),
      level,
      message: redactText(message),
      ...(context ? { context: redactValue(context) } : {}),
    };
    writeQueue = writeQueue.then(async () => {
      const current = await storage.get(EXTENSION_LOG_STORAGE_KEY);
      const events = [...(current[EXTENSION_LOG_STORAGE_KEY] ?? []), event].slice(-maxEntries);
      await storage.set({ [EXTENSION_LOG_STORAGE_KEY]: events });
    });
    return writeQueue;
  };

  return {
    logInfo: (message, context) => append('info', message, context),
    logError: (_error, context, message) => append('error', message ?? 'Operation failed', context),
    logTaskProcessing: (context, message) => append('info', message || 'Task started', { ...context, activityStatus: 'RUNNING' }),
    logTaskCompleted: (context, _result, message) => append('info', message || 'Task completed', { ...context, activityStatus: 'SUCCEEDED' }),
    logTaskFailed: (context, error, message) => append('error', message || error?.message || 'Task failed', { ...context, activityStatus: 'FAILED', ...(error?.message ? { errorMessage: error.message } : {}) }),
    async getEvents() {
      await writeQueue;
      const current = await storage.get(EXTENSION_LOG_STORAGE_KEY);
      return current[EXTENSION_LOG_STORAGE_KEY] ?? [];
    },
    async clear() {
      await writeQueue;
      await storage.set({ [EXTENSION_LOG_STORAGE_KEY]: [] });
    },
  };
}
