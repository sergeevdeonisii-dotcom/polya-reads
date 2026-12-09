// A previously installed reader may still control this tab. The new entry waits
// for its replacement before importing the modules that the old reader cached.
const service = navigator.serviceWorker;
let registration;
let checking;
let lastCheck = 0;

function controllerRelease(worker) {
  if (!worker) return Promise.resolve(null);
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = value => { clearTimeout(timer); channel.port1.close(); resolve(value); };
    const timer = setTimeout(() => finish(null), 650);
    channel.port1.onmessage = ({data}) => finish(data?.release ? data : null);
    try { worker.postMessage({type:'release'}, [channel.port2]); }
    catch { finish(null); }
  });
}

function checkUpdate(force = false) {
  if (!registration || !navigator.onLine || checking || (!force && Date.now() - lastCheck < 60000)) return checking;
  lastCheck = Date.now();
  checking = registration.update().catch(() => undefined).finally(() => { checking = null; });
  return checking;
}

// Boot may wait for a new worker. A shelf or reader already on screen never
// goes through this gate again, even if another window installs an update.
async function settleUpdate() {
  let timer;
  try {
    await Promise.race([checkUpdate(true), new Promise(resolve => { timer = setTimeout(resolve, 3500); })]);
  } finally { clearTimeout(timer); }
  const next = registration?.installing || registration?.waiting || registration?.active;
  if (!next || ['activated','redundant'].includes(next.state)) return;
  await new Promise(resolve => {
    const finish = () => { clearTimeout(timeout); next.removeEventListener('statechange', changed); resolve(); };
    const changed = () => { if (['activated','redundant'].includes(next.state)) finish(); };
    // Keep an installed offline edition usable on a stalled connection.
    const timeout = setTimeout(finish, 20000);
    next.addEventListener('statechange', changed);
    changed();
  });
}

function awaitUpdatedController() {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = error => {
      if (done) return;
      done = true;
      service.removeEventListener('controllerchange', probe);
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    const probe = async () => { if (await controllerRelease(service.controller)) finish(); };
    const timer = setTimeout(() => finish(Error('Для первого обновления полки нужно подключение к интернету.')), 25000);
    service.addEventListener('controllerchange', probe);
    probe();
  });
}

async function start() {
  if (service) {
    const previous = service.controller;
    const before = await controllerRelease(previous);
    try {
      const scope = new URL('.',document.baseURI).href;
      registration = await service.getRegistration(scope);
      if (registration?.scope !== scope || registration.updateViaCache !== 'none') {
        registration = await service.register('./sw.js', {updateViaCache:'none'});
      }
    } catch (error) {
      if (previous && !before) throw error;
    }
    // Install first visits in the background. Readers with a compatible worker
    // can open their saved catalogue immediately, including offline.
    if (previous && !before) {
      const active = awaitUpdatedController();
      checkUpdate(true);
      await active;
      // Reload the HTML too: legacy workers can supply old stylesheets.
      location.reload();
      return;
    }
    if (previous && registration && navigator.onLine) {
      await settleUpdate();
      const current = await controllerRelease(service.controller);
      const shell = document.querySelector('meta[name="polya-shell"]')?.content;
      if (current && (before.release !== current.release || (shell && current.shell && current.shell !== shell))) {
        location.reload();
        return;
      }
    } else if (!previous) checkUpdate();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });
    window.addEventListener('online', () => checkUpdate(true));
    window.addEventListener('pageshow', event => { if (event.persisted) checkUpdate(); });
    window.addEventListener('polya-check-update', () => checkUpdate(true));
  }
  await import('./main.js?app=02d6d3f7766ae2a8');
}

start().catch(() => {
  const host = document.querySelector('#app');
  const message = document.createElement('p');
  message.textContent = 'Не удалось обновить библиотеку. Проверь подключение к интернету.';
  const retry = document.createElement('button');
  retry.textContent = 'Обновить полку';
  retry.onclick = () => location.reload();
  host.replaceChildren(message, retry);
});
