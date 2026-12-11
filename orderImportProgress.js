export const ORDER_IMPORT_PROGRESS_KEY = 'orderImportProgress';
export const ORDER_REPORT_QUEUED_MESSAGE = 'Report queued';

export function createOrderImportProgress(state, message, details = {}) {
  return { state, message, ...details, updatedAt: Date.now() };
}
