import * as textTurns from './text-turn.js?app=02d6d3f7766ae2a8';

const colors = {yellow:'#f7d45b', green:'#8ed4a4', blue:'#87c2f3', pink:'#f2a5bd', purple:'#b7a1e6'};
const wordsPattern = /[\p{L}\p{M}\p{N}]+(?:['’\u2010\u2011-][\p{L}\p{M}\p{N}]+)*/gu;
const stylesheet = new URL('./text-reader.css', import.meta.url).href;
const raf = () => new Promise(resolve => requestAnimationFrame(resolve));
const yieldTask = () => new Promise(resolve => setTimeout(resolve, 0));
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const clean = word => word.toLowerCase().replace(/’/g, "'");
function node(tag, name, text) {
  const element = document.createElement(tag);
  element.className = name;
  if (text !== undefined) element.textContent = text;
  return element;
}

let cssReady;
function loadStyle() {
  if (!cssReady) cssReady = new Promise((resolve, reject) => {
    const existing = [...document.querySelectorAll('link[rel=stylesheet]')].find(l => l.href === stylesheet);
    if (existing?.sheet) { resolve(); return; }
    const link = existing || document.createElement('link');
    link.addEventListener('load', resolve, {once:true});
    link.addEventListener('error', () => { cssReady = null; reject(Error('Не удалось загрузить оформление книги')); }, {once:true});
    if (!existing) { link.rel = 'stylesheet'; link.href = stylesheet; document.head.append(link); }
  });
  return cssReady;
}

function sourceOf(stories) {
  let end = 0;
  const blocks = [], chapters = [];
  for (const story of stories) {
    const first = blocks.length;
    for (const [index, raw] of [story.title, ...story.paragraphs].entries()) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      blocks.push({start:end, end:end + raw.length, text:raw, heading:index === 0, chapter:chapters.length,
        originalPage:index === 0 ? story.originalPage : null});
      end += raw.length + 2;
    }
    if (blocks.length > first) chapters.push({title:story.title, start:blocks[first].start, end:blocks.at(-1).end});
  }
  return {blocks, chapters, text:blocks.map(b => b.text).join('\n\n')};
}

function firstIndex(items, predicate) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (predicate(items[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
const blockAt = (src, offset) => firstIndex(src.blocks, block => block.end > offset);
const pageAt = (pages, offset) => Math.max(0, firstIndex(pages, page => page.start > offset) - 1);
function paragraph(block) { return node(block.heading ? 'h2' : 'p', 'tr-part'); }

// Native columns use the browser's real font fallback, ligatures and line breaking.
// Only a small section of a chapter is laid out at a time, even in a single-chapter novel.
function makeIndex(src, measure, width, height, font) {
  const index = {pages:[], done:false, stopped:false, cursor:0};
  const chunkSize = Math.round(clamp(8 * width * height / (font * font), 3200, 24000));
  measure.style.width = width + 'px';
  measure.style.height = height + 'px';
  measure.style.columnWidth = width + 'px';
  function step() {
    if (index.done || index.stopped) return;
    const start = index.cursor, startBlock = blockAt(src, start);
    const chapter = src.blocks[startBlock].chapter, limit = src.chapters[chapter].end;
    let tail = Math.min(start + chunkSize, limit);
    if (tail < limit) {
      const gap = src.text.indexOf(' ', tail);
      if (gap >= 0 && gap < Math.min(limit, tail + 100)) tail = gap;
    }
    const fragment = document.createDocumentFragment(), parts = [];
    for (let b = startBlock; b < src.blocks.length && src.blocks[b].start < tail; b++) {
      const block = src.blocks[b];
      const from = Math.max(start, block.start), to = Math.min(tail, block.end);
      if (to <= from) continue;
      const p = paragraph(block), text = document.createTextNode(src.text.slice(from, to));
      p.append(text); fragment.append(p); parts.push({text,from,to});
    }
    measure.replaceChildren(fragment);
    const left = measure.getBoundingClientRect().left;
    const range = document.createRange();
    function column(part, char) {
      range.setStart(part.text, char); range.setEnd(part.text, char + 1);
      const rect = range.getClientRects()[0];
      return rect ? Math.max(0, Math.floor((rect.left - left + .05) / width)) : 0;
    }
    const starts = [start];
    for (const part of parts) {
      const length = part.to - part.from;
      // Trailing collapsed whitespace can have no rectangle. Probe the last ink
      // on that block rather than creating a standalone page for a trailing space.
      const last = Math.max(0, part.text.data.trimEnd().length - 1);
      const lastColumn = column(part, last);
      for (let target = starts.length; target <= lastColumn; target++) {
        let lo = 0, hi = last;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (column(part, mid) >= target) hi = mid; else lo = mid + 1;
        }
        let split = lo;
        if (split > 0 && /[\uDC00-\uDFFF]/.test(part.text.data[split])) split--;
        starts.push(part.from + Math.min(split, length - 1));
      }
    }
    const complete = tail >= limit;
    const count = complete ? starts.length : Math.max(1, starts.length - 1);
    for (let i = 0; i < count; i++) {
      const end = starts[i + 1] ?? tail;
      if (end > starts[i]) index.pages.push({start:starts[i], end, chapter});
    }
    if (complete) index.cursor = src.chapters[chapter + 1]?.start ?? src.text.length;
    else index.cursor = starts[count] ?? tail;
    index.done = index.cursor >= src.text.length;
    measure.replaceChildren();
  }
  index.step = step;
  index.ensure = async predicate => {
    while (!index.stopped && !index.done && !predicate()) { step(); if (!predicate() && !index.done) await yieldTask(); }
  };
  return index;
}

export async function openText(host, book, ctx) {
  const data = book.imported ? ctx.state.importText(book.id) : fetch(book.url, {signal:ctx.signal}).then(response => {
    if (!response.ok) throw Object.assign(new Error('Не удалось загрузить текст книги.'), {status:response.status});
    return response.json();
  });
  const [raw] = await Promise.all([data, loadStyle()]);
  if (!Array.isArray(raw?.stories)) throw Error('В этой книге не найден текст');
  const src = sourceOf(raw.stories);
  if (!src.blocks.length) throw Error('В этой книге не найден текст');
  const state = ctx.state;
  const saved = ctx.initialPosition ?? state.getProgress(book.id) ?? {};
  const prefs = state.getPref('fontSize', 23);
  let font = clamp(Number(ctx.fontSize ?? prefs) || 23, 16, 44);
  let tool = 'read', color = 'yellow', marks = state.getMarks(book.id,0) || [];
  let known = new Set((state.getWords() || []).map(x => clean(x.word || '')));
  const root = node('div', 'tr-book'), measure = node('div', 'tr-measure tr-type');
  const actions = node('div', 'tr-actions'), bubble = node('div', 'tr-bubble');
  actions.hidden = bubble.hidden = true;
  actions.setAttribute('role','toolbar'); actions.setAttribute('aria-label','Выделенный текст');
  bubble.setAttribute('role','status');
  measure.setAttribute('aria-hidden','true');
  measure.inert = true;
  root.lang = 'en'; root.dataset.theme = ctx.theme || 'day'; root.dataset.tool = tool;
  root.style.setProperty('--tr-font-size', font + 'px');
  root.append(measure, actions, bubble); host.append(root);
  const events = new AbortController();
  let disposed = false, current, pageNumber = 0, index, motion, actionSerial = 0, bubbleSerial = 0;
  let pendingPage = null, reflowing = false;
  const cachedPages = new Map();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const desktop = matchMedia('(hover: hover) and (pointer: fine)');
  let currentAnchor = typeof saved === 'object' && Number.isFinite(saved.anchor) ? saved.anchor : null;
  let layoutKey = '', layoutSerial = 0, resizeJob = 0, idleJob = 0, bubbleTimer, actionTimer, pointer, preview;
  let activeRange = null, suppressClick = 0, lastWritten = '', progressWarning = false;
  const on = (el, name, fn, options = {}) => el.addEventListener(name, fn, {...options,signal:events.signal});

  function getSize() {
    const box = node('div','tr-body'); root.append(box);
    const rect = box.getBoundingClientRect(); box.remove();
    return {width:Math.floor(rect.width), height:Math.floor(rect.height)};
  }
  function publish() {
    if (disposed || !index?.pages.length || !current) return;
    const page = index.pages[pageNumber];
    if (!page) return;
    const total = index.pages.length + (index.done ? 0 : 1);
    const detail = {anchor:currentAnchor ?? page.start, chapter:page.chapter, ready:index.done};
    ctx.onPage?.(pageNumber + 1, total, detail);
    const key = [detail.anchor, pageNumber, total].join('/');
    if (key !== lastWritten) {
      try {
        state.setProgress(book.id, {page:pageNumber + 1,total,anchor:detail.anchor,chapter:detail.chapter});
        lastWritten = key;
        progressWarning = false;
      } catch {
        if (!progressWarning) ctx.toast?.('Позиция чтения не сохранилась. Проверьте свободное место.');
        progressWarning = true;
      }
    }
  }
  function scheduleBackground() {
    const working = index;
    if (!working || disposed || reflowing || pointer || motion || idleJob || document.hidden) return;
    const neighbors = [pageNumber + 1, pageNumber - 1].filter(n => n >= 0);
    if (working.done && neighbors.every(n => !working.pages[n] || cachedPages.has(n))) return;
    const run = () => {
      idleJob = 0;
      if (working !== index || disposed || reflowing || motion || pointer || document.hidden) return;
      for (const n of cachedPages.keys()) if (!neighbors.includes(n)) cachedPages.delete(n);
      if (!working.done) {
        working.step();
        if (working.done) publish();
      }
      for (const n of neighbors) {
        if (working.pages[n] && !cachedPages.has(n)) cachedPages.set(n,makePage(working.pages[n]));
      }
      scheduleBackground();
    };
    if (window.requestIdleCallback) idleJob = requestIdleCallback(run,{timeout:500});
    else idleJob = setTimeout(run, 36);
  }
  function cancelBackground() {
    if (window.cancelIdleCallback) cancelIdleCallback(idleJob); else clearTimeout(idleJob);
    idleJob = 0;
  }
  function renderInk(element, from, to) {
    const text = src.text.slice(from,to);
    const intersecting = marks.filter(m => m.start < to && m.end > from);
    if (!known.size && !intersecting.length && !preview) {
      element.textContent = text;
      return;
    }
    const cuts = new Set([0,text.length]);
    for (const m of intersecting) { cuts.add(Math.max(0,m.start-from)); cuts.add(Math.min(text.length,m.end-from)); }
    if (preview && preview.start < to && preview.end > from) {
      cuts.add(Math.max(0,preview.start-from)); cuts.add(Math.min(text.length,preview.end-from));
    }
    const savedTerms = [];
    if (known.size) for (const match of text.matchAll(wordsPattern)) {
      if (known.has(clean(match[0]))) {
        const end = match.index + match[0].length;
        savedTerms.push([match.index,end]); cuts.add(match.index); cuts.add(end);
      }
    }
    const edges = [...cuts].sort((a,b) => a-b);
    let savedIndex = 0;
    for (let i=0; i<edges.length-1;i++) {
      const at = edges[i], value = text.slice(at,edges[i+1]);
      const mark = intersecting.find(m => m.start <= from + at && m.end > from + at);
      while (savedIndex < savedTerms.length && savedTerms[savedIndex][1] <= at) savedIndex++;
      const savedWord = savedIndex < savedTerms.length && savedTerms[savedIndex][0] <= at;
      const selected = preview && preview.start <= from + at && preview.end > from + at;
      if (!mark && !savedWord && !selected) { element.append(document.createTextNode(value)); continue; }
      const span = node('span',[mark ? 'tr-mark' : '',savedWord ? 'tr-known' : '',selected ? 'tr-preview' : ''].filter(Boolean).join(' '),value);
      if (mark) span.style.setProperty('--tr-mark',colors[mark.color] || colors.yellow);
      element.append(span);
    }
  }
  function makePage(entry) {
    const page = node('article','tr-page'), body = node('div','tr-body tr-type');
    const width = Number(measure.style.width.replace('px',''));
    if (width > 0) body.style.width = width + 'px';
    for (let i=blockAt(src,entry.start); i<src.blocks.length && src.blocks[i].start < entry.end;i++) {
      const b = src.blocks[i], from = Math.max(entry.start,b.start), to = Math.min(entry.end,b.end);
      if (to <= from) continue;
      const p = paragraph(b); p.dataset.at = from;
      if (ctx.openOriginalPage && Number.isSafeInteger(b.originalPage) && b.originalPage > 0) {
        const link=node('button','tr-original-page',src.text.slice(from,to));
        link.type='button';
        link.setAttribute('aria-label','Открыть страницу '+b.originalPage+' в исходном PDF');
        link.onclick=e=>{e.stopPropagation();ctx.openOriginalPage(b.originalPage);};
        p.append(link);
      } else renderInk(p,from,to);
      body.append(p);
    }
    page.append(body);
    return page;
  }
  function takePage(number) {
    const page = cachedPages.get(number) || makePage(index.pages[number]);
    cachedPages.delete(number);
    return page;
  }
  function repaint() {
    if (!current || !index?.pages[pageNumber]) return;
    const replacement = makePage(index.pages[pageNumber]);
    current.replaceWith(replacement); current = replacement;
  }
  function hideBubble() { bubbleSerial++; clearTimeout(bubbleTimer); bubble.hidden = true; }
  function clearSelection() {
    const sel=getSelection();
    if (sel?.anchorNode && root.contains(sel.anchorNode)) sel.removeAllRanges();
    actions.hidden = true; activeRange = null; clearTimeout(actionTimer);
  }
  function place(el, rect) {
    el.hidden = false;
    const parent = root.getBoundingClientRect(), box = el.getBoundingClientRect();
    el.style.left = clamp(rect.left - parent.left + rect.width/2 - box.width/2, 6, Math.max(6,parent.width-box.width-6)) + 'px';
    const above = rect.top-parent.top-box.height-9;
    el.style.top = clamp(above >= 4 ? above : rect.bottom - parent.top + 6, 4, Math.max(4,parent.height-box.height-4)) + 'px';
  }
  function offsetAt(el, offset) {
    const p = (el.nodeType===1 ? el : el.parentElement)?.closest('[data-at]');
    if (!p || !current?.contains(p)) return null;
    const range = document.createRange(); range.selectNodeContents(p); range.setEnd(el,offset);
    return Number(p.dataset.at) + range.toString().length;
  }
  function readRange() {
    const sel=getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const start=offsetAt(range.startContainer,range.startOffset), end=offsetAt(range.endContainer,range.endOffset);
    return start!==null && end!==null && end>start ? {start,end,rect:range.getBoundingClientRect()} : null;
  }
  function wordAt(x,y) {
    const target = document.elementFromPoint(x,y);
    if (!target || !current?.contains(target)) return null;
    const p = target.closest('[data-at]');
    if (!p) return null;
    const pos = document.caretPositionFromPoint?.(x,y);
    const caret = pos ? null : document.caretRangeFromPoint?.(x,y);
    const el = pos?.offsetNode ?? caret?.startContainer, off = pos?.offset ?? caret?.startOffset;
    if (!el || el.nodeType !== Node.TEXT_NODE || !p.contains(el)) return null;
    const absolute = offsetAt(el,off), base = Number(p.dataset.at);
    for (const match of p.textContent.matchAll(wordsPattern)) {
      const start = base + match.index, end = start + match[0].length;
      if (absolute < start) break;
      if (absolute > end) continue;
      const walker = document.createTreeWalker(p,NodeFilter.SHOW_TEXT);
      const r = document.createRange(); let count=base, entered=false, textNode;
      while ((textNode=walker.nextNode())) {
        const next=count + textNode.length;
        if (!entered && start < next) { r.setStart(textNode,start-count); entered=true; }
        if (entered && end <= next) { r.setEnd(textNode,end-count); break; }
        count=next;
      }
      if (!entered) continue;
      for (const rect of r.getClientRects()) if (x >= rect.left-2 && x <= rect.right+2 && y >= rect.top-3 && y <= rect.bottom+3)
        return {start,end,rect};
    }
    return null;
  }
  function sentenceFor(range) {
    const story = src.chapters[index.pages[pageNumber].chapter];
    const left = src.text.slice(Math.max(story.start, range.start-230),range.start).split(/[.!?]\s+|\n+/).at(-1);
    const right = src.text.slice(range.end,Math.min(story.end,range.end+230)).match(/^[^.!?\n]*[.!?]?/)?.[0] || '';
    return (left + src.text.slice(range.start,range.end) + right).trim();
  }
  async function study(range, quick=false) {
    if (!range) return;
    const text=src.text.slice(range.start,range.end).trim();
    if (!text) return;
    if (text.length>4000) { ctx.toast?.('Выбери отрывок короче 4000 символов'); return; }
    const kind = [...text.matchAll(wordsPattern)].length===1 ? 'word' : 'phrase';
    const rect=range.rect; hideBubble(); clearSelection();
    const request = ++bubbleSerial;
    if (quick && rect) { bubble.textContent = text + '…'; place(bubble,rect); }
    try {
      const page = pageNumber+1;
      const translated = await ctx.studySelection({text,sentence:sentenceFor(range),book,page,position:{page,anchor:range.start},kind,quick});
      if (disposed) return;
      known = new Set((state.getWords() || []).map(x=>clean(x.word || '')));
      cachedPages.clear(); scheduleBackground();
      if (request!==bubbleSerial) return;
      repaint();
      if (quick && rect) {
        bubble.textContent = translated || 'Перевод пока не найден'; place(bubble,rect);
        bubbleTimer=setTimeout(hideBubble,5000);
      }
    } catch { if (request===bubbleSerial) { hideBubble(); ctx.toast?.('Не удалось получить перевод'); } }
  }
  function applyMark(range, erase=false) {
    if (!range || range.end<=range.start) return;
    const updated = [];
    for (const m of marks) {
      if (m.end<=range.start || m.start>=range.end) { updated.push(m); continue; }
      if (m.start<range.start) updated.push({...m,end:range.start});
      if (m.end>range.end) updated.push({...m,start:range.end});
    }
    if (!erase) updated.push({start:range.start,end:range.end,color});
    updated.sort((a,b)=>a.start-b.start);
    const merged=[];
    for (const m of updated) {
      const last=merged.at(-1);
      if (last && m.color===last.color && last.end===m.start) last.end=m.end;
      else merged.push({...m});
    }
    try { state.setMarks(book.id,0,merged); marks=merged; }
    catch { ctx.toast?.('Выделение не сохранилось. Проверьте свободное место.'); }
    cachedPages.clear();
    preview=null; clearSelection(); repaint(); scheduleBackground();
  }
  function updateActions() {
    if (pointer?.mouse) return;
    const r=readRange();
    if (!r || motion) { if (!pointer) { actions.hidden=true; activeRange=null; } return; }
    activeRange=r; hideBubble(); place(actions,r.rect);
  }
  function selectionButton(label, fn) {
    const b=node('button','',label); b.type='button'; b.lang='ru';
    // Keep the text selection through focus changes. Cancelling pointerdown
    // also suppresses the button's touch-generated click on WebKit.
    on(b,'mousedown', e=>e.preventDefault());
    on(b,'click',()=> { const range=readRange() || activeRange; if(range) fn(range); });
    actions.append(b);
  }
  selectionButton('Перевести',r=>study(r));
  selectionButton('Маркер',r=>applyMark(r));
  selectionButton('Копировать',async r=>{
    const text=src.text.slice(r.start,r.end);
    // The WebView can allow a user-initiated copy event while blocking the
    // asynchronous Clipboard API. Only copy natively while this range is live.
    const selected=readRange();
    let copied=false;
    if (selected?.start===r.start && selected.end===r.end) {
      try { copied=document.execCommand('copy'); } catch { /* Try the clipboard API below. */ }
    }
    try {
      if (!copied) await navigator.clipboard.writeText(text);
      ctx.toast?.('Текст скопирован'); clearSelection();
    } catch { ctx.toast?.('Выбери «Скопировать» в меню выделения'); }
  });
  on(document,'selectionchange',()=> { clearTimeout(actionTimer); actionTimer=setTimeout(updateActions,90); });
  on(root,'copy', e=>{
    const r=readRange(); if (!r || !e.clipboardData) return;
    e.clipboardData.setData('text/plain',src.text.slice(r.start,r.end)); e.preventDefault();
  });
  function cancelMotion() {
    if (motion) {
      motion.abort();
      motion=null;
    }
    for (const el of root.querySelectorAll(':scope > .tr-page')) if (el!==current) el.remove();
  }
  function endPointer() {
    const p = pointer;
    pointer = null;
    if (p && root.hasPointerCapture?.(p.id)) root.releasePointerCapture(p.id);
    return p;
  }
  function interrupt() {
    endPointer();
    cancelMotion();
    if (preview) { preview=null; repaint(); }
  }
  async function show(number, animated=true, originY) {
    const working=index;
    if (!working || disposed || reflowing) return;
    number=Math.max(0, Math.trunc(Number(number)||0));
    const serial=++actionSerial;
    pendingPage=number;
    cancelBackground(); interrupt();
    if (!working.done && working.pages.length<=number) {
      await yieldTask();
      await working.ensure(()=>serial!==actionSerial || working.pages.length>number);
    }
    if (disposed || working!==index || serial!==actionSerial) return;
    pendingPage=null;
    const dest=Math.min(number,working.pages.length-1);
    if (dest<0 || (current && dest===pageNumber)) { scheduleBackground(); return; }
    const previous=current, dir=dest>=pageNumber?1:-1;
    hideBubble(); clearSelection();
    current=takePage(dest); root.insertBefore(current,measure);
    pageNumber=dest; currentAnchor=working.pages[dest].start;
    publish();
    if (animated && previous && !reducedMotion.matches && (!desktop.matches || originY!==undefined)) {
      const turn=new AbortController(); motion=turn;
      try { await textTurns.animateTextTurn(previous,current,dir,{signal:turn.signal,originY}); }
      finally {
        previous.remove();
        if (motion===turn) { motion=null; scheduleBackground(); }
      }
    } else previous?.remove();
    scheduleBackground();
  }
  async function layout() {
    if (disposed) return;
    const {width,height}=getSize();
    if(width<10 || height<20) return;
    const key=[width,height,font].join(':');
    if (key===layoutKey) return;
    layoutKey=key; const rev=++layoutSerial; actionSerial++; pendingPage=null;
    const anchor=currentAnchor, initialPage=current ? pageNumber : Math.max(0, (typeof saved==='number' ? saved : saved.page || 1)-1);
    interrupt(); cancelBackground(); clearSelection(); hideBubble(); cachedPages.clear(); reflowing=true;
    if (index) index.stopped=true;
    const working=makeIndex(src,measure,width,height,font); index=working;
    if (anchor!==null) await working.ensure(()=>working.pages.at(-1)?.end>anchor);
    else await working.ensure(()=>working.pages.length>initialPage);
    if(disposed || rev!==layoutSerial) return;
    pageNumber=anchor!==null ? pageAt(working.pages,anchor) : Math.min(initialPage,working.pages.length-1);
    currentAnchor=anchor!==null ? clamp(anchor,working.pages[pageNumber].start,working.pages[pageNumber].end-1) : working.pages[pageNumber].start;
    const next=makePage(working.pages[pageNumber]);
    if(current) current.replaceWith(next); else root.insertBefore(next,measure);
    current=next; reflowing=false; publish(); scheduleBackground();
  }
  function requestLayout() { cancelAnimationFrame(resizeJob); resizeJob=requestAnimationFrame(()=>layout()); }
  function finishDrag(p, commit) {
    const drag=p.drag;
    if (!drag.sheet) {
      if (commit) show(drag.dest,false);
      else scheduleBackground();
      return;
    }
    if (commit) {
      current=drag.next; pageNumber=drag.dest; currentAnchor=index.pages[pageNumber].start;
      publish();
    }
    drag.sheet.settle(commit).finally(()=>{
      if (motion!==drag.abort) return;
      (commit ? drag.prev : drag.next).remove();
      motion=null; scheduleBackground();
    });
  }
  function hasSelection() {
    const sel=getSelection();
    return sel && !sel.isCollapsed && current?.contains(sel.anchorNode);
  }
  function cancelPointer() {
    const p=endPointer();
    if (p?.drag) finishDrag(p,false);
    if (preview) { preview=null; repaint(); }
    scheduleBackground();
  }
  function pointerDown(e) {
    if (e.target.closest?.('.tr-original-page')) return;
    if (!e.isPrimary) { if (pointer) cancelPointer(); return; }
    if (pointer || !current || reflowing || !e.target.closest?.('.tr-page') || (e.pointerType==='mouse' && e.button!==0)) return;
    cancelBackground(); actionSerial++; pendingPage=null;
    if (motion) cancelMotion();
    const paint=tool==='marker'||tool==='erase', area=root.getBoundingClientRect();
    const gutter=e.clientX-area.left<18 || area.right-e.clientX<18;
    const word=paint&&!gutter ? wordAt(e.clientX,e.clientY) : null;
    suppressClick=0;
    if (e.pointerType==='mouse' && !paint && !gutter) actions.hidden=true;
    pointer={id:e.pointerId,x:e.clientX,y:e.clientY,lastX:e.clientX,lastTime:performance.now(),speed:0,word,gutter,area,
      originX:clamp((e.clientX-area.left)/area.width,0,1),originY:clamp((e.clientY-area.top)/area.height,0,1),
      skip:!paint && hasSelection(),mouse:e.pointerType==='mouse'};
    if(word) { e.preventDefault(); root.setPointerCapture?.(e.pointerId); }
  }
  function startDrag(p,dir) {
    const dest=pageNumber+dir;
    if (dest<0 || (index.done && dest>=index.pages.length)) return false;
    hideBubble(); clearSelection();
    const drag={dir,dest,progress:0};
    p.drag=drag;
    root.setPointerCapture?.(p.id);
    if (!index.pages[dest] || reducedMotion.matches) return true;
    const abort=new AbortController(), next=takePage(dest);
    root.insertBefore(next,measure);
    const sheet=textTurns.beginTextTurn(current,next,dir,{signal:abort.signal,originX:p.originX,originY:p.originY});
    if (sheet) {
      Object.assign(drag,{sheet,next,prev:current,abort});
      motion=abort;
    } else next.remove();
    return true;
  }
  function drawAtContact(p,sample) {
    const drag=p.drag, {left,top,width,height}=p.area;
    const x=clamp((sample.clientX-left)/width,0,1), y=clamp((sample.clientY-top)/height,0,1);
    if (drag.contact?.x===x && drag.contact.y===y) return;
    drag.contact={x,y};
    drag.progress=clamp(drag.dir*(p.originX-x),0,1);
    // This writes transforms only. A second animation-frame queue adds a frame
    // of latency to pointermoves that the browser already aligned to display.
    drag.sheet?.update(drag.progress,drag.contact);
  }
  function pointerMove(e) {
    const p=pointer;
    if (!p || e.pointerId!==p.id) return;
    if (p.word) {
      const r=wordAt(e.clientX,e.clientY); if(!r) return;
      const start=Math.min(p.word.start,r.start),end=Math.max(p.word.end,r.end);
      if (p.paint && preview?.start===start && preview.end===end) return;
      if (Math.hypot(e.clientX-p.x,e.clientY-p.y)<5 && !p.paint) return;
      p.paint=true; preview={start,end}; repaint(); return;
    }
    const sample=e.getCoalescedEvents?.().at(-1) ?? e;
    const dx=sample.clientX-p.x, dy=sample.clientY-p.y, now=performance.now();
    if (!p.drag) {
      if (p.skip || (p.mouse && !p.gutter)) return;
      if (Math.abs(dy)>12 && Math.abs(dy)>Math.abs(dx)) {p.skip=true;return;}
      if (Math.abs(dx)<9 || Math.abs(dx)<Math.abs(dy)*1.4) return;
      if (hasSelection() || !startDrag(p,dx<0?1:-1)) return;
    }
    const d=p.drag;
    if (e.cancelable) e.preventDefault();
    const velocity=-d.dir*(sample.clientX-p.lastX)/Math.max(1,now-p.lastTime);
    p.speed=p.speed*.3+velocity*.7;
    p.lastTime=now; p.lastX=sample.clientX;
    drawAtContact(p,sample);
  }
  function pointerUp(e) {
    if (!pointer || e.pointerId!==pointer.id) return;
    const p=endPointer();
    if (p.word) { suppressClick=Date.now()+450; applyMark(preview || p.word,tool==='erase'); return; }
    if (p.drag) {
      drawAtContact(p,e);
      const distance=p.drag.progress, recent=performance.now()-p.lastTime<140;
      suppressClick=Date.now()+450;
      const commit=distance>=.52 || (distance>=.31 && (!recent || p.speed>-.45)) || (distance>=.12 && recent && p.speed>.5);
      finishDrag(p,commit);
      return;
    }
    if (p.mouse) {
      clearTimeout(actionTimer);
      actionTimer=setTimeout(updateActions,90);
    }
    if (p.mouse && tool==='dictionary' && (Math.abs(e.clientX-p.x)>3 || Math.abs(e.clientY-p.y)>3)) {
      const serial=actionSerial;
      requestAnimationFrame(()=>{
        if (disposed || serial!==actionSerial || tool!=='dictionary' || pointer) return;
        const range=readRange();
        if (!range) return;
        const words=src.text.slice(range.start,range.end).matchAll(wordsPattern);
        if (!words.next().done && !words.next().done) void study(range);
      });
    }
    scheduleBackground();
    if (p.skip || hasSelection() || (p.mouse && !p.gutter)) return;
    const dx=e.clientX-p.x, dy=e.clientY-p.y;
    if (Math.abs(dx)<Math.min(58,p.area.width*.17) || Math.abs(dx)<Math.abs(dy)*1.5) return;
    suppressClick=Date.now()+450;
    show(pageNumber+(dx<0?1:-1),true,p.originY);
  }
  on(root,'pointerdown',pointerDown);
  on(root,'pointermove',pointerMove);
  on(document,'pointerup',pointerUp);
  on(root,'pointercancel',e=>{ if (pointer?.id===e.pointerId) cancelPointer(); });
  on(root,'lostpointercapture',e=>{ if (pointer?.id===e.pointerId && !root.hasPointerCapture(e.pointerId)) cancelPointer(); });
  on(document,'visibilitychange',()=>{
    if (document.hidden) { interrupt(); cancelBackground(); }
    else scheduleBackground();
  });
  on(root,'click',e=>{
    if(tool!=='dictionary' || Date.now()<suppressClick || readRange() || !current?.contains(e.target)) return;
    const r=wordAt(e.clientX,e.clientY); if(r) study(r,true);
  });
  let wheelAt=0, wheelDelta=0, wheelTurn=0;
  on(root,'wheel',e=>{
    if (!desktop.matches || e.ctrlKey || e.metaKey || pointer || hasSelection() || e.target.closest?.('button')) return;
    const change=Math.abs(e.deltaY)>=Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!change) return;
    e.preventDefault();
    const now=performance.now();
    if (now-wheelAt>180 || Math.sign(wheelDelta)!==Math.sign(change)) wheelDelta=0;
    wheelAt=now;
    wheelDelta+=change*(e.deltaMode===0?1:40);
    if (Math.abs(wheelDelta)<45 || now-wheelTurn<260) return;
    wheelTurn=now;
    wheelDelta=0;
    show((pendingPage??pageNumber)+Math.sign(change),false);
  },{passive:false});
  const observer=typeof ResizeObserver==='function' ? new ResizeObserver(requestLayout) : null;
  observer?.observe(root); on(window,'resize',requestLayout);
  const controller = {
    next:()=>show((pendingPage??pageNumber)+1),prev:()=>show((pendingPage??pageNumber)-1),goTo:n=>show(Number(n)-1),
    async getContents() {
      let working=index;
      if (!working) { await layout(); working=index; }
      if(!working) return [];
      await working.ensure(()=>false);
      if(disposed || working!==index) return [];
      publish();
      return src.chapters.map(chapter=>({title:chapter.title, page:pageAt(working.pages,chapter.start)+1}));
    },
    setFontSize(px) {
      const n=clamp(Number(px)||23,16,44); if(n===font) return;
      font=n; root.style.setProperty('--tr-font-size',n+'px'); requestLayout();
    },
    fit:()=>requestLayout(),
    setTool(mode,newColor,applyExisting=false) {
      const r=readRange() || activeRange;
      interrupt(); scheduleBackground();
      if (colors[newColor]) color=newColor;
      tool=['read','marker','erase','dictionary'].includes(mode)?mode:'read'; suppressClick=0;
      root.dataset.tool=tool;
      if (r && applyExisting && (tool==='marker'||tool==='erase')) applyMark(r,tool==='erase');
      else if(r && applyExisting && tool==='dictionary') study(r);
      else {clearSelection();hideBubble();}
    },
    setTheme(theme) {root.dataset.theme=theme || 'day';},
    back() {
      if (!actions.hidden || !bubble.hidden || readRange()) { clearSelection();hideBubble();return true; }
      return false;
    },
    destroy() {
      if(disposed) return;
      disposed=true; layoutSerial++; actionSerial++; if(index) index.stopped=true;
      observer?.disconnect(); events.abort(); interrupt(); cancelBackground(); cachedPages.clear();
      cancelAnimationFrame(resizeJob); clearSelection(); hideBubble(); root.remove();
    },
  };
  if(ctx.signal?.aborted) controller.destroy();
  else ctx.signal?.addEventListener('abort',controller.destroy,{once:true});
  await layout(); if(!current && !disposed) { await raf(); await layout(); }
  return controller;
}
