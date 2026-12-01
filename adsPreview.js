export const ADS_PREVIEW_KEY = 'adsSpendPreview';
export const ADS_PREVIEW_MAX_ROWS = 20000;

export function summarizeAdsPreview(preview, seller = '') {
  const days = new Map(preview.dates.map((date) => [date, { date, count: 0, spendAmount: 0 }]));
  const sellers = new Set();
  const rows = [];
  let totalAmount = 0;
  for (const row of preview.rows) {
    const employeeCode = String(row.campaignName || '').toUpperCase().match(/(?:^|[^A-Z0-9])(J\d{4})(?![A-Z0-9])/)?.[1] || 'UNASSIGNED';
    sellers.add(employeeCode);
    if (seller && employeeCode !== seller) continue;
    const spendAmount = Math.round(Number(row.spend) * 100);
    rows.push({ ...row, employeeCode, spendAmount });
    totalAmount += spendAmount;
    const day = days.get(row.date);
    day.count += 1;
    day.spendAmount += spendAmount;
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.campaignName.localeCompare(b.campaignName));
  return { rows, days: [...days.values()], sellers: [...sellers].sort(), totalAmount };
}

export function mountAdsPreview(document, storage) {
  const get = (id) => document.getElementById(id);
  const status = get('adsPreviewStatus');
  const details = get('adsPreviewDetails');
  const seller = get('adsPreviewSeller');
  const money = (amount) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount / 100);
  let preview;
  let page = 0;
  const pageSize = 100;

  function tableRow(values) {
    const tr = document.createElement('tr');
    for (const value of values) {
      const td = document.createElement('td');
      td.textContent = String(value);
      tr.append(td);
    }
    return tr;
  }

  function render() {
    details.hidden = preview?.state !== 'READY';
    const loading = preview?.state === 'LOADING';
    // Keep retry available after reopening a popup whose background task was interrupted.
    get('btnPreviewAds').disabled = false;
    get('btnDryRunAds').disabled = loading;
    get('btnExportAds').disabled = loading;
    if (!preview) { status.textContent = 'Choose dates and click Preview Data. No Ads data will be imported.'; return; }
    if (loading) { status.textContent = `Loading Amazon Ads: ${preview.completedDays || 0}/${preview.dates.length} days. You can close and reopen this popup.`; return; }
    if (preview.state === 'FAILED') { status.textContent = `Preview failed: ${preview.error}. No Ads data was imported.`; return; }
    const stale = get('adsDateFrom').value !== preview.dateFrom || get('adsDateTo').value !== preview.dateTo;
    status.textContent = `${preview.dateFrom} – ${preview.dateTo} · Loaded ${new Date(preview.loadedAt).toLocaleString()} · No Ads data imported.${stale ? ' Dates changed: preview again to inspect the selected range.' : ''}`;
    const view = summarizeAdsPreview(preview, seller.value);
    get('adsPreviewTotal').textContent = `${money(view.totalAmount)} · ${view.rows.length} campaign-day rows · ${view.days.length} days${seller.value ? ` · ${seller.value}` : ' · All sellers'}`;
    get('adsPreviewDaily').replaceChildren(...view.days.map((day) => tableRow([day.date, day.count, money(day.spendAmount)])));
    const lastPage = Math.max(0, Math.ceil(view.rows.length / pageSize) - 1);
    page = Math.min(page, lastPage);
    const shown = view.rows.slice(page * pageSize, (page + 1) * pageSize);
    get('adsPreviewRows').replaceChildren(...shown.map((row) => tableRow([row.date, row.employeeCode, row.campaignId, row.campaignName, row.state, money(row.spendAmount)])));
    get('adsPreviewPage').textContent = view.rows.length ? `Rows ${page * pageSize + 1}–${page * pageSize + shown.length} of ${view.rows.length}` : 'No campaigns match this selection.';
    get('adsPreviewPrevious').disabled = page === 0;
    get('adsPreviewNext').disabled = page === lastPage;
  }

  async function refresh() {
    preview = (await storage.get(ADS_PREVIEW_KEY))[ADS_PREVIEW_KEY];
    if (preview?.state === 'READY') {
      const selected = seller.value;
      const codes = summarizeAdsPreview(preview).sellers;
      seller.replaceChildren(...['', ...codes].map((code) => {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = code || 'All sellers';
        return option;
      }));
      seller.value = codes.includes(selected) ? selected : '';
    }
    page = 0;
    render();
  }
  seller.addEventListener('change', () => { page = 0; render(); });
  get('adsPreviewPrevious').addEventListener('click', () => { page -= 1; render(); });
  get('adsPreviewNext').addEventListener('click', () => { page += 1; render(); });
  for (const id of ['adsDateFrom', 'adsDateTo']) get(id).addEventListener('change', render);
  return { refresh };
}
