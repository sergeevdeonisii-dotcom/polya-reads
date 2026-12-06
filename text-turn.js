// The front remains the real, laid-out page. Its folded half is reflected
// in the moving crease, with a narrow band of light on the paper's back.
const activeTurns = new WeakMap();

function paperColor(page) {
  for (let node = page; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color && color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') return color;
  }
  return '#fbfaf5';
}

function surface() {
  const node = document.createElement('div');
  node.setAttribute('aria-hidden', 'true');
  node.setAttribute('inert', '');
  Object.assign(node.style, {
    position: 'absolute', inset: '0', margin: '0', pointerEvents: 'none',
    transformOrigin: '0 0', userSelect: 'none', overflow: 'hidden'
  });
  return node;
}

export function beginTextTurn(currentPage, newPage, direction, {signal, originY = .82} = {}) {
  const parent = currentPage.parentElement;
  if (!parent || newPage.parentElement !== parent || currentPage === newPage) return null;
  activeTurns.get(parent)?.();
  if (signal?.aborted || document.hidden || !currentPage.animate ||
      matchMedia('(prefers-reduced-motion: reduce)').matches) return null;

  const width = currentPage.offsetWidth, height = currentPage.offsetHeight;
  if (!width || !height) return null;
  const grip = Math.max(0, Math.min(1, originY > 1 ? originY / height : originY));
  const angle = (.12 + .25 * Math.abs(2 * grip - 1)) * (grip < .5 ? -1 : 1);
  const nx = Math.cos(angle) * (direction < 0 ? -1 : 1), ny = Math.sin(angle);
  const span = 2 * Math.hypot(width, height);
  const band = Math.max(12, Math.min(36, width * .068));
  const corners = [0, nx * width, ny * height, nx * width + ny * height];
  const start = Math.max(...corners) + 2;
  const end = Math.min(...corners) - band - 2;

  // Clip with two very long parallel lines. This gives both polygons four
  // matching vertices throughout the turn, even when the crease crosses a corner.
  const point = (normal, tangent) =>
    `${nx * normal - ny * tangent}px ${ny * normal + nx * tangent}px`;
  const clip = (at, side) => `polygon(${point(at, -span)}, ${point(at, span)}, ` +
    `${point(at + side * 2 * span, span)}, ${point(at + side * 2 * span, -span)})`;
  const mirror = at => `matrix(${1 - 2 * nx * nx},${-2 * nx * ny},` +
    `${-2 * nx * ny},${1 - 2 * ny * ny},${2 * at * nx},${2 * at * ny})`;
  const bandPosition = at => `matrix(${nx},${ny},${-ny},${nx},` +
    `${at * nx + span * ny},${at * ny - span * nx})`;

  const back = surface();
  back.style.zIndex = '4';
  back.style.backgroundColor = paperColor(currentPage);
  const print = currentPage.cloneNode(true);
  print.removeAttribute('id');
  for (const element of print.querySelectorAll('[id]')) element.removeAttribute('id');
  Object.assign(print.style, {opacity: '.075', pointerEvents: 'none', zIndex: '0'});
  back.append(print);

  function makeBand(gradient) {
    const node = surface();
    Object.assign(node.style, {
      inset: 'auto', top: '0', left: '0', width: band + 'px',
      height: 2 * span + 'px', background: gradient
    });
    return node;
  }
  const shade = makeBand('linear-gradient(90deg,rgba(21,17,12,.23),rgba(21,17,12,.08) 36%,transparent)');
  shade.style.zIndex = '3';
  const rim = makeBand('linear-gradient(90deg,rgba(31,26,17,.19),rgba(255,253,239,.18) 22%,rgba(31,26,17,.05) 68%,transparent)');
  back.append(rim);
  parent.append(shade, back);

  const sweep = 460;
  const tracks = [];
  let fraction = 0, closed = false, settling = false, timer, resolve;
  const completion = new Promise(complete => { resolve = complete; });

  function finish() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    document.removeEventListener('visibilitychange', hidden);
    for (const {animation} of tracks) animation.cancel();
    back.remove();
    shade.remove();
    if (activeTurns.get(parent) === finish) activeTurns.delete(parent);
    resolve();
  }
  function hidden() { if (document.hidden) finish(); }
  function track(node, frame) {
    const animation = node.animate([frame(start), frame(end)], {
      duration: sweep, easing: 'linear', fill: 'both'
    });
    tracks.push({animation, frame});
    animation.pause();
    animation.currentTime = 0;
  }
  activeTurns.set(parent, finish);
  signal?.addEventListener('abort', finish, {once: true});
  document.addEventListener('visibilitychange', hidden);
  try {
    track(newPage, () => ({zIndex: '1'}));
    track(currentPage, at => ({zIndex: '2', clipPath: clip(at, -1)}));
    track(shade, at => ({transform: bandPosition(at)}));
    track(rim, at => ({transform: bandPosition(at)}));
    track(back, at => ({transform: mirror(at), clipPath: clip(at, 1)}));
  } catch {
    finish();
    return null;
  }

  function update(value) {
    if (closed || settling) return;
    fraction = Math.min(1, Math.max(0, Number(value) || 0));
    for (const {animation} of tracks) animation.currentTime = fraction * sweep;
  }
  function settle(commit) {
    if (closed || settling) return completion;
    settling = true;
    const destination = commit ? 1 : 0;
    const distance = Math.abs(destination - fraction);
    if (distance < .001) {
      finish();
      return completion;
    }
    const duration = Math.max(100, Math.round(sweep * distance));
    const from = start + (end - start) * fraction;
    const to = commit ? end : start;
    try {
      // Reuse the same composited layers. The first release frame is exactly
      // the finger's last position, whether the page settles forward or back.
      for (const {animation, frame} of tracks) {
        animation.effect.setKeyframes([frame(from), frame(to)]);
        animation.effect.updateTiming({duration, easing: 'cubic-bezier(.24,.25,.22,1)'});
        animation.currentTime = 0;
        animation.play();
      }
      tracks[tracks.length - 1].animation.onfinish = finish;
      timer = setTimeout(finish, duration + 180);
    } catch {
      finish();
    }
    return completion;
  }
  return {update, settle, cancel: finish};
}

export function animateTextTurn(currentPage, newPage, direction, {signal, originY, progress = 0} = {}) {
  const turn = beginTextTurn(currentPage, newPage, direction, {signal, originY});
  if (!turn) return Promise.resolve();
  turn.update(progress);
  return turn.settle(true);
}
