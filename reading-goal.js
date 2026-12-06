const minute = 60_000;
const pulse = 5_000;
const durations = [5, 10, 15, 20, 0];

function localDay(time) {
  const date = new Date(time);
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
}

function element(tag, name, text) {
  const node = document.createElement(tag);
  node.className = name;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createReadingGoal(ctx, sheets) {
  const store = ctx.state;
  let target = store.getPref('goal.minutes', 10);
  if (!durations.includes(target)) target = 10;
  let record = store.getPref('goal.today', null);
  let reading = false, suspended = false, disposed = false, storageFailed = false;
  let timer = null, midnightTimer = null, entry = null;
  let startWall = null, startTick = null;
  const tg = window.Telegram?.WebApp;
  const hostVisibility = Boolean(tg?.isVersionAtLeast?.('8.0'));
  let telegramActive = !hostVisibility || tg.isActive !== false;
  const listeners = new AbortController();
  const listen = (on, event, fn) => on.addEventListener(event, fn, {signal:listeners.signal});

  function write(key, value) {
    try { store.setPref(key, value); }
    catch {
      if (!storageFailed) ctx.toast?.('Не удалось сохранить цель на этом устройстве.');
      storageFailed = true;
    }
  }

  function today(now) {
    const day = localDay(now);
    if (!storageFailed) record = store.getPref('goal.today', null);
    if (!record || record.date !== day || !Number.isFinite(record.ms) || record.ms < 0 ||
        !Number.isFinite(record.end)) return {date:day, ms:0, end:0};
    return record;
  }

  function tick() {
    if (startWall === null) return;
    const now = Date.now(), counter = performance.now();
    const midnight = new Date(now); midnight.setHours(0,0,0,0);
    const current = today(now);
    // Clip delayed timers after sleep, and only credit the part of an interval
    // not already recorded by another visible window of the same user's reader.
    const elapsed = Math.max(0, Math.min(counter-startTick, now-startWall, pulse*2,
      now-midnight.getTime(), now-current.end));
    if (elapsed > 0) {
      record = {date:current.date, ms:current.ms+elapsed, end:now};
      write('goal.today', record);
    }
    startWall = now; startTick = counter;
  }

  function sync() {
    const eligible = reading && !document.hidden && !suspended && telegramActive;
    if (eligible && timer === null) {
      startWall = Date.now(); startTick = performance.now();
      timer = window.setInterval(tick, pulse);
    } else if (!eligible && timer !== null) {
      tick();
      clearInterval(timer); timer = null; startWall = startTick = null;
    }
    paint();
  }

  function paint() {
    if (!entry) return;
    const elapsed = today(Date.now()).ms;
    const n = Math.floor(elapsed / minute);
    const done = target > 0 && n >= target;
    entry.button.dataset.done = String(done);
    entry.button.setAttribute('aria-label', target
      ? 'Цель чтения. Сегодня '+n+' из '+target+' минут. '+(done?'Цель выполнена. ':'')+'Изменить цель.'
      : 'Цель чтения выключена. Сегодня '+n+' мин. Выбрать цель.');
    entry.label.textContent = done ? 'Цель выполнена' : 'Цель чтения';
    entry.amount.textContent = target ? n+' / '+target+' мин' : 'Без цели';
    entry.track.hidden = target === 0;
    if (target) entry.fill.style.width = Math.min(100, elapsed / (target*minute) * 100)+'%';
  }

  function renderAtMidnight() {
    clearTimeout(midnightTimer);
    if (!entry || disposed) return;
    const next = new Date(); next.setHours(24,0,0,30);
    midnightTimer = window.setTimeout(()=>{ paint();renderAtMidnight(); },Math.max(30,next.getTime()-Date.now()));
  }

  function edit() {
    const sheet = sheets.show('Цель чтения');
    const body = element('div','goal-options');
    const n = Math.floor(today(Date.now()).ms / minute);
    body.append(element('p','goal-today','Сегодня прочитано: '+n+' мин.'));
    const options = element('div','goal-durations');
    options.setAttribute('role','group');
    options.setAttribute('aria-label','Минут чтения в день');
    for (const duration of durations) {
      const option = element('button','goal-choice',duration ? duration+' мин' : 'Без цели');
      option.type='button';
      option.setAttribute('aria-pressed',String(target===duration));
      option.onclick=()=>{
        target=duration; write('goal.minutes',duration);paint();sheet.dismiss();
      };
      options.append(option);
    }
    body.append(options);sheet.inner.append(body);
  }

  function mount(container) {
    if (disposed) return;
    entry?.button.remove();
    const button = element('button','goal-card'); button.type='button';
    const symbol = element('span','goal-symbol');
    symbol.setAttribute('aria-hidden','true');
    const label = element('span','goal-label','Цель чтения');
    const amount = element('span','goal-amount');
    const arrow = element('span','goal-chevron');arrow.setAttribute('aria-hidden','true');
    const track = element('span','goal-track'), fill = element('span','goal-fill');
    track.setAttribute('aria-hidden','true');
    track.append(fill); button.append(symbol,label,amount,arrow,track);button.onclick=edit;
    container.append(button);entry = {button,label,amount,track,fill};
    paint();renderAtMidnight();
  }

  const pause = ()=>{suspended=true;sync();};
  const resume = ()=>{suspended=false;sync();renderAtMidnight();};
  const activate = ()=>{telegramActive=true;sync();};
  const deactivate = ()=>{telegramActive=false;sync();};
  listen(document,'visibilitychange',sync);
  listen(document,'freeze',pause);listen(document,'resume',resume);
  listen(window,'pagehide',pause);listen(window,'pageshow',resume);
  listen(window,'storage',()=>{
    const saved=store.getPref('goal.minutes',10);
    if(durations.includes(saved)) target=saved;
    paint();
  });
  if (hostVisibility) { tg.onEvent('activated',activate);tg.onEvent('deactivated',deactivate); }
  return {
    mount,
    reading(value) { if (!disposed) { reading=Boolean(value);sync(); } },
    destroy() {
      if (disposed) return;
      reading=false;sync();disposed=true;
      clearTimeout(midnightTimer);listeners.abort();entry?.button.remove();entry=null;
      if (hostVisibility) {tg.offEvent('activated',activate);tg.offEvent('deactivated',deactivate);}
    }
  };
}
