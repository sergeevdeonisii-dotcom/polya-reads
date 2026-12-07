import {createStore} from './store.js?app=35d632136e773e42';
import {openShelf} from './shelf.js?app=35d632136e773e42';
import {openReader} from './reader-shell.js?app=35d632136e773e42';
import {openVocabulary} from './vocabulary.js?app=35d632136e773e42';
import {translateWord,translatePhrase} from './translate.js?app=35d632136e773e42';
import {createSheets,selectionSheet,aboutSheet,action} from './sheets.js?app=35d632136e773e42';
import {createReadingGoal} from './reading-goal.js?app=35d632136e773e42';
import {prepareImport,importReaderState} from './pdf-import.js?app=35d632136e773e42';

const app=document.querySelector('#app'), tg=window.Telegram?.WebApp;
const telegram=Boolean(tg?.initData || tg?.platform && tg.platform!=='unknown');
const uid=tg?.initDataUnsafe?.user?.id;
// This identifier partitions device storage. No server trusts it as authentication.
function profileNamespace() {
  if(!telegram)return 'browser';
  if(uid)return 'telegram-'+uid;
  // Some Telegram launch modes omit the user. Keep their temporary data out of other profiles.
  const anonymous='telegram-guest-'+crypto.randomUUID();
  try {
    const key='polya-anonymous-tab';
    const existing=sessionStorage.getItem(key);
    if(existing)return existing;
    sessionStorage.setItem(key,anonymous);
  } catch { /* The current session can still keep an isolated namespace. */ }
  return anonymous;
}
const state=createStore(profileNamespace());
const catalogUrl = new URL('./catalog.json', document.baseURI);
catalogUrl.search = new URL(import.meta.url).search;
let fetchingCatalog, catalogSignature, started = false;
let books=[], catalog=[], route={name:'home'}, revision=0, controller=null;
let theme='day', toastTimer, historyArmed=false, shelfBack=false;
const screens=[];
const sheets=createSheets(syncBack);

function supports(version){ return telegram && tg.isVersionAtLeast?.(version); }
function toast(message) {
  const bar=document.querySelector('#notifications'), text=document.createElement('span');
  text.textContent=String(message);bar.replaceChildren(text);clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>bar.replaceChildren(),3400);
}
function setTheme(value, persist=true) {
  theme=['day','evening','night'].includes(value)?value:'day';
  document.documentElement.dataset.theme=theme;
  if(persist && state.getPref('theme',null)!==theme) {
    try { state.setPref('theme',theme); }
    catch { toast('Тема применена. Сохранить её на устройстве не удалось.'); }
  }
  syncChrome();
}
function syncChrome() {
  const background=route.name==='home'?'#101c1b':{day:'#f8f5ee',evening:'#e5cfad',night:'#171e1b'}[theme];
  document.querySelector('meta[name=theme-color]').content=background;
  if(supports('6.9')) tg.setHeaderColor(background);
  if(supports('6.1')) tg.setBackgroundColor(background);
  if(supports('7.10')) tg.setBottomBarColor(background);
}
function syncBack() {
  if(!supports('6.1'))return;
  if(sheets.active || route.name!=='home' || shelfBack)tg.BackButton.show();else tg.BackButton.hide();
}
function back() {
  if(sheets.active){sheets.close();return true;}
  if(controller?.back?.()) return true;
  if(screens.length){void render(screens.pop());return true;}
  if(route.name!=='home'){void home();return true;}
  return false;
}
function home() { screens.length=0;return render({name:'home'}); }
function currentScreen() {
  if(route.name!=='reader')return route;
  return {...route, position:controller?.getPosition?.() ?? route.position};
}
function go(next) {
  if(route.name!==next.name || next.name==='reader' && route.book.id!==next.book.id)
    screens.push(currentScreen());
  return render(next);
}
async function loadBooks() {
  let personal=[];
  try {personal=await state.listImports();} catch { /* IndexedDB may be unavailable in private sessions. */ }
  books=[...catalog,...personal];
}
function refreshCatalog() {
  if (!fetchingCatalog) fetchingCatalog = (async () => {
    const response = await fetch(catalogUrl, {cache:'no-cache'});
    if (!response.ok) throw Error('Не удалось загрузить каталог. Проверь подключение.');
    const rows = await response.json();
    if (!Array.isArray(rows) || !rows.length ||
        rows.some(book => !Number.isSafeInteger(book.bodyPages) || book.bodyPages < 50)) {
      throw Error('Полка обновляется. Попробуй открыть её ещё раз.');
    }
    const signature = JSON.stringify(rows);
    if (signature === catalogSignature) return false;
    catalog = rows;
    catalogSignature = signature;
    await loadBooks();
    return true;
  })().finally(() => { fetchingCatalog = null; });
  return fetchingCatalog;
}

async function refreshShelf(previousId) {
  window.dispatchEvent(new Event('polya-check-update'));
  try { await refreshCatalog(); }
  catch { toast('Открываю сохранённую полку. Для обновления проверь подключение.'); }
  await home();
  if (previousId && !catalog.some(b => b.id === previousId)) toast('Эту книгу убрали из библиотеки.');
}

async function syncCatalog() {
  if (!started) return;
  try {
    if (!await refreshCatalog() || route.name !== 'home') return;
    const shelfRevision = revision;
    while (sheets.active && revision === shelfRevision) await sheets.active.closed;
    if (revision === shelfRevision) await render(route);
  } catch { /* Continue using the current catalogue if temporarily offline. */ }
}
const pick=document.createElement('input');pick.type='file';pick.accept='application/pdf,.pdf';pick.hidden=true;
document.body.append(pick);
function importPdf(){pick.value='';pick.click();}
function convertImport(file, previousBook) {
  return prepareImport({file, previousBook, state, sheets, toast, async open(book, format) {
    await loadBooks();
    await go({name:'reader', book, format});
  }});
}
pick.onchange=()=>{const file=pick.files?.[0];if(file)void convertImport(file);};
async function removeImport(book) {
  const sheet=sheets.show('Убрать PDF с полки?'), p=document.createElement('p');
  p.textContent=book.title;sheet.inner.append(p);
  action(sheet.inner,'Оставить книгу',sheet.dismiss);
  action(sheet.inner,'Убрать с полки',async()=>{
    try {await state.removeImport(book.id);await loadBooks();sheet.dismiss();await home();}
    catch(e){toast(e.message);}
  },true);
}
async function cacheLibrary(report) {
  if(!('serviceWorker' in navigator) || !('caches' in window))throw Error('Этот браузер не поддерживает офлайн-хранение.');
  const reg=await navigator.serviceWorker.getRegistration(new URL('.',document.baseURI));
  if(!reg)throw Error('Открой приложение по HTTPS и попробуй снова.');
  const ready=await navigator.serviceWorker.ready;
  await new Promise((resolve,reject)=>{
    const channel=new MessageChannel();
    let timer;
    function done(fn,arg){clearTimeout(timer);channel.port1.close();fn(arg);}
    function refresh(){clearTimeout(timer);timer=setTimeout(()=>done(reject,Error('Загрузка прервалась. Попробуй ещё раз.')),90000);}
    channel.port1.onmessage=({data})=>{
      refresh();
      if(data.error)done(reject,Error(data.error));
      else if(data.done)done(resolve);
      else report('Загружено '+data.count+' из '+data.total);
    };
    refresh();
    ready.active.postMessage({type:'download-library'},[channel.port2]);
  });
}
const ctx={
  state, get books(){return books;},get theme(){return theme;},setTheme,toast,translateWord,translatePhrase,
  home, back, refreshShelf, syncShelfBack(value){shelfBack=Boolean(value);syncBack();},
  get backLabel(){return screens.at(-1)?.name==='reader'?'К книге':'На полку';},
  about:()=>aboutSheet(ctx,sheets), openBook:(book,position)=>go({name:'reader',book,position}),
  dictionary:(section='words')=>go({name:'dictionary',section}), importPdf,removeImport,cacheLibrary,
  studySelection:model=>selectionSheet(model,ctx,sheets)
};
ctx.goal=createReadingGoal(ctx,sheets);
async function render(next) {
  const n=++revision;route=next;const old=controller;controller=null;
  ctx.goal.reading(false);
  document.documentElement.dataset.route=next.name;
  try {old?.destroy?.();} catch(e){console.warn('Reader cleanup:',e.message);}
  shelfBack=false;
  sheets.close();
  const host=document.createElement('section');host.className='screen';host.dataset.route=next.name;
  app.replaceChildren(host);syncChrome();syncBack();
  if(supports('7.7')){
    if(next.name!=='home')tg.disableVerticalSwipes();else tg.enableVerticalSwipes();
  }
  try {
    let instance;
    if(next.name==='reader') {
      let book=next.book;
      const readCtx=Object.create(ctx);
      if(book.imported){
        const saved=state.getProgress(book.id);
        let format='pdf';
        if (book.hasText) {
          format=next.format || saved?.format || 'text';
          if (next.position) format=Number.isInteger(next.position.anchor) ? 'text' : 'pdf';
        }
        const metadata=book;
        book={...book,kind:format};
        readCtx.state=importReaderState(state,format);
        readCtx.switchImportFormat=target=>go({name:'reader',book:metadata,format:target});
        readCtx.openOriginalPage=page=>{
          screens.push(currentScreen());
          return render({name:'reader',book:metadata,format:'pdf',position:{page}});
        };
        readCtx.convertImport=()=>convertImport(null,metadata);
      }
      readCtx.initialPosition=next.position || readCtx.state.getProgress(book.id);
      if(n===revision)instance=await openReader(host,book,readCtx);
    } else if(next.name==='dictionary') instance=await openVocabulary(host,ctx,next.section);
    else instance=await openShelf(host,ctx,next.collection);
    if(n===revision)controller=instance;
    else instance?.destroy?.();
  } catch(e) {
    if(n===revision)failView(host,e,home);
  }
}
function failView(host,error,retry) {
  const box=document.createElement('div'),h=document.createElement('h1'),p=document.createElement('p');
  box.className='boot-error';h.className='boot-title';h.textContent='Не удалось открыть страницу';
  p.textContent=error.message||'Проверь подключение и попробуй снова.';
  box.append(h,p);action(box,'Вернуться на полку',retry,true);host.replaceChildren(box);
}
async function start() {
  if(telegram){
    tg.ready();tg.expand();
    if(supports('6.1'))tg.BackButton.onClick(back);
    if(supports('8.0')){
      const syncFullscreen=()=>document.documentElement.classList.toggle('tg-fullscreen',Boolean(tg.isFullscreen));
      tg.onEvent('fullscreenChanged',syncFullscreen);syncFullscreen();
    }
  }
  setTheme(state.getPref('theme',telegram&&tg.colorScheme==='dark'?'night':'day'),false);
  await refreshCatalog();
  started = true;
  const url=new URL(location.href);
  const params=url.searchParams;
  const importRequested=params.get('import')==='pdf';
  if(importRequested) {
    params.delete('import');
    history.replaceState(history.state,'',url);
  }
  // Keep the host back button, browser back and the on-screen controls consistent.
  if(!history.state?.polyaShell) history.pushState({polyaShell:true},'','');
  historyArmed=true;
  const id=params.get('book') || tg?.initDataUnsafe?.start_param;
  const initial=id&&books.find(b=>b.id===id);
  if(initial){screens.push({name:'home'});await render({name:'reader',book:initial});}
  else if(importRequested){
    await render({name:'home',collection:'minepdf'});
    const sheet=sheets.show('Добавить PDF');
    action(sheet.inner,'Выбрать PDF',()=>{sheet.dismiss();importPdf();},true);
  }
  else if(id==='orbit' || params.get('collection')==='orbit')await render({name:'home',collection:'orbit'});
  else {
    await home();
    if (params.get('book')) toast('Эту книгу убрали из библиотеки.');
  }
}
window.addEventListener('popstate',()=>{
  if(!historyArmed)return;
  if(back())history.pushState({polyaShell:true},'','');
  else if(telegram)tg.close();
  else{historyArmed=false;history.back();}
});
window.addEventListener('keydown',e=>{
  if(e.key==='Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]') && back())e.preventDefault();
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type === 'polya-client-version') event.ports[0]?.postMessage({version:2});
  });
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    // A resume or startup request may still be reading the previous worker's catalogue.
    // Wait for that request to settle before asking the new worker for its edition.
    try { await fetchingCatalog; } catch { /* Retry with the newly activated worker. */ }
    await syncCatalog();
  });
  navigator.serviceWorker.ready.then(reg => {
  const urls=performance.getEntriesByType('resource').map(e=>e.name).filter(s=>new URL(s).origin===location.origin).slice(-200);
  reg.active?.postMessage({type:'remember-opened',urls});
  }).catch(()=>{});
}
window.addEventListener('pageshow', event => { if (event.persisted) syncCatalog(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncCatalog(); });
start().catch(e=>failView(app,e,()=>location.reload()));
