import {openPdf} from './pdf-reader.js?app=02d6d3f7766ae2a8';
import {openText} from './text-reader.js?app=02d6d3f7766ae2a8';
import {printEditionLink, wordCountText} from './print-edition.js?app=02d6d3f7766ae2a8';

const colors = [
  ['yellow', 'Жёлтый', '#f7d45b'], ['green', 'Зелёный', '#8ed4a4'],
  ['blue', 'Голубой', '#87c2f3'], ['pink', 'Розовый', '#f2a5bd'],
  ['purple', 'Сиреневый', '#b7a1e6']
];
const themes = [['day','День'], ['evening','Вечер'], ['night','Ночь']];
const paths = {
  home: 'm2 11 10-9 10 9 M5 10v11h5v-6h4v6h5V10',
  read: 'm5 2 15 11-7 1-3 8z',
  marker: 'm3 17 12-13 6 6L8 22l-6 1z M13 6l6 6',
  erase: 'm3 14 12-12 8 8-11 11H9z M7 10l8 8 M10 22h13',
  dictionary: 'M12 19c-3-3-6-4-10-4V3c4 0 7 1 10 4 3-3 6-4 10-4v12c-4 0-7 1-10 4z M12 7v12',
  pages: 'M5 2h10l4 4v15H5z M9 10h6 M9 14h6',
  settings: 'M2 7h3m6 0h11 M2 17h11m6 0h3 M11 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M19 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  left: 'm15 4-8 8 8 8', right: 'm9 4 8 8-8 8', close: 'm6 6 12 12 M18 6 6 18'
};
const NS = 'http://www.w3.org/2000/svg';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(key) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d',paths[key]);
  svg.append(path);
  return svg;
}

function button(cls, label, action) {
  const btn = el('button',cls);
  btn.type = 'button';
  btn.setAttribute('aria-label',label);
  btn.addEventListener('click',action);
  return btn;
}

function textButton(label, action, cls='rs-option') {
  const btn = button(cls,label,action);
  btn.textContent = label;
  return btn;
}

function validPage(page) {
  return Number.isSafeInteger(page) && page > 0;
}

export async function openReader(host, book, ctx) {
  let live = true;
  let engine;
  let deferredContents;
  let dialog;
  let lastFocus;
  let loadCycle = 0;
  let fullRequest = false;
  let relayoutPending = false;
  const abort = new AbortController();
  const getPref = (key, fallback) => ctx.state.getPref(key, fallback);
  let preferenceWarning = false;
  function setPref(key, value) {
    try { ctx.state.setPref(key, value); preferenceWarning = false; }
    catch {
      if (!preferenceWarning) ctx.toast?.('Настройки действуют до выхода из книги. Проверьте свободное место.');
      preferenceWarning = true;
    }
  }
  let mode = getPref('readerTool','read');
  if (!['read','dictionary','marker','erase'].includes(mode)) mode = 'read';
  let color = getPref('readerColor','yellow');
  if (!colors.some(([id]) => id === color)) color = 'yellow';
  let paletteOpen = getPref('readerPaletteOpen',true);
  let full = getPref('readerFullPage',true);
  let fontSize = Math.max(16, Math.min(34, Number(getPref('fontSize',23)) || 23));
  let theme = themes.some(([id])=>id===ctx.theme) ? ctx.theme : 'day';
  let hasPage = false;
  let visiblePosition = null;
  let page = 1;
  let total = 0;
  let complete = true;
  let zoom = 1;

  const shell = el('section','rs-shell');
  shell.setAttribute('aria-label',book.title);
  const head = el('header','rs-heading');
  const topHome = button('rs-head-icon','На полку',()=>ctx.home());
  topHome.append(icon('left'));
  const topTitle = el('span','rs-book-title',book.title);
  const topDict = button('rs-head-word','Мой словарь',()=>ctx.dictionary('words'));
  topDict.append(icon('dictionary'),el('span','', 'Словарь'));
  head.append(topHome,topTitle,topDict);
  const stage = el('div','rs-stage');
  const view = el('div','rs-view');
  view.tabIndex = 0;
  view.setAttribute('role','region');
  view.setAttribute('aria-label','Страница книги');
  const status = el('div','rs-load','Открываем книгу…');
  status.setAttribute('role','status');
  stage.append(view,status);
  const footer = el('footer','rs-footer');
  footer.setAttribute('aria-label','Инструменты чтения');
  const palette = el('div','rs-palette');
  palette.setAttribute('role','group');
  palette.setAttribute('aria-label','Цвет маркера');
  const bar = el('div','rs-toolbar');
  tool(bar,'home','На полку','На полку',()=>ctx.home());
  const read = tool(bar,'read','Чтение','Режим чтения',()=>choose('read', color, false));
  const paletteBtn = tool(bar,'marker','Маркеры','Палитра маркеров',()=>{
    paletteOpen = !paletteOpen;
    setPref('readerPaletteOpen',paletteOpen);
    paintTools();
  });
  const dictionary = tool(bar,'dictionary','В словарь','Режим «В словарь»',()=>choose('dictionary',color,false));
  const prevDesktop = button('rs-desktop-step','Предыдущая страница',()=>engine?.prev());
  prevDesktop.append(icon('left'));
  bar.append(prevDesktop);
  const pages = tool(bar,'pages','Страницы','Страницы',openPages);
  const counter = el('span','rs-counter');
  pages.insertBefore(counter,pages.firstChild);
  const nextDesktop = button('rs-desktop-step','Следующая страница',()=>engine?.next());
  nextDesktop.append(icon('right'));
  bar.append(nextDesktop);
  tool(bar,'settings','Настройки','Настройки чтения',openSettings);
  const swatches = [];
  for (const [id,label,fill] of colors) {
    const swatch = button('rs-swatch',label+' маркер',()=>choose('marker',id,true));
    const sample = el('span','rs-color');
    sample.style.backgroundColor = fill;
    swatch.dataset.color = id;
    swatch.append(sample);
    palette.append(swatch);
    swatches.push(swatch);
  }
  const eraser = tool(palette,'erase','','Ластик',()=>choose('erase',color,true));
  for (const control of [palette,read,dictionary,paletteBtn]) {
    control.addEventListener('mousedown',event=>event.preventDefault());
  }
  footer.append(palette,bar);
  shell.append(head,stage,footer);
  host.replaceChildren(shell);
  if (document.activeElement===document.body) view.focus({preventScroll:true});
  paintTools();
  syncPage();
  applyAppearance();

  function tool(row, key, label, accessible, action) {
    const btn = button('rs-tool rs-tool-'+key,accessible,action);
    btn.title = accessible;
    btn.append(icon(key));
    if (label) btn.append(el('span','rs-caption',label));
    row.append(btn);
    return btn;
  }

  function choose(selected, ink, apply) {
    mode = selected; color = ink;
    setPref('readerTool',mode);
    setPref('readerColor',color);
    paintTools();
    engine?.setTool?.(mode,color,apply);
  }

  function paintTools() {
    shell.dataset.palette = paletteOpen ? 'open':'closed';
    read.setAttribute('aria-pressed',String(mode==='read'));
    dictionary.setAttribute('aria-pressed',String(mode==='dictionary'));
    paletteBtn.setAttribute('aria-expanded',String(paletteOpen));
    paletteBtn.setAttribute('aria-pressed',String(mode==='erase'||mode==='marker'));
    paletteBtn.style.setProperty('--swatch', colors.find(entry=>entry[0]===color)[2]);
    eraser.setAttribute('aria-pressed',String(mode==='erase'));
    for (const swatch of swatches) {
      swatch.setAttribute('aria-pressed',String(mode==='marker' && swatch.dataset.color===color));
    }
  }

  function syncPage() {
    prevDesktop.disabled = !hasPage || page<=1;
    nextDesktop.disabled = !hasPage || (complete && total>0 && page>=total);
    counter.hidden = !hasPage;
    pages.querySelector('svg').style.display = hasPage ? 'none' : '';
    counter.textContent = hasPage ? page + (complete && total ? '/'+total : '') : '';
    pages.setAttribute('aria-label', hasPage ? 'Страница '+page+(complete && total ? ' из '+total : '') : 'Страницы');
  }

  function applyAppearance() {
    shell.dataset.theme = theme;
    shell.dataset.full = String(full);
    head.hidden = full;
    engine?.setTheme?.(theme);
  }

  function toggleFull() {
    full = !full;
    setPref('readerFullPage',full);
    const tg = window.Telegram?.WebApp;
    if (tg?.isVersionAtLeast?.('8.0')) {
      try {
        if (full && !tg.isFullscreen) { tg.requestFullscreen(); fullRequest = true; }
        else if (!full && tg.isFullscreen) { tg.exitFullscreen(); fullRequest = false; }
      } catch { /* The reader can always use its own whole-page layout. */ }
    }
    applyAppearance();
    closeDialog();
  }

  function closeDialog(restore = true) {
    if (!dialog) return false;
    dialog.remove();
    dialog = null;
    for (const node of [head,stage,footer]) {
      node.inert = false;
      node.removeAttribute('aria-hidden');
    }
    if (restore && lastFocus?.isConnected) lastFocus.focus({preventScroll:true});
    lastFocus = null;
    return true;
  }

  function sheet(title) {
    const opener = dialog ? lastFocus : document.activeElement;
    closeDialog(false);
    lastFocus = opener;
    const overlay = el('div','rs-scrim');
    const panel = el('section','rs-sheet');
    panel.setAttribute('role','dialog');
    panel.setAttribute('aria-modal','true');
    panel.setAttribute('aria-label',title);
    const titleRow = el('header','rs-sheet-head');
    titleRow.append(el('h2','',title));
    const cross = button('rs-cross','Закрыть',()=>closeDialog());
    cross.append(icon('close'));
    titleRow.append(cross);
    const body = el('div','rs-sheet-body');
    panel.append(titleRow,body);
    overlay.append(panel);
    overlay.addEventListener('click',event=>{ if (event.target===overlay) closeDialog(); });
    overlay.addEventListener('keydown',event=>{
      if (event.key!=='Tab') return;
      const focusable = [...panel.querySelectorAll('button:not(:disabled), input:not(:disabled)')].filter(n=>n.getClientRects().length);
      if (!focusable.length) return;
      const first=focusable[0], last=focusable[focusable.length-1];
      if (event.shiftKey && document.activeElement===first) { event.preventDefault(); last.focus(); }
      if (!event.shiftKey && document.activeElement===last) { event.preventDefault(); first.focus(); }
    });
    dialog = overlay;
    shell.append(overlay);
    cross.focus({preventScroll:true});
    for (const node of [head,stage,footer]) {
      node.inert = true;
      node.setAttribute('aria-hidden','true');
    }
    return body;
  }

  function openSettings() {
    const body = sheet('Настройки чтения');
    body.append(el('h3','','Тема страницы'));
    const group = el('div','rs-choices');
    for (const [id,label] of themes) {
      const b = textButton(label,()=>{
        ctx.setTheme(id);
        theme = id;
        applyAppearance();
        closeDialog();
      });
      b.setAttribute('aria-pressed',String(theme===id));
      group.append(b);
    }
    body.append(group);
    const fs = button('rs-setting-row','На весь экран',toggleFull);
    fs.setAttribute('role','switch');
    fs.setAttribute('aria-checked',String(full));
    fs.append(el('span','','На весь экран'),el('span','rs-switch'));
    body.append(fs);
    if (book.kind==='text' && typeof engine?.setFontSize === 'function') {
      const row = el('div','rs-setting-row');
      row.append(el('span','','Размер текста'));
      const controls = el('div','rs-stepper');
      const value = el('output','rs-value');
      value.setAttribute('aria-live','polite');
      const smaller = textButton('−',()=>adjust(-1),'rs-step');
      const bigger = textButton('+',()=>adjust(1),'rs-step');
      smaller.setAttribute('aria-label','Уменьшить шрифт');
      bigger.setAttribute('aria-label','Увеличить шрифт');
      const update = () => {
        value.textContent = fontSize.toString();
        smaller.disabled = fontSize <= 16;
        bigger.disabled = fontSize >= 34;
      };
      function adjust(delta) {
        fontSize = Math.max(16,Math.min(34,fontSize+delta));
        setPref('fontSize',fontSize);
        engine?.setFontSize(fontSize);
        update();
      }
      update(); controls.append(smaller,value,bigger); row.append(controls); body.append(row);
    }
    if (typeof engine?.setZoom==='function') {
      body.append(el('h3','','Масштаб страницы'));
      const choices = el('div','rs-choices');
      const current = Number(engine.getZoom?.() ?? zoom);
      for (const scale of [1,1.5,2]) {
        const z = textButton(scale===1 ? 'По размеру' : Math.round(scale*100)+'%',()=>{
          if (scale === 1 && engine.fit) engine.fit(); else engine.setZoom(scale);
          closeDialog();
        });
        z.setAttribute('aria-pressed',String(Math.abs(current-scale)<0.02));
        choices.append(z);
      }
      body.append(choices);
    }
    const other = book.altEditionId && ctx.books.find(item=>item.id===book.altEditionId);
    if (other) {
      body.append(el('h3','','Вёрстка книги'));
      const choices=el('div','rs-choices');
      for (const item of [book,other].sort((a,b)=>a.edition==='Для телефона'?-1:b.edition==='Для телефона'?1:0)) {
        const edition=textButton(item.edition,async()=>{
          if (item===book) { closeDialog(); return; }
          if (relayoutPending) return;
          relayoutPending=true;
          edition.disabled=true;
          try {
            const response=await fetch(book.editionMap,{signal:abort.signal});
            if (!response.ok) throw Error();
            const mapped=(await response.json())[book.editionMapKey]?.[page-1];
            if (!validPage(mapped)) throw Error();
            if (!live || !body.isConnected) return;
            closeDialog(false);
            ctx.openBook(other,{page:mapped});
          } catch { if(live)ctx.toast('Не удалось открыть карту страниц. Попробуй ещё раз.'); }
          finally { relayoutPending=false; edition.disabled=false; }
        });
        edition.setAttribute('aria-pressed',String(item===book));
        choices.append(edition);
      }
      body.append(choices);
    }
    const links=el('div','rs-choices rs-links');
    if (book.imported) {
      if (book.hasText) {
        const target = book.kind==='text' ? 'pdf' : 'text';
        body.append(textButton(target==='pdf' ? 'Открыть исходный PDF' : 'Текст для телефона',()=>{
          closeDialog(false); ctx.switchImportFormat(target);
        },'rs-action'));
      } else {
        body.append(textButton('Распознать текст',()=>{closeDialog(false);ctx.convertImport();},'rs-action'));
      }
    }
    if (book.kind==='text') {
      body.append(textButton('Об издании',()=>{
        const info=sheet('Об издании');
        info.append(el('h3','',book.title));
        const words=wordCountText(book);
        if(words)info.append(el('p','',words));
        const printLink=printEditionLink(book);
        if(printLink) {
          printLink.className='sheet-source';
          info.append(printLink);
        }
        if (book.id.startsWith('dash-')) {
          const publisher = el('a','sheet-source');
          publisher.href = 'https://bookdash.org/';
          publisher.target = '_blank';
          publisher.rel = 'noopener';
          const logo = el('img');
          logo.src = new URL('art/book-dash.webp',document.baseURI).href;
          logo.alt = 'Book Dash — сайт издателя';
          logo.width = 150;
          logo.height = 75;
          publisher.append(logo);
          info.append(publisher);
        }
        for(const value of [book.author,book.subtitle,book.credit,book.license]) if(value)info.append(el('p','',value));
        if(book.source) {
          const urls=book.source.match(/https?:\/\/[^\s<>]+/g)||[];
          if(!urls.length)info.append(el('p','',book.source));
          for(const url of urls) {
            const a=el('a','sheet-source','Источник издания');a.href=url;a.rel='noopener';a.target='_blank';info.append(a);
          }
        }
      },'rs-action'));
    }
    links.append(textButton('Мой словарь',()=>ctx.dictionary('words')), textButton('Книги',()=>ctx.home()));
    body.append(links);
  }

  function openPages() {
    const body = sheet('Страницы');
    if (hasPage) {
      const nav = el('div','rs-page-nav');
      const previous = button('rs-step','Предыдущая страница',()=>{closeDialog();engine?.prev();});
      const next = button('rs-step','Следующая страница',()=>{closeDialog();engine?.next();});
      previous.append(icon('left')); next.append(icon('right'));
      previous.disabled = page<=1;
      next.disabled = complete && total>0 && page>=total;
      nav.append(previous,el('span','rs-page-num',complete && total ? page+' из '+total : 'Страница '+page),next);
      body.append(nav);
      const form = el('form','rs-jump');
      const number = el('input','rs-input');
      number.type = 'number';
      number.inputMode = 'numeric'; number.step='1'; number.min='1';
      if (complete && total) number.max=String(total);
      number.setAttribute('aria-label','Номер страницы');
      number.placeholder = 'Номер страницы';
      number.required = true;
      const submit = el('button','rs-action','Перейти');
      submit.type = 'submit';
      form.append(number,submit);
      form.addEventListener('submit',event=>{
        event.preventDefault();
        const target=Number(number.value);
        if (!validPage(target) || (complete && total>0 && target>total)) {number.reportValidity();return;}
        closeDialog();
        engine?.goTo(target);
      });
      body.append(form);
    }
    if (engine?.getContents || deferredContents?.length) body.append(textButton('Содержание',openContents,'rs-list-option'));
    body.append(textButton('Записать слово вручную',()=>{
      closeDialog(false);
      Promise.resolve(ctx.studySelection({text:'',sentence:'',page,book,kind:'word',manual:true}))
        .catch(()=>{if (live)ctx.toast('Не удалось сохранить слово.');});
    },'rs-list-option'));
    body.append(textButton('Ластик',()=>{closeDialog();choose('erase',color,true);},'rs-list-option'));
  }

  async function openContents() {
    const body = sheet('Содержание');
    body.append(el('p','rs-note','Открываем содержание…'));
    try {
      const entries = deferredContents || await engine?.getContents?.();
      if (!live || !body.isConnected) return;
      const items=(entries || []).filter(item=>item.title && validPage(item.page));
      if (!items.length) {body.replaceChildren(el('p','rs-note','В этом издании нет оглавления.'));return;}
      const list=el('div','rs-contents');
      const search=el('input','rs-input');
      search.type='search'; search.placeholder='Найти раздел'; search.setAttribute('aria-label','Найти раздел');
      let filtered=items;
      let shown=0;
      function more() {
        list.querySelector('.rs-more')?.remove();
        const fragment=document.createDocumentFragment();
        for (const item of filtered.slice(shown,shown+60)) {
          const b=button('rs-list-option rs-toc-item',item.title+', страница '+item.page,()=>{closeDialog();engine?.goTo(item.page);});
          b.append(el('span','',item.title),el('span','rs-toc-page',String(item.page)));
          fragment.append(b);
        }
        shown+=60;
        if (shown<filtered.length) fragment.append(textButton('Показать ещё',more,'rs-option rs-more'));
        if (!filtered.length) fragment.append(el('p','rs-note','Разделы не найдены.'));
        list.append(fragment);
      }
      search.addEventListener('input',()=>{
        const query=search.value.toLocaleLowerCase().trim();
        filtered=items.filter(item=>item.title.toLocaleLowerCase().includes(query));
        shown=0;list.replaceChildren();more();
      });
      body.replaceChildren();
      if (items.length>12) body.append(search);
      body.append(list);more();
    } catch { if (live && body.isConnected) body.replaceChildren(el('p','rs-note','Не удалось открыть содержание.')); }
  }

  async function start() {
    const cycle = ++loadCycle;
    let openFailed = false;
    engine?.destroy?.();
    engine=undefined;
    status.hidden=false; status.textContent='Открываем книгу…';
    function showOpenError(error) {
      if (!live || cycle!==loadCycle || error?.name==='AbortError') return;
      openFailed = true;
      const missing = !book.imported && (error?.status===404 || error?.status===410);
      let message;
      if (missing) message='Файл «'+book.title+'» по старой ссылке недоступен.';
      else if (!book.imported && navigator.onLine===false) message='Не удалось загрузить книгу без интернета.';
      else if (error?.status>=500) message='Сервер временно не может загрузить книгу.';
      else if (book.imported && book.kind==='pdf' && error?.message) message=error.message;
      else message='Не удалось открыть книгу.';
      status.replaceChildren(el('p','',message));
      if (missing) {
        status.append(textButton('На обновлённую полку',()=>ctx.refreshShelf ? ctx.refreshShelf(book.id) : ctx.home(),'rs-action'));
      } else {
        status.append(textButton('Ещё раз',start,'rs-action'));
      }
      status.hidden=false;
    }
    const childCtx=Object.assign(Object.create(ctx),{
      fontSize, signal:abort.signal, onOpenError:showOpenError,
      onPage(current,count,detail={}) {
        if (!live || cycle!==loadCycle) return;
        if (validPage(current)) {
          if(!hasPage)ctx.goal?.reading(true);
          hasPage=true; page=current;
          visiblePosition={page:current};
          if(Number.isInteger(detail.anchor))visiblePosition.anchor=detail.anchor;
          if(Number.isInteger(detail.chapter))visiblePosition.chapter=detail.chapter;
        }
        total=validPage(count)?count:0; complete=detail?.ready!==false;
        status.hidden=hasPage;
        syncPage();
      },
      onContents(items) { if(live && cycle===loadCycle) deferredContents=items; },
      onZoom(value) { zoom=value; }
    });
    try {
      const opened=await (book.kind==='text'?openText:openPdf)(view,book,childCtx);
      if (!live || cycle!==loadCycle) { opened?.destroy?.(); return; }
      engine=opened;
      status.hidden=!openFailed;
      engine?.setTool?.(mode,color,false);
      engine?.setTheme?.(theme);
    } catch (error) {
      showOpenError(error);
    }
  }

  function back() {
    if (closeDialog()) return true;
    return engine?.back?.()===true;
  }
  function keydown(event) {
    if (event.defaultPrevented || !live || !shell.isConnected) return;
    if (event.key==='Escape') {
      if (back()) {event.preventDefault();event.stopPropagation();}
      return;
    }
    if (dialog || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      ['INPUT','TEXTAREA','SELECT','BUTTON'].includes(event.target.tagName) ||
      event.target.isContentEditable || !shell.contains(document.activeElement) ||
      String(window.getSelection() || '').trim()) return;
    if (event.key==='ArrowRight'||event.key==='PageDown') {event.preventDefault();engine?.next();}
    else if (event.key==='ArrowLeft'||event.key==='PageUp') {event.preventDefault();engine?.prev();}
  }
  shell.addEventListener('keydown',keydown);
  const tg=window.Telegram?.WebApp;
  if (tg?.isVersionAtLeast?.('7.7')) {
    try { tg.disableVerticalSwipes(); } catch { /* Embedded previews may not expose host gestures. */ }
  }
  start();
  return {
    back,
    getPosition:()=>visiblePosition,
    destroy() {
      live=false;
      abort.abort();
      closeDialog(false);
      shell.removeEventListener('keydown',keydown);
      engine?.destroy?.();
      if (tg?.isVersionAtLeast?.('7.7')) {
        try {tg.enableVerticalSwipes();} catch { /* Host closing. */ }
      }
      if (fullRequest && tg?.isFullscreen) {
        try {tg.exitFullscreen();} catch { /* Host closing. */ }
      }
      shell.remove();
    }
  };
}
