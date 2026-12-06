function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

export function createSheets(onChange) {
  let active;
  function show(title) {
    active?.dismiss();
    const dialog = el('dialog', undefined, 'app-sheet');
    const inner = el('div', undefined, 'app-sheet-inner'), header = el('header');
    const heading = el('h2', title), close = el('button', '×', 'close-sheet');
    heading.id = 'app-sheet-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    close.type = 'button'; close.setAttribute('aria-label', 'Закрыть');
    header.append(heading, close); inner.append(header); dialog.append(inner);
    const sheet = {inner, dialog, dismiss: () => dialog.close(), closed: null};
    sheet.closed = new Promise(resolve => {
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (active === sheet) { active = null; onChange(); }
        resolve();
      }, {once:true});
    });
    dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom) sheet.dismiss();
    });
    close.onclick = sheet.dismiss;
    document.body.append(dialog); active = sheet; dialog.showModal(); onChange();
    return sheet;
  }
  return {show, get active(){return active;}, close(){active?.dismiss();}};
}

export function action(parent,label,fn,primary=false) {
  const b=el('button',label,'sheet-button' + (primary?' primary':''));
  b.type='button'; b.onclick=fn; parent.append(b); return b;
}

function field(parent,label,multiline) {
  const wrap=el('label',label), input=el(multiline?'textarea':'input');
  if(multiline) input.rows=3; else input.type='text';
  wrap.append(input); parent.append(wrap); return input;
}

export async function selectionSheet(model, ctx, sheets) {
  const {book,page,sentence='',quick=false,manual=false}=model;
  const raw=String(model.text||'').trim();
  const meta={bookId:book?.id||'',bookTitle:book?.title||'',page:page||1,context:sentence};
  if(model.position)meta.position=model.position;
  if(quick && raw && model.kind!=='phrase') {
    const word=ctx.state.saveWord({...meta,word:raw});
    if(word.translation) return word.translation;
    let meaning='';
    try { meaning=await ctx.translateWord(raw,sentence); } catch { /* Word still belongs in the dictionary. */ }
    if(meaning) {
      const latest=ctx.state.getWords().find(x=>x.id===word.id);
      if(latest && !latest.translation) ctx.state.saveWord({...latest,...meta,word:latest.word,translation:meaning});
    }
    return meaning || 'Слово сохранено. Перевод можно добавить в словаре.';
  }
  const kindOf=t=>model.kind==='phrase' || /\s/.test(t.trim()) ? 'phrase' : 'word';
  const sheet=sheets.show(manual?'Новая запись':kindOf(raw)==='phrase'?'Перевод фразы':'Слово в словарь');
  const input=field(sheet.inner,'На английском',kindOf(raw)==='phrase');
  input.value=raw; input.readOnly=!manual && !!raw; input.maxLength=4000;
  if(sentence && sentence!==raw) sheet.inner.append(el('p',sentence,'sheet-quote'));
  if(model.mark?.paint) {
    const palette=el('div',undefined,'selection-palette');
    let whole=false;
    if(sentence && sentence!==raw){
      const label=el('label',undefined,'mark-sentence'),check=el('input');check.type='checkbox';
      check.onchange=()=>{whole=check.checked;};label.append(check,'Выделить всё предложение');sheet.inner.append(label);
    }
    for(const [color,name,fill] of [['yellow','Жёлтый','#f7d45b'],['green','Зелёный','#8ed4a4'],['blue','Голубой','#87c2f3'],['pink','Розовый','#f2a5bd'],['purple','Сиреневый','#b7a1e6'],['erase','Стереть','transparent']]){
      const b=el('button',color==='erase'?'⌫':'');b.type='button';b.setAttribute('aria-label',name);b.title=name;
      b.style.setProperty('--swatch',fill);b.onclick=()=>{model.mark.paint(color,whole);sheet.dismiss();};palette.append(b);
    }
    sheet.inner.append(palette);
  }
  const result=field(sheet.inner,'Перевод или заметка',true);
  const status=el('p','','sheet-hint'); status.setAttribute('role','status'); sheet.inner.append(status);
  let version=0, saved='';
  input.oninput=result.oninput=()=>{version++;status.textContent='';};
  async function lookup() {
    const text=input.value.trim(); if(!text) {input.focus();return;}
    const id=++version;
    status.textContent='Подбираем перевод…';
    try {
      const meaning=kindOf(text)==='phrase'?await ctx.translatePhrase(text):await ctx.translateWord(text,sentence);
      if(version!==id || !sheet.dialog.open) return;
      result.value=meaning||''; status.textContent=meaning?(kindOf(text)==='phrase'?'Машинный перевод можно отредактировать.':''):'Можно вписать свой перевод.';
    } catch (e) { if(version===id && sheet.dialog.open) status.textContent=e.message||'Перевод сейчас недоступен. Можно вписать свой.'; }
  }
  action(sheet.inner,'Перевести',lookup);
  action(sheet.inner,'Сохранить',()=>{
    const text=input.value.trim(), translation=result.value.trim();
    if(!text || (kindOf(text)==='word' && text.length>250)) {input.focus();status.textContent='Введи слово или короткую фразу.';return;}
    if(kindOf(text)==='phrase' && !translation) {result.focus();status.textContent='Введи перевод фразы или нажми «Перевести».';return;}
    try {
      if(kindOf(text)==='phrase') ctx.state.savePhrase({...meta,english:text,russian:translation});
      else ctx.state.saveWord({...meta,word:text,translation});
      saved=translation; sheet.dismiss(); ctx.toast(kindOf(text)==='phrase'?'Сохранено в «Фразы»':'Сохранено в словарь');
    } catch(e) {status.textContent=e.message;}
  },true);
  if(raw) {
    const matched=kindOf(raw)==='phrase'?ctx.state.getPhrases().find(e=>e.english.toLowerCase()===raw.toLowerCase())?.russian:
      ctx.state.getWords().find(e=>e.word.toLowerCase()===raw.toLowerCase())?.translation;
    if(matched) result.value=matched; else void lookup();
  }
  await sheet.closed;
  return saved;
}

function download(file,name) {
  const url=URL.createObjectURL(file), a=el('a');
  a.href=url; a.download=name; document.body.append(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),120000);
}

export function aboutSheet(ctx,sheets) {
  const {inner}=sheets.show('О «Полях»');
  inner.append(el('p','Чтение на английском с личным словарём, маркерами и карточками.'));
  inner.append(el('h3','Оформление'));
  const themes=el('div'); themes.style.cssText='display:flex;gap:6px';
  for(const [id,title] of [['day','День'],['evening','Вечер'],['night','Ночь']]) {
    const b=action(themes,title,()=>{ctx.setTheme(id);aboutSheet(ctx,sheets);},ctx.theme===id);
    b.setAttribute('aria-pressed',String(ctx.theme===id));
  }
  inner.append(themes,el('h3','Мои данные'),el('p','Книги, выделения и словарь сохраняются на этом устройстве. В резервную копию входят записи и прогресс. Для своих PDF сохрани также исходные файлы.'));
  action(inner,'Скачать резервную копию',()=>{
    try {download(new Blob([ctx.state.exportBackup()],{type:'application/json'}),'polya-backup.json');}
    catch(e){ctx.toast(e.message);}
  });
  const file=el('input'); file.type='file';file.accept='application/json,.json';file.hidden=true;inner.append(file);
  action(inner,'Восстановить из копии',()=>file.click());
  file.onchange=async()=>{
    try {if(!file.files[0])return;ctx.state.restoreBackup(await file.files[0].text());sheets.close();ctx.setTheme(ctx.state.getPref('theme',ctx.theme));await ctx.home();ctx.toast('Резервная копия восстановлена');}
    catch(e){ctx.toast(e.message||'Не удалось прочитать файл.');}
  };
  inner.append(el('h3','Чтение без сети'),el('p','Сохрани библиотеку, словари и переводчик для чтения при слабом интернете.'));
  const offlineStatus=el('p','','sheet-hint');
  const offline=action(inner,'Сохранить для чтения офлайн',async()=>{
    offline.disabled=true;
    try {await ctx.cacheLibrary(message=>{offlineStatus.textContent=message;});offlineStatus.textContent='Библиотека сохранена на устройстве.';}
    catch(e){offlineStatus.textContent=e.message||'Не хватило места или прервалась загрузка.';}
    finally{offline.disabled=false;}
  });
  inner.append(offlineStatus,el('h3','Источники'));
  for(const [path,name] of [['assets/lexicon/ATTRIBUTION.txt','Базовый словарь'],['assets/gloss/ATTRIBUTION.txt','Англо-русские словари'],['assets/translation/ATTRIBUTION.txt','Модель перевода'],['assets/pdfjs/LICENSE','PDF.js']]) {
    const a=el('a',name,'sheet-source');a.href=path;a.target='_blank';a.rel='noopener';inner.append(a);
  }
}
