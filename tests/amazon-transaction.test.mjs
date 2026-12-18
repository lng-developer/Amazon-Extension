import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTransactionCsv, fetchTransactionsCsv, summarizeTransactionCsv } from '../amazonTransaction.js';

const page = (pageNumber, rows, numberOfRows = rows.length) => ({
  tableMetadata: { numberOfRows, pageNumber },
  tableRows: rows,
});

const row = (date = 1788764176829) => ({
  tableCells: [
    { columnIdentifier: 'POSTED_DATE', value: { type: 'LocalizedDate', dateEpochMillis: date } },
    { columnIdentifier: 'TRANSACTION_STATUS', value: { type: 'PlainText', textContent: 'Released' } },
    { columnIdentifier: 'TRANSACTION_TYPE', value: { type: 'PlainText', textContent: 'Order Payment' } },
    { columnIdentifier: 'ORDER_ID', value: { type: 'PlainText', textContent: '123' } },
    { columnIdentifier: 'DESCRIPTION', value: { type: 'PlainText', textContent: 'Name, custom' } },
    { columnIdentifier: 'PRODUCT_CHARGES', value: { type: 'LocalizedCurrency', currency: { amount: 47.6, unit: 'USD' } } },
    { columnIdentifier: 'PROMO_REBATES', value: { type: 'LocalizedCurrency', currency: { amount: 0, unit: 'USD' } } },
    { columnIdentifier: 'FEES_TOTAL', value: { type: 'LocalizedCurrency', currency: { amount: -2.74, unit: 'USD' } } },
    { columnIdentifier: 'OTHER_TOTAL', value: { type: 'LocalizedCurrency', currency: { amount: 7, unit: 'USD' } } },
    { columnIdentifier: 'TOTAL', value: { type: 'Link', linkBody: { type: 'LocalizedCurrency', currency: { amount: 51.86, unit: 'USD' } } } },
  ],
});

test('maps Amazon transaction cells to the downloadable CSV columns', () => {
  assert.equal(buildTransactionCsv([row()]), [
    '"Date","Transaction Status","Transaction type","Order ID","Product Details","Total product charges","Total promotional rebates","Amazon fees","Other","Total (USD)"',
    '"9/7/2026","Released","Order Payment","123","Name, custom","47.60","0.00","-2.74","7.00","51.86"',
  ].join('\n'));
});

test('fetches Deferred before Released partitions sequentially without overlapping All', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed);
    const pageNumber = Number(parsed.searchParams.get('offset'));
    if (parsed.searchParams.get('category') === 'DEFERRED') {
      return { ok: true, json: async () => page(1, [], 0) };
    }
    return { ok: true, json: async () => page(pageNumber, [row(Date.UTC(2026, 8, 6, 12))], 2) };
  };

  const csv = await fetchTransactionsCsv({ dateFrom: '2026-09-06', dateTo: '2026-09-07', fetchImpl, limit: 1, sleep: async () => {} });
  assert.equal(calls.length, 3);
  assert.match(String(calls[2]), /offset=2/);
  assert.equal(csv.split('\n').length, 3);
  assert.equal(calls[0].searchParams.get('category'), 'DEFERRED');
  assert.equal(calls[0].searchParams.get('fiqlFiltersString'), '(startTimestamp==1788627600000);(endTimestamp==1788800399999);(transactionstatus==HOLD)');
  assert.equal(calls[1].searchParams.get('category'), 'DEFAULT');
  assert.equal(calls[1].searchParams.get('fiqlFiltersString'), '(startTimestamp==1788627600000);(endTimestamp==1788800399999);(transactionstatus==RELEASE)');
});

test('rejects an Amazon response with posted dates outside the requested range', async () => {
  await assert.rejects(
    fetchTransactionsCsv({
      dateFrom: '2026-09-13',
      dateTo: '2026-09-13',
      fetchImpl: async () => ({ ok: true, json: async () => page(1, [row(Date.UTC(2026, 4, 23))]) }),
      sleep: async () => {},
    }),
    /Amazon returned transactions outside requested date range: 2026-09-13 to 2026-09-13/,
  );
});

test('uses Amazon Payments 50-row page size by default', async () => {
  const calls = [];
  await fetchTransactionsCsv({
    dateFrom: '2026-09-13',
    dateTo: '2026-09-13',
    fetchImpl: async (url) => {
      calls.push(String(url));
      return { ok: true, json: async () => page(1, [], 0) };
    },
  });
  assert.equal(new URL(calls[0]).searchParams.get('limit'), '50');
});

test('uses fixed UTC+7 boundaries and CSV dates regardless of the RDC timezone', async () => {
  const requests = [];
  const csv = await fetchTransactionsCsv({
    dateFrom: '2026-09-16', dateTo: '2026-09-16',
    fetchImpl: async (url) => {
      requests.push(url);
      if (url.searchParams.get('category') === 'DEFERRED') {
        return { ok: true, json: async () => page(1, [], 0) };
      }
      return { ok: true, json: async () => page(1, [row(1789491600000), row(1789577999999)]) };
    },
  });
  assert.equal(requests[0].searchParams.get('fiqlFiltersString'), '(startTimestamp==1789491600000);(endTimestamp==1789577999999);(transactionstatus==HOLD)');
  assert.equal(requests[1].searchParams.get('fiqlFiltersString'), '(startTimestamp==1789491600000);(endTimestamp==1789577999999);(transactionstatus==RELEASE)');
  assert.equal(summarizeTransactionCsv(csv).postedDateMin, '2026-09-16');
  assert.equal(summarizeTransactionCsv(csv).postedDateMax, '2026-09-16');
});

test('reports safe page diagnostics without transaction details', async () => {
  const diagnostics = [];
  await fetchTransactionsCsv({
    dateFrom: '2026-09-13',
    dateTo: '2026-09-13',
    onPage: async (diagnostic) => diagnostics.push(diagnostic),
    fetchImpl: async (url) => {
      if (url.searchParams.get('category') === 'DEFERRED') {
        return { ok: true, json: async () => page(1, [], 0) };
      }
      return { ok: true, json: async () => page(1, [row(Date.UTC(2026, 8, 13, 12))]) };
    },
  });

  assert.deepEqual(diagnostics[0], {
    statusFilter: 'HOLD',
    offset: 1,
    pageNumber: 1,
    totalRows: 0,
    returnedRows: 0,
    postedAtMin: null,
    postedAtMax: null,
  });
  assert.deepEqual(diagnostics[1], {
    statusFilter: 'RELEASE',
    offset: 1,
    pageNumber: 1,
    totalRows: 1,
    returnedRows: 1,
    postedAtMin: Date.UTC(2026, 8, 13, 12),
    postedAtMax: Date.UTC(2026, 8, 13, 12),
  });
});

test('fails a transaction request that does not receive an Amazon response', async () => {
  await assert.rejects(
    fetchTransactionsCsv({
      dateFrom: '2026-09-13',
      dateTo: '2026-09-13',
      timeoutMs: 1,
      fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
        const pending = setTimeout(() => reject(new Error('fetch stayed pending')), 10);
        options.signal?.addEventListener('abort', () => {
          clearTimeout(pending);
          reject(new Error('request aborted'));
        }, { once: true });
      }),
    }),
    /Amazon transaction request timed out/,
  );
});

test('fails when Amazon ignores abort while its response body stays pending', async () => {
  await assert.rejects(
    Promise.race([
      fetchTransactionsCsv({
        dateFrom: '2026-09-13',
        dateTo: '2026-09-13',
        timeoutMs: 1,
        fetchImpl: async () => ({ ok: true, json: () => new Promise(() => {}) }),
      }),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout did not settle the response body')), 10)),
    ]),
    /Amazon transaction request timed out/,
  );
});

test('summarizes the fetched CSV without logging transaction contents', () => {
  const summary = summarizeTransactionCsv(buildTransactionCsv([
    row(Date.UTC(2026, 8, 14)),
    row(Date.UTC(2026, 8, 13)),
  ]));

  assert.deepEqual(summary, {
    rowCount: 2,
    postedDateMin: '2026-09-13',
    postedDateMax: '2026-09-14',
  });
});

test('combines Released (DEFAULT) and Deferred (DEFERRED) rows with MATURITY_DATE and DEFERRAL_REASON', async () => {
  const calls = [];
  const releasedRow = {
    rowIdentifier: 'ev-rel-1',
    tableCells: [
      { columnIdentifier: 'POSTED_DATE', value: { type: 'LocalizedDate', dateEpochMillis: 1797586851838 } },
      { columnIdentifier: 'TRANSACTION_TYPE', value: { type: 'PlainText', textContent: 'Order Payment' } },
      { columnIdentifier: 'ORDER_ID', value: { type: 'PlainText', textContent: '114-0162257-4064221' } },
      { columnIdentifier: 'DESCRIPTION', value: { type: 'PlainText', textContent: 'Ornament' } },
      { columnIdentifier: 'PRODUCT_CHARGES', value: { type: 'LocalizedCurrency', currency: { amount: 16.85, unit: 'USD' } } },
      { columnIdentifier: 'PROMO_REBATES', value: { type: 'LocalizedCurrency', currency: { amount: 0, unit: 'USD' } } },
      { columnIdentifier: 'FEES_TOTAL', value: { type: 'LocalizedCurrency', currency: { amount: -0.94, unit: 'USD' } } },
      { columnIdentifier: 'OTHER_TOTAL', value: { type: 'LocalizedCurrency', currency: { amount: 0, unit: 'USD' } } },
      { columnIdentifier: 'TOTAL', value: { type: 'Link', linkBody: { type: 'LocalizedCurrency', currency: { amount: 15.91, unit: 'USD' } } } },
    ],
  };
  const deferredRow = {
    rowIdentifier: 'ev-hold-1',
    tableCells: [
      { columnIdentifier: 'POSTED_DATE', value: { type: 'LocalizedDate', dateEpochMillis: 1797565538836 } },
      { columnIdentifier: 'MATURITY_DATE', value: { type: 'LocalizedDate', dateEpochMillis: 1799135999000 } },
      { columnIdentifier: 'DEFERRAL_REASON', value: { type: 'PlainText', textContent: 'Delivery Date Policy' } },
      { columnIdentifier: 'TRANSACTION_TYPE', value: { type: 'PlainText', textContent: 'Order Payment' } },
      { columnIdentifier: 'ORDER_ID', value: { type: 'PlainText', textContent: '113-5653622-1973063' } },
      { columnIdentifier: 'DESCRIPTION', value: { type: 'PlainText', textContent: 'Sweatshirt' } },
      { columnIdentifier: 'PRODUCT_CHARGES', value: { type: 'LocalizedCurrency', currency: { amount: 51.85, unit: 'USD' } } },
      { columnIdentifier: 'PROMO_REBATES', value: { type: 'LocalizedCurrency', currency: { amount: 0, unit: 'USD' } } },
      { columnIdentifier: 'FEES_TOTAL', value: { type: 'LocalizedCurrency', currency: { amount: -6.32, unit: 'USD' } } },
      { columnIdentifier: 'OTHER_TOTAL', value: { type: 'LocalizedCurrency', currency: { amount: 0, unit: 'USD' } } },
      { columnIdentifier: 'TOTAL', value: { type: 'Link', linkBody: { type: 'LocalizedCurrency', currency: { amount: 45.53, unit: 'USD' } } } },
    ],
  };

  const csv = await fetchTransactionsCsv({
    dateFrom: '2026-12-18',
    dateTo: '2026-12-18',
    sleep: async () => {},
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      calls.push(parsed);
      if (parsed.searchParams.get('category') === 'DEFERRED') {
        return { ok: true, json: async () => page(1, [deferredRow], 1) };
      }
      return { ok: true, json: async () => page(1, [releasedRow], 1) };
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].searchParams.get('category'), 'DEFERRED');
  assert.match(calls[0].searchParams.get('fiqlFiltersString'), /\(transactionstatus==HOLD\)/);
  assert.equal(calls[1].searchParams.get('category'), 'DEFAULT');
  assert.match(calls[1].searchParams.get('fiqlFiltersString'), /\(transactionstatus==RELEASE\)/);
  const [headerLine, defLine, relLine] = csv.split('\n');
  assert.match(headerLine, /"Est\. Transaction Release Date","Deferral Reason"/);
  assert.match(defLine, /"Deferred","Order Payment","113-5653622-1973063".*"2027-01-05T07:59:59\.000Z","Delivery Date Policy"/);
  assert.match(relLine, /"Released","Order Payment","114-0162257-4064221".*"",""/);
});

test('widens only the Deferred (HOLD) window when deferredDateFrom is provided', async () => {
  const calls = [];
  const oldDeferredPostedAt = new Date('2026-12-01T10:00:00+07:00').getTime();
  const recentReleasedPostedAt = new Date('2026-12-18T10:00:00+07:00').getTime();
  const csv = await fetchTransactionsCsv({
    dateFrom: '2026-12-16',
    dateTo: '2026-12-18',
    deferredDateFrom: '2026-11-19',
    sleep: async () => {},
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      calls.push(parsed);
      if (parsed.searchParams.get('category') === 'DEFERRED') {
        return { ok: true, json: async () => page(1, [row(oldDeferredPostedAt)], 1) };
      }
      return { ok: true, json: async () => page(1, [row(recentReleasedPostedAt)], 1) };
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].searchParams.get('fiqlFiltersString'),
    `(startTimestamp==${new Date('2026-11-19T00:00:00.000+07:00').getTime()});(endTimestamp==${new Date('2026-12-18T23:59:59.999+07:00').getTime()});(transactionstatus==HOLD)`,
  );
  assert.equal(
    calls[1].searchParams.get('fiqlFiltersString'),
    `(startTimestamp==${new Date('2026-12-16T00:00:00.000+07:00').getTime()});(endTimestamp==${new Date('2026-12-18T23:59:59.999+07:00').getTime()});(transactionstatus==RELEASE)`,
  );
  assert.equal(csv.split('\n').length, 3);
});
