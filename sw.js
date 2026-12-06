'use strict';

const release = '19505e3258600ce13bee';
const scope = self.registration.scope;
const cacheName = 'polya-public-v1:' + scope;
const manifestKey = new URL('offline-manifest.json?build=' + release, scope).href;
const downloads = new Map();
let manifestPromise, bulk;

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
    const key = new URL(url);
    key.searchParams.set('_polya_asset', raw.hashes?.[name] || release);
    files.set(url, key.href);
  }
  if (!files.has(staticUrl('index.html')) || !files.has(staticUrl('catalog.json'))) throw new Error('Повреждён список файлов библиотеки.');
  return files;
}

function manifest() {
  if (!manifestPromise) {
    manifestPromise = (async () => {
      const cache = await caches.open(cacheName);
      const stored = await cache.match(manifestKey);
      if (stored) return parseManifest(await stored.json());
      const response = await fetch(new URL('offline-manifest.json', scope), { credentials: 'omit', cache: 'reload', redirect: 'error' });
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
async function obtain(cache, url, key, required = false) {
  const hit = await cache.match(key);
  if (hit) return hit;
  if (!downloads.has(key)) {
    const pending = (async () => {
      const response = await fetch(url, { credentials: 'omit', redirect: 'error', cache: 'reload' });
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
    await concurrently([...files.keys()].filter(shell), 4, url => obtain(cache, url, files.get(url), true));
    // Existing readers can finish their session using the previous release.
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

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const url = staticUrl(request.url);
  if (!url) return;
  event.respondWith((async () => {
    let files;
    try { files = await manifest(); }
    catch { return fetch(request); }
    const key = files.get(url);
    if (!key) return fetch(request);
    let response;
    try { response = await obtain(await caches.open(cacheName), url, key); }
    catch {
      // Storage can become unavailable between installation and a later
      // visit (for example after an OS eviction). Keep online reading working.
      const headers = new Headers();
      for (const name of ['Range', 'If-Range']) {
        if (request.headers.has(name)) headers.set(name, request.headers.get(name));
      }
      return fetch(url, { headers, credentials: 'omit', redirect: 'error' });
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
    await concurrently([...files], 3, async ([url, key]) => {
      await obtain(cache, url, key, true);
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
  if (message?.type === 'download-library' && event.ports[0]) {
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
      await concurrently(urls, 3, url => obtain(cache, url, files.get(url)).catch(() => null));
    })());
  }
});
