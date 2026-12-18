import { ORDER_REPORT_QUEUED_MESSAGE } from './orderImportProgress.js';

const COMMAND_PATH = '/api/integration/extension-commands';

async function request(fetchImpl, url, token, method, body) {
  const response = await fetchImpl(url, {
    method,
    signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload?.error?.stack?.split('\n')[0] || payload?.error?.message || `Backend ${response.status}`;
    const requestId = payload?.error?.requestId ? ` (request ${payload.error.requestId})` : '';
    throw new Error(`${detail}${requestId}`);
  }
  return payload?.data;
}

export async function queueOrderImportCommand({ base, token, client, fetchImpl = fetch }) {
  if (!base || !token || !client?.clientId || !client?.label) throw new Error('Extension connection is not configured');
  const root = `${base.replace(/\/+$/, '')}${COMMAND_PATH}`;
  return request(fetchImpl, `${root}/agent/import-new-orders`, token, 'POST', { ...client, numDays: 1 });
}

export async function queueAdsSpendCommand({ base, token, client, dateFrom, dateTo, fetchImpl = fetch }) {
  if (!base || !token || !client?.clientId || !client?.label || !dateFrom || !dateTo) throw new Error('Development Ads import is not configured');
  const root = `${base.replace(/\/+$/, '')}${COMMAND_PATH}`;
  return request(fetchImpl, `${root}/agent/import-ads-spend`, token, 'POST', { ...client, dateFrom, dateTo });
}

export async function listAgentCommands({ base, token, client, fetchImpl = fetch }) {
  if (!base || !token || !client?.clientId || !client?.label) return [];
  const query = new URLSearchParams({ clientId: client.clientId, label: client.label });
  const result = await request(fetchImpl, `${base.replace(/\/+$/, '')}${COMMAND_PATH}/agent/commands?${query}`, token, 'GET');
  return result?.items || [];
}

export async function heartbeatExtension({ base, token, client, fetchImpl = fetch }) {
  if (!base || !token || !client?.clientId || !client?.label) throw new Error('Extension connection is not configured');
  const root = `${base.replace(/\/+$/, '')}${COMMAND_PATH}`;
  return request(fetchImpl, `${root}/agent/heartbeat`, token, 'POST', client);
}

export async function pollExtensionCommand({ base, token, client, runImport, runAds, runTransactions, runSettlements, runListingImages, runTracking, resumeTracking, logger, fetchImpl = fetch }) {
  if (!base || !token || !client?.clientId || !client?.label) return null;
  const root = `${base.replace(/\/+$/, '')}${COMMAND_PATH}`;
  await request(fetchImpl, `${root}/agent/heartbeat`, token, 'POST', client);
  const resumedTracking = await resumeTracking?.();
  if (resumedTracking) return resumedTracking;
  const claim = await request(fetchImpl, `${root}/agent/claim`, token, 'POST', client);
  if (!claim?.command) return null;

  const command = claim.command;
  const lease = { ...client, leaseToken: claim.leaseToken };
  await request(fetchImpl, `${root}/agent/commands/${command.id}/start`, token, 'POST', lease);
  const activity = { commandId: command.id, taskType: command.type };
  const isTracking = command.type === 'UPLOAD_TRACKING';
  const activityLogger = ['IMPORT_NEW_ORDERS', 'IMPORT_TRANSACTIONS', 'IMPORT_SETTLEMENTS', 'SYNC_LISTING_IMAGES', 'UPLOAD_TRACKING'].includes(command.type) ? logger : null;
  await activityLogger?.logTaskProcessing(activity, 'Command task started');
  let batchId = null;
  let lastRenewedAt = 0;
  let lastStage = null;
  const onProgress = async ({ stage, batchId: currentBatchId } = {}) => {
    const batchChanged = currentBatchId && currentBatchId !== batchId;
    if (currentBatchId) batchId = currentBatchId;
    if (!batchChanged && stage === lastStage && Date.now() - lastRenewedAt < 60000) return;
    await request(fetchImpl, `${root}/agent/commands/${command.id}/renew`, token, 'POST', {
      ...lease, ...(!isTracking && batchId ? { importJobId: batchId } : {}),
    });
    lastRenewedAt = Date.now();
    lastStage = stage;
  };
  const renewTimer = setInterval(() => {
    request(fetchImpl, `${root}/agent/commands/${command.id}/renew`, token, 'POST', {
      ...lease, ...(!isTracking && batchId ? { importJobId: batchId } : {}),
    }).catch(() => {});
  }, 45000);

  try {
    if (!['IMPORT_NEW_ORDERS', 'IMPORT_ADS_SPEND', 'IMPORT_TRANSACTIONS', 'IMPORT_SETTLEMENTS', 'SYNC_LISTING_IMAGES', 'UPLOAD_TRACKING', 'TEST_CONNECTION'].includes(command.type)) {
      throw new Error(`Unsupported command: ${command.type}`);
    }
    const outcome = isTracking
      ? await runTracking({ command, leaseToken: claim.leaseToken, onProgress, activity })
      : command.type === 'SYNC_LISTING_IMAGES'
      ? await runListingImages({ command, leaseToken: claim.leaseToken, onProgress, activity })
      : command.type === 'IMPORT_NEW_ORDERS'
      ? await runImport(command.numDays || 1, activity)
      : command.type === 'IMPORT_ADS_SPEND'
        ? await runAds({ dateFrom: command.dateFrom, dateTo: command.dateTo, dryRun: false })
        : command.type === 'IMPORT_TRANSACTIONS'
          ? await runTransactions({ dateFrom: command.dateFrom, dateTo: command.dateTo, deferredDateFrom: command.deferredDateFrom, onProgress, activity })
          : command.type === 'IMPORT_SETTLEMENTS'
            ? await runSettlements({ dateFrom: command.dateFrom, dateTo: command.dateTo, onProgress, activity })
        : null;
    if (outcome?.deferred) return { id: command.id, status: 'WAITING_AMAZON' };
    if (isTracking && outcome?.terminalStatus) {
      return { id: command.id, status: outcome.terminalStatus };
    }
    const result = outcome?.data || outcome?.result || outcome;
    const isOrderImport = command.type === 'IMPORT_NEW_ORDERS';
    const ingest = result?.ingest;
    const orderReportQueued = isOrderImport && ingest?.success === true
      && ingest.data?.status === 'PENDING' && Boolean(ingest.data.jobId);
    if (orderReportQueued) {
      await Promise.resolve(activityLogger?.logInfo?.(
        ORDER_REPORT_QUEUED_MESSAGE, { ...activity, orderReportQueued: true },
      )).catch(() => {});
    }

    const importJobId = result?.id || result?.importBatchId || result?.jobId || result?.data?.jobId || result?.ingest?.data?.jobId || batchId;
    const importedCount = Number(result?.importedCount ?? result?.processedRows ?? result?.rows ?? 0);
    const failedCount = Number(result?.failedCount ?? result?.errorCount ?? 0);
    await request(fetchImpl, `${root}/agent/commands/${command.id}/complete`, token, 'POST', {
      ...lease, success: true, importJobId, importedCount, failedCount,
    });
    const completionMessage = isOrderImport && !orderReportQueued ? ORDER_REPORT_QUEUED_MESSAGE : 'Command task completed';
    await activityLogger?.logTaskCompleted({ ...activity, backendConfirmed: true }, result, completionMessage);
    return { id: command.id, status: 'SUCCEEDED' };
  } catch (error) {
    let backendConfirmed = false;
    if (!isTracking || !error?.trackingSubmitted) {
      await request(fetchImpl, `${root}/agent/commands/${command.id}/complete`, token, 'POST', {
        ...lease, success: false, importJobId: isTracking ? null : error?.batchId || batchId, importedCount: error?.importedCount || 0, failedCount: 1, errorMessage: (error?.message || 'Extension task failed').slice(0, 1000),
      }).then(() => { backendConfirmed = true; }).catch(() => undefined);
    }
    await activityLogger?.logTaskFailed({ ...activity, backendConfirmed }, error, 'Command task failed');
    throw error;
  } finally {
    clearInterval(renewTimer);
  }
}
