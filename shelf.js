import { selections, shelfIcon } from './shelf-selections.js?app=02d6d3f7766ae2a8';
import { pageCountText, printEditionLink, wordCountText } from './print-edition.js?app=02d6d3f7766ae2a8';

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
async function firstPageCover(state, book, onPageCount) {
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
    onPageCount(pdf.numPages);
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

export function openShelf(host, ctx, initialCollection) {
  const shelf = node('section', 'polya-shelf');
  const content = node('div', 'shelf-content');
  const state = ctx.state;
  const scroller = node('div', 'shelf-scroll');
  const view = screenStates.get(state) || {tab: initialCollection ? 'collection' : 'home', scope: 'all', query: '', collection: initialCollection || '', mine: 'all',
    sort: 'shelf', scroll: 0, rails: {}, from: null};
  if (initialCollection==='minepdf' && !screenStates.has(state)) Object.assign(view,{tab:'mine',mine:'pdf',collection:''});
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
          try {
            result = await firstPageCover(state, book, count => {
              book.filePages = count;
              for (const label of shelf.querySelectorAll('.shelf-page-count[data-import-id]')) {
                if (label.dataset.importId === book.id) label.textContent = pageCountText(count);
              }
            });
          } catch { result = null; }
          if (cache.size >= 64) cache.delete(cache.keys().next().value);
          cache.set(book.id, {image: result, pages: book.filePages});
        }
        const image = cache.get(book.id)?.image;
        if (image && slot.isConnected) putCover(slot, book, image);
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
  }, {root: scroller, rootMargin: '90px'});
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
    const url = book.cover || cache.get(book.id)?.image;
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
  const positions = new Map(ctx.books.map(b => [b.id, state.getProgress(b.id)]));
  function pageCountLabel(book) {
    const count = book.imported ? book.filePages || cache.get(book.id)?.pages || positions.get(book.id)?.total : book.bodyPages;
    const label = node('span', 'shelf-page-count', pageCountText(count));
    label.title = book.imported ? 'Страницы исходного PDF' : 'Страницы основного текста в формате A5';
    if (book.imported) label.dataset.importId = book.id;
    return label;
  }
  const touched = b => positions.get(b.id)?.updatedAt || (b.imported && b.updatedAt) || 0;
  const editions = [...ctx.books].sort((a,b) => touched(b) - touched(a));
  const editorial = selections(ctx.books);
  const recent = editions.find(b => positions.get(b.id)?.page > 0);
  const saved = state.getPref('favoriteBooks', []);
  const favorites = new Set(Array.isArray(saved) ? saved : []);
  const index = new Map(ctx.books.map(b => [b.id, searchKey([b.title, b.edition, b.author, b.level, b.subtitle].filter(Boolean).join(' '))]));
  const header = node('header','shelf-heading');
  const brand = node('div','shelf-brand');
  const mark = node('img','shelf-brand-mark');
  mark.src = new URL('icon.png',document.baseURI).href;
  mark.alt = ''; mark.width = mark.height = 36;
  brand.append(mark,node('h1','','Поля'));
  const actions = node('div','shelf-head-actions');
  function iconAction(name,label,cls,fn) {
    const b = action('',cls,fn);
    b.append(shelfIcon(name)); b.setAttribute('aria-label',label); b.title = label;
    return b;
  }
  actions.append(iconAction('add','Добавить PDF','shelf-icon',()=>ctx.importPdf()),
    iconAction('settings','Настройки, источники и резервная копия','shelf-icon',()=>ctx.about()));
  header.append(brand,actions);
  const search = node('div','shelf-search');
  search.setAttribute('role','search');
  const input = node('input');
  input.type = 'search'; input.enterKeyHint = 'search'; input.autocomplete = 'off';
  input.placeholder = 'Найти книгу или автора';
  input.setAttribute('aria-label','Поиск книг по названию, автору или теме');
  const reset = iconAction('close','Очистить поиск','shelf-clear',()=>{
    input.value = ''; view.query = ''; renderBody(); input.focus();
  });
  search.append(shelfIcon('search'),input,reset);
  const filters = node('div','shelf-filters');
  filters.setAttribute('role','group'); filters.setAttribute('aria-label','Фильтры каталога');
  const body = node('div','shelf-body');
  const nav = node('nav','shelf-nav');
  nav.setAttribute('aria-label','Главная навигация');
  const innerNav = node('div','shelf-nav-inner'); nav.append(innerNav);
  content.append(header,search,filters,body); scroller.append(content); shelf.append(scroller,nav);
  host.replaceChildren(shelf);
  const tabs = new Map();
  for (const [tab,label,icon] of [['home','Главная','home'],['search','Поиск','search'],
    ['mine','Мои книги','books'],['words','Словарь','dictionary']]) {
    const b = action('','shelf-tab',()=>{
      if (tab==='words') { remember(); ctx.dictionary('words'); return; }
      navigate(tab);
      if (tab==='search') input.focus();
    });
    b.append(shelfIcon(icon),node('span','',label)); innerNav.append(b); tabs.set(tab,b);
  }
  function remember() {
    view.scroll = scroller.scrollTop;
    for (const row of body.querySelectorAll('.shelf-rail')) view.rails[row.dataset.collection] = row.scrollLeft;
  }
  function open(book) { remember(); ctx.openBook(book); }
  function navigate(tab,patch={},track=false) {
    remember();
    const previous = {tab:view.tab,scope:view.scope,query:view.query,collection:view.collection,mine:view.mine,scroll:view.scroll};
    if (track && tab!==view.tab) view.from = previous;
    else if (!track) view.from = null;
    Object.assign(view,{tab,scope:'all',query:'',collection:'',mine:'all',scroll:0},patch);
    if (document.activeElement===input && tab!=='search') input.blur();
    render(); scroller.scrollTop = 0;
  }
  function canGoBack() { return view.tab!=='home'; }
  function back() {
    if (!canGoBack()) return false;
    const dest = view.from || {tab:'home',scope:'all',query:'',collection:'',mine:'all',scroll:0};
    view.from = null;
    Object.assign(view,dest);
    input.blur(); render(); scroller.scrollTop = dest.scroll;
    return true;
  }
  function noteFavorite(button,book) {
    const isSaved = favorites.has(book.id);
    button.setAttribute('aria-pressed',String(isSaved));
    button.setAttribute('aria-label',(isSaved?'Убрать из избранного: ':'В избранное: ')+book.title);
    button.title = isSaved?'Убрать из избранного':'В избранное';
  }
  function toggleFavorite(book) {
    const old = favorites.has(book.id);
    if(old) favorites.delete(book.id); else favorites.add(book.id);
    try { state.setPref('favoriteBooks',[...favorites]); }
    catch {
      if(old) favorites.add(book.id); else favorites.delete(book.id);
      ctx.toast('Не удалось сохранить избранное на устройстве.');
      return;
    }
    if (view.tab==='mine' && (view.mine==='favorites' || view.mine==='all')) { renderBody(); return; }
    for (const tile of body.querySelectorAll('.shelf-tile')) {
      if(tile.dataset.bookId===book.id) noteFavorite(tile.querySelector('.shelf-save'),book);
    }
  }
  function card(book,rail=false) {
    const tile = node('article','shelf-tile');
    tile.dataset.bookId = book.id;
    const button = action('','shelf-book',()=>open(book));
    const pos = positions.get(book.id);
    const meta = [book.edition || (book.level ? 'Уровень '+book.level : 'PDF'), wordCountText(book)].filter(Boolean).join(' · ');
    const art = cover(book);
    button.append(art,node('span','shelf-book-title',bookTitle(book)),pageCountLabel(book),node('small','shelf-book-meta',meta));
    if(!rail && pos?.page>0) button.append(node('span','shelf-caption',pageText(pos)),bar(pos));
    const save = iconAction('bookmark','В избранное','shelf-save',()=>toggleFavorite(book));
    noteFavorite(save,book);
    const saveLayer=node('span','shelf-save-layer');
    saveLayer.append(save);
    tile.append(button,saveLayer);
    const printLink = printEditionLink(book, true);
    if (printLink) {
      printLink.className='shelf-print-link';
      tile.append(printLink);
    }
    if (book.imported && !rail) {
      const rm = action('Убрать PDF','shelf-remove',()=>ctx.removeImport(book));
      rm.setAttribute('aria-label','Убрать с полки «'+book.title+'»'); tile.append(rm);
    }
    return tile;
  }
  function chip(label,active,fn,icon) {
    const b = action('','shelf-chip',fn); b.setAttribute('aria-pressed',String(active));
    if (icon) b.append(shelfIcon(icon));
    b.append(node('span','',label)); return b;
  }
  function renderFilters() {
    const scroll = filters.scrollLeft;
    const fragment = document.createDocumentFragment();
    if (view.tab==='mine') {
      for (const [key,label] of [['all','Все мои'],['favorites','Избранное'],['reading','Читаю'],['pdf','Мои PDF']]) {
        fragment.append(chip(label,view.mine===key,()=>{view.mine=key;renderFilters();renderBody();},key==='favorites'?'bookmark':null));
      }
    } else {
      const availableLevels = levels.filter(level => editions.some(book => book.level === level));
      for (const [key,label] of [['all','Каталог'],...availableLevels.map(l=>[l,l]),['pdf','PDF'],['minepdf','Мои PDF']]) {
        const active = view.tab==='search' && view.scope===key;
        fragment.append(chip(label,active,()=>{
          if(key==='minepdf'){navigate('mine',{mine:'pdf'},true);return;}
          if(view.tab==='search'){view.scope=key; renderFilters(); renderBody(); scroller.scrollTop=0;}
          else navigate('search',{scope:key},true);
          input.blur();
        },key==='all'?'grid':null));
      }
    }
    filters.replaceChildren(fragment); filters.scrollLeft=scroll;
  }
  function feature() {
    const book = ctx.books.find(b=>b.id==='our-sounding');
    if(!book) return;
    const hero=node('article','shelf-feature');hero.dataset.bookId=book.id;
    const img=node('img','shelf-feature-art');
    img.src=new URL('art/sea-voyage.webp',document.baseURI).href;
    img.alt='';img.fetchPriority='high';img.width=1280;img.height=556;
    const copy=node('div','shelf-feature-copy');
    const read=action('','shelf-read',()=>open(book));
    read.setAttribute('aria-label','Читать The Sounding Line');
    read.append(node('span','','Читать'),shelfIcon('arrow'));
    copy.append(node('span','shelf-feature-meta','Приключения · B1'),node('h2','',book.title),pageCountLabel(book),
      node('p','shelf-feature-blurb','Шесть писем и карта, которой нельзя верить.'),read);
    hero.append(img,copy);body.append(hero);
  }
  function resume() {
    if(!recent) return;
    const p = positions.get(recent.id);
    const b=action('','shelf-resume',()=>open(recent));
    const detail=node('span','shelf-resume-detail');
    detail.append(node('small','','Продолжить чтение'),node('strong','',bookTitle(recent)),pageCountLabel(recent),
      node('span','shelf-resume-page',pageText(p)));
    if(p.total>0) detail.append(bar(p));
    b.append(cover(recent,true),detail,shelfIcon('chevron'));body.append(b);
  }
  function rail(selection) {
    const section=node('section','shelf-section');
    const heading=node('div','shelf-section-head');
    const id='shelf-heading-'+selection.key;
    const title=node('h2','',selection.title);title.id=id;
    const all=action('','shelf-all',()=>navigate('collection',{collection:selection.key},true));
    all.append(node('span','','Все ' + selection.books.length),shelfIcon('chevron'));
    all.setAttribute('aria-label','Все книги: '+selection.title);
    heading.append(title,all);
    const row=node('div','shelf-rail');
    row.dataset.collection=selection.key;row.setAttribute('aria-labelledby',id);
    for(const book of selection.books.slice(0,7)) row.append(card(book,true));
    section.append(heading,row);body.append(section);
    row.scrollLeft=view.rails[selection.key] || 0;
  }
  function listing() {
    const collection=editorial.find(c=>c.key===view.collection);
    let list=collection && view.tab==='collection' ? [...collection.books] : [...editions];
    let heading='Все книги';
    if(view.tab==='mine') {
      heading='Мои книги';
      list=list.filter(b=>{
        if(view.mine==='pdf')return b.imported;
        if(view.mine==='favorites')return favorites.has(b.id);
        if(view.mine==='reading')return positions.get(b.id)?.page>0;
        return b.imported || favorites.has(b.id) || positions.get(b.id)?.page>0;
      });
    } else if(view.tab==='collection' && collection) {
      heading=collection.title;
    } else {
      if(view.scope==='pdf') {heading='Книги в PDF';list=list.filter(b=>b.kind==='pdf');}
      else if(view.scope!=='all') {heading='Уровень '+view.scope;list=list.filter(b=>b.level===view.scope);}
      const tokens=searchKey(view.query).trim().split(/\s+/).filter(Boolean);
      if(tokens.length) {heading='Результаты поиска';list=list.filter(b=>tokens.every(t=>index.get(b.id).includes(t)));}
    }
    if(view.sort==='title')list.sort((a,b)=>a.title.localeCompare(b.title,'ru',{sensitivity:'base'}));
    if(view.sort==='recent')list.sort((a,b)=>touched(b)-touched(a));
    const top=node('div','shelf-page-title');
    const label=node('div','shelf-list-label');
    label.append(node('h2','',heading),node('small','shelf-count',countText(list.length)));
    top.append(label);
    if(view.tab==='mine') {
      const controls=node('div','shelf-list-actions');
      controls.append(action('+ PDF','shelf-add',()=>ctx.importPdf()));top.append(controls);
    }
    body.append(top);
    if(list.length) {
      const sort=node('select','shelf-sort');
      sort.setAttribute('aria-label','Сортировка книг');
      for(const [key,value] of [['shelf','На полке'],['title','По названию'],['recent','Недавно открытые']]) {
        const option=node('option','',value);option.value=key;sort.append(option);
      }
      sort.value=view.sort;sort.addEventListener('change',()=>{view.sort=sort.value;renderBody();});
      top.append(sort);
      const grid=node('div','shelf-grid');
      const fragment=document.createDocumentFragment();
      for(const b of list)fragment.append(card(b));
      grid.append(fragment);body.append(grid);
    } else {
      const box=node('div','shelf-empty');
      const isPersonal=view.tab==='mine';
      const text=view.mine==='pdf'?'Добавь PDF с телефона, и он появится здесь.':
        view.mine==='favorites'?'Нажми закладку на обложке, чтобы сохранить книгу.':
        view.mine==='reading'?'Здесь будут книги, в которых ты начал читать.':'Здесь появятся твои PDF, сохранённые и начатые книги.';
      box.append(node('p','',isPersonal?text:'По этому запросу книг не нашлось.'));
      const needsFile=isPersonal && view.mine==='pdf';
      box.append(action(needsFile?'Добавить PDF':'Открыть каталог','shelf-add',()=>needsFile?ctx.importPdf():navigate('search')));
      body.append(box);
    }
  }
  function renderBody() {
    observer?.disconnect();pending.clear();body.replaceChildren();
    reset.hidden=!input.value;
    if(view.tab==='home'){
      feature();resume();
      if(ctx.goal?.mount) {
        const goal=node('div','shelf-goal');
        body.append(goal);ctx.goal.mount(goal);
      }
      for(const section of editorial)rail(section);
    } else listing();
  }
  function render() {
    input.value=view.tab==='search'?view.query:'';
    for(const [key,b] of tabs)b.setAttribute('aria-current',(view.tab==='collection'?'home':view.tab)===key?'page':'false');
    renderFilters();renderBody();
    ctx.syncShelfBack?.(canGoBack());
  }
  input.addEventListener('focus',()=>{
    if(view.tab!=='search') navigate('search',{},true);
  });
  input.addEventListener('input',()=>{
    view.query=input.value;
    if(view.tab!=='search')navigate('search',{query:input.value},true);else renderBody();
  });
  input.addEventListener('keydown',e=>{if(e.key==='Enter')input.blur();});
  render();scroller.scrollTop=view.scroll;
  return {back,canGoBack,destroy(){
    remember();disposed=true;observer?.disconnect();pending.clear();
  }};
}
