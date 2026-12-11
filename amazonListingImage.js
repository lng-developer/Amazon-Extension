const IMAGE_LIMIT = 10 * 1024 * 1024;
const IMAGE_PATH = '/api/integration/listing-image-sync';
const ADS_CAMPAIGNS_URL = 'https://advertising.amazon.com/cm/campaigns';
const MAX_WORKER_TABS = 2;
const MAX_BATCH_ITEMS = 25;
const fatalCodes = new Set(['AMAZON_CHALLENGE', 'AMAZON_AUTH_REQUIRED', 'AMAZON_RATE_LIMIT']);
const imageError = (code, message) => Object.assign(new Error(message), { code });
const TAB_KEY = 'listingImageWorkerTabs';

async function tabLog(logger, record, outcome) {
  try { await logger?.logInfo('Listing image tab cleanup', { taskType: 'SYNC_LISTING_IMAGES', commandId: record.commandId, tabId: record.tabId, outcome }); }
  catch { /* Logging must not prevent cleanup. */ }
}

export async function cleanupListingImageTabs({ chromeApi = chrome, logger, ownedTabs = new Map() } = {}) {
  const session = await chromeApi.storage.session.get(TAB_KEY).catch(error => {
    if (!ownedTabs.size) throw error;
    return {};
  });
  const records = session[TAB_KEY] || {};
  for (const [id, record] of ownedTabs) records[id] = record;
  for (const [key, record] of Object.entries(records)) {
    try {
      let tab;
      try { tab = await chromeApi.tabs.get(record.tabId); }
      catch (error) {
        if (!/No tab with id/i.test(error.message)) throw error;
      }
      const matches = value => {
        try {
          const url = new URL(value);
          return url.protocol === 'https:' && url.hostname === 'www.amazon.com'
            && url.pathname === `/dp/${record.asin}`;
        } catch { return false; }
      };
      const owned = tab && (ownedTabs.has(record.tabId) || (matches(tab.url) && (!tab.pendingUrl || matches(tab.pendingUrl))));
      if (owned) await chromeApi.tabs.remove(record.tabId);
      await tabLog(logger, record, !tab ? 'ALREADY_CLOSED' : owned ? 'CLOSED' : 'SKIPPED_NAVIGATED');
      delete records[key];
    } catch {
      await tabLog(logger, record, 'CLOSE_FAILED');
    }
  }
  await chromeApi.storage.session.set({ [TAB_KEY]: records }).catch(error => {
    if (!ownedTabs.size) throw error;
  });
}

// Self-contained: Chrome serializes this function into the product page.
export function inspectListingMainImage(expectedAsin) {
  const text = (document.body?.innerText || '').slice(0, 12000);
  if (document.querySelector('form[action*="validateCaptcha"],#captchacharacters')
    || /enter the characters you see|sorry, we just need to make sure|automated access/i.test(text)) {
    return { errorCode: 'AMAZON_CHALLENGE', errorMessage: 'Amazon requires CAPTCHA or access verification; resolve it in Chrome before resuming.' };
  }
  if (location.pathname.startsWith('/ap/')) return { errorCode: 'AMAZON_AUTH_REQUIRED', errorMessage: 'Sign in to Amazon in Chrome before resuming.' };
  if (/too many requests|request was throttled/i.test(text)) return { errorCode: 'AMAZON_RATE_LIMIT', errorMessage: 'Amazon rate limited image requests. Resume later.' };
  if (location.hostname !== 'www.amazon.com') return { errorCode: 'ASIN_MISMATCH', errorMessage: 'Amazon redirected to another marketplace.' };
  const pathAsin = location.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/i)?.[1]?.toUpperCase();
  const asin = document.querySelector('#ASIN')?.value?.toUpperCase();
  if (pathAsin !== expectedAsin || (asin && asin !== expectedAsin)) return { errorCode: 'ASIN_MISMATCH', errorMessage: 'Amazon page ASIN does not match the requested listing.' };
  const img = document.querySelector('#landingImage');
  if (!img && !asin && /\bpage not found\b/i.test(document.title || '')) {
    return { errorCode: 'AMAZON_PAGE_NOT_FOUND', errorMessage: 'Amazon product page was not found. Existing listing image was left unchanged.' };
  }
  if (!img || !img.complete || !img.naturalWidth || !asin) return { pending: true };
  let candidates = [];
  try { candidates = Object.entries(JSON.parse(img.getAttribute('data-a-dynamic-image') || '{}')).sort((a,b) => b[1][0]*b[1][1] - a[1][0]*a[1][1]); } catch { /* src remains available */ }
  let errorMessage = 'Amazon MAIN image has no URL.';
  for (const [sourceKind, sourceUrl] of [
    ['data-old-hires', img.getAttribute('data-old-hires')],
    ...candidates.map(([value]) => ['data-a-dynamic-image', value]),
    ['src', img.getAttribute('src')],
  ]) {
    if (!sourceUrl) continue;
    let diagnostic = `${sourceKind}; valueType=${typeof sourceUrl}`;
    try {
      const url = new URL(sourceUrl);
      // Never include URL credentials, query, fragment, or arbitrary path in logs.
      diagnostic = `${sourceKind}; protocol=${url.protocol}; host=${url.hostname.slice(0,80)}; path=${url.pathname.startsWith('/images/I/') ? '/images/I/' : url.pathname.startsWith('/images/S/') ? '/images/S/' : 'other'}; port=${url.port || 'default'}; credentials=${!!(url.username || url.password)}`;
      if (url.protocol !== 'https:' || url.hostname !== 'm.media-amazon.com' || url.port || url.username || url.password) throw new Error('Untrusted image');
      return { asin, sourceUrl: url.href };
    } catch (error) { errorMessage = `Amazon MAIN image URL is not trusted (${diagnostic}; parse=${error.name}).`.slice(0,300); }
  }
  return { errorCode: 'INVALID_IMAGE_URL', errorMessage };
}

export async function downloadListingImage(sourceUrl, { fetchImpl = fetch, maxBytes = IMAGE_LIMIT, signal } = {}) {
  const url = new URL(sourceUrl);
  if (url.protocol !== 'https:' || url.hostname !== 'm.media-amazon.com' || url.port || url.username || url.password) throw imageError('INVALID_IMAGE_URL', 'Image URL is not trusted');
  const timeout = AbortSignal.timeout(60000);
  const response = await fetchImpl(url.href, { credentials: 'omit', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.redirected) throw imageError('INVALID_IMAGE_URL', 'Image redirect is not allowed');
  if (response.status === 429 || response.status === 503) throw imageError('AMAZON_RATE_LIMIT', 'Amazon image requests are rate limited');
  if (!response.ok) throw imageError('IMAGE_DOWNLOAD_FAILED', `Image download failed (${response.status})`);
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) throw imageError('INVALID_IMAGE', 'Response is not a supported image');
  if (Number(response.headers.get('content-length')) > maxBytes) { await response.body?.cancel(); throw imageError('IMAGE_TOO_LARGE', 'Image is too large'); }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw imageError('IMAGE_TOO_LARGE', 'Image is too large');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (!size) throw imageError('INVALID_IMAGE', 'Amazon returned an empty image');
  return new Blob(chunks, { type: mime });
}

async function backendRequest(fetchImpl, url, token, signal, body) {
  const multipart = body instanceof FormData;
  const response = await fetchImpl(url, { method: body ? 'POST' : 'GET',
    signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 120000 : 30000)]),
    headers: { Authorization: `Bearer ${token}`, ...(body && !multipart ? {'Content-Type':'application/json'} : {}) },
    ...(body ? {body: multipart ? body : JSON.stringify(body)} : {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw imageError('BACKEND_ERROR', payload?.error?.message || `Backend rejected image sync (${response.status})`);
  return payload?.data;
}

async function ensureAdsTab(chromeApi, preferredId) {
  const tabs = await chromeApi.tabs.query({ url: 'https://advertising.amazon.com/*' });
  return tabs.find(tab => tab.id === preferredId)
    || tabs.find(tab => tab.active)
    || tabs.find(tab => tab.url?.startsWith(ADS_CAMPAIGNS_URL))
    || tabs[0]
    || chromeApi.tabs.create({ url: ADS_CAMPAIGNS_URL, active: false });
}

async function readReadyImage({ chromeApi, tabId, asin, delay, signal }) {
  for (let attempt = 0; attempt < 120; attempt++) {
    signal.throwIfAborted();
    const tab = await chromeApi.tabs.get(tabId);
    if (!tab.pendingUrl && tab.url && tab.url !== 'about:blank') {
      let image;
      try {
        const execution = await chromeApi.scripting.executeScript({
          target: { tabId }, injectImmediately: true, func: inspectListingMainImage, args: [asin],
        });
        image = execution?.[0]?.result;
      } catch (error) {
        // A navigation can replace the document between tabs.get and the injection.
        if (tab.status === 'complete' || !/frame|document|about:blank/i.test(error.message)) throw error;
      }
      if (image?.errorCode && (tab.status === 'complete' || fatalCodes.has(image.errorCode))) {
        throw imageError(image.errorCode, image.errorMessage);
      }
      if (image?.sourceUrl) return image;
    }
    if (attempt < 119) await delay(500);
  }
  throw imageError('IMAGE_NOT_FOUND', 'MAIN image or exact ASIN did not become available within 60 seconds');
}

export async function runListingImageBatch({ base, token, client, command, leaseToken, onProgress, logger,
  chromeApi = chrome, fetchImpl = fetch, delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const root = `${base.replace(/\/+$/, '')}${IMAGE_PATH}/agent/commands/${encodeURIComponent(command.id)}`;
  const lease = { clientId: client.clientId, leaseToken };
  const controller = new AbortController();
  const signal = controller.signal;
  let adsTab;
  let renewing = false;
  let importedCount = 0;
  let failedCount = 0;
  const ownedTabs = new Map();
  const reservedItems = new Set();
  const paused = new Error('Listing image job was paused');
  let tabWrites = Promise.resolve();
  const renew = async () => {
    if (renewing || signal.aborted) return;
    renewing = true;
    try { await onProgress({stage:'LISTING_IMAGES'}); }
    catch(error) { controller.abort(error); }
    finally { renewing = false; }
  };
  const request = (path, body) => backendRequest(fetchImpl, `${root}${path}`, token, signal, body);
  async function queryItems() {
    signal.throwIfAborted();
    const state = await request('/items/query', lease);
    if (state?.status === 'PAUSED') throw paused;
    if (!Array.isArray(state?.items)) throw new Error('Invalid image sync batch response');
    return state;
  }
  function reserveItem(state) {
    signal.throwIfAborted();
    if (reservedItems.size >= MAX_BATCH_ITEMS) return null;
    const item = state.items.find(value => !reservedItems.has(value.id));
    if (item) reservedItems.add(item.id);
    return item;
  }
  async function rememberTab(tab, asin) {
    ownedTabs.set(tab.id, { tabId: tab.id, commandId: command.id, asin });
    // Both workers update a shared session record used for restart recovery.
    tabWrites = tabWrites.then(async () => {
      const records = (await chromeApi.storage.session.get(TAB_KEY))[TAB_KEY] || {};
      await chromeApi.storage.session.set({ [TAB_KEY]: { ...records, ...Object.fromEntries(ownedTabs) } });
    });
    await tabWrites;
  }
  async function pauseBatch(error) {
    signal.throwIfAborted();
    controller.abort(error);
    // Stop the sibling before notifying the server, but let the pause request finish.
    await backendRequest(fetchImpl, `${root}/pause`, token, AbortSignal.timeout(10000), {
      ...lease, errorMessage: error.message.slice(0, 1000),
    });
    throw error;
  }
  async function worker(initialState, active) {
    let state = initialState;
    let tab;
    let tabRecoveries = 0;
    for (let item = reserveItem(state); item; item = reserveItem(state)) {
      if (item.marketplaceCode !== 'US' || !/^[A-Z0-9]{10}$/.test(item.asin)) throw new Error('Unsupported listing identity in image sync batch');
      const path = `/items/${encodeURIComponent(item.id)}`;
      if (state.itemProgress) {
        const started = await request(`${path}/start`, lease);
        if (started?.status === 'PAUSED') throw paused;
        if (started?.status !== 'IN_PROGRESS') throw new Error('Backend did not acknowledge the image start');
      }
      let image, blob, failure;
      for (;;) {
        signal.throwIfAborted();
        try {
          const url = `https://www.amazon.com/dp/${item.asin}`;
          if (!tab) {
            tab = await chromeApi.tabs.create({ url, active, ...(Number.isInteger(adsTab.windowId) ? { windowId: adsTab.windowId } : {}) });
            await rememberTab(tab, item.asin);
          } else {
            await rememberTab(tab, item.asin);
            await chromeApi.tabs.update(tab.id, { url });
          }
          image = await readReadyImage({ chromeApi, tabId: tab.id, asin: item.asin, delay, signal });
          blob = await downloadListingImage(image.sourceUrl, { fetchImpl, signal });
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (fatalCodes.has(error.code)) await pauseBatch(error);
          if (tab && !await chromeApi.tabs.get(tab.id).catch(() => null)) {
            if (tabRecoveries++ === 0) { tab = null; continue; }
            await pauseBatch(imageError('AMAZON_TAB_UNAVAILABLE', 'Amazon worker tab is unavailable. Resume to open a new tab.'));
          }
          failure = error;
          break;
        }
      }
      signal.throwIfAborted();
      let body;
      if (failure) {
        body = { ...lease, asin: item.asin, errorCode: failure.code || 'IMAGE_FETCH_FAILED', errorMessage: failure.message.slice(0, 1000) };
      } else {
        body = new FormData();
        for (const [key, value] of Object.entries({ ...lease, asin: item.asin, sourceUrl: image.sourceUrl })) body.append(key, value);
        const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[blob.type];
        body.append('file', blob, `${item.asin}.${extension}`);
      }
      const result = await request(`${path}/result`, body);
      if (!['SUCCEEDED','UNCHANGED','SKIPPED','FAILED'].includes(result?.status)) throw new Error('Backend did not acknowledge image result');
      if (result.status === 'FAILED') failedCount++;
      else if (result.status === 'SUCCEEDED' || result.status === 'UNCHANGED') importedCount++;
      state = await queryItems();
    }
  }
  await renew();
  signal.throwIfAborted();
  const timer = setInterval(() => { void renew(); }, 30000);
  try {
    const state = await queryItems();
    const workerCount = Math.min(MAX_WORKER_TABS, state.items.length);
    if (workerCount) {
      adsTab = await ensureAdsTab(chromeApi);
      await Promise.allSettled(Array.from({ length: workerCount }, (_, index) =>
        worker(state, index === 0).catch(error => controller.abort(error)),
      ));
      signal.throwIfAborted();
    }
    return { importedCount, failedCount };
  } catch (error) {
    if (error === paused) return { importedCount, failedCount };
    throw error;
  } finally {
    clearInterval(timer);
    controller.abort();
    try {
      if (ownedTabs.size) await cleanupListingImageTabs({ chromeApi, logger, ownedTabs });
    } finally {
      if (adsTab) {
        try {
          const target = await ensureAdsTab(chromeApi, adsTab.id);
          await chromeApi.tabs.update(target.id, { active: true });
          if (Number.isInteger(target.windowId)) await chromeApi.windows?.update(target.windowId, { focused: true });
        } catch { /* Focus restoration must not replace the job result. */ }
      }
    }
  }
}
