// Both book formats use the same fold. The text edition supplies one page of
// laid-out HTML, so the text stays sharp at the WebView's native pixel ratio.
const activeTurns = new WeakMap();

function printCopy(page) {
  const copy = page.cloneNode(true);
  copy.removeAttribute('id');
  for (const el of copy.querySelectorAll('[id]')) el.removeAttribute('id');
  return copy;
}

export function beginTextTurn(currentPage, newPage, direction, {signal, originY = .8, originX} = {}) {
  const parent = currentPage.parentElement, api = window.PolyaPaperFold;
  if (!parent || newPage.parentElement !== parent || !api || signal?.aborted || document.hidden ||
      matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
  activeTurns.get(parent)?.();
  const width = currentPage.offsetWidth, height = currentPage.offsetHeight;
  if (!width || !height || currentPage === newPage) return null;
  const backward = direction < 0;
  const printed = backward ? newPage : currentPage;
  const flat = backward ? currentPage : newPage;
  const originalZ = flat.style.zIndex;
  const host = api.overlay();
  host.dataset.pageFold = backward ? 'backward' : 'forward';
  const paper = getComputedStyle(printed).backgroundColor;
  const fold = new api.PaperFold(host,width,height,originY > 1 ? originY / height : originY,paper,originX);
  fold.face.append(printCopy(printed));
  fold.bleed.append(printCopy(printed));
  flat.style.zIndex = '1';
  let progress = 0, closed = false, settling = false;
  let complete;
  const done = new Promise(resolve => { complete = resolve; });
  const fraction = p => backward ? 1-p : p;
  fold.draw(fraction(0));
  parent.append(host);

  function finish() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort',finish);
    document.removeEventListener('visibilitychange',visibility);
    fold.destroy(); host.remove();
    flat.style.zIndex = originalZ;
    if (activeTurns.get(parent) === finish) activeTurns.delete(parent);
    complete();
  }
  function visibility() { if (document.hidden) finish(); }
  activeTurns.set(parent, finish);
  signal?.addEventListener('abort',finish,{once:true});
  document.addEventListener('visibilitychange',visibility);
  return {
    update(value,contact) {
      if (closed || settling) return;
      progress = Math.min(1,Math.max(0,Number(value)||0));
      fold.draw(fraction(progress),contact);
    },
    settle(commit) {
      if (closed || settling) return done;
      settling = true;
      const end = commit ? 1 : 0;
      const distance = Math.abs(end - progress);
      if (distance < .005) finish();
      else {
        const duration = Math.max(75, (commit ? 250 : 170) * distance);
        fold.settle(fraction(progress),fraction(end),duration).then(finish);
      }
      return done;
    },
    cancel: finish
  };
}

export function animateTextTurn(currentPage, newPage, direction, {signal, originY, progress = 0} = {}) {
  const turn = beginTextTurn(currentPage,newPage,direction,{signal,originY});
  if (!turn) return Promise.resolve();
  turn.update(progress);
  return turn.settle(true);
}
