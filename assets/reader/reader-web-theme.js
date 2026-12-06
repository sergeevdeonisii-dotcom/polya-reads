'use strict';

(() => {
  const palettes = {
    day: {reverse: '#f6f1e5'},
    evening: {paper: [234,212,174], ink: [48,37,26], reverse: '#d8bd94'},
    night: {paper: [26,34,30], ink: [230,231,211], reverse: '#313b34'}
  };
  const nightMarks = { '#f7d45b':'#f3c53d', '#8ed4a4':'#63ca85', '#87c2f3':'#58adf5',
    '#f2a5bd':'#f278aa', '#b7a1e6':'#b38bfa' };
  const fullPage = [0,0,0,1,1,0];
  const rgb = channels => 'rgb(' + channels.join(',') + ')';
  const root = document.documentElement;
  const query = new URLSearchParams(location.search);
  let toneContext;

  function select(id) {
    root.dataset.theme = Object.hasOwn(palettes,id) ? id : 'day';
  }
  // Synchronous in the document head, before even the opening message is painted.
  select(window.ReaderBridge?.readingTheme?.(query.get('doc')) || query.get('theme'));

  // Map both ends of the tonal range. The night filter rotates colours back to
  // their familiar hue after inversion, then lifts black to the chosen paper.
  function print(ctx, raw) {
    const id = root.dataset.theme;
    const c = palettes[id];
    ctx.save();
    if ('filter' in CanvasRenderingContext2D.prototype) {
      if (id === 'night') ctx.filter = 'invert(1) hue-rotate(180deg)';
      ctx.drawImage(raw, 0, 0);
      ctx.filter = 'none';
    } else {
      ctx.drawImage(raw, 0, 0);
      if (id === 'night') {
        ctx.globalCompositeOperation = 'difference';
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, raw.width, raw.height);
        if (ctx.canvas !== raw) {
          ctx.globalCompositeOperation = 'color';
          ctx.drawImage(raw, 0, 0);
        }
      }
    }
    const low = id === 'night' ? c.paper : c.ink;
    const high = id === 'night' ? c.ink : c.paper;
    ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = rgb(high.map((v,i) => Math.round((v-low[i])*255/(255-low[i]))));
    ctx.fillRect(0,0,raw.width,raw.height);
    ctx.globalCompositeOperation = 'screen';
    ctx.fillStyle = rgb(low);
    ctx.fillRect(0,0,raw.width,raw.height);
    ctx.restore();
  }

  function tone(original) {
    if (root.dataset.theme === 'day') return original;
    if (!toneContext) {
      const sample = document.createElement('canvas');
      sample.width = sample.height = 1;
      toneContext = sample.getContext('2d',{alpha:false,willReadFrequently:true});
    }
    toneContext.fillStyle = rgb(original);
    toneContext.fillRect(0,0,1,1);
    print(toneContext,toneContext.canvas);
    return Array.from(toneContext.getImageData(0,0,1,1).data.subarray(0,3));
  }

  function pictureRegions(state) {
    const raw = state.canvas, coords = state.page.imageCoordinates;
    const sample = document.createElement('canvas');
    sample.width = sample.height = 40;
    const ctx = sample.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(raw,0,0,40,40);
    const bytes = ctx.getImageData(0,0,40,40).data;
    // Sample within a parallelogram, including rotated or cropped embedded images.
    function proportions(q) {
      let paper = 0, colour = 0, dark = 0, n = 0;
      for (let y=0; y<20; y++) for (let x=0; x<20; x++) {
        const u=(x+.5)/20, v=(y+.5)/20;
        const px=Math.floor(40*(q[0]+u*(q[4]-q[0])+v*(q[2]-q[0])));
        const py=Math.floor(40*(q[1]+u*(q[5]-q[1])+v*(q[3]-q[1])));
        if (px<0 || px>=40 || py<0 || py>=40) continue;
        const i=(py*40+px)*4, lo=Math.min(bytes[i],bytes[i+1],bytes[i+2]), hi=Math.max(bytes[i],bytes[i+1],bytes[i+2]);
        if (lo>202 && hi-lo<45) paper++;
        if (hi-lo>45) colour++;
        if (hi<85) dark++;
        n++;
      }
      return {paper:paper/(n||1),colour:colour/(n||1),dark:dark/(n||1)};
    }
    // A coloured vector illustration or a sheet already using light-on-dark ink
    // can cover the entire page without being a PDF image object.
    const whole = proportions(fullPage);
    if ((whole.colour>.40 && whole.paper<.19) || whole.dark>.78) return [fullPage];
    const regions = [];
    for (let i=0; coords && i+5<coords.length; i+=6) {
      const q = coords.subarray(i,i+6);
      const area = Math.abs((q[4]-q[0])*(q[3]-q[1])-(q[2]-q[0])*(q[5]-q[1]));
      if (area>.55) {
        const p=proportions(q);
        // A page-sized scan of writing needs the same contrast treatment as type.
        if (p.paper>.57 && p.colour<.07) continue;
      }
      regions.push(q);
    }
    return regions;
  }

  function texture(raw,state,tile) {
    if (root.dataset.theme === 'day') return raw;
    const regions = state.pictureRegions ??= pictureRegions(state);
    if (regions.length === 1 && regions[0] === fullPage) return raw;
    const canvas = document.createElement('canvas');
    canvas.width=raw.width; canvas.height=raw.height;
    canvas.setAttribute('aria-hidden','true');
    const ctx=canvas.getContext('2d',{alpha:false});
    print(ctx,raw);
    if (regions.length) {
      const sx = tile ? state.viewport.width*tile.density : raw.width;
      const sy = tile ? state.viewport.height*tile.density : raw.height;
      const dx = tile ? tile.x*tile.density : 0, dy = tile ? tile.y*tile.density : 0;
      ctx.beginPath();
      for (const q of regions) {
        ctx.moveTo(q[0]*sx-dx,q[1]*sy-dy);
        ctx.lineTo(q[4]*sx-dx,q[5]*sy-dy);
        ctx.lineTo((q[4]+q[2]-q[0])*sx-dx,(q[5]+q[3]-q[1])*sy-dy);
        ctx.lineTo(q[2]*sx-dx,q[3]*sy-dy);
        ctx.closePath();
      }
      ctx.clip();
      ctx.drawImage(raw,0,0);
    }
    return canvas;
  }

  window.ReaderAppearance = {
    select, tone, texture,
    get id() { return root.dataset.theme; },
    get reverse() { return palettes[root.dataset.theme].reverse; },
    marker(color) { return root.dataset.theme === 'night' ? nightMarks[color] || color : color; }
  };
})();
