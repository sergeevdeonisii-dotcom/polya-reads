const levels = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'C2 Pro', 'C3'];
const screenStates = new WeakMap();
const privateCovers = new WeakMap();
const booksNoun = new Intl.PluralRules('ru');

function node(tag, name, text) {
  const el = document.createElement(tag);
  if (name) el.className = name;
  if (text) el.textContent = text;
  return el;
}

function action(label, className, onClick) {
  const button = node('button', className, label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function countText(n) {
  const ending = {one: 'книга', few: 'книги', many: 'книг', other: 'книги'};
  return n + ' ' + ending[booksNoun.select(n)];
}

function pageText(progress) {
  return 'Страница ' + progress.page + (progress.total > 0 ? ' из ' + progress.total : '');
}

function bar(progress) {
  const el = node('progress', 'shelf-progress');
  el.max = Math.max(1, progress.total);
  el.value = Math.min(progress.page, el.max);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function bookTitle(book) {
  return book.edition ? book.title.split(' · ')[0] : book.title;
}

function searchKey(value) {
  return (value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('ru').replace(/ё/g, 'е');
}

// Imported files never leave IndexedDB. Render only visible covers and keep the
// short thumbnail cache scoped to the current reader's state object.
async function firstPageCover(state, book) {
  const pdfAssets = new URL('assets/pdfjs/', document.baseURI);
  const pdfjs = await import(new URL('pdf.mjs', pdfAssets).href);
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.mjs', pdfAssets).href;
  const url = await state.importUrl(book.id);
  let task;
  try {
    task = pdfjs.getDocument({url, cMapUrl: new URL('cmaps/', pdfAssets).href, cMapPacked: true,
      standardFontDataUrl: new URL('standard_fonts/', pdfAssets).href, wasmUrl: new URL('wasm/', pdfAssets).href,
      iccUrl: new URL('iccs/', pdfAssets).href, isEvalSupported: false, enableXfa: false,
      disableWorkerRendering: true, useWorkerFetch: false});
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const base = page.getViewport({scale: 1});
    const viewport = page.getViewport({scale: Math.min(256 / base.width, 405 / base.height)});
    const canvas = node('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    await page.render({canvasContext: canvas.getContext('2d'), viewport}).promise;
    return canvas.toDataURL('image/webp', .82);
  } finally {
    try { if (task) await task.destroy(); } finally { URL.revokeObjectURL(url); }
  }
}

export function openShelf(host, ctx) {
  const shelf = node('section', 'polya-shelf');
  const content = node('div', 'shelf-content');
  const state = ctx.state;
  const view = screenStates.get(state) || {scope: 'all', level: '', query: '', scroll: 0};
  screenStates.set(state, view);
  if (!privateCovers.has(state)) privateCovers.set(state, new Map());
  const cache = privateCovers.get(state);
  const thumbs = new WeakMap();
  const pending = new Map();
  let running = false, disposed = false;
  async function loadCovers() {
    if (running) return;
    running = true;
    try {
      for (const [slot, book] of pending) {
        pending.delete(slot);
        if (disposed || !slot.isConnected) continue;
        if (!cache.has(book.id)) {
          let result;
          try { result = await firstPageCover(state, book); } catch { result = null; }
          if (cache.size >= 64) cache.delete(cache.keys().next().value);
          cache.set(book.id, result);
        }
        if (cache.get(book.id) && slot.isConnected) putCover(slot, book, cache.get(book.id));
      }
    } finally { running = false; }
  }
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      if (thumbs.has(target)) pending.set(target, thumbs.get(target));
    }
    loadCovers();
  }, {root: shelf, rootMargin: '90px'});
  function putCover(slot, book, url) {
    const image = node('img');
    image.alt = '';
    image.decoding = 'async';
    image.loading = 'lazy';
    image.src = url;
    image.addEventListener('error', () => { if (image.parentNode === slot) slot.replaceChildren(fallback(book)); },
      {once: true});
    slot.replaceChildren(image);
  }
  function fallback(book) {
    const cover = node('span', 'shelf-file-cover');
    cover.append(node('span', '', book.title), node('small', '', 'PDF'));
    return cover;
  }
  function cover(book, hero = false) {
    const slot = node('span', 'shelf-cover');
    slot.setAttribute('aria-hidden', 'true');
    const url = book.cover || cache.get(book.id);
    if (url) {
      putCover(slot, book, url);
      if (hero) slot.firstChild.loading = 'eager';
    } else {
      slot.append(fallback(book));
      if (book.imported && !cache.has(book.id)) {
        thumbs.set(slot, book);
        if (observer) observer.observe(slot);
        else { pending.set(slot, book); queueMicrotask(loadCovers); }
      }
    }
    return slot;
  }
  function open(book) {
    view.scroll = shelf.scrollTop;
    ctx.openBook(book);
  }
  const header = node('header', 'shelf-heading');
  const title = node('h1', '', 'Полка');
  const dictionary = action('Словарь', 'shelf-link', () => ctx.dictionary('words'));
  const info = action('ⓘ', 'shelf-link shelf-info', () => ctx.about());
  info.setAttribute('aria-label', 'О приложении и источниках');
  header.append(title, dictionary, info);
  content.append(header);

  const positions = new Map(ctx.books.map(book => [book.id, state.getProgress(book.id)]));
  const touched = book => positions.get(book.id)?.updatedAt || (book.imported ? book.updatedAt : 0) || 0;
  const editions = [...ctx.books].sort((a, b) => touched(b) - touched(a));
  const lastRead = editions.find(book => positions.get(book.id)?.page > 0);
  let resumeCover;
  if (lastRead) {
    const book = lastRead;
    const p = positions.get(book.id);
    const resume = action('', 'shelf-resume', () => open(book));
    const detail = node('span', 'shelf-resume-detail');
    detail.append(node('span', 'shelf-resume-title', bookTitle(book)));
    if (book.edition) detail.append(node('span', 'shelf-resume-edition', book.edition));
    detail.append(node('span', 'shelf-resume-page', pageText(p)));
    if (p.total > 0) detail.append(bar(p));
    detail.append(node('span', 'shelf-resume-action', 'Продолжить чтение →'));
    resumeCover = cover(book, true);
    resume.append(resumeCover, detail);
    content.append(resume);
  }

  const controls = node('div', 'shelf-tools');
  const count = node('h2', 'shelf-number');
  count.setAttribute('aria-live', 'polite');
  const add = action('+ PDF', 'shelf-add', () => ctx.importPdf());
  add.setAttribute('aria-label', 'Добавить PDF');
  controls.append(count, add);
  const searchLabel = node('label', 'shelf-search');
  const icon = node('span', 'shelf-mag');
  icon.setAttribute('aria-hidden', 'true');
  const input = node('input');
  input.type = 'search';
  input.placeholder = 'Название, автор или тема';
  input.setAttribute('aria-label', 'Поиск книг по названию, автору или теме');
  input.value = view.query;
  searchLabel.append(icon, input);
  const tabs = node('div', 'shelf-filters');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Подборка книг');
  const selects = node('div', 'shelf-levels');
  selects.setAttribute('role', 'group');
  selects.setAttribute('aria-label', 'Уровень английского');
  const grid = node('div', 'shelf-grid');
  const empty = node('div', 'shelf-empty');
  content.append(controls, searchLabel, tabs, selects, grid, empty);
  shelf.append(content);
  host.replaceChildren(shelf);

  const scopes = [['all', 'Все'], ['android', 'Из приложения'], ['levels', 'По уровням'], ['mine', 'Мои PDF']];
  const buttonMap = new Map();
  for (const [value, label] of scopes) {
    const button = action(label, 'shelf-filter', () => { view.scope = value; view.scroll = 0; render(); });
    buttonMap.set(value, button);
    tabs.append(button);
  }
  const levelMap = new Map();
  for (const level of ['', ...levels]) {
    const button = action(level || 'Все уровни', 'shelf-level', () => { view.level = level; render(); });
    levelMap.set(level, button);
    selects.append(button);
  }
  const searchIndex = new Map(ctx.books.map(book => [book.id,
    searchKey([book.title, book.edition, book.author, book.subtitle, book.level].filter(Boolean).join(' '))]));
  input.addEventListener('input', () => { view.query = input.value; render(); });
  function tile(book) {
    const wrapper = node('article', 'shelf-tile');
    const button = action('', 'shelf-book', () => open(book));
    const p = positions.get(book.id);
    button.append(cover(book), node('span', 'shelf-book-title', bookTitle(book)));
    const edition = book.edition || book.level;
    if (edition) button.append(node('span', 'shelf-book-edition', edition));
    const summary = p?.page > 0 ? pageText(p) : book.subtitle || book.author || 'PDF';
    button.append(node('span', 'shelf-caption', summary));
    if (p?.total > 0) button.append(bar(p));
    wrapper.append(button);
    if (book.imported) {
      const remove = action('Убрать', 'shelf-remove', () => ctx.removeImport(book));
      remove.setAttribute('aria-label', 'Убрать с полки «' + book.title + '»');
      wrapper.append(remove);
    }
    return wrapper;
  }
  function render() {
    for (const [value, b] of buttonMap) b.setAttribute('aria-pressed', String(value === view.scope));
    selects.hidden = view.scope !== 'levels';
    for (const [value, b] of levelMap) b.setAttribute('aria-pressed', String(value === view.level));
    const tokens = searchKey(view.query).trim().split(/\s+/).filter(Boolean);
    const books = editions.filter(book => {
      if (view.scope === 'android' && !(book.bundled && book.kind === 'pdf')) return false;
      if (view.scope === 'mine' && !book.imported) return false;
      if (view.scope === 'levels' && (!book.level || (view.level && book.level !== view.level))) return false;
      return tokens.every(token => searchIndex.get(book.id).includes(token));
    });
    count.textContent = countText(books.length);
    observer?.disconnect();
    pending.clear();
    if (resumeCover && thumbs.has(resumeCover)) observer?.observe(resumeCover);
    grid.replaceChildren(...books.map(tile));
    empty.hidden = books.length > 0;
    empty.replaceChildren();
    if (!books.length) {
      const noneImported = view.scope === 'mine' && !view.query.trim();
      empty.append(node('p', '', noneImported ? 'Здесь появятся твои PDF.' : 'Книги по этому запросу не найдены.'));
      empty.append(action(noneImported ? 'Добавить PDF' : 'Показать все книги', 'shelf-add', () => {
        if (noneImported) ctx.importPdf();
        else { view.scope = 'all'; view.level = view.query = input.value = ''; render(); }
      }));
    }
  }
  render();
  queueMicrotask(() => { if (!disposed) shelf.scrollTop = view.scroll; });
  return {
    destroy() {
      view.scroll = shelf.scrollTop;
      disposed = true;
      observer?.disconnect();
      pending.clear();
    }
  };
}
