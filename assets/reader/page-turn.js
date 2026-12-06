'use strict';

(() => {
  const PI = Math.PI;
  const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

  // Orthographic projection of the curled sheet. Inverting the cylinder for each
  // visible pixel lets the GPU paint both sides, the crease and its shadow in
  // one draw. The front and the next page are uploaded once per turn.
  const vertexSource = `
    attribute vec2 position;
    varying vec2 uv;
    void main() {
      uv = vec2(position.x, -position.y) * 0.5 + 0.5;
      gl_Position = vec4(position, 0.0, 1.0);
    }`;
  const fragmentSource = `
    precision highp float;
    varying vec2 uv;
    uniform sampler2D frontPage, nextPage;
    uniform vec2 size;
    uniform vec3 reversePaper;
    uniform vec4 fold; // normal (x, y), axis position, radius in device pixels
    uniform float progress;
    const float pi = 3.14159265;

    float insidePaper(vec2 point) {
      vec2 distanceToEdge = min(point, size - point);
      return min(distanceToEdge.x, distanceToEdge.y);
    }

    void main() {
      vec3 under = texture2D(nextPage, uv).rgb;
      if (progress <= 0.0) { gl_FragColor = texture2D(frontPage, uv); return; }
      if (progress >= 1.0) { gl_FragColor = vec4(under, 1.0); return; }
      vec2 pos = uv * size, n = fold.xy;
      float u = dot(pos, n) - fold.z;
      float r = fold.w;
      // Outside the rolled edge and its penumbra there is just the incoming page.
      if (u > 2.5 * r + 1.0) { gl_FragColor = vec4(under, 1.0); return; }

      float sine = clamp(u/r, 0.0, 1.0);
      float angle = asin(sine);
      float cosine = sqrt(max(0.0, 1.0 - sine*sine));
      vec3 page = under;
      if (u <= 0.0) {
        page = texture2D(frontPage, uv).rgb;
      } else if (u < r) {
        vec2 face = pos + n * (r*angle - u);
        float edge = smoothstep(-0.5, 0.5, insidePaper(face));
        vec3 print = texture2D(frontPage, face/size).rgb;
        float shade = 0.17 * (1.0-cosine) * (1.0-cosine);
        page = mix(page, mix(print, vec3(0.18,0.16,0.14), shade), edge);
      }

      // Unwrap the back through the second quarter of the cylinder, followed
      // by the mirrored flat flap. Reject samples outside the original sheet.
      float backU = u <= 0.0 ? pi*r-u : (pi-angle)*r;
      vec2 back = pos + n * (backU - u);
      float backEdge = insidePaper(back);
      float silhouette = min(backEdge, r-u);
      float softness = max(1.0, r*0.18);
      float shadow = 0.20 * smoothstep(-softness, softness, silhouette + softness*0.22);
      float rim = min(r*2.5-u, backEdge);
      if (u > r)
        shadow += 0.26 * (1.0-smoothstep(0.0, r*1.5, u-r)) * smoothstep(-softness, softness, rim);
      page = mix(page, vec3(0.15,0.13,0.11), shadow);

      if (silhouette > -0.75) {
        vec3 paper = mix(reversePaper, texture2D(frontPage, back/size).rgb, 0.15);
        if (u > 0.0) {
          float shade = 0.18 * (1.0-cosine) * (1.0-cosine);
          paper = mix(paper, vec3(0.30,0.24,0.16), shade);
          float light = angle - 0.66;
          paper = mix(paper, vec3(1.0,0.99,0.95), 0.21*exp(-light*light/0.046));
        }
        page = mix(page, paper, smoothstep(-0.75,0.75,silhouette));
      }
      float line = max(0.75, min(size.x,size.y)*0.0014);
      float highlight = (1.0-smoothstep(0.0,line,abs(u-r))) * smoothstep(0.0,1.0,backEdge);
      gl_FragColor = vec4(mix(page,vec3(1.0,0.98,0.90),0.72*highlight), 1.0);
    }`;

  let gpuSurface = null, warming = false;
  const contextOptions = { alpha: false, antialias: false, depth: false, stencil: false,
    failIfMajorPerformanceCaveat: true };

  function prepareGpu() {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    let gl;
    try { gl = canvas.getContext('webgl',contextOptions); }
    catch { return; }
    if (!gl) return;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader,source);
      gl.compileShader(shader);
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return;
    }
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1, 3,-1, -1,3]),gl.STATIC_DRAW);
    const location = gl.getAttribLocation(program,'position');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location,2,gl.FLOAT,false,0,0);
    const uniforms = {};
    for (const name of ['size','reversePaper','fold','progress','frontPage','nextPage'])
      uniforms[name] = gl.getUniformLocation(program,name);
    const textures = [0,1].map(unit => {
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      return texture;
    });
    canvas.addEventListener('webglcontextlost', () => {
      // The DOM page is already underneath the overlay. Finish this turn and
      // use the canvas fallback for the rest of the document on loss of the GPU.
      canvas.style.visibility = 'hidden';
      gpuSurface = null;
    });
    gpuSurface = { canvas, gl, uniforms, textures, maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE) };
    // Some drivers defer compiling the drawing pipeline until the first draw.
    // Issue it on a one-pixel surface in idle time, without waiting for the GPU.
    upload(gpuSurface,0,null);
    gl.uniform2f(uniforms.size,1,1);
    gl.drawArrays(gl.TRIANGLES,0,3);
    gl.flush();
  }

  function upload(surface, unit, image) {
    const { gl, textures } = surface;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D,textures[unit]);
    if (!image?.width || !image.height) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
      return;
    }
    // Older mobile GPUs can limit either dimension below a tall phone snapshot.
    const ratio = surface.maxTexture / Math.max(image.width,image.height);
    if (ratio >= 1) {
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
      return;
    }
    const scaled = document.createElement('canvas');
    scaled.width = Math.max(1,Math.floor(image.width * ratio));
    scaled.height = Math.max(1,Math.floor(image.height * ratio));
    scaled.getContext('2d',{alpha:false}).drawImage(image,0,0,scaled.width,scaled.height);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,scaled);
    scaled.width = scaled.height = 0;
  }

  // Clip a convex polygon using its signed distance from the fold axis.
  function cut(poly, edge, keepGreater) {
    const result = [];
    if (!poly.length) return result;
    let a = poly[poly.length - 1];
    let insideA = keepGreater ? a.u >= edge : a.u <= edge;
    for (const b of poly) {
      const insideB = keepGreater ? b.u >= edge : b.u <= edge;
      if (insideA !== insideB) {
        const f = (edge - a.u) / (b.u - a.u);
        result.push({ x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y), u: edge });
      }
      if (insideB) result.push(b);
      a = b;
      insideA = insideB;
    }
    return result;
  }

  function path(ctx, points) {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.closePath();
  }

  // Draw only the portion of the texture intersecting this strip. m is the projected
  // width per unit of paper. Negative m naturally mirrors the print on the reverse.
  function texture(ctx, image, poly, nx, ny, axis, low, projectedLow, m, w, h, shade) {
    if (poly.length < 3 || Math.abs(m) < 0.00001) return;
    const delta = m - 1;
    const k = projectedLow - low - delta * (axis + low);
    ctx.save();
    ctx.transform(1 + delta * nx * nx, delta * nx * ny, delta * nx * ny, 1 + delta * ny * ny,
      nx * k, ny * k);
    path(ctx, poly);
    ctx.clip();
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (const p of poly) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    const dw = x1 - x0, dh = y1 - y0;
    if (dw > .001 && dh > .001) {
      if (image && image.width && image.height) {
        const sx = image.width / w, sy = image.height / h;
        ctx.drawImage(image, x0 * sx, y0 * sy, dw * sx, dh * sy, x0, y0, dw, dh);
      } else {
        ctx.fillStyle = '#fffdf8';
        ctx.fillRect(x0, y0, dw, dh);
      }
      if (shade) {
        ctx.fillStyle = shade;
        ctx.fillRect(x0, y0, dw, dh);
      }
    }
    ctx.restore();
  }

  function project(p, distance, nx, ny) {
    const move = distance - p.u;
    return { x: p.x + nx * move, y: p.y + ny * move };
  }

  function reverseOutline(sheet, radius, nx, ny) {
    const end = PI * radius, start = end / 2;
    const polygon = cut(sheet, start, true), outline = [];
    const add = p => outline.push(project(p, p.u >= end ? end - p.u : radius * Math.sin(p.u / radius), nx, ny));
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i], b = polygon[(i + 1) % polygon.length];
      add(a);
      // Include the bend along each projected edge of the original sheet.
      for (let j = 0; j <= 9; j++) {
        const u = a.u < b.u ? start + j * start / 9 : end - j * start / 9;
        if (u <= Math.min(a.u, b.u) || u >= Math.max(a.u, b.u)) continue;
        const f = (u - a.u) / (b.u - a.u);
        add({x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y), u});
      }
    }
    return outline;
  }

  function shadowStops(gradient, opacity) {
    gradient.addColorStop(0, 'rgba(32,26,22,' + opacity + ')');
    gradient.addColorStop(.32, 'rgba(37,32,28,' + opacity * .55 + ')');
    gradient.addColorStop(1, 'rgba(45,40,36,0)');
  }

  function sheetShadow(ctx, mask, outline, nx, radius, w, h) {
    if (outline.length < 3) return;
    // Blur the complete projected paper outline, including the ends of the cylinder.
    // A reduced mask keeps the feather continuous while the page text stays full resolution.
    const scale = Math.min(.36, 240 / Math.max(w, h));
    const mw = Math.max(1, Math.ceil(w * scale)), mh = Math.max(1, Math.ceil(h * scale));
    if (mask.width !== mw || mask.height !== mh) { mask.width = mw; mask.height = mh; }
    const shadow = mask.getContext('2d');
    shadow.clearRect(0, 0, mw, mh);
    shadow.save();
    const sx = mw / w, sy = mh / h;
    shadow.setTransform(sx, 0, 0, sy, -.034 * radius * nx * sx, .036 * radius * sy);
    shadow.filter = 'blur(' + Math.max(.55, radius * .145 * scale) + 'px)';
    path(shadow, outline);
    shadow.fillStyle = 'rgba(52,46,39,.235)';
    shadow.fill();
    shadow.restore();
    ctx.drawImage(mask, 0, 0, w, h);
  }

  // A gradient beyond an edge is cheaper than blurring a screen-sized path on every frame.
  function edgeShadow(ctx, a, b, dx, dy, opacity) {
    const length = Math.hypot(dx, dy);
    const tangent = Math.hypot(b.x - a.x, b.y - a.y);
    if (length < .6 || tangent < 1) return;
    const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
    const g = ctx.createLinearGradient(x, y, x + dx, y + dy);
    shadowStops(g, opacity);
    path(ctx, [a, b, {x: b.x + dx, y: b.y + dy}, {x: a.x + dx, y: a.y + dy}]);
    ctx.fillStyle = g;
    ctx.fill();
    const tx = (b.x - a.x) * length / tangent, ty = (b.y - a.y) * length / tangent;
    for (const sign of [-1, 1]) {
      const point = sign < 0 ? a : b;
      ctx.save();
      ctx.transform(sign * tx, sign * ty, dx, dy, point.x, point.y);
      const cap = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      shadowStops(cap, opacity);
      ctx.fillStyle = cap;
      ctx.fillRect(0, 0, 1, 1);
      ctx.restore();
    }
  }

  function spine(ctx, ends, nx, ny, radius, size) {
    if (ends.length < 2) return;
    const a = project(ends[0], radius, nx, ny);
    const b = project(ends[ends.length - 1], radius, nx, ny);
    edgeShadow(ctx, a, b, nx * radius * 1.5, ny * radius * 1.5, .28);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineWidth = size;
    ctx.strokeStyle = 'rgba(255,249,230,.78)';
    ctx.stroke();
  }

  // The fallback only approximates the narrow rolled section. Its strip
  // lighting and projection ratios are independent of page size and gesture.
  const stripCount = 12;
  const strips = Array.from({length: stripCount}, (_, i) => {
    const theta = PI * (i + .5) / stripCount;
    const back = i >= stripCount / 2;
    const light = Math.cos(theta);
    const glint = Math.exp(-((theta - 2.48) ** 2) / .046);
    const tint = !back ? 'rgba(47,40,35,' + .17 * (1 - light) ** 2 + ')' :
      glint > .45 ? 'rgba(255,253,241,' + .21 * glint + ')' : 'rgba(76,60,40,' + .18 * (1 + light) ** 2 + ')';
    const projection = Math.sin(i * PI / stripCount);
    const slope = (Math.sin((i + 1) * PI / stripCount) - projection) * stripCount / PI;
    return { back, tint, projection, slope };
  });

  window.PageCurl = class PageCurl {
    static warmUp() {
      if (warming) return;
      warming = true;
      const onIdle = () => {
        if (document.getElementById('pageCurl')) setTimeout(onIdle, 200);
        else prepareGpu();
      };
      if (window.requestIdleCallback) window.requestIdleCallback(onIdle);
      else setTimeout(onIdle, 150);
    }

    static createCanvas() {
      PageCurl.warmUp();
      return gpuSurface && !gpuSurface.canvas.isConnected && !gpuSurface.gl.isContextLost()
        ? gpuSurface.canvas : document.createElement('canvas');
    }

    constructor(canvas, frontSnapshot, underSnapshot, direction, grabY, reverse = '#f6f1e5') {
      this.reverse = reverse;
      this.canvas = canvas;
      this.front = frontSnapshot;
      this.under = underSnapshot;
      this.direction = direction < 0 ? -1 : 1;
      this.grab = Number.isFinite(grabY) ? clamp(grabY, 0, 1) : .5;
      this.gpu = gpuSurface?.canvas === canvas ? gpuSurface : null;
      if (this.gpu) {
        const { gl, uniforms } = this.gpu;
        const rgb = Number.parseInt(reverse.slice(1),16);
        gl.viewport(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight);
        gl.uniform2f(uniforms.size,canvas.width,canvas.height);
        gl.uniform3f(uniforms.reversePaper,(rgb>>16)/255,((rgb>>8)&255)/255,(rgb&255)/255);
        upload(this.gpu,0,frontSnapshot);
        gl.uniform1i(uniforms.frontPage,0);
        this.setUnder(underSnapshot);
        return;
      }
      this.ctx = canvas.getContext('2d',{alpha:false});
      this.shadow = document.createElement('canvas');

      // On the reverse only a faint impression of the print shows through the paper.
      // It can be downsampled once without blurring the actual page being read.
      this.back = document.createElement('canvas');
      const sourceW = frontSnapshot?.width || canvas.width || 1;
      const sourceH = frontSnapshot?.height || canvas.height || 1;
      const scale = Math.min(1, 960 / Math.max(sourceW, sourceH));
      this.back.width = Math.max(1, Math.round(sourceW * scale));
      this.back.height = Math.max(1, Math.round(sourceH * scale));
      const back = this.back.getContext('2d');
      back.fillStyle = this.reverse;
      back.fillRect(0, 0, this.back.width, this.back.height);
      if (frontSnapshot?.width && frontSnapshot.height) {
        back.globalAlpha = .15;
        back.drawImage(frontSnapshot, 0, 0, this.back.width, this.back.height);
      }
    }

    setUnder(snapshot) {
      this.under = snapshot;
      if (!this.gpu) return;
      const { gl, uniforms } = this.gpu;
      const unit = snapshot === this.front ? 0 : 1;
      if (unit === 1) upload(this.gpu,1,snapshot);
      gl.uniform1i(uniforms.nextPage,unit);
    }

    draw(progress, dragY) {
      if (!this.ctx && !this.gpu) return;
      const ctx = this.ctx, w = this.canvas.width, h = this.canvas.height;
      if (!w || !h) return;
      const p = Number.isFinite(progress) ? clamp(progress, 0, 1) : 0;
      const finger = Number.isFinite(dragY) ? clamp(dragY, 0, 1) : this.grab;
      const tilt = ((this.grab - .5) * 1.18 + (this.grab - finger) * .85) * w / h;
      const magnitude = Math.hypot(1, tilt);
      const nx = this.direction / magnitude, ny = tilt / magnitude;
      const near = Math.max(0,w*nx) + Math.max(0,h*ny);
      const far = Math.min(0,w*nx) + Math.min(0,h*ny);
      const travel = p * (.53 + .47 * p);
      const axis = near + (far - near) * travel;
      const radius = Math.max(.001, Math.min((near - axis) * .26, Math.min(w * .094, h * .11) * Math.sin(PI * p) ** .68));
      if (this.gpu) {
        const { gl, uniforms } = this.gpu;
        gl.uniform4f(uniforms.fold,nx,ny,axis,radius);
        gl.uniform1f(uniforms.progress,p);
        gl.drawArrays(gl.TRIANGLES,0,3);
        return;
      }

      const base = p === 0 ? this.front : this.under;
      if (base?.width && base.height) ctx.drawImage(base, 0, 0, w, h);
      else { ctx.fillStyle = this.reverse; ctx.fillRect(0, 0, w, h); }
      if (p === 0 || p === 1) return;
      const sheet = [{x: 0, y: 0, u: -axis}, {x: w, y: 0, u: w*nx-axis},
        {x: w, y: h, u: w*nx+h*ny-axis}, {x: 0, y: h, u: h*ny-axis}];
      const end = PI * radius, crest = end / 2;

      // The unlifted part of the current page stays registered with the stationary book.
      texture(ctx, this.front, cut(sheet, 0, false), nx, ny, axis, 0, 0, 1, w, h);
      const reverse = cut(sheet, end, true);
      const outline = reverseOutline(sheet, radius, nx, ny);

      // Along the curved part u = radius * theta. Its projection is radius * sin(theta).
      // After a quarter turn the same surface faces away, exposing the paper's reverse.
      const step = end / stripCount;
      for (let i = 0; i < stripCount; i++) {
        if (i === stripCount / 2) {
          if (outline.length >= 3) {
            // The lifted flap casts its shadow on both the flat face and the visible bend.
            sheetShadow(ctx, this.shadow, outline, nx, radius, w, h);
            path(ctx, outline);
            ctx.fillStyle = this.reverse;
            ctx.fill();
          }
        }
        const band = strips[i];
        const startU = i * step, stopU = (i + 1) * step;
        // Adjacent canvas clips have separately antialiased edges. Let them overlap
        // by a device pixel so dark print and the sheet underneath cannot show in the join.
        const overlap = Math.min(step * .35, 1 / Math.max(.15, Math.abs(band.slope)));
        const strip = cut(cut(sheet, i ? startU - overlap : startU, true),
          i + 1 < stripCount ? stopU + overlap : stopU, false);
        texture(ctx, band.back ? this.back : this.front, strip, nx, ny, axis, startU,
          radius * band.projection, band.slope, w, h, band.tint);
      }
      texture(ctx, this.back, reverse, nx, ny, axis, end, 0, -1, w, h);
      const crestEnds = cut(sheet, crest, false).filter(point => Math.abs(point.u - crest) < .001);
      spine(ctx, crestEnds, nx, ny, radius, Math.max(.75, Math.min(w, h) * .0014));
    }

    dispose() {
      if (this.gpu && this.gpu === gpuSurface) {
        // Keep the program and tiny textures for the next turn. Release both
        // full-size page images as soon as the real document is back on screen.
        upload(this.gpu,0,null);
        upload(this.gpu,1,null);
      }
      if (this.back) this.back.width = this.back.height = 0;
      if (this.shadow) this.shadow.width = this.shadow.height = 0;
      this.back = this.shadow = this.front = this.under = this.ctx = this.canvas = this.gpu = null;
    }
  };
})();
