'use strict';

// Positioned PDF text runs do not have the ordinary line boxes that Android
// uses to move its selection handles. Keep both ends in the PDF text index.
class ReaderRangeHandles {
  constructor(stage, actions, api) {
    this.stage = stage;
    this.actions = actions;
    this.api = api;
    this.handles = {};
    for (const [end, label] of [['start', 'Начало выделения'], ['end', 'Конец выделения']]) {
      const handle = document.createElement('span');
      handle.className = 'rangeHandle ' + end;
      handle.setAttribute('aria-label', label);
      handle.hidden = true;
      document.body.appendChild(handle);
      this.handles[end] = handle;
      handle.addEventListener('pointerdown', e => this.grab(e, end));
      handle.addEventListener('pointermove', e => this.move(e));
      handle.addEventListener('pointerup', e => this.release(e));
      handle.addEventListener('pointercancel', e => this.release(e));
      handle.addEventListener('lostpointercapture', e => this.release(e));
    }
    stage.addEventListener('touchstart', e => this.start(e), {capture:true, passive:true});
    stage.addEventListener('touchmove', e => {
      const touch = e.touches[0], held = this.hold;
      if (!held || !touch) return;
      if (e.touches.length !== 1 || Math.hypot(touch.clientX-held.x, touch.clientY-held.y) * this.scale() > 8)
        this.cancelHold();
    }, {capture:true, passive:true});
    stage.addEventListener('touchend', () => this.cancelHold(), {capture:true, passive:true});
    stage.addEventListener('touchcancel', () => this.cancelHold(), {capture:true, passive:true});
    stage.addEventListener('contextmenu', e => {
      if (this.hold || this.selection) e.preventDefault();
    });
    document.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse') {
        this.cancelHold();
        if (this.selection && !e.target.closest('.rangeHandle,#selectionActions')) this.clear();
      }
    }, true);
    for (const event of ['scroll','resize'])
      window.visualViewport?.addEventListener(event, () => { if (this.selection) this.place(); });
  }

  scale() { return window.visualViewport?.scale || 1; }

  start(event) {
    this.cancelHold();
    if (event.touches.length !== 1 || !this.api.page()?.layer.contains(event.target)) return;
    if (this.selection) {
      this.clear();
      this.api.dismissTap();
      return;
    }
    const touch = event.touches[0];
    const word = this.api.word(touch.clientX, touch.clientY);
    if (!word) return;
    const page = this.api.page();
    page.layer.classList.add('touchRange');
    this.hold = {x:touch.clientX, y:touch.clientY, layer:page.layer};
    this.timer = setTimeout(() => {
      if (this.api.page() !== page) return this.cancelHold();
      this.selection = {start:word.start, end:word.end};
      this.api.started();
      this.paint();
    }, 420);
  }

  cancelHold() {
    clearTimeout(this.timer);
    if (!this.selection) this.hold?.layer.classList.remove('touchRange');
    this.hold = null;
  }

  clear() {
    this.selection = null;
    this.cancelHold();
    this.drag = null;
    const page = this.api.page();
    if (page) {
      page.layer.classList.remove('touchRange');
      page.focus.classList.remove('touchSelection');
      page.focus.replaceChildren();
    }
    for (const handle of Object.values(this.handles)) handle.hidden = true;
    this.actions.classList.remove('aboveSelection');
    this.actions.hidden = true;
  }

  paint() {
    const page = this.api.page();
    page.focus.replaceChildren();
    page.focus.classList.add('touchSelection');
    this.api.paint(this.selection.start, this.selection.end, page.focus);
    this.place();
  }

  place() {
    const s = this.selection, page = this.api.page();
    if (!s || !page) return;
    const runs = page.index.runs;
    const scale = this.scale(), viewport = window.visualViewport;
    const edges = {};
    for (const name of ['start','end']) {
      const first = name === 'start';
      const run = first ? runs.find(r => r.end > s.start) : runs.slice().reverse().find(r => r.start < s.end);
      if (!run) continue;
      const boundary = Math.max(0, Math.min(run.node.length, s[name] - run.start));
      const range = document.createRange();
      range.setStart(run.node, boundary);
      range.collapse(true);
      const rect = range.getBoundingClientRect();
      const x = rect.left, y = rect.bottom;
      const handle = this.handles[name];
      // Keep the knob reachable at either edge without changing the text anchor.
      const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
      const w = viewport?.width || innerWidth, h = viewport?.height || innerHeight;
      const knobX = Math.max(left+12/scale, Math.min(left+w-12/scale, x+(first?-7:7)/scale));
      const knobY = Math.max(top+13/scale, Math.min(top+h-13/scale, y+9/scale));
      handle.style.left = knobX + 'px';
      handle.style.top = knobY + 'px';
      handle.style.transform = 'translate(-50%,-50%) scale(' + 1/scale + ')';
      handle.hidden = x < left-2 || x > left+w+2 || rect.top > top+h || y < top;
      edges[name] = {x, y:(rect.top+rect.bottom)/2};
    }
    this.edges = edges;
    this.actions.hidden = !!this.drag;
    const actionHeight = this.actions.offsetHeight / scale;
    if (edges.end) this.actions.classList.toggle('aboveSelection',
      edges.end.y > (viewport?.offsetTop || 0)+(viewport?.height || innerHeight)-actionHeight-35/scale);
  }

  grab(e, end) {
    if (!this.selection || this.drag || !this.edges[end]) return;
    e.preventDefault();
    // At small print sizes a one-letter word puts both handles under one finger.
    // Resolve the overlapping hit areas using the visible knob centers.
    const other = end === 'start' ? 'end' : 'start';
    const otherHandle = this.handles[other];
    if (!otherHandle.hidden) {
      const rect = otherHandle.getBoundingClientRect();
      if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
        const distance = r => Math.hypot(e.clientX - (r.left+r.right)/2, e.clientY - (r.top+r.bottom)/2);
        if (distance(rect) < distance(this.handles[end].getBoundingClientRect())) end = other;
      }
    }
    const edge = this.edges[end];
    this.drag = {id:e.pointerId, end, dx:edge.x-e.clientX, dy:edge.y-e.clientY,
      lines:this.api.page().index.runs.filter(r => r.node.textContent.trim()).map(run => {
        const range = document.createRange();
        range.selectNodeContents(run.node);
        return {run, rect:range.getBoundingClientRect()};
      }).filter(item => item.rect.width && item.rect.height)};
    e.currentTarget.setPointerCapture(e.pointerId);
    this.actions.hidden = true;
  }

  move(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    e.preventDefault();
    const x = e.clientX+d.dx, y = e.clientY+d.dy;
    // Choose the closest visual line first. In a gap, retain the previous
    // line until the finger actually crosses the midpoint between baselines.
    let best, score = Infinity;
    for (const item of d.lines) {
      const {rect} = item;
      const cy = (rect.top+rect.bottom)/2;
      const dx = Math.max(0, rect.left-x, x-rect.right);
      const distance = Math.abs(y-cy) + Math.min(dx*.02, rect.height*.20)
        - (d.previous === item ? Math.min(1.5/this.scale(), rect.height*.1) : 0);
      if (distance < score) { score=distance; best=item; }
    }
    if (!best) return;
    d.previous = best;
    const run = best.run, node = run.node, rect = best.rect;
    const point = document.caretRangeFromPoint(
      Math.max(rect.left+.05, Math.min(rect.right-.05,x)), (rect.top+rect.bottom)/2);
    let offset;
    if (point?.startContainer === node) {
      offset = point.startOffset;
    } else {
      const rtl = node.parentElement.dir === 'rtl';
      let a=0, b=node.length;
      const range = document.createRange();
      while (a<b) {
        const mid=Math.floor((a+b)/2);
        range.setStart(node,mid); range.setEnd(node,mid+1);
        const ch=range.getBoundingClientRect(), centre=(ch.left+ch.right)/2;
        if (rtl ? x < centre : x > centre) a=mid+1; else b=mid;
      }
      offset=a;
    }
    const s=this.selection, n=run.start+offset;
    const next=d.end==='start' ? Math.min(n,s.end-1) : Math.max(n,s.start+1);
    if (s[d.end] !== next) { s[d.end]=next; this.paint(); }
  }

  release(e) {
    if (this.drag?.id !== e.pointerId) return;
    this.drag=null;
    this.place();
  }
}
