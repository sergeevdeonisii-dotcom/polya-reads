// Loaded only by the Mini App's same-origin copy of the Android reader.
(() => {
  'use strict';
  const key = new URLSearchParams(location.search).get('doc');
  if (!key || parent === window || !parent.polyaPdfConnect) return;
  const bridge = parent.polyaPdfConnect(window, key);
  if (!bridge) return;
  window.ReaderBridge = bridge;
  let zoom = 1, x = 0, y = 0, pinch = null, pan = null, ignoreClickUntil = 0;
  let outline = null, queued = 0, closed = false;
  const css = document.createElement('style');
  css.textContent = [
    '#stage {position:absolute; left:var(--pdf-x,0px); top:var(--pdf-y,0px); width:var(--pdf-area,100%);height:var(--pdf-area,100%)}',
    '#stage, #stage.fitGestures, #stage.fitGestures .paper, #stage.fitGestures .textLayer {touch-action:none}',
    '#scanNote {position:absolute;bottom:0;left:0;right:0;z-index:2;background:var(--reading-panel,#fbfaf5);border-radius:8px;max-width:max-content}',
    '#passwordForm {position:relative;z-index:3;max-width:min(24rem,90%);margin:auto;background:var(--reading-panel,#fbfaf5);border-radius:10px}',
    '#selectionActions button {min-width:0}',
    '@media(max-width:350px){#selectionActions button {padding:6px 9px;font-size:13px}}'
  ].join('\n');
  // Place overrides after the packaged theme and layout styles.
  document.addEventListener('DOMContentLoaded', () => document.head.append(css), {once:true});
  const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

  function apply() {
    queued = 0;
    x = clamp(x, (1 - zoom) * innerWidth, 0);
    y = clamp(y, (1 - zoom) * innerHeight, 0);
    const root = document.documentElement.style;
    root.setProperty('--pdf-area', zoom * 100 + '%');
    root.setProperty('--pdf-x', x + 'px');
    root.setProperty('--pdf-y', y + 'px');
  }
  function schedule() {
    if (!queued) queued = requestAnimationFrame(apply);
  }
  function setZoom(value, px = innerWidth / 2, py = innerHeight / 2) {
    const next = clamp(Number(value) || 1, 1, 4);
    if (zoom === next) return;
    x = px - (px - x) * next / zoom;
    y = py - (py - y) * next / zoom;
    zoom = next;
    schedule();
    bridge.zoomChanged(zoom);
  }
  const centre = touches => ({
    x: (touches[0].clientX + touches[1].clientX) / 2,
    y: (touches[0].clientY + touches[1].clientY) / 2,
    span: Math.max(1, Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY))
  });
  function suppress(event) {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  }
  function cancelPageGesture() {
    // Let the reader cancel any pending curl/long press before this zoom owns the contact.
    if (typeof interruptDrag === 'function') interruptDrag();
    if (typeof touchRanges !== 'undefined') touchRanges.cancelHold();
  }
  document.addEventListener('touchstart', event => {
    if (!event.target.closest?.('#stage')) return;
    if (event.touches.length === 2) {
      const points = centre(event.touches);
      pinch = {span: points.span, zoom, anchorX:(points.x - x)/zoom, anchorY:(points.y-y)/zoom};
      pan = null;
      cancelPageGesture();
      window.reader?.clearSelection();
      suppress(event);
    } else if (event.touches.length === 1 && zoom > 1) {
      const p = event.touches[0];
      pan = {startX:p.clientX, startY:p.clientY, x, y, active:false};
    }
  }, {capture:true, passive:false});
  document.addEventListener('touchmove', event => {
    if (pinch && event.touches.length >= 2) {
      const p = centre(event.touches);
      zoom = clamp(pinch.zoom * p.span / pinch.span, 1, 4);
      x = p.x - pinch.anchorX * zoom;
      y = p.y - pinch.anchorY * zoom;
      schedule();
      suppress(event);
    } else if (pan && event.touches.length === 1) {
      const p = event.touches[0], dx = p.clientX-pan.startX, dy=p.clientY-pan.startY;
      const tool = document.documentElement.dataset.readerTool;
      if (tool === 'marker' || tool === 'erase' || (typeof touchRanges !== 'undefined' && touchRanges.selection)) return;
      if (!pan.active && Math.hypot(dx, dy) < 7) return;
      if (!pan.active) cancelPageGesture();
      pan.active = true;
      x = pan.x + dx;
      y = pan.y + dy;
      schedule();
      suppress(event);
    }
  }, {capture:true, passive:false});
  function endTouch(event) {
    if (pinch || pan?.active) {
      ignoreClickUntil = performance.now() + 500;
      if (pinch) bridge.zoomChanged(zoom);
      suppress(event);
    }
    if (event.touches.length < 2) pinch = null;
    pan = null;
  }
  document.addEventListener('touchend', endTouch, {capture:true, passive:false});
  document.addEventListener('touchcancel', endTouch, {capture:true, passive:false});
  document.addEventListener('click', event => {
    if (performance.now() < ignoreClickUntil && event.target.closest?.('#stage')) suppress(event);
  }, true);
  addEventListener('resize', schedule);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.target.closest?.('input,button,textarea,select') ||
        event.target.isContentEditable || event.metaKey || event.ctrlKey || event.altKey ||
        event.shiftKey || !window.getSelection()?.isCollapsed) return;
    if (['ArrowRight','ArrowLeft','PageUp','PageDown'].includes(event.key)) {
      event.preventDefault();
      window.reader?.[['ArrowRight','PageDown'].includes(event.key) ? 'nextPage' : 'previousPage']();
    }
  });
  let wheelAt=0, wheelDelta=0, wheelTurn=0;
  document.addEventListener('wheel', event => {
    if (!window.reader || !desktopPointer.matches || zoom>1 || event.ctrlKey || event.metaKey ||
        !event.target.closest?.('#stage') || selectedOffsets() || touchRanges.selection) return;
    const change=Math.abs(event.deltaY)>=Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (!change) return;
    event.preventDefault();
    const now=performance.now();
    if (now-wheelAt>180 || Math.sign(wheelDelta)!==Math.sign(change)) wheelDelta=0;
    wheelAt=now;
    wheelDelta+=change*(event.deltaMode===0?1:40);
    if (Math.abs(wheelDelta)<45 || now-wheelTurn<260) return;
    wheelTurn=now;
    wheelDelta=0;
    window.reader?.[Math.sign(change)>0?'nextPage':'previousPage']();
  },{passive:false});
  // Gecko exposes caretPositionFromPoint instead of the WebKit/Blink range spelling.
  if (!document.caretRangeFromPoint && document.caretPositionFromPoint) {
    document.caretRangeFromPoint = (px, py) => {
      const hit = document.caretPositionFromPoint(px, py);
      if (!hit) return null;
      const range = document.createRange();
      range.setStart(hit.offsetNode, hit.offset);
      range.collapse(true);
      return range;
    };
  }
  async function getContents() {
    if (typeof book === 'undefined' || !book) return [];
    if (!outline) {
      const pdf = book;
      outline = (async () => {
        const nodes = await pdf.getOutline() || [];
        const rows = [];
        const pending = nodes.map(item => ({item, depth:0})).reverse();
        while (pending.length) {
          const {item, depth} = pending.pop();
          for (let i=(item.items || []).length-1; i>=0; i--) pending.push({item:item.items[i], depth:depth+1});
          if (!item.dest || item.url || item.unsafeUrl) continue;
          try {
            const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
            if (!Array.isArray(dest) || !dest.length) continue;
            const ref = dest[0];
            const index = Number.isInteger(ref) ? ref : await pdf.getPageIndex(ref);
            if (Number.isInteger(index) && index>=0 && index<pdf.numPages) {
              rows.push({title:item.title || 'Страница ' + (index+1), page:index+1, depth});
            }
          } catch { /* An unresolved PDF bookmark does not invalidate the other chapters. */ }
        }
        return rows;
      })().catch(() => { outline = null; return []; });
    }
    return outline;
  }
  function close() {
    if (closed) return;
    closed = true;
    if (queued) cancelAnimationFrame(queued);
    if (typeof stopWebTurns === 'function') stopWebTurns();
    if (typeof opening !== 'undefined' && opening) opening.destroy().catch(() => {});
  }
  addEventListener('pagehide', event => { if (!event.persisted) close(); });
  window.polyaPdfPage = {
    setZoom, getContents, getZoom: () => zoom, get closed() { return closed; },
    back() {
      const actions = document.querySelector('#selectionActions');
      if (actions && !actions.hidden) { window.reader?.clearSelection(); return true; }
      if (zoom > 1) { setZoom(1); return true; }
      return false;
    },
    close
  };
})();
