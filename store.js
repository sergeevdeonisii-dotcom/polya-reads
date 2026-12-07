// The namespace is supplied by the Telegram shell. No reader data leaves this origin.
const version = 1;
const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const lookup = value => clean(value).normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'").replace(/[‐‑]/g, '-');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveInt = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const createdOrder = (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id);
const encode = value => encodeURIComponent(String(value));
const collections = new Map();
globalThis.addEventListener?.('storage', event => {
  if (event.key === null) collections.clear();
  else for (const prefix of collections.keys()) {
    if (event.key.startsWith(prefix)) collections.delete(prefix);
  }
});

function sourceOf(entry) {
  const bookId = clean(entry.bookId ?? entry.sourceBookId ?? entry.bookUri);
  const context = clean(entry.context ?? entry.sentence);
  if (!bookId && !context) return null;
  const source = {bookId, bookTitle: clean(entry.bookTitle), page: positiveInt(entry.page), context};
  if (isObject(entry.position) && (!source.page || !entry.position.page || entry.position.page === source.page)) {
    const position = {};
    for (const field of ['page', 'anchor', 'chapter', 'offset']) {
      if (Number.isSafeInteger(entry.position[field]) && entry.position[field] >= 0) position[field] = entry.position[field];
    }
    if (Object.keys(position).length) source.position = position;
  }
  for (const field of ['chapter', 'offset', 'start', 'end']) {
    if (Number.isSafeInteger(entry[field]) && entry[field] >= 0) source[field] = entry[field];
  }
  return source;
}

function sourcesOf(...items) {
  const found = new Map();
  for (const item of items) {
    if (!isObject(item)) continue;
    const source = sourceOf(item);
    if (source) found.set(JSON.stringify([source.bookId, source.page, source.context, source.position?.anchor,
      source.position?.chapter ?? source.chapter, source.position?.offset ?? source.offset, source.start, source.end]), source);
  }
  return [...found.values()];
}

function importsDb(namespace) {
  let connection;
  function open() {
    if (!connection) {
      connection = new Promise((resolve, reject) => {
        const request = indexedDB.open('polya-pdf:' + encode(namespace), 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('books', {keyPath: 'id'});
          request.result.createObjectStore('files');
        };
        request.onerror = () => reject(new Error('Не удалось открыть хранилище PDF.'));
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); connection = null; };
          resolve(db);
        };
      }).catch(error => { connection = null; throw error; });
    }
    return connection;
  }
  return async (stores, mode, action, signal) => {
    signal?.throwIfAborted();
    const db = await open();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let output;
      const cancel = () => {
        try { tx.abort(); } catch { /* The transaction has already committed. */ }
      };
      signal?.addEventListener('abort',cancel,{once:true});
      tx.oncomplete = () => {
        signal?.removeEventListener('abort',cancel);
        resolve(output);
      };
      tx.onerror = tx.onabort = event => {
        signal?.removeEventListener('abort',cancel);
        if (signal?.aborted) { reject(signal.reason); return; }
        const cause = event.target.error || tx.error;
        reject(new Error(cause?.name === 'QuotaExceededError' ? 'Для этого PDF недостаточно места.'
          : 'Не удалось прочитать или сохранить PDF.', {cause}));
      };
      action(tx, value => { output = value; });
    });
  };
}

async function fileId(file, signal) {
  // Hash fixed-size blocks individually so importing a large scan never allocates its whole size in JS.
  const chunks = [];
  for (let at = 0; at < file.size; at += 1024 * 1024) {
    signal?.throwIfAborted();
    const bytes = await file.slice(at, at + 1024 * 1024).arrayBuffer();
    chunks.push(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }
  const manifest = new Uint8Array(chunks.length * 32);
  chunks.forEach((chunk, index) => manifest.set(chunk, index * 32));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', manifest));
  return 'pdf-' + [...digest].map(n => n.toString(16).padStart(2, '0')).join('');
}

function checkKey(v) {
  if ((typeof v !== 'string' && typeof v !== 'number') || !String(v).trim()) throw new Error('Пустой идентификатор.');
  return encode(v);
}

export function createStore(namespace) {
  const prefix = 'polya-mini:v1:' + checkKey(namespace) + ':';
  const pdf = importsDb(namespace);
  let storage;
  try {
    const candidate = globalThis.localStorage;
    candidate.getItem(prefix);
    storage = candidate;
  } catch { /* The browser may allow reading the public shelf but block personal storage. */ }
  const key = (kind, ...names) => prefix + kind + ':' + names.map(checkKey).join(':');

  function read(k, fallback = null) {
    if (!storage) return fallback;
    const value = storage.getItem(k);
    if (value === null) return fallback;
    try { return JSON.parse(value); }
    catch { throw new Error('Не удалось прочитать сохранённые данные «Полей».'); }
  }
  function write(k, value) {
    if (!storage) throw new Error('В этом окне недоступно сохранение на устройстве.');
    const data = JSON.stringify(value);
    if (data === undefined) throw new Error('Не удалось сохранить пустое значение.');
    try { storage.setItem(k, data); }
    catch { throw new Error('Не удалось сохранить данные на устройстве. Проверь доступное место.'); }
    return value;
  }
  function keys(kind) {
    if (!storage) return [];
    const start = kind ? prefix + kind + ':' : prefix;
    const result = [];
    for (let i = 0; i < storage.length; ++i) {
      const k = storage.key(i);
      if (k?.startsWith(start)) result.push(k);
    }
    return result;
  }
  function entries(kind) {
    const stream = prefix + kind + ':';
    if (!collections.has(stream)) {
      collections.set(stream, keys(kind).map(k => read(k)).filter(isObject).sort(createdOrder));
    }
    return collections.get(stream);
  }
  function forget(kind) { collections.delete(prefix + kind + ':'); }
  function deleteEntry(kind, id) {
    storage.removeItem(key(kind, id));
    forget(kind);
  }

  function saveEntry(kind, input) {
    if (!isObject(input)) throw new Error('Укажите слово или выражение.');
    const isWord = kind === 'word';
    const term = clean(isWord ? input.word ?? input.english : input.english ?? input.word);
    const note = clean(isWord ? input.translation ?? input.russian : input.russian ?? input.translation);
    if (!term || (!isWord && !note)) throw new Error(isWord ? 'Укажите слово.' : 'Укажите выражение и перевод.');
    const records = entries(kind);
    const requested = input.id == null ? '' : String(input.id);
    const byId = requested && records.find(item => item.id === requested);
    const same = records.find(item => isWord ? lookup(item.word) === lookup(term)
      : lookup(item.english) === lookup(term) && lookup(item.russian) === lookup(note));
    if (same && byId && same.id !== byId.id) throw new Error('Такая запись уже есть в словаре.');
    const existing = byId || same;
    let id = existing?.id || requested || (isWord ? 'w:' + lookup(term) : 'p:' + JSON.stringify([lookup(term), lookup(note)]));
    if (!existing && !requested && records.some(record => record.id === id)) id = crypto.randomUUID();
    const incoming = sourceOf(input);
    const priorSources = existing?.sources?.length ? existing.sources : [existing];
    const sources = sourcesOf(...priorSources, ...(Array.isArray(input.sources) ? input.sources : []), incoming);
    const source = incoming || sourceOf(existing || {}) || sources.at(-1) || {bookId:'', bookTitle:'', page:0, context:''};
    const now = Date.now();
    const value = {...existing, ...input, ...source, sources, id,
      createdAt: existing?.createdAt || positiveInt(input.createdAt) || now, updatedAt: now};
    // A fixed PDF page has no text anchor. Do not inherit the previous book's coordinates.
    for (const field of ['position','chapter','offset','start','end']) {
      if (!(field in source)) delete value[field];
    }
    if (isWord) {
      const lastDeck = records.reduce((n, item) => Math.max(n, positiveInt(item.deckNumber)), 1);
      value.word = term;
      value.translation = note || (!requested ? existing?.translation : '') || '';
      value.deckNumber = positiveInt(input.deckNumber) || existing?.deckNumber ||
        (records.filter(item => item.deckNumber === lastDeck).length >= 50 ? lastDeck + 1 : lastDeck);
    } else {
      value.english = term;
      value.russian = note;
    }
    write(key(kind, id), value);
    // Keep rapid page turns off localStorage. Only the changed row needs reloading after a save.
    collections.set(prefix + kind + ':', [value, ...records.filter(item => item.id !== id)].sort(createdOrder));
    return value;
  }

  const state = {
    getProgress: bookId => read(key('progress', bookId)),
    setProgress(bookId, patch) {
      if (!isObject(patch)) throw new Error('Некорректная позиция чтения.');
      const k = key('progress', bookId);
      const next = {...read(k), ...patch, updatedAt: Date.now()};
      next.page = positiveInt(next.page) || 1;
      next.total = positiveInt(next.total);
      return write(k, next);
    },
    getWords: () => entries('word').slice(),
    saveWord: entry => saveEntry('word', entry),
    deleteWord: id => deleteEntry('word', id),
    getPhrases: () => entries('phrase').slice(),
    savePhrase: entry => saveEntry('phrase', entry),
    deletePhrase: id => deleteEntry('phrase', id),
    getMarks: (bookId, page) => read(key('marks', bookId, page), []),
    setMarks(bookId, page, marks) {
      if (!Array.isArray(marks)) throw new Error('Некорректные выделения.');
      const k = key('marks', bookId, page);
      if (!marks.length) { storage.removeItem(k); return []; }
      return write(k, marks);
    },
    getPref: (name, fallback = null) => read(key('pref', name), fallback),
    setPref: (name, value) => write(key('pref', name), value),
    listImports: () => pdf(['books'], 'readonly', (tx, done) => {
      const request = tx.objectStore('books').getAll();
      request.onsuccess = () => done(request.result.sort((a,b) => b.updatedAt - a.updatedAt));
    }),
    async identifyImport(file, signal) {
      signal?.throwIfAborted();
      if (!(file instanceof Blob) || !/%PDF-\d\.\d/.test(await file.slice(0, 1024).text())) {
        throw new Error('Выберите файл PDF.');
      }
      const id = await fileId(file, signal);
      const book = await pdf(['books'], 'readonly', (tx, done) => {
        const request = tx.objectStore('books').get(id);
        request.onsuccess = () => done(request.result);
      }, signal);
      return {id, book};
    },
    async importPdf(file, identified, conversion, signal) {
      signal?.throwIfAborted();
      const {id, book} = identified || await state.identifyImport(file, signal);
      const filename = clean(file.name) || book?.filename || 'Моя книга.pdf';
      const meta = {id, title: filename.replace(/\.pdf$/i, '') || filename, filename, size: file.size,
        kind: 'pdf', imported: true, cover: null, updatedAt: Date.now()};
      // The WebKit IndexedDB backend can stall the entire transaction when handed a native File/Blob.
      // A transferable byte buffer works in both WebKit and Chromium and preserves atomic insertion.
      let data;
      try { if (!book) data = await file.arrayBuffer(); }
      catch { throw new Error('Не удалось прочитать PDF. Проверь доступное место и попробуй снова.'); }
      const result = await pdf(['books','files'], 'readwrite', (tx, done) => {
        const books = tx.objectStore('books');
        const prior = books.get(id);
        prior.onsuccess = () => {
          if (prior.result?.hasText || (prior.result && !conversion)) return done(prior.result);
          // A concurrent deletion must not recreate only the converted half.
          if (!prior.result && !data) { done(null); return; }
          const files = tx.objectStore('files');
          const entry = {...(prior.result || meta)};
          if (!prior.result) files.add(data, id);
          if (conversion?.pageCount) entry.filePages = conversion.pageCount;
          if (conversion?.stories?.length) {
            files.put({stories:conversion.stories}, 'text:' + id);
            entry.hasText = true;
          }
          books.put(entry);
          done(entry);
        };
      }, signal);
      if (!result) throw new Error('Этот PDF уже убрали с полки. Выберите файл ещё раз.');
      return result;
    },
    async removeImport(id) {
      await pdf(['books','files'], 'readwrite', tx => {
        tx.objectStore('books').delete(id);
        tx.objectStore('files').delete(id);
        tx.objectStore('files').delete('text:' + id);
      });
    },
    importText: id => pdf(['files'], 'readonly', (tx, done) => {
      const req = tx.objectStore('files').get('text:' + id);
      req.onsuccess = () => done(req.result);
    }),
    async importFile(id) {
      const blob = await pdf(['files'], 'readonly', (tx, done) => {
        const req = tx.objectStore('files').get(id);
        req.onsuccess = () => done(req.result);
      });
      if (!blob) throw new Error('Файл отсутствует на этом устройстве. Добавьте PDF ещё раз.');
      return blob instanceof Blob ? blob : new Blob([blob], {type:'application/pdf'});
    },
    async importUrl(id) {
      return URL.createObjectURL(await state.importFile(id));
    },
    exportBackup() {
      if (!storage) throw new Error('Не удалось получить доступ к сохранённым записям.');
      const records = keys().sort().map(k => [k.slice(prefix.length), read(k)]);
      return JSON.stringify({format:'polya-reader', version, exportedAt:new Date().toISOString(), records});
    },
    restoreBackup(input) {
      let backup;
      try { backup = typeof input === 'string' ? JSON.parse(input) : input; }
      catch { throw new Error('Файл резервной копии повреждён.'); }
      if (!backup || backup.format !== 'polya-reader' || backup.version !== version || !Array.isArray(backup.records)) {
        throw new Error('Выберите резервную копию мини-приложения «Поля».');
      }
      // Prepare every write first, then roll back if the storage quota runs out during restoration.
      const changes = new Map();
      for (const record of backup.records) {
        if (!Array.isArray(record) || record.length !== 2 || typeof record[0] !== 'string') {
          throw new Error('В копии есть некорректная запись.');
        }
        const [tail, value] = record;
        const [kind, ...parts] = tail.split(':');
        const names = parts.map(decodeURIComponent);
        if (!['word','phrase','pref','progress','marks'].includes(kind) || parts.length !== (kind === 'marks' ? 2 : 1)
            || names.some(name => !name.trim()) || key(kind, ...names) !== prefix + tail) throw new Error('Некорректный ключ резервной копии.');
        if (kind === 'marks' ? !Array.isArray(value) : kind !== 'pref' && !isObject(value)) throw new Error('Некорректная запись резервной копии.');
        if ((kind === 'word' || kind === 'phrase') && (String(value.id) !== names[0] ||
            !(kind === 'word' ? clean(value.word) : clean(value.english) && clean(value.russian)))) throw new Error('В копии отсутствует словарная запись.');
        const k = prefix + tail, local = read(k);
        if (local?.updatedAt && value?.updatedAt && local.updatedAt > value.updatedAt) continue;
        changes.set(k, JSON.stringify(value));
      }
      const previous = [];
      try {
        for (const [k,v] of changes) {
          const old = storage.getItem(k);
          storage.setItem(k,v);
          previous.push([k,old]);
        }
      } catch {
        for (const [k,old] of previous.reverse()) {
          if (old === null) storage.removeItem(k); else storage.setItem(k, old);
        }
        throw new Error('Недостаточно места для восстановления резервной копии.');
      }
      forget('word');
      forget('phrase');
      return changes.size;
    }
  };
  return state;
}
