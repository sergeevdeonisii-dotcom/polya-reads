// Shared by the HTML reader and its same-origin PDF frame.
(() => {
  'use strict';
  const limit = n => Math.max(0, Math.min(1, n));
  const move = x => 'translate3d(' + x + 'px,0,0)';
  const shear = a => ' skewX(' + a + 'rad)';

  function layer(parent, css = '') {
    const node = document.createElement('div');
    node.style.cssText = 'position:absolute;top:0;left:0;height:100%;margin:0;pointer-events:none;transform-origin:0 0;' + css;
    parent?.append(node);
    return node;
  }

  function overlay() {
    const node = layer(null, 'inset:0;overflow:hidden;isolation:isolate;z-index:3;user-select:none;');
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('inert', '');
    return node;
  }

  // The straight part of the leaf is stationary. A moving, tilted overflow
  // window uncovers the page below. An equal and opposite translation keeps
  // the printed face registered while the reverse moves at twice the crease speed.
  // All surfaces are painted once. No per-frame clipping paths or raster drawing.
  class PaperFold {
    constructor(host, width, height, grabY, paper, grabX) {
      this.width = width;
      const grip = Number.isFinite(grabY) ? limit(grabY) : .5;
      this.gripY = grip;
      this.gripX = Number.isFinite(grabX) ? limit(grabX) : null;
      this.slant = (grip - .5) * .32 * width;
      this.height = height;
      this.span = Math.ceil(width * 1.4) + 2;
      const band = Math.max(8, Math.min(29, width * .052));
      const shade = layer(host, 'will-change:transform;width:' + band + 'px;background:linear-gradient(90deg,rgba(0,0,0,.24),rgba(0,0,0,.07) 36%,transparent);');
      const mask = layer(host, 'will-change:transform;overflow:hidden;width:' + this.span + 'px;');
      mask.className = 'page-fold-leaf';
      const face = layer(mask, 'will-change:transform;width:' + width + 'px;');
      const back = layer(mask, 'will-change:transform;overflow:hidden;width:' + width + 'px;');
      back.style.backgroundColor = paper;
      const bleed = layer(back, 'inset:0;opacity:.085;transform:scaleX(-1);transform-origin:center;');
      // The recess at the free edge and the highlight at the crease are static textures.
      layer(back, 'inset:0;background:linear-gradient(90deg,rgba(0,0,0,.13),transparent 5%,transparent 96%,rgba(0,0,0,.04));');
      const rim = layer(mask, 'left:auto;right:0;width:' + band + 'px;background:linear-gradient(90deg,transparent,rgba(0,0,0,.06) 46%,rgba(255,255,255,.18) 82%,rgba(0,0,0,.14));');
      this.face = face; this.bleed = bleed;
      this.moving = [mask, face, back, shade, rim];
      this.parts = [mask, shade];
      this.animations = [];
    }

    pose(fraction, contact) {
      const p = limit(fraction);
      const lift = Math.min(1, p * 10, (1 - p) * 10);
      let slant = this.slant * lift;
      const right = this.width + Math.max(0,-slant);
      const top = right - (this.width + Math.abs(slant)) * p;
      if (this.gripX === null || !Number.isFinite(contact?.x) || !Number.isFinite(contact?.y)) {
        return {top,slant,lift};
      }
      const x = limit(contact.x), y = limit(contact.y);
      if ((p === 0 && x > this.gripX) || (p === 1 && x < this.gripX)) {
        return {top,slant,lift};
      }
      // Pick the leaf up over the first few pixels, including when a swipe
      // starts in the middle of a paragraph. Once lifted, the crease satisfies
      // top + slant*y === fingerX at every move, even when the finger reverses.
      const pickup = limit(Math.abs(x - this.gripX) * this.width / 28);
      const weight = pickup * pickup * (3 - 2*pickup);
      const tiltUnderFinger = this.slant + (this.gripY - y) * this.width * .42;
      const angleLimit = this.width * .38;
      const contactSlant = Math.max(-angleLimit, Math.min(angleLimit,tiltUnderFinger));
      slant += (contactSlant - slant) * weight;
      return {top:top + (x*this.width - y*slant - top)*weight, slant, lift:Math.max(lift,weight)};
    }

    frames({top:c,slant,lift}) {
      const tilt = Math.atan(slant / this.height);
      const offset = c - this.span;
      return [
        {transform:move(offset) + shear(tilt)},
        {transform:move(-offset) + shear(-tilt)},
        {transform:move(2*c - this.width - offset) + shear(tilt)},
        {transform:move(c) + shear(tilt), opacity:lift},
        {opacity:lift}
      ];
    }

    draw(fraction,contact) {
      this.lastPose = this.pose(fraction,contact);
      const frame = this.frames(this.lastPose);
      this.moving.forEach((node, i) => Object.assign(node.style,frame[i]));
    }

    settle(from, to, duration) {
      this.stop();
      const last = this.lastPose || this.pose(from);
      // Settle from the geometry the user is holding. Its location may differ
      // considerably from a turn that began at the outer edge.
      from = limit((this.width + Math.max(0,-last.slant) - last.top) /
        (this.width + Math.abs(last.slant)));
      this.draw(to);
      if (!duration || Math.abs(to-from)<.00001 || !this.moving[0].animate) return Promise.resolve();
      // An inside-page grab may leave almost the entire sheet to travel on
      // cancellation even when the finger itself only moved a short distance.
      const travel = Math.abs(to - from);
      const timing = {duration:Math.max(duration,85 + 175*travel), easing:'cubic-bezier(.27,.3,.28,1)'};
      try {
        const stops = [from,...[.1,.9].filter(v=>v>Math.min(from,to) && v<Math.max(from,to)),to];
        stops.sort((a,b)=>(a-b)*Math.sign(to-from));
        const frames = stops.map((p,i)=>({values:this.frames(i===0?last:this.pose(p)),offset:(p-from)/(to-from)}));
        this.animations = this.moving.map((node,i) =>
          node.animate(frames.map(f=>({...f.values[i],offset:f.offset})),timing));
        return Promise.all(this.animations.map(a => a.finished.catch(()=>{})));
      } catch {
        this.stop();
        return Promise.resolve();
      }
    }

    stop() {
      for (const animation of this.animations) animation.cancel();
      this.animations = [];
    }

    destroy() {
      this.stop();
      this.parts.forEach(node => node.remove());
    }
  }
  window.PolyaPaperFold = {PaperFold, overlay};

  // PDF.js provides already rendered snapshots. Borrow the canvas nodes for
  // this turn, keeping the displayed PDF and its selectable text layer intact.
  function fitBitmap(canvas) {
    Object.assign(canvas.style, {position:'absolute', inset:'0', width:'100%', height:'100%'});
  }
  function reversePrint(source) {
    const thumb = document.createElement('canvas');
    const scale = Math.min(1, 320 / Math.max(source.width, source.height));
    thumb.width = Math.max(1, Math.round(source.width * scale));
    thumb.height = Math.max(1, Math.round(source.height * scale));
    thumb.getContext('2d')?.drawImage(source,0,0,thumb.width,thumb.height);
    fitBitmap(thumb);
    return thumb;
  }
  window.PageCurl = class PageCurl {
    static createCanvas() { return overlay(); }
    constructor(host, front, under, direction, grabY, reverse, grabX) {
      this.front = front;
      this.backward = direction < 0;
      this.progress = 0;
      const width = parseFloat(host.style.width), height = parseFloat(host.style.height);
      this.flat = layer(host,'inset:0;');
      this.fold = new PaperFold(host,width,height,grabY,reverse,grabX);
      this.setUnder(under);
    }
    setUnder(under) {
      const ready = Boolean(under && under !== this.front);
      const face = this.backward ? under : this.front;
      this.flat.replaceChildren();
      this.fold.face.replaceChildren();
      this.fold.bleed.replaceChildren();
      for (const layer of this.fold.parts) layer.hidden = !ready;
      const flat = ready && !this.backward ? under : this.front;
      if (flat) { fitBitmap(flat); this.flat.append(flat); }
      if (ready) {
        fitBitmap(face);
        this.fold.face.append(face);
        this.fold.bleed.append(reversePrint(face));
        this.draw(this.progress);
      }
    }
    draw(progress, y, x) {
      this.progress = limit(progress);
      this.fold.draw(this.backward ? 1-this.progress : this.progress,{x,y});
    }
    settle(from, to, duration) {
      this.progress = limit(to);
      return this.fold.settle(this.backward ? 1-from : from, this.backward ? 1-to : to, duration);
    }
    dispose() {
      // The reader can keep these bitmaps for an immediate reverse turn.
      // Detach them so its cache cannot also retain the previous fold's layers.
      this.flat.replaceChildren();
      this.fold.face.replaceChildren();
      this.fold.bleed.replaceChildren();
      this.flat.remove(); this.fold.destroy();
    }
  };
})();
