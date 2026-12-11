import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as images from '../amazonListingImage.js';

const asin = 'B0H9WGN6MM';
const url = 'https://m.media-amazon.com/images/I/71mTwyEqu7L._AC_SL1254_.jpg';
function extract({ image = { 'data-old-hires': url }, pageAsin = asin, challenge = false, title = 'Product', text = 'Product' } = {}) {
  const document = { title, body: { innerText: challenge ? 'Enter the characters you see below' : text },
    querySelector: selector => selector === '#landingImage' ? (image && { getAttribute: key => image[key] || null, complete: true, naturalWidth: 1254 })
      : selector === '#ASIN' ? { value: pageAsin } : null };
  return vm.runInNewContext(`(${images.inspectListingMainImage.toString()})('${asin}')`, {
    document, location: { href: `https://www.amazon.com/dp/${asin}`, hostname: 'www.amazon.com', pathname: `/dp/${asin}` }, URL,
  });
}
test('reads verified ASIN MAIN high resolution URL rather than thumbnail', () => {
  assert.equal(extract().sourceUrl, url);
});

const notFoundPage = { image: null, pageAsin: '', title: 'Page Not Found', text: "SORRY\nwe couldn't find that page\nTry searching or go to Amazon's home page." };
test('recognizes Amazon Page Not Found immediately without mistaking product text or loading pages', () => {
  assert.equal(extract(notFoundPage).errorCode, 'AMAZON_PAGE_NOT_FOUND');
  assert.equal(extract({ title: notFoundPage.title, text: notFoundPage.text }).sourceUrl, url);
  assert.equal(extract({ image: null, pageAsin: '', text: notFoundPage.text }).pending, true);
  assert.equal(extract({ image: null, pageAsin: '', title: notFoundPage.title }).errorCode, 'AMAZON_PAGE_NOT_FOUND');
  assert.equal(extract({ ...notFoundPage, challenge: true }).errorCode, 'AMAZON_CHALLENGE');
});
test('falls back to the largest declared image, never invents an original URL', () => {
  const result = extract({ image: { 'data-a-dynamic-image': JSON.stringify({ 'https://m.media-amazon.com/images/I/small.jpg': [100,100], [url]: [1254,1254] }) } });
  assert.equal(result.sourceUrl, url);
});
test('invalid preferred MAIN URLs fall back to the verified MAIN src', () => {
  const src = 'https://m.media-amazon.com/images/I/61o8k673O+L._AC_SX679_.jpg';
  assert.equal(extract({ image: {
    'data-old-hires': 'https://untrusted.test/main.jpg',
    'data-a-dynamic-image': JSON.stringify({ 'https://untrusted.test/large.jpg': [1500,1500] }),
    src,
  } }).sourceUrl, src);
});
test('invalid high resolution URL falls back to largest trusted dynamic MAIN image', () => {
  assert.equal(extract({ image: { 'data-old-hires': 'https://evil.test/main.jpg',
    'data-a-dynamic-image': JSON.stringify({ 'https://evil.test/large.jpg': [2000,2000], [url]: [1254,1254] }),
    src: 'https://m.media-amazon.com/images/I/small.jpg',
  } }).sourceUrl, url);
});
test('refuses redirected variant and CAPTCHA instead of copying another image', () => {
  assert.equal(extract({pageAsin:'B000000001'}).errorCode, 'ASIN_MISMATCH');
  assert.equal(extract({challenge:true}).errorCode, 'AMAZON_CHALLENGE');
});
test('rejected MAIN image reports safe URL diagnostics without credentials or query secrets', () => {
  const result = extract({ image: { 'data-old-hires': 'https://user:password@images-na.ssl-images-amazon.com/images/I/main.jpg?token=secret#private' } });
  assert.equal(result.errorCode, 'INVALID_IMAGE_URL');
  assert.match(result.errorMessage, /data-old-hires/);
  assert.match(result.errorMessage, /images-na\.ssl-images-amazon\.com/);
  assert.match(result.errorMessage, /credentials=true/);
  assert.doesNotMatch(result.errorMessage, /user|password|token|secret|private/);
  assert.ok(result.errorMessage.length <= 300);
  const invalid = extract({ image: { src: 'not-a-url?token=secret' } });
  assert.match(invalid.errorMessage, /src.*parse=TypeError/);
  assert.doesNotMatch(invalid.errorMessage, /secret/);
});
test('download rejects untrusted host, oversized bytes, non-image response and redirects', async () => {
  await assert.rejects(images.downloadListingImage('https://evil.test/image.jpg'), /trusted/i);
  await assert.rejects(images.downloadListingImage(url, { fetchImpl: async () => new Response('html',{headers:{'content-type':'text/html'}}) }), /image/i);
  await assert.rejects(images.downloadListingImage(url, { maxBytes:3, fetchImpl: async () => new Response(new Uint8Array([255,216,255,224]),{headers:{'content-type':'image/jpeg'}}) }), /large/i);
  await assert.rejects(images.downloadListingImage(url, { fetchImpl: async () => ({ok:true,redirected:true}) }), /redirect/i);
});
test('download returns image bytes without sending Amazon cookies', async () => {
  const blob = await images.downloadListingImage(url, { fetchImpl: async (_url, options) => {
    assert.equal(options.credentials,'omit'); assert.equal(options.redirect,'error');
    return new Response(new Uint8Array([255,216,255,224]),{headers:{'content-type':'image/jpeg'}});
  }});
  assert.equal(blob.type,'image/jpeg'); assert.equal(blob.size,4);
});
test('trusted CDN paths are opaque during MAIN extraction and download', async () => {
  for (const sourceUrl of [
    'https://m.media-amazon.com/images/W/BW_MEDIAX_AVIF_MEASUREMENT_1306696-T2/images/I/61GdTTezDrL._AC_SX679_.jpg',
    'https://m.media-amazon.com/future-layout/main-image',
  ]) {
    assert.equal(extract({ image: { src: sourceUrl } }).sourceUrl, sourceUrl);
    const blob = await images.downloadListingImage(sourceUrl, { fetchImpl: async (requested) => {
      assert.equal(requested, sourceUrl);
      return new Response(new Uint8Array([255,216,255,224]), { headers: { 'content-type': 'image/jpeg' } });
    } });
    assert.equal(blob.size, 4);
  }
});
test('CDN URL validation rejects protocol, credentials, ports and hostname lookalikes', async () => {
  for (const bad of ['http://m.media-amazon.com/a', 'https://user:pass@m.media-amazon.com/a', 'https://m.media-amazon.com:8443/a', 'https://m.media-amazon.com.evil.test/a', 'https://evil.test/m.media-amazon.com/a']) {
    assert.equal(extract({ image: { src: bad } }).errorCode, 'INVALID_IMAGE_URL');
    await assert.rejects(images.downloadListingImage(bad, { fetchImpl: () => { assert.fail('Must not fetch'); } }), /trusted/);
  }
});

function fixture({fatal=false, paused=false, count=1}={}) {
  let remaining = Array.from({ length: count }, (_, index) => ({
    id: `item${index + 1}`, listingId: `listing${index + 1}`, asin, marketplaceCode: 'US',
  }));
  const results=[], removed=[], visited=[], created=[];
  const session = {};
  const chromeApi={storage:{session:{get:async()=>session,set:async value=>Object.assign(session,value)}},tabs:{
    query:async()=>[{id:50,url:'https://advertising.amazon.com/cm/campaigns'}],
    create:async input=>{created.push(input);return {id:90+created.length};},
    update:async(id,input)=>{if(input.url) visited.push(input.url);},
    get:async()=>({status:'complete',url:`https://www.amazon.com/dp/${asin}`}),remove:async id=>removed.push(id)
  },scripting:{executeScript:async()=>[{result:fatal?{errorCode:'AMAZON_CHALLENGE',errorMessage:'CAPTCHA'}:{asin,sourceUrl:url}}]}};
  const fetchImpl=async (target,options={})=>{
    if(target===url)return new Response(new Uint8Array([255,216,255,224]),{headers:{'content-type':'image/jpeg'}});
    if(target.endsWith('/items/query')) return Response.json({data:{jobId:'job',status:paused?'PAUSED':'RUNNING',items:remaining}});
    if(target.endsWith('/pause')){results.push('PAUSED'); return Response.json({data:{status:'PAUSED'}});}
    if(target.endsWith('/result')){assert.ok(options.body instanceof FormData);assert.equal(options.body.get('asin'),asin);assert.equal(options.body.get('leaseToken'),'lease'); results.push('UPLOADED');remaining=remaining.filter(item=>!target.endsWith(`/${item.id}/result`));return Response.json({data:{status:'SUCCEEDED'}});}
    throw new Error('Unexpected request '+target);
  };
  return {chromeApi,fetchImpl,results,removed,visited,created};
}
test('single-item batch uploads with an older backend and closes only its owned tab', async()=>{
  const f=fixture();const result=await images.runListingImageBatch({base:'https://be.test',token:'token',client:{clientId:'client'},command:{id:'cmd'},leaseToken:'lease',onProgress:async()=>{},...f});
  assert.equal(result.importedCount,1);assert.deepEqual(f.results,['UPLOADED']);assert.deepEqual(f.created,[{url:`https://www.amazon.com/dp/${asin}`,active:true}]);assert.deepEqual(f.visited,[]);assert.deepEqual(f.removed,[91]);
});

test('Page Not Found checkpoints failure without uploading and continues to the next listing without waiting', async () => {
  const f = fixture({ count: 2 });
  const fetchImpl = f.fetchImpl;
  f.chromeApi.scripting.executeScript = async ({ target }) => [{ result: target.tabId === 91 ? extract(notFoundPage) : extract() }];
  f.fetchImpl = async (target, options) => {
    if (target.endsWith('/items/item1/result') && !(options.body instanceof FormData)) {
      const body = JSON.parse(options.body);
      assert.equal(body.errorCode, 'AMAZON_PAGE_NOT_FOUND');
      assert.equal(body.asin, asin);
      assert.equal(body.leaseToken, 'lease');
      f.results.push('FAILED');
      return Response.json({ data: { status: 'FAILED' } });
    }
    return fetchImpl(target, options);
  };
  const result = await images.runListingImageBatch({ base: 'https://be.test', token: 'token', client: { clientId: 'client' }, command: { id: 'cmd' }, leaseToken: 'lease', onProgress: async () => {}, delay: async () => assert.fail('Not-found page must not wait for an image'), ...f });
  assert.deepEqual(result, { importedCount: 1, failedCount: 1 });
  assert.deepEqual(f.results.sort(), ['FAILED', 'UPLOADED']);
  assert.equal(f.visited.length, 0);
  assert.deepEqual(f.removed, [91, 92]);
});
test('paused parent performs no Amazon work',async()=>{
  const f=fixture({paused:true});await images.runListingImageBatch({base:'https://be.test',token:'token',client:{clientId:'client'},command:{id:'cmd'},leaseToken:'lease',onProgress:async()=>{},...f});
  assert.equal(f.visited.length,0);assert.equal(f.results.length,0);
});
test('challenge pauses parent without uploading or failing the remaining listing',async()=>{
  const f=fixture({fatal:true});await assert.rejects(images.runListingImageBatch({base:'https://be.test',token:'token',client:{clientId:'client'},command:{id:'cmd'},leaseToken:'lease',onProgress:async()=>{},...f}),/CAPTCHA/);
  assert.deepEqual(f.results,['PAUSED']);assert.deepEqual(f.removed,[91]);
});
test('lost command lease stops before browsing or uploading',async()=>{
  const f=fixture();await assert.rejects(images.runListingImageBatch({base:'https://be.test',token:'token',client:{clientId:'client'},command:{id:'cmd'},leaseToken:'lease',onProgress:async()=>{throw new Error('Lease lost');},...f}),/Lease lost/);
  assert.equal(f.visited.length,0);assert.equal(f.results.length,0);
});

test('closing the worker tab repeatedly pauses after one recovery without failing listings',async()=>{
  const f=fixture();
  f.chromeApi.tabs.get=async()=>{throw new Error('No tab with id');};
  await assert.rejects(images.runListingImageBatch({base:'https://be.test',token:'token',client:{clientId:'client'},command:{id:'cmd'},leaseToken:'lease',onProgress:async()=>{},...f}),/tab.*unavailable/i);
  assert.deepEqual(f.results,['PAUSED']);
  assert.equal(f.created.length,2);assert.equal(f.visited.length,0);
});

test('a lost worker tab is reopened once and the same pending listing is retried', async () => {
  const f = fixture();
  let created = 0;
  f.chromeApi.tabs.create = async input => { f.created.push(input); return { id: ++created }; };
  f.chromeApi.tabs.get = async id => { if (id === 1) throw new Error('No tab with id: 1'); return { status: 'complete', url: `https://www.amazon.com/dp/${asin}` }; };
  const result = await images.runListingImageBatch({ base: 'https://be.test', token: 'token', client: { clientId: 'client' }, command: { id: 'cmd' }, leaseToken: 'lease', onProgress: async () => {}, ...f });
  assert.deepEqual(result, { importedCount: 1, failedCount: 0 });
  assert.deepEqual(f.results, ['UPLOADED']);
  assert.equal(f.created.length,2);assert.equal(f.visited.length, 0);
  assert.deepEqual(f.removed, [2]);
});

test('CAPTCHA still pauses when the tab disappears after detection', async () => {
  const f = fixture({ fatal: true });
  let checks = 0;
  f.chromeApi.tabs.get = async () => { if (++checks > 1) throw new Error('Tab gone'); return { status: 'complete', url: `https://www.amazon.com/dp/${asin}` }; };
  await assert.rejects(images.runListingImageBatch({ base: 'https://be.test', token: 'token', client: { clientId: 'client' }, command: { id: 'cmd' }, leaseToken: 'lease', onProgress: async () => {}, ...f }), /CAPTCHA/);
  assert.deepEqual(f.results, ['PAUSED']);
  assert.equal(f.visited.length, 0);
});

function recoveryFixture() {
  const records = { 91: { tabId: 91, commandId: 'old-command', asin } };
  const session = { listingImageWorkerTabs: records };
  const removed = [], logs = [];
  return { session, removed, logs,
    chromeApi: { storage: { session: { get: async () => structuredClone(session), set: async value => Object.assign(session, value) } },
      tabs: { get: async () => ({ url: `https://www.amazon.com/dp/${asin}?th=1` }), remove: async id => removed.push(id) } },
    logger: { logInfo: async (_, context) => logs.push(context) },
  };
}

test('fresh worker recovers only recorded image tab and logs closure', async () => {
  const f = recoveryFixture();
  const freshWorker = await import('../amazonListingImage.js?restarted');
  await freshWorker.cleanupListingImageTabs(f);
  assert.deepEqual(f.removed, [91]);
  assert.deepEqual(f.session.listingImageWorkerTabs, {});
  assert.equal(f.logs[0].commandId, 'old-command');
  assert.equal(f.logs[0].outcome, 'CLOSED');
  await freshWorker.cleanupListingImageTabs(f);
  assert.deepEqual(f.removed, [91]);
});

test('cleanup preserves user navigation, including a pending navigation', async () => {
  for (const tab of [{url:'https://example.com/'}, {url:`https://www.amazon.com/dp/${asin}`,pendingUrl:'https://example.com/'}]) {
    const f = recoveryFixture();
    f.chromeApi.tabs.get = async () => tab;
    await images.cleanupListingImageTabs(f);
    assert.deepEqual(f.removed, []);
    assert.equal(f.logs[0].outcome, 'SKIPPED_NAVIGATED');
    assert.deepEqual(f.session.listingImageWorkerTabs, {});
  }
});

test('already closed tabs are forgotten and logged', async () => {
  const f = recoveryFixture();
  f.chromeApi.tabs.get = async () => { throw new Error('No tab with id: 91.'); };
  await images.cleanupListingImageTabs(f);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.session.listingImageWorkerTabs, {});
  assert.equal(f.logs[0].outcome, 'ALREADY_CLOSED');
});

test('failed close retains ownership for retry; logger failure cannot prevent cleanup', async () => {
  const f = recoveryFixture();
  f.chromeApi.tabs.remove = async () => { throw new Error('temporary failure'); };
  await images.cleanupListingImageTabs(f);
  assert.ok(f.session.listingImageWorkerTabs[91]);
  assert.equal(f.logs[0].outcome, 'CLOSE_FAILED');
  f.chromeApi.tabs.remove = async id => f.removed.push(id);
  f.logger.logInfo = async () => { throw new Error('storage full'); };
  await images.cleanupListingImageTabs(f);
  assert.deepEqual(f.removed, [91]);
  assert.deepEqual(f.session.listingImageWorkerTabs, {});
});

function parallelFixture(count, { blockFirst = false, hasAds = true, challenge = false } = {}) {
  const items = Array.from({ length: count }, (_, index) => ({
    id: String(index + 1), asin: 'B0' + String(index + 1).padStart(8, '0'), marketplaceCode: 'US',
  }));
  const adsUrl = 'https://advertising.amazon.com/cm/campaigns';
  const tabs = new Map(hasAds ? [[42, { id: 42, url: adsUrl, windowId: 7 }]] : []);
  const created = [], removed = [], started = [], saved = [], focuses = [];
  const session = {};
  const { promise: holdFirst, resolve: releaseFirst } = Promise.withResolvers();
  const chromeApi = {
    storage: { session: { get: async () => structuredClone(session), set: async value => Object.assign(session, value) } },
    tabs: {
      query: async () => [...tabs.values()].filter(tab => tab.url.startsWith('https://advertising.amazon.com/')),
      create: async options => {
        const tab = { ...options, id: created.length + 100, status: 'loading' };
        tabs.set(tab.id, tab);
        created.push(tab);
        return tab;
      },
      get: async id => tabs.get(id),
      update: async (id, options) => {
        if (options.active) focuses.push(id);
        return Object.assign(tabs.get(id), options);
      },
      remove: async id => { removed.push(id); tabs.delete(id); },
    },
    scripting: { executeScript: async ({ args, injectImmediately }) => {
      assert.equal(injectImmediately, true);
      return [{ result: challenge && args[0] === items[0].asin
        ? { errorCode: 'AMAZON_CHALLENGE', errorMessage: 'CAPTCHA' }
        : { asin: args[0], sourceUrl: url } }];
    } },
  };
  const fetchImpl = async (target) => {
    if (target === url) return new Response(new Uint8Array([255,216,255,224]), { headers: { 'content-type': 'image/jpeg' } });
    if (target.endsWith('/items/query')) return Response.json({ data: {
      status: 'RUNNING', itemProgress: true, items: items.filter(item => !saved.includes(item.id)),
    } });
    const id = target.match(/\/items\/(\d+)\/(start|result)$/)?.[1];
    if (target.endsWith('/start')) {
      started.push(id);
      return Response.json({ data: { status: 'IN_PROGRESS' } });
    }
    if (target.endsWith('/result')) {
      if (blockFirst && id === '1') {
        const unblock = setTimeout(releaseFirst, 500);
        try { await holdFirst; }
        finally { clearTimeout(unblock); }
      }
      if (id === '3') releaseFirst();
      saved.push(id);
      return Response.json({ data: { status: 'SUCCEEDED' } });
    }
    if (target.endsWith('/pause')) return Response.json({ data: { status: 'PAUSED' } });
    throw new Error('Unexpected request ' + target);
  };
  const run = () => images.runListingImageBatch({
    base: 'https://be.test', token: 'token', client: { clientId: 'client' }, command: { id: 'cmd' },
    leaseToken: 'lease', onProgress: async () => {}, delay: async () => assert.fail('Ready image should not wait for full load'),
    chromeApi, fetchImpl,
  });
  return { run, tabs, created, removed, started, saved, focuses, session, adsUrl };
}

test('ten ASINs use two tabs and the freed tab continues while the first upload is pending', { timeout: 2000 }, async () => {
  const f = parallelFixture(10, { blockFirst: true });
  assert.deepEqual(await f.run(), { importedCount: 10, failedCount: 0 });
  assert.equal(f.created.length, 2);
  assert.deepEqual(new Set(f.started), new Set(f.saved));
  assert.equal(f.started.length, 10);
  assert.equal(new Set(f.saved).size, 10);
  assert.ok(f.saved.indexOf('3') < f.saved.indexOf('1'));
  assert.deepEqual(f.removed.sort(), [100, 101]);
  assert.deepEqual(f.focuses, [42]);
  assert.equal(f.tabs.get(42).url, f.adsUrl);
});

test('one ASIN uses one worker tab and leaves a newly opened Ads tab available', async () => {
  const f = parallelFixture(1, { hasAds: false });
  await f.run();
  assert.equal(f.created.length, 2);
  assert.deepEqual(f.started, ['1']);
  assert.deepEqual(f.removed, [101]);
  assert.deepEqual(f.focuses, [100]);
  assert.equal(f.tabs.get(100).url, f.adsUrl);
});

test('a challenge stops the job and restores the existing Ads tab', async () => {
  const f = parallelFixture(3, { challenge: true });
  await assert.rejects(f.run(), /CAPTCHA/);
  assert.ok(!f.started.includes('3'));
  assert.ok(!f.saved.includes('1'));
  assert.deepEqual([...f.tabs.keys()], [42]);
  assert.deepEqual(f.focuses, [42]);
});
