function getRowText(row) {
  return typeof row === 'object' ? (row?.text || '') : String(row || '');
}

function getFilenames(row) {
  return getRowText(row).match(/\b[\w.-]+\.(?:txt|tsv|csv|xlsx?)\b/gi) || [];
}

function getBatchId(row) {
  const text = getFilenames(row).reduce((value, filename) => value.replace(filename, ''), getRowText(row));
  return row?.batchId || text.match(/\b\d{6,}\b/)?.[0];
}

export function extractFeedHistoryIds(rows = []) {
  return [...new Set(rows.map(getBatchId).filter(Boolean))];
}

export function findNewFeedRow(rows = [], beforeBatchIds = []) {
  const known = new Set(beforeBatchIds.map(String));
  const candidates = rows.filter(row => {
    const id = getBatchId(row);
    return id && !known.has(id);
  });
  return candidates.length === 1 ? candidates[0] : null;
}

export function findFeedRow(rows = [], {
  amazonBatchId = null, beforeBatchIds = [], filename, awaitingUpload = false, uploadStartedAt,
} = {}) {
  if (amazonBatchId) return rows.find(row => getBatchId(row) === String(amazonBatchId).trim()) || null;
  if (filename) {
    const matchingFile = rows.filter(row => getFilenames(row).some(name => name.toLowerCase() === filename.toLowerCase()));
    if (matchingFile.length) return findNewFeedRow(matchingFile, beforeBatchIds);
    // Older Seller Central layouts may show a batch ID but omit the source filename.
    rows = rows.filter(row => !getFilenames(row).length);
  }
  if (awaitingUpload || !beforeBatchIds.length || Date.now() - uploadStartedAt > 5 * 60 * 1000) return null;
  return findNewFeedRow(rows, beforeBatchIds);
}

async function readFeedHistory(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => [...document.querySelectorAll('tr')].map((row) => {
      const text = row.innerText || '';
      const headers = [...(row.closest?.('table')?.querySelector('thead tr:last-child')?.cells || [])];
      const batchColumn = headers.findIndex(cell => /^batch\s*(?:id|number)$/i.test(cell.innerText.trim()));
      const batchId = row.cells?.[batchColumn]?.innerText.match(/\b\d{6,}\b/)?.[0];
      const links = [...row.querySelectorAll('a')];
      const reportLink = links.find(a => /processing report/i.test(a.innerText || '')) || links.find(a => {
        const label = (a.innerText || '').toLowerCase();
        const href = (a.href || '').toLowerCase();
        return label.includes('report') || href.includes('report') || href.includes('download');
      });
      const reportHref = reportLink?.href || null;
      return { text, batchId, reportHref };
    }),
  });
  return result?.result || [];
}

export async function snapshotFeedHistory(tabId) {
  return extractFeedHistoryIds(await readFeedHistory(tabId));
}

export async function readTrackingFeedReport(tabId, watch) {
  const row = findFeedRow(await readFeedHistory(tabId), watch);
  if (!row) return null;
  const amazonBatchId = getBatchId(row);
  let reportText = null;
  if (row.reportHref) {
    const [report] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [row.reportHref],
      func: async href => {
        try {
          const response = await fetch(href, { signal: AbortSignal.timeout(10000) });
          if (!response.ok) return null;
          return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer());
        } catch {
          return null;
        }
      },
    });
    reportText = report?.result;
    if (!reportText?.trim()) return { amazonBatchId };
  }
  return {
    amazonBatchId,
    evidence: {
      feedHistory: getRowText(row),
      ...(reportText && { processingReport: reportText }),
    },
  };
}
