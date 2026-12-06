import {createStore} from './store.js?app=10954943bde45403';
import {openShelf} from './shelf.js?app=10954943bde45403';
import {openReader} from './reader-shell.js?app=10954943bde45403';
import {openVocabulary} from './vocabulary.js?app=10954943bde45403';
import {translateWord,translatePhrase} from './translate.js?app=10954943bde45403';
import {createSheets,selectionSheet,aboutSheet,action} from './sheets.js?app=10954943bde45403';
import {createReadingGoal} from './reading-goal.js?app=10954943bde45403';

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
function setTheme(value) {
  theme=['day','evening','night'].includes(value)?value:'day';
  document.documentElement.dataset.theme=theme;
  if(state.getPref('theme',null)!==theme) state.setPref('theme',theme);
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
function go(next) {
  if(route.name!==next.name || next.name==='reader' && route.book.id!==next.book.id)
    screens.push(route.name==='reader'?{...route,position:null}:route);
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
    if (await refreshCatalog() && route.name === 'home') await render(route);
  } catch { /* Continue using the current catalogue if temporarily offline. */ }
}
const pick=document.createElement('input');pick.type='file';pick.accept='application/pdf,.pdf';pick.hidden=true;
document.body.append(pick);
function importPdf(){pick.value='';pick.click();}
pick.onchange=async()=>{
  const file=pick.files?.[0];if(!file)return;
  try {
    const book=await state.importPdf(file);await loadBooks();
    if(route.name==='home')await render({name:'home'});
    await ctx.openBook(books.find(b=>b.id===book.id)||book);
  } catch(e){toast(e.message||'Не удалось открыть PDF.');}
};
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
  let blobUrl=null;
  try {
    let instance;
    if(next.name==='reader') {
      let book=next.book;
      if(book.imported){blobUrl=await state.importUrl(book.id);if(!blobUrl)throw Error('Добавь этот PDF снова, чтобы продолжить чтение.');book={...book,url:blobUrl};}
      const readCtx=Object.create(ctx);readCtx.initialPosition=next.position || state.getProgress(book.id);
      if(n===revision)instance=await openReader(host,book,readCtx);
    } else if(next.name==='dictionary') instance=await openVocabulary(host,ctx,next.section);
    else instance=await openShelf(host,ctx,next.collection);
    const owned=instance||{};
    const dispose=()=>{try{owned.destroy?.();}finally{if(blobUrl)URL.revokeObjectURL(blobUrl);}};
    if(n===revision)controller={back:()=>owned.back?.()===true,destroy:dispose};
    else dispose();
  } catch(e) {
    if(blobUrl)URL.revokeObjectURL(blobUrl);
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
  setTheme(state.getPref('theme',telegram&&tg.colorScheme==='dark'?'night':'day'));
  await refreshCatalog();
  started = true;
  // Keep the host back button, browser back and the on-screen controls consistent.
  if(!history.state?.polyaShell) history.pushState({polyaShell:true},'','');
  historyArmed=true;
  const params=new URL(location.href).searchParams;
  const id=params.get('book') || tg?.initDataUnsafe?.start_param;
  const initial=id&&books.find(b=>b.id===id);
  if(initial){screens.push({name:'home'});await render({name:'reader',book:initial});}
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
  navigator.serviceWorker.addEventListener('controllerchange', syncCatalog);
  navigator.serviceWorker.ready.then(reg => {
  const urls=performance.getEntriesByType('resource').map(e=>e.name).filter(s=>new URL(s).origin===location.origin).slice(-200);
  reg.active?.postMessage({type:'remember-opened',urls});
  }).catch(()=>{});
}
window.addEventListener('pageshow', event => { if (event.persisted) syncCatalog(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncCatalog(); });
start().catch(e=>failView(app,e,()=>location.reload()));
