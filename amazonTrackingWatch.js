import { sendTrackingResult, sha256 } from './amazonTrackingUpload.js';

const terminalStatuses = new Set(['SUCCEEDED', 'PARTIAL_FAILED', 'FAILED']);

function getBase(connection) {
  return connection.base.replace(/\/+$/, '');
}

async function storageKey(connection) {
  const scope = JSON.stringify([getBase(connection), connection.clientId, connection.token]);
  return `trackingWatch:${await sha256(scope)}`;
}

export function createTrackingWatch({ storage, readReport, fetchImpl = fetch }) {
  const inFlight = new Map();

  function runExclusive(key, operation) {
    const previous = inFlight.get(key);
    const current = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation);
    inFlight.set(key, current);
    return current.finally(() => {
      if (inFlight.get(key) === current) inFlight.delete(key);
    });
  }

  async function reconcile(connection, key, watch, parkOnly = false) {
    const { commandId, submissionId, leaseToken } = watch;
    const path = `${getBase(connection)}/api/integration/extension-commands/agent/commands/${encodeURIComponent(commandId)}/tracking-submissions/${encodeURIComponent(submissionId)}`;
    const request = fields => ({
      method: 'POST',
      headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: connection.clientId, label: connection.label, leaseToken, ...fields }),
    });
    async function post(action, fields) {
      const response = await fetchImpl(`${path}/${action}`, { ...request(fields), signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`Tracking ${action} callback returned HTTP ${response.status}`);
    }
    async function save(fields) {
      watch = { ...watch, ...fields };
      await storage.set({ [key]: watch });
    }

    let result;
    if (watch.awaitingUpload) {
      if (parkOnly) {
        await save({ awaitingUpload: false });
      } else {
        result = await readReport(watch);
        if (!result?.amazonBatchId) return null;
        await save({ awaitingUpload: false, amazonBatchId: result.amazonBatchId });
      }
    }
    if (!watch.parked) {
      await post('submitted');
      await post('waiting');
      await save({ parked: true });
    }
    if (parkOnly) return null;

    result ||= await readReport(watch);
    if (result?.amazonBatchId && !watch.amazonBatchId) await save({ amazonBatchId: result.amazonBatchId });
    if (watch.amazonBatchId && !watch.batchRecorded) {
      await post('batch', { amazonBatchId: watch.amazonBatchId });
      await save({ batchRecorded: true });
    }
    if (!result?.evidence || !watch.amazonBatchId) return null;

    let data;
    try {
      data = await sendTrackingResult(`${path}/terminal`, request({ result: result.evidence }), fetchImpl);
    } catch (error) {
      if (error.httpStatus === 409) return null;
      throw error;
    }
    if (!terminalStatuses.has(data.status)) return null;

    await storage.remove(key);
    return { id: commandId, status: data.status, data, amazonBatchId: watch.amazonBatchId };
  }

  return {
    async prepare(connection, watch) {
      const key = await storageKey(connection);
      await runExclusive(key, () => storage.set({ [key]: { ...watch, awaitingUpload: true } }));
    },
    async start(connection) {
      const key = await storageKey(connection);
      await runExclusive(key, async () => {
        const watch = (await storage.get(key))[key];
        if (watch) await reconcile(connection, key, watch, true);
      });
    },
    async resume(connection) {
      const key = await storageKey(connection);
      if (inFlight.has(key)) return null;
      return runExclusive(key, async () => {
        const watch = (await storage.get(key))[key];
        return watch ? reconcile(connection, key, watch) : null;
      });
    },
  };
}
