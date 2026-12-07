const INTERVALS = [1, 3, 7, 14, 30];
const DAY = 86400000;
const MODES = ['Слово → перевод', 'Перевод → слово', 'Пропуск в предложении'];
const PROGRESS = 'review.progress';
const LETTER = /[\p{L}\p{M}\p{N}_]/u;
const JOINER = /['’‘ʼ＇\p{Pd}]/u;
const MEANING = /[\p{L}\p{N}]/u;

function text(value) { return String(value ?? '').normalize('NFC').trim(); }

function withoutAnswer(haystack, answer) {
  const phrase = text(answer), sample = text(haystack);
  if (!phrase || !sample) return sample;
  const tokens = phrase.split(/([\s\p{Z}]+|['’‘ʼ＇]|\p{Pd})/u).filter(Boolean);
  const pattern = tokens.map(token => {
    if (/^[\s\p{Z}]/u.test(token)) return '[\\s\\p{Z}]+';
    if (/^\p{Pd}$/u.test(token)) return '\\p{Pd}';
    if (JOINER.test(token)) return "['’‘ʼ＇]";
    return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return sample.replace(new RegExp(pattern, 'giu'), (match, pos) => {
    const before = Array.from(sample.slice(0, pos)).slice(-2);
    const after = Array.from(sample.slice(pos + match.length)).slice(0, 2);
    if ((before.length && LETTER.test(before.at(-1))) || (after.length && LETTER.test(after[0])))
      return match;
    if ((before.length === 2 && JOINER.test(before[1]) && LETTER.test(before[0])) ||
        (after.length === 2 && JOINER.test(after[0]) && LETTER.test(after[1]))) return match;
    return '[…]';
  });
}

export function reviewPrompt(mode, entry) {
  if (!mode) return ['Вспомни значение', text(entry.word)];
  const context = text(entry.context);
  const cloze = withoutAnswer(context, entry.word);
  const meaning = withoutAnswer(entry.translation, entry.word);
  const hasCloze = cloze !== context && MEANING.test(cloze);
  if (mode === 2 && hasCloze) return ['Вставь пропущенное слово или фразу', cloze];
  if (MEANING.test(meaning)) return [mode === 2 ? 'Вспомни слово по переводу' : 'Вспомни английское слово или фразу', meaning];
  if (hasCloze) return ['Вспомни слово по предложению', cloze];
  return ['Для этой карточки пока нет подсказки', 'Открой ответ и добавь перевод'];
}

export function nextReview(previous, remembered, now = Date.now()) {
  if (!remembered) return {stage: 0, dueAt: now, reviewedAt: now};
  if (previous?.dueAt > now) return previous;
  const pastStage = Math.max(0, Math.trunc(Number(previous?.stage) || 0));
  const stage = Math.min(pastStage + 1, INTERVALS.length);
  return {stage, dueAt: now + INTERVALS[stage - 1] * DAY, reviewedAt: now};
}

function shuffled(ids) {
  const result = [...ids];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function node(tag, name, value) {
  const item = document.createElement(tag);
  if (name) item.className = name;
  if (value !== undefined) item.textContent = value;
  return item;
}
function button(name, label, click) {
  const item = node('button', name, label);
  item.type = 'button';
  item.addEventListener('click', click);
  return item;
}
function stylesheet() {
  const href = new URL('./flashcards.css', import.meta.url).href;
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some(l => l.href === href)) return;
  const css = document.createElement('link');
  css.rel = 'stylesheet'; css.href = href; document.head.append(css);
}

/** Mount the selected deck. Session queue, card side and mode survive reopening. */
export function openFlashcards(host, ctx, {words, deckId, focusId, onExit, onChange}) {
  stylesheet();
  const {state} = ctx;
  const key = 'review.deck.' + deckId;
  const entries = new Map(words.map(w => [String(w.id), w]));
  const ids = [...entries.keys()];
  const panel = node('section', 'fc-screen');
  const scroll = node('div', 'fc-scroll');
  scroll.append(panel); host.replaceChildren(scroll);
  let session, editing = false, disposed = false, busy = false, observer, animationTimer = 0;
  const getSession = () => state.getPref(key, null);
  const schedule = () => state.getPref(PROGRESS, {}) || {};
  const motion = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const validIds = values => [...new Set((Array.isArray(values) ? values : []).map(String).filter(x => entries.has(x)))];
  function persist() {
    session.revision = (session.revision || 0) + 1;
    state.setPref(key, session);
  }
  // Grade and queue are stored under different preferences. Retain the scheduling
  // change in the queue until both writes finish; reapplying it is idempotent.
  function finishGrade() {
    const patch = session.grade;
    if (!patch) return;
    const progress = schedule();
    if (entries.has(patch.id) && !(progress[patch.id]?.reviewedAt > patch.value.reviewedAt)) {
      state.setPref(PROGRESS, {...progress, [patch.id]: patch.value});
    }
    delete session.grade;
    persist();
  }
  function restore(raw) {
    session = {...raw};
    finishGrade();
    session.queue = validIds(session.queue);
    session.credited = validIds(session.credited).filter(x => !session.queue.includes(x));
    session.order = validIds(session.order);
    const existing = new Set(session.order);
    session.order.push(...ids.filter(x => !existing.has(x)));
    session.mode = [0,1,2].includes(session.mode) ? session.mode : 0;
    if (!entries.has(session.current)) {
      session.current = session.queue[0] ?? null;
      session.revealed = false;
    }
    if (session.queue.length && session.summary) {
      session.summary = false; session.current = session.queue[0]; session.revealed = false;
    }
  }
  function dueCards() {
    const progress = schedule(), now = Date.now();
    return ids.filter(id => !(progress[id]?.dueAt > now));
  }
  function start(all) {
    const queue = shuffled(all ? ids : dueCards());
    session.queue = queue;
    session.credited = [];
    session.order = queue.concat(ids.filter(id => !queue.includes(id)));
    session.current = queue[0] ?? null;
    session.revealed = false;
    session.summary = !queue.length;
    persist();
  }
  restore(getSession());
  if (focusId != null && entries.has(String(focusId))) {
    session.current = String(focusId); session.revealed = false; session.summary = false;
    persist();
  } else if (!session.queue.length) start(false);
  else {
    if (!session.queue.includes(session.current)) {
      session.current = session.queue[0];
      session.revealed = false;
    }
    persist();
  }

  function fresh() {
    const current = getSession();
    if (!current || current.revision === session.revision) return true;
    restore(current); render(); return false;
  }
  function syncWords(event) {
    if (disposed || (event.key !== null && !event.key.includes(':word:'))) return;
    const updated = state.getWords().filter(word => String(word.deckNumber || 1) === String(deckId));
    if (updated.length === entries.size && updated.every(word => entries.get(String(word.id)) === word)) return;
    const previous = session.current;
    entries.clear(); ids.length = 0;
    for (const word of updated) { const id = String(word.id); entries.set(id,word); ids.push(id); }
    restore(getSession());
    if (previous && !entries.has(previous)) persist();
    if (editing && entries.has(previous)) return;
    editing = false;
    render();
  }
  window.addEventListener('storage', syncWords);
  function focusCard() { panel.querySelector('.fc-card')?.focus({preventScroll:true}); }
  function flip() {
    if (busy || disposed || !fresh()) return;
    const keepFocus = panel.querySelector('.fc-card') === document.activeElement;
    session.revealed = !session.revealed; persist(); render('flip');
    if (keepFocus) focusCard();
  }
  function navigate(forward) {
    if (busy || disposed || !fresh()) return;
    const index = session.order.indexOf(session.current) + (forward ? 1 : -1);
    if (index < 0 || index >= session.order.length) return;
    const keepFocus = panel.contains(document.activeElement);
    session.current = session.order[index]; session.revealed = false; persist(); render(forward ? 'next' : 'prev');
    if (keepFocus) focusCard();
  }
  function answer(remembered, card, feedback) {
    if (busy || disposed || !fresh()) return;
    const id = session.current;
    if (!session.queue.includes(id)) return;
    const keepFocus = card === document.activeElement;
    busy = true;
    const value = nextReview(schedule()[id], remembered);
    session.queue = session.queue.filter(x => x !== id);
    if (remembered) session.credited.push(id); else session.queue.push(id);
    session.current = session.queue[0] ?? id;
    session.revealed = false;
    session.summary = !session.queue.length;
    session.grade = {id, value};
    persist(); finishGrade(); onChange?.();
    const finish = () => {
      if (disposed) return;
      busy = false; render('in');
      if (keepFocus) focusCard();
    };
    if (!motion()) { finish(); return; }
    showFeedback(feedback, remembered);
    card.style.transition = 'transform 170ms ease-out,opacity 170ms ease-out';
    card.style.transform = 'translateX(' + (remembered ? '110%' : '-110%') + ') rotate(' + (remembered ? 7 : -7) + 'deg)';
    card.style.opacity = '.76';
    animationTimer = setTimeout(finish, 176);
  }
  function showFeedback(feedback, right) {
    feedback.hidden = false;
    feedback.dataset.direction = right ? 'right' : 'left';
    feedback.textContent = right ? 'Знаю' : 'Не знаю';
  }
  function edit(entry) {
    editing = true; observer?.disconnect(); panel.replaceChildren();
    const sheet = node('form', 'fc-edit');
    sheet.append(node('h2','',entry.word));
    const label = node('label','','Перевод или заметка'), field = node('textarea');
    label.append(field); field.value = entry.translation || ''; sheet.append(label);
    const confirm = node('button', 'fc-action fc-primary fc-full', 'Сохранить'); confirm.type = 'submit';
    sheet.append(confirm, button('fc-action fc-full','Отмена', () => { editing = false; render(); }));
    sheet.addEventListener('submit', event => {
      event.preventDefault();
      const current = state.getWords().find(w => String(w.id) === String(entry.id));
      if (current) {
        const saved = state.saveWord({...current, translation: field.value.trim()});
        entries.set(String(entry.id), saved); onChange?.();
      }
      editing = false; render();
    });
    panel.append(sheet); field.focus();
  }
  function summary() {
    const due = dueCards(), progress = schedule();
    const card = node('div','fc-summary');
    if (!ids.length) {
      card.append(node('h2','','Пока нет карточек'), node('p','fc-muted','Сохрани слово из книги, чтобы начать тренировку.'));
    } else {
      card.append(node('h2','',due.length ? 'Подход завершён' : 'На сегодня всё'));
      if (due.length) {
        card.append(node('p','fc-muted','Можно перейти к следующей группе слов.'));
      } else {
        const next = ids.reduce((min,id) => Math.min(min, progress[id]?.dueAt || Infinity), Infinity);
        if (Number.isFinite(next)) {
          const date = new Intl.DateTimeFormat('ru', {day:'numeric', month:'long',hour:'2-digit',minute:'2-digit'}).format(next);
          card.append(node('p','fc-muted','Следующее повторение — ' + date));
        }
      }
    }
    panel.append(card);
    if (due.length) panel.append(button('fc-action fc-primary fc-full','Ещё один подход', () => { start(false); render(); }));
    if (ids.length) {
      panel.append(button('fc-action fc-full' + (due.length ? '' : ' fc-primary'),'Повторить всё', () => { start(true); render(); }));
      panel.append(button('fc-action fc-full','Листать словарь', () => {
        session.current = session.current ?? session.order[0]; session.summary = false; session.revealed = false;
        persist(); render();
      }));
    }
    panel.append(button('fc-action fc-full','В словарь',onExit));
  }
  function cardActions(card, feedback, pending) {
    let active = null, suppressClick = false;
    function resetDrag() {
      if (busy) return;
      card.style.transition = motion() ? 'transform 140ms ease-out' : '';
      card.style.transform = ''; feedback.hidden = true;
    }
    function cancel() {
      if (!active) return;
      active = null; suppressClick = true; resetDrag();
    }
    card.addEventListener('pointerdown', event => {
      if (busy || event.button !== 0 || event.target.closest('button,textarea,select')) return;
      if (!event.isPrimary || active) { cancel(); return; }
      active = {id:event.pointerId, x:event.clientX, y:event.clientY, axis:''}; suppressClick = false;
      card.style.transition = ''; card.setPointerCapture?.(event.pointerId);
    });
    card.addEventListener('pointermove', event => {
      if (active?.id !== event.pointerId) return;
      const dx = event.clientX-active.x, dy = event.clientY-active.y;
      if (!active.axis) {
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)*1.4) active.axis = 'x';
        else if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) active.axis = 'y';
      }
      if (active.axis) suppressClick = true;
      if (active.axis === 'x' && pending) {
        const rotation = 8 * Math.min(1,Math.max(-1,dx/card.offsetWidth));
        card.style.transform = 'translateX('+dx+'px) rotate('+rotation+'deg)';
        showFeedback(feedback, dx > 0);
      }
    });
    card.addEventListener('pointercancel', cancel); card.addEventListener('lostpointercapture', cancel);
    card.addEventListener('pointerup', event => {
      if (active?.id !== event.pointerId) return;
      const dx = event.clientX-active.x, dy = event.clientY-active.y;
      const horizontal = active.axis !== 'y' && Math.abs(dx) > Math.abs(dy)*1.15;
      const threshold = pending ? Math.min(96,Math.max(46,card.offsetWidth*.24)) : 42;
      active = null;
      if (horizontal && Math.abs(dx) >= threshold) {
        suppressClick = true;
        if (pending) answer(dx > 0, card, feedback); else navigate(dx < 0);
      } else if (card.dataset.scrollable !== 'true' && Math.abs(dy) >= 46 && Math.abs(dy) > Math.abs(dx)*1.25) {
        suppressClick = true; flip();
      } else { if (Math.max(Math.abs(dx),Math.abs(dy)) > 8) suppressClick = true; resetDrag(); }
    });
    card.addEventListener('click', event => {
      if (event.target.closest('button')) return;
      if (suppressClick) { suppressClick = false; return; }
      flip();
    });
    card.addEventListener('keydown', event => {
      if (event.target !== card || event.altKey || event.ctrlKey || event.metaKey) return;
      if (!['Enter',' ','ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (pending) answer(event.key === 'ArrowRight',card,feedback); else navigate(event.key === 'ArrowRight');
      } else flip();
    });
    if (pending) {
      const accessibility = node('div','fc-access');
      accessibility.append(button('fc-sr-action','Не знаю',() => answer(false, card, feedback)),
        button('fc-sr-action','Знаю',() => answer(true, card, feedback)));
      return accessibility;
    }
    return null;
  }
  function render(effect) {
    if (disposed) return;
    observer?.disconnect(); observer = null;
    panel.replaceChildren();
    panel.append(button('fc-back','‹  Колода ' + deckId, onExit), node('h1','','Карточки'));
    scroll.scrollTop = 0;
    const entry = entries.get(session.current);
    if (!entry || session.summary) { summary(); return; }
    const currentId = session.current, remaining = session.queue.length, completed = session.credited.length;
    const pending = session.queue.includes(currentId);
    if (remaining) {
      const total = completed + remaining;
      panel.append(node('p','fc-muted','Пройдено '+completed+' из '+total));
      const bar = node('progress','fc-meter'); bar.max=total; bar.value=completed; bar.setAttribute('aria-label','Пройдено карточек'); panel.append(bar);
    } else panel.append(node('p','fc-muted','Свободный просмотр'));
    const label = node('label','fc-mode','Режим · '), select = node('select');
    MODES.forEach((value,i) => {const option=node('option','',value); option.value=String(i); select.append(option);});
    select.value = String(session.mode); select.setAttribute('aria-label','Режим тренировки');
    select.addEventListener('change', () => { session.mode = Number(select.value); session.revealed = false; persist(); render(); panel.querySelector('select')?.focus(); });
    label.append(select); panel.append(label);
    const ordinal = session.order.indexOf(currentId), nav = node('div','fc-nav');
    const previous = button('','‹',() => navigate(false)), next = button('','›',() => navigate(true));
    previous.disabled = ordinal <= 0; next.disabled = ordinal >= session.order.length-1;
    previous.setAttribute('aria-label','Предыдущая карточка'); next.setAttribute('aria-label','Следующая карточка');
    nav.append(previous,node('span','fc-ordinal','Карточка '+(ordinal+1)+' из '+session.order.length),next);
    panel.append(nav);
    const wrap = node('div','fc-wrap'), card = node('div','fc-card'), feedback=node('div','fc-feedback');
    let editWordButton = null;
    card.tabIndex = 0; card.setAttribute('role','button'); card.setAttribute('aria-pressed',String(session.revealed));
    card.setAttribute('aria-keyshortcuts','Enter Space ArrowLeft ArrowRight');
    feedback.hidden = true; feedback.setAttribute('aria-hidden','true');
    if (session.revealed) {
      card.append(node('p','fc-hint','Ответ'),node('p','fc-face' + (entry.word.length>32 ? ' fc-long' : ''),entry.word));
      if (entry.translation) card.append(node('p','fc-translation',entry.translation));
      if (!MEANING.test(withoutAnswer(entry.translation, entry.word))) {
        editWordButton = button('fc-action fc-full',entry.translation ? 'Изменить перевод' : 'Добавить перевод',() => edit(entry));
      }
      if (entry.context) card.append(node('p','fc-example',entry.context));
      if (entry.bookTitle) card.append(node('p','fc-source',entry.bookTitle + (entry.page ? ', стр. '+entry.page : '')));
    } else {
      const [hint,face] = reviewPrompt(session.mode,entry);
      card.dataset.centered = String(face.length<=45);
      card.append(node('p','fc-hint',hint),node('p','fc-face'+(face.length>32 ? ' fc-long' : ''),face));
    }
    const screenReaderActions = cardActions(card,feedback,pending);
    wrap.append(feedback,card); panel.append(wrap);
    panel.append(node('p','fc-help', pending ? '← Не знаю   ·   Тап — переворот   ·   Знаю →' : '← Вперёд   ·   Тап — переворот   ·   Назад →'));
    if (screenReaderActions) panel.append(screenReaderActions);
    if (editWordButton) panel.append(editWordButton);
    if (!pending) panel.append(button('fc-action fc-full fc-primary','Учить эту карточку',() => {
      if (!fresh()) return;
      if (!session.queue.length) session.credited = [];
      session.credited = session.credited.filter(id => id !== currentId);
      session.queue.push(currentId); session.revealed = false; persist(); render();
    }));
    if (!remaining) panel.append(button('fc-action fc-full','К повторениям',() => {session.summary = true; session.revealed=false; persist(); render();}));
    if (effect && motion() && card.animate) {
      const initial = effect === 'flip' ? 'rotateX(10deg)' : effect === 'in' ? 'scale(.97)' : 'translateX('+(effect==='next' ? 16 : -16)+'px)';
      card.animate([{transform:initial,opacity:.8},{transform:'none',opacity:1}],{duration:145,easing:'ease-out'});
    }
    function checkScroll() { card.dataset.scrollable = String(scroll.scrollHeight > scroll.clientHeight+6); }
    checkScroll();
    if (window.ResizeObserver) {
      observer = new ResizeObserver(checkScroll); observer.observe(scroll); observer.observe(panel);
    }
  }
  render();
  return {
    back() { if (editing) {editing=false; render();} else onExit?.(); return true; },
    destroy() { disposed=true; clearTimeout(animationTimer); observer?.disconnect(); window.removeEventListener('storage',syncWords); scroll.remove(); }
  };
}
