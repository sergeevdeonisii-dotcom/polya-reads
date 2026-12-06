'use strict';

(() => {
  const MAX_PIXELS = 4200000;
  const MAX_EDGE = 4096;

  function release(canvas) {
    if (!canvas) return;
    canvas.remove();
    canvas.width = canvas.height = 0;
  }

  function plan(state) {
    const visual = window.visualViewport;
    if (!visual || visual.scale < 1.16 || visual.width <= 0 || visual.height <= 0) return null;
    const rect = state.paper.getBoundingClientRect();
    const width = state.viewport.width, height = state.viewport.height;
    const left = Math.max(0, visual.offsetLeft - rect.left);
    const top = Math.max(0, visual.offsetTop - rect.top);
    const right = Math.min(width, visual.offsetLeft + visual.width - rect.left);
    const bottom = Math.min(height, visual.offsetTop + visual.height - rect.top);
    const vw = right - left, vh = bottom - top;
    if (vw < 1 || vh < 1) return null;

    // Reserve the available physical pixels for the visible type first. Use the
    // remaining budget to render beyond the screen so short pans stay sharp.
    const wanted = Math.ceil(visual.scale * (window.devicePixelRatio || 1) * 1.08 * 4) / 4;
    const base = Math.min(state.canvas.width / width, state.canvas.height / height);
    const density = Math.min(wanted, Math.sqrt(MAX_PIXELS / (vw * vh)), MAX_EDGE / Math.max(vw, vh));
    if (density <= base * 1.015) return null;
    const extent = Math.min(1.48, Math.sqrt(MAX_PIXELS / (density * density * vw * vh)),
      MAX_EDGE / (density * Math.max(vw, vh)));
    const padX = vw * (extent - 1) / 2, padY = vh * (extent - 1) / 2;
    const x = Math.max(0, Math.floor((left - padX) * density) / density);
    const y = Math.max(0, Math.floor((top - padY) * density) / density);
    const x2 = Math.min(width, right + padX), y2 = Math.min(height, bottom + padY);
    const pixelsWide = Math.min(MAX_EDGE, Math.max(1, Math.ceil((x2 - x) * density)));
    const pixelsHigh = Math.min(MAX_EDGE, Math.floor(MAX_PIXELS / pixelsWide),
      Math.max(1, Math.ceil((y2 - y) * density)));
    return {
      x, y, w: pixelsWide / density, h: pixelsHigh / density, pixelsWide, pixelsHigh, density,
      needed: { x: Math.max(0, left - padX * .2), y: Math.max(0, top - padY * .2),
        right: Math.min(width, right + padX * .2), bottom: Math.min(height, bottom + padY * .2) }
    };
  }

  function covers(tile, requested) {
    if (!tile) return false;
    const visible = requested.needed, tolerance = 2 / requested.density;
    return tile.density >= requested.density * .97 && tile.x <= visible.x + tolerance &&
      tile.y <= visible.y + tolerance && tile.x + tile.w >= visible.right - tolerance &&
      tile.y + tile.h >= visible.bottom - tolerance;
  }

  window.PageZoomDetail = class PageZoomDetail {
    constructor(state) {
      this.state = state;
      this.tile = null;
      this.pending = null;
      this.timer = null;
      this.paused = false;
      this.changed = () => this.schedule();
      this.visibility = () => {
        if (document.hidden) this.clear();
        else this.schedule();
      };
      window.visualViewport?.addEventListener('resize', this.changed, {passive: true});
      window.visualViewport?.addEventListener('scroll', this.changed, {passive: true});
      window.addEventListener('scroll', this.changed, {passive: true});
      window.addEventListener('resize', this.changed, {passive: true});
      document.addEventListener('visibilitychange', this.visibility);
      this.schedule();
    }

    schedule() {
      if (!this.state || this.paused || document.hidden || this.timer !== null) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.update();
      }, 48);
    }

    cancelPending() {
      if (!this.pending) return;
      const old = this.pending;
      this.pending = null;
      old.task.cancel();
      // The render promise owns this detached canvas until PDF.js has stopped drawing.
    }

    clear() {
      clearTimeout(this.timer);
      this.timer = null;
      this.cancelPending();
      if (this.tile) release(this.tile.canvas);
      this.tile = null;
    }

    async update() {
      if (!this.state || this.paused || document.hidden) return;
      const state = this.state, tile = plan(state);
      if (!tile) { this.clear(); return; }
      if (covers(this.tile, tile)) { this.cancelPending(); return; }
      if (covers(this.pending?.tile, tile)) return;
      this.cancelPending();
      const canvas = document.createElement('canvas');
      canvas.className = 'pageDetail';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.width = tile.pixelsWide;
      canvas.height = tile.pixelsHigh;
      canvas.style.left = tile.x + 'px';
      canvas.style.top = tile.y + 'px';
      canvas.style.width = tile.w + 'px';
      canvas.style.height = tile.h + 'px';
      let job;
      try {
        const transform = [tile.density, 0, 0, tile.density, -tile.x * tile.density, -tile.y * tile.density];
        const task = state.page.render({canvas, canvasContext: canvas.getContext('2d', {alpha: false}),
          viewport: state.viewport, transform});
        job = {tile, task};
        this.pending = job;
        await task.promise;
        if (this.pending !== job || this.state !== state || this.paused) return;
        const current = plan(state);
        if (!current || !covers(tile, current)) { this.schedule(); return; }
        // Swap in a finished surface. The text layer, annotations, scroll position
        // and the base PDF canvas stay in place throughout a zoom or pan.
        const surface = window.ReaderAppearance.texture(canvas,state,tile);
        if (surface !== canvas) {
          surface.className = canvas.className;
          surface.style.cssText = canvas.style.cssText;
        }
        if (this.tile) {
          this.tile.canvas.replaceWith(surface);
          release(this.tile.canvas);
        } else {
          (state.texture || state.canvas).after(surface);
        }
        tile.canvas = surface;
        this.tile = tile;
      } catch (error) {
        if (error?.name !== 'RenderingCancelledException' && this.state === state)
          console.warn('PDF detail render:', error?.message || error);
      } finally {
        if (this.pending === job) this.pending = null;
        if (this.tile?.canvas !== canvas) release(canvas);
      }
    }

    paintInto(ctx) {
      const t = this.tile;
      if (t) ctx.drawImage(t.canvas, t.x, t.y, t.w, t.h);
    }

    pause() {
      this.paused = true;
      clearTimeout(this.timer);
      this.timer = null;
      this.cancelPending();
    }

    resume() {
      this.paused = false;
      this.schedule();
    }

    dispose() {
      window.visualViewport?.removeEventListener('resize', this.changed);
      window.visualViewport?.removeEventListener('scroll', this.changed);
      window.removeEventListener('scroll', this.changed);
      window.removeEventListener('resize', this.changed);
      document.removeEventListener('visibilitychange', this.visibility);
      this.state = null;
      this.clear();
    }
  };
})();
