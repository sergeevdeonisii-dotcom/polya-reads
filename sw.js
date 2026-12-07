'use strict';

const release = '5ae49440738cedf3f4b8';
const scope = self.registration.scope;
const cacheName = 'polya-public-v1:' + scope;
const manifestKey = new URL('offline-manifest.json?build=' + release, scope).href;
const downloads = new Map();
const pendingReads = new Map();
let manifestPromise, bulk;
let retiredTexts = new Set();

function staticUrl(raw) {
  const url = new URL(raw, scope);
  if (url.origin !== self.location.origin || !url.href.startsWith(scope)) return null;
  url.search = '';
  url.hash = '';
  return url.href === scope ? new URL('index.html', scope).href : url.href;
}

function parseManifest(raw) {
  if (raw.version !== release || !Array.isArray(raw.files)) throw new Error('Вышла новая версия. Открой библиотеку заново.');
  const files = new Map();
  for (const name of raw.files) {
    if (typeof name !== 'string' || name.includes('?') || name.includes('#')) continue;
    const url = staticUrl(name);
    if (!url || files.has(url)) continue;
    // Sharing a content-addressed cache across releases preserves downloaded
    // books when only the application code has changed.
    const hash = raw.hashes?.[name];
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('В списке файлов отсутствует контрольная сумма.');
    const key = new URL(url);
    key.searchParams.set('_polya_asset', hash);
    files.set(url, key.href);
  }
  if (!files.has(staticUrl('index.html')) || !files.has(staticUrl('catalog.json'))) throw new Error('Повреждён список файлов библиотеки.');
  retiredTexts = new Set((Array.isArray(raw.retiredTexts) ? raw.retiredTexts : [])
    .filter(name => typeof name === 'string' && /^books\/[a-z0-9_-]{1,39}\.json$/.test(name)));
  return files;
}

function manifest() {
  if (!manifestPromise) {
    manifestPromise = (async () => {
      const cache = await caches.open(cacheName);
      const stored = await cache.match(manifestKey);
      if (stored) return parseManifest(await stored.json());
      const response = await fetch(manifestKey, { credentials: 'omit', cache: 'no-store', redirect: 'error' });
      if (!response.ok) throw new Error('Не удалось получить список файлов библиотеки.');
      const files = parseManifest(await response.clone().json());
      await cache.put(manifestKey, response);
      return files;
    })().catch(error => { manifestPromise = null; throw error; });
  }
  return manifestPromise;
}

// Only build-manifest URLs reach this function. Do not copy query strings,
// cookies, Telegram launch data, bearer headers or partial HTTP responses.
function hexDigest(key) {
  return new URL(key).searchParams.get('_polya_asset');
}

function fetchEdition(key) {
  const bytes = hexDigest(key).match(/../g).map(pair => parseInt(pair, 16));
  const integrity = 'sha256-' + btoa(String.fromCharCode(...bytes));
  return fetch(key, { credentials: 'omit', redirect: 'error', cache: 'reload', integrity });
}

async function validateCached(response, key) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await response.arrayBuffer()));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') === hexDigest(key);
}

async function obtain(cache, key, required = false, verifyPrevious = false) {
  let hit = await cache.match(key);
  // Earlier workers could store stale CDN content under a new release's hash.
  if (hit && verifyPrevious && !await validateCached(hit.clone(), key)) {
    await cache.delete(key);
    hit = null;
  }
  if (hit) return hit;
  if (!downloads.has(key)) {
    const pending = (async () => {
      const response = await fetchEdition(key);
      let saved = false;
      if (response.status === 200 && response.type !== 'opaque' && !response.headers.has('Content-Range') &&
          !/(?:private|no-store)/i.test(response.headers.get('Cache-Control') || '') &&
          response.headers.get('Vary') !== '*') {
        try {
          await cache.put(key, response.clone());
          saved = true;
        } catch { /* Online reading still works if browser storage is full. */ }
      }
      return { response, saved };
    })();
    downloads.set(key, pending);
    pending.then(() => downloads.delete(key), () => downloads.delete(key));
  }
  const { response, saved } = await downloads.get(key);
  if (!saved && required) throw new Error('Не удалось сохранить файл. Проверь подключение и свободную память, затем попробуй ещё раз.');
  return response.clone();
}

async function concurrently(items, count, callback) {
  let next = 0, failed = false;
  async function one() {
    while (!failed && next < items.length) {
      const item = items[next++];
      try { await callback(item); }
      catch (error) { failed = true; throw error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(count, items.length) }, one));
}

function shell(url) {
  const name = url.slice(scope.length);
  return /^([^/]+\.(?:js|css|html|webmanifest)|catalog\.json|icon\.png)$/.test(name) ||
    name === 'assets/reader/page-turn.js' || name.startsWith('art/');
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const files = await manifest(), cache = await caches.open(cacheName);
    await concurrently([...files.keys()].filter(shell), 4, url => obtain(cache, files.get(url), true, true));
    // Telegram can keep the same WebView alive across many opens.
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const files = await manifest(), cache = await caches.open(cacheName);
    const keep = new Set([manifestKey, ...files.values()]);
    await Promise.all((await cache.keys()).filter(r => !keep.has(r.url)).map(r => cache.delete(r)));
    await self.clients.claim();
  })());
});

async function rangeResponse(response, range, validator) {
  if (response.status !== 200 || !range) return response;
  if (validator) {
    const tag = response.headers.get('ETag');
    const modified = response.headers.get('Last-Modified');
    const same = validator.startsWith('"') ? validator === tag :
      modified && Number.isFinite(Date.parse(validator)) && Date.parse(modified) <= Date.parse(validator);
    if (!same) return response;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || (!match[1] && !match[2])) return response;
  const data = await response.blob(), size = data.size;
  const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const last = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (first < 0 || first >= size || first > last) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes' } });
  }
  const headers = new Headers(response.headers);
  // blob() provides decoded bytes, even if the full response was gzipped.
  headers.delete('Content-Encoding');
  headers.set('Content-Range', 'bytes ' + first + '-' + last + '/' + size);
  headers.set('Content-Length', String(last - first + 1));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(data.slice(first, last + 1), { status: 206, headers });
}

function handlesRetiredBooks(client) {
  const channel = new MessageChannel();
  return new Promise(resolve => {
    const finish = supported => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(supported);
    };
    const timer = setTimeout(() => finish(false), 1200);
    channel.port1.onmessage = ({data}) => finish(data?.version >= 2);
    try { client.postMessage({type: 'polya-client-version'}, [channel.port2]); }
    catch { finish(false); }
  });
}

async function recoverLegacyReader(clientId, url, attempt) {
  try {
    const files = await manifest();
    if (files.has(url) || !retiredTexts.has(url.slice(scope.length))) return;
    const client = await self.clients.get(clientId);
    if (!client || client.type !== 'window') return;
    const page = new URL(client.url);
    if (![scope, new URL('index.html', scope).href, new URL('polka.html', scope).href]
        .includes(page.origin + page.pathname)) return;
    if (await handlesRetiredBooks(client) || pendingReads.get(clientId) !== attempt) return;
    // Keep Telegram's launch fragment and its profile on this origin. Other
    // windows, and readers that switched to a live book meanwhile, stay put.
    page.pathname = new URL('polka.html', scope).pathname;
    page.searchParams.delete('book');
    await client.navigate(page.href);
  } finally {
    if (pendingReads.get(clientId) === attempt) pendingReads.delete(clientId);
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const url = staticUrl(request.url);
  if (!url) return;
  const path = url.slice(scope.length);
  if (event.clientId && request.destination === '' && request.mode !== 'navigate') {
    if (/^books\/[a-z0-9_-]{1,39}\.json$/.test(path)) {
      const attempt = {};
      pendingReads.set(event.clientId, attempt);
      event.waitUntil(recoverLegacyReader(event.clientId, url, attempt).catch(() => {}));
    } else if (path.startsWith('pdf/')) {
      pendingReads.delete(event.clientId);
    }
  }
  event.respondWith((async () => {
    let files;
    try { files = await manifest(); }
    catch { return fetch(request); }
    const key = files.get(url);
    if (!key) {
      if (retiredTexts.has(path) || /^pdf\/[^/]+\.pdf$/.test(path)) {
        return new Response(null, {status: 410});
      }
      return fetch(request);
    }
    let response;
    try { response = await obtain(await caches.open(cacheName), key); }
    catch {
      // Storage can become unavailable between installation and a later
      // visit (for example after an OS eviction). Keep online reading working.
      response = await fetchEdition(key);
    }
    return rangeResponse(response, request.headers.get('Range'), request.headers.get('If-Range'));
  })());
});

function broadcast(job, data) {
  for (const port of job.ports) {
    try { port.postMessage(data); }
    catch { job.ports.delete(port); }
  }
}

async function downloadLibrary(job) {
  const progress = () => broadcast(job, { count: job.count, total: job.total });
  const heartbeat = setInterval(progress, 5000);
  try {
    const files = await manifest(), cache = await caches.open(cacheName);
    job.total = files.size;
    progress();
    await concurrently([...files.values()], 3, async key => {
      await obtain(cache, key, true);
      job.count++;
      if (job.count % 4 === 0 || job.count === job.total) progress();
    });
    broadcast(job, { done: true });
  } catch (error) {
    broadcast(job, { error: error.message || 'Не удалось сохранить библиотеку. Проверь подключение и повтори загрузку.' });
  } finally {
    clearInterval(heartbeat);
    for (const port of job.ports) port.close();
    if (job === bulk) bulk = null;
  }
}

self.addEventListener('message', event => {
  if (!event.source?.url || !staticUrl(event.source.url)) return;
  const message = event.data;
  if (message?.type === 'release' && event.ports[0]) {
    event.ports[0].postMessage({release, shell:'35d632136e773e42'});
  } else if (message?.type === 'download-library' && event.ports[0]) {
    if (!bulk) {
      bulk = { ports: new Set(), count: 0, total: 0 };
      bulk.done = downloadLibrary(bulk);
    }
    const port = event.ports[0];
    bulk.ports.add(port);
    port.postMessage({ count: bulk.count, total: bulk.total });
    event.waitUntil(bulk.done);
  } else if (message?.type === 'remember-opened' && Array.isArray(message.urls)) {
    event.waitUntil((async () => {
      const files = await manifest(), cache = await caches.open(cacheName);
      const urls = [...new Set(message.urls.slice(-200).filter(u => typeof u === 'string').map(staticUrl))].filter(u => files.has(u));
      await concurrently(urls, 3, url => obtain(cache, files.get(url)).catch(() => null));
    })());
  }
});
