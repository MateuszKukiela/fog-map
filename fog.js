// Fog-of-war rendering and exploration stats.
// level()/stats() are pure (tested in Node); FogLayer needs a browser + MapLibre map (WebGL).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Fog = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EARTH_CIRCUMFERENCE_M = 40075016.686;
  const TILE_SIZE = 512; // MapLibre world size at zoom 0
  const MIN_LEVEL = 4;
  const MAX_LEVEL = 21; // ~19 m cells at the equator
  const MIN_RADIUS_PX = 2.5; // keep a single visit visible from world view
  const STATS_LEVEL = 19; // ~76 m cells at the equator, ~47 m in central Europe
  const PLACES_LEVEL = 18;

  function mercX(lng) {
    return (lng + 180) / 360;
  }

  function mercY(lat) {
    const s = Math.sin((Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }

  function latFromMercY(y) {
    return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  }

  // Points and segments snapped to a 2^k grid with duplicates removed. Cached per level,
  // so zoomed-out frames draw a few thousand marks instead of every GPS fix.
  function level(prep, k) {
    let lv = prep.levels.get(k);
    if (lv) return lv;
    const n = 2 ** k;
    const cell = (v) => Math.min(n - 1, Math.floor(v * n));

    const seen = new Set();
    const px = [];
    for (let i = 0; i < prep.x.length; i++) {
      const ix = cell(prep.x[i]),
        iy = cell(prep.y[i]);
      const key = ix * n + iy;
      if (seen.has(key)) continue;
      seen.add(key);
      px.push((ix + 0.5) / n, (iy + 0.5) / n);
    }

    const seenSeg = new Set();
    const ss = [];
    for (let i = 0; i < prep.seg.length; i += 4) {
      const ax = cell(prep.seg[i]),
        ay = cell(prep.seg[i + 1]);
      const bx = cell(prep.seg[i + 2]),
        by = cell(prep.seg[i + 3]);
      const a = ax * n + ay,
        b = bx * n + by;
      if (a === b) continue; // fits inside one cell, the points cover it
      const key = a < b ? a + ':' + b : b + ':' + a;
      if (seenSeg.has(key)) continue;
      seenSeg.add(key);
      ss.push((ax + 0.5) / n, (ay + 0.5) / n, (bx + 0.5) / n, (by + 0.5) / n);
    }

    lv = { pts: Float64Array.from(px), seg: Float64Array.from(ss) };
    prep.levels.set(k, lv);
    return lv;
  }

  // Summary numbers for the selected points.
  function stats(data, segPairs, include) {
    const KIND_VISIT = 1;
    const n = 2 ** STATS_LEVEL;
    // Cells as column -> Set of rows: one ix * n + iy key would pass 2^31 and make every add allocate.
    const cols = new Map();
    let lastX = -1,
      lastY = -1,
      col = null;
    const addCell = (x, y) => {
      const ix = Math.floor(x * n),
        iy = Math.floor(y * n);
      if (ix !== lastX) {
        lastX = ix;
        col = cols.get(ix);
        if (!col) {
          col = new Set();
          cols.set(ix, col);
        }
      } else if (iy === lastY) return; // half-cell steps along a route mostly repeat the last cell
      lastY = iy;
      col.add(iy);
    };

    const places = new Set();
    const pn = 2 ** PLACES_LEVEL;
    const days = new Set();
    let points = 0,
      visits = 0,
      first = Infinity,
      last = -Infinity;

    for (let i = 0; i < data.lat.length; i++) {
      if (include && !include[i]) continue;
      points++;
      const x = mercX(data.lng[i]),
        y = mercY(data.lat[i]);
      addCell(x, y);
      if (data.kind[i] === KIND_VISIT) {
        visits++;
        places.add(Math.floor(x * pn) * pn + Math.floor(y * pn));
      }
      const t = data.t[i];
      if (Number.isFinite(t)) {
        if (t < first) first = t;
        if (t > last) last = t;
        const d = new Date(t);
        days.add(d.getFullYear() * 400 + d.getMonth() * 32 + d.getDate());
      }
    }

    // Walk each segment in half-cell steps so routes count as explored ground.
    const step = 0.5 / n;
    for (let k = 0; k < segPairs.length; k += 2) {
      const a = segPairs[k],
        b = segPairs[k + 1];
      if (include && !(include[a] && include[b])) continue;
      const ax = mercX(data.lng[a]),
        ay = mercY(data.lat[a]);
      const bx = mercX(data.lng[b]),
        by = mercY(data.lat[b]);
      const steps = Math.min(5000, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let s = 1; s < steps; s++) addCell(ax + ((bx - ax) * s) / steps, ay + ((by - ay) * s) / steps);
    }

    let areaM2 = 0;
    const side = EARTH_CIRCUMFERENCE_M / n;
    for (const rows of cols.values()) {
      for (const iy of rows) {
        const cos = Math.cos((latFromMercY((iy + 0.5) / n) * Math.PI) / 180);
        areaM2 += (side * cos) ** 2;
      }
    }

    return {
      points,
      visits,
      places: places.size,
      days: days.size,
      areaKm2: areaM2 / 1e6,
      first: Number.isFinite(first) ? first : null,
      last: Number.isFinite(last) ? last : null,
    };
  }

  // Fog drawn by the GPU as a MapLibre custom layer. Each frame, in two passes:
  // 1. prerender: every revealed point and route piece is a soft-edged capsule (a point is a capsule
  //    of length 0), drawn into a mask texture with MAX blending: 1 = clear, 0 = fog.
  // 2. render: one full-screen triangle paints the fog color where the mask isn't clear.
  // The points live on the GPU (one buffer per detail level), so a frame costs no JavaScript per point.
  const CAPSULE_VS = `
    attribute vec2 a_corner;
    attribute vec4 a_seg;
    uniform mat4 u_matrix;
    uniform vec2 u_hi, u_lo;
    uniform float u_ws, u_reach;
    varying vec2 v_p, v_a, v_b;
    void main() {
      // Relative to the map center (split into two floats), in CSS px: float32 keeps street-level detail.
      vec2 a = ((a_seg.xy - u_hi) - u_lo) * u_ws;
      vec2 b = ((a_seg.zw - u_hi) - u_lo) * u_ws;
      vec2 d = b - a;
      float len = length(d);
      vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
      vec2 p = (a + b) * 0.5 + dir * a_corner.x * (len * 0.5 + u_reach) + vec2(-dir.y, dir.x) * a_corner.y * u_reach;
      v_p = p; v_a = a; v_b = b;
      gl_Position = u_matrix * vec4(p / u_ws, 0.0, 1.0);
    }`;
  const CAPSULE_FS = `
    precision highp float;
    uniform float u_r, u_soft;
    varying vec2 v_p, v_a, v_b;
    void main() {
      vec2 pa = v_p - v_a, ba = v_b - v_a;
      float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
      float dist = length(pa - ba * h);
      gl_FragColor = vec4(1.0 - smoothstep(u_r - u_soft, u_r + u_soft, dist));
    }`;
  const FOG_VS = `
    attribute vec2 a_pos;
    varying vec2 v_uv;
    void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
  const FOG_FS = `
    precision mediump float;
    uniform sampler2D u_mask;
    uniform vec3 u_color;
    uniform float u_opacity;
    varying vec2 v_uv;
    void main() {
      float a = u_opacity * (1.0 - texture2D(u_mask, v_uv).r);
      gl_FragColor = vec4(u_color * a, a); // premultiplied, like the map
    }`;

  function program(gl, vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs],
    ]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('Fog shader: ' + gl.getShaderInfoLog(sh));
      gl.attachShader(p, sh);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Fog shader: ' + gl.getProgramInfoLog(p));
    const loc = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      loc[name] = gl.getUniformLocation(p, name);
    }
    for (const name of ['a_corner', 'a_seg', 'a_pos']) loc[name] = gl.getAttribLocation(p, name);
    return { p, loc };
  }

  class FogLayer {
    constructor(map) {
      this.map = map;
      this.prep = null;
      this.radiusM = 150;
      this.opacity = 0.88;
      this.color = [8 / 255, 11 / 255, 24 / 255];
      this.visible = true;
      this.buffers = new Map(); // detail level -> { buf, count } on the GPU
      this.id = 'fog';
      this.type = 'custom';
      this.renderingMode = '2d';
      const add = () => map.addLayer(this);
      if (map.isStyleLoaded()) add();
      else map.once('load', add);
    }

    setData(prep) {
      this.prep = prep;
      this.dropBuffers();
      this.map.triggerRepaint();
    }

    setRadius(m) {
      this.radiusM = m;
      this.map.triggerRepaint();
    }

    setOpacity(o) {
      this.opacity = o;
      this.map.triggerRepaint();
    }

    setVisible(v) {
      this.visible = v;
      this.map.triggerRepaint();
    }

    dropBuffers() {
      if (this.gl) for (const { buf } of this.buffers.values()) this.gl.deleteBuffer(buf);
      this.buffers.clear();
    }

    // MapLibre custom layer hooks.
    onAdd(map, gl) {
      this.gl = gl;
      this.gl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
      this.inst = this.gl2 ? null : gl.getExtension('ANGLE_instanced_arrays');
      this.vao = this.gl2 ? null : gl.getExtension('OES_vertex_array_object');
      this.blendMax = this.gl2 ? gl.MAX : gl.getExtension('EXT_blend_minmax')?.MAX_EXT;
      this.capsule = program(gl, CAPSULE_VS, CAPSULE_FS);
      this.fogProg = program(gl, FOG_VS, FOG_FS);
      this.corners = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), gl.STATIC_DRAW);
      this.triangle = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.triangle);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      this.tex = gl.createTexture();
      this.fbo = gl.createFramebuffer();
      this.maskW = this.maskH = 0;
    }

    onRemove() {
      const gl = this.gl;
      this.dropBuffers();
      for (const b of [this.corners, this.triangle]) gl.deleteBuffer(b);
      gl.deleteTexture(this.tex);
      gl.deleteFramebuffer(this.fbo);
      gl.deleteProgram(this.capsule.p);
      gl.deleteProgram(this.fogProg.p);
    }

    // The detail level's capsules as [ax, ay, bx, by] on the GPU, uploaded the first time it's needed.
    levelBuffer(k) {
      let b = this.buffers.get(k);
      if (b) return b;
      const lv = level(this.prep, k);
      const np = lv.pts.length / 2;
      const data = new Float32Array((np + lv.seg.length / 4) * 4);
      for (let i = 0; i < np; i++) data.set([lv.pts[2 * i], lv.pts[2 * i + 1], lv.pts[2 * i], lv.pts[2 * i + 1]], 4 * i);
      data.set(lv.seg, np * 4);
      const gl = this.gl;
      b = { buf: gl.createBuffer(), count: data.length / 4 };
      gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      this.buffers.set(k, b);
      return b;
    }

    divisor(loc, n) {
      if (this.gl2) this.gl.vertexAttribDivisor(loc, n);
      else this.inst.vertexAttribDivisorANGLE(loc, n);
    }

    unbindVao() {
      // MapLibre draws with vertex array objects: set our attributes on the default one, never on theirs.
      if (this.gl2) this.gl.bindVertexArray(null);
      else this.vao?.bindVertexArrayOES(null);
    }

    // Pass 1: the mask, at CSS-pixel resolution (soft edges don't need more).
    prerender(gl, matrix) {
      if (!this.visible) return;
      const map = this.map;
      const w = Math.max(1, Math.round(gl.drawingBufferWidth / devicePixelRatio));
      const h = Math.max(1, Math.round(gl.drawingBufferHeight / devicePixelRatio));
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      const prevViewport = gl.getParameter(gl.VIEWPORT);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      if (w !== this.maskW || h !== this.maskH) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        for (const [k, v] of [
          [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
          [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
          [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
          [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
        ])
          gl.texParameteri(gl.TEXTURE_2D, k, v);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
        this.maskW = w;
        this.maskH = h;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      if (this.prep) {
        const zoom = map.getZoom();
        const center = map.getCenter();
        const ws = TILE_SIZE * 2 ** zoom;
        const metersPerPx = (EARTH_CIRCUMFERENCE_M * Math.cos((center.lat * Math.PI) / 180)) / ws;
        const r = Math.max(MIN_RADIUS_PX, this.radiusM / metersPerPx);
        // Half-width of the soft edge: twice the old Gaussian blur radius matches its 10–90% fade.
        const soft = Math.max(0.75, 2 * Math.min(14, r * 0.35));
        const cellPx = Math.max(1.5, r / 3);
        const k = Math.max(MIN_LEVEL, Math.min(MAX_LEVEL, Math.ceil(Math.log2(ws / cellPx))));
        const { buf, count } = this.levelBuffer(k);

        // Shift the matrix to the map center in double precision; the shader adds the rest.
        const ox = mercX(center.lng),
          oy = mercY(center.lat);
        const m = Float32Array.from(matrix);
        for (let i = 0; i < 4; i++) m[12 + i] = matrix[i] * ox + matrix[4 + i] * oy + matrix[12 + i];
        const hx = Math.fround(ox),
          hy = Math.fround(oy);

        const { p, loc } = this.capsule;
        gl.useProgram(p);
        gl.uniformMatrix4fv(loc.u_matrix, false, m);
        gl.uniform2f(loc.u_hi, hx, hy);
        gl.uniform2f(loc.u_lo, ox - hx, oy - hy);
        gl.uniform1f(loc.u_ws, ws);
        gl.uniform1f(loc.u_reach, r + soft);
        gl.uniform1f(loc.u_r, r);
        gl.uniform1f(loc.u_soft, soft);
        gl.enable(gl.BLEND);
        if (this.blendMax) {
          gl.blendEquation(this.blendMax);
          gl.blendFunc(gl.ONE, gl.ONE);
        } else {
          gl.blendEquation(gl.FUNC_ADD); // no MAX: "screen" blending, close enough
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
        }

        this.unbindVao();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
        gl.enableVertexAttribArray(loc.a_corner);
        gl.vertexAttribPointer(loc.a_corner, 2, gl.FLOAT, false, 0, 0);
        this.divisor(loc.a_corner, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.enableVertexAttribArray(loc.a_seg);
        gl.vertexAttribPointer(loc.a_seg, 4, gl.FLOAT, false, 0, 0);
        this.divisor(loc.a_seg, 1);
        if (this.gl2) gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
        else this.inst.drawArraysInstancedANGLE(gl.TRIANGLES, 0, 6, count);
        this.divisor(loc.a_seg, 0);
        gl.disableVertexAttribArray(loc.a_seg);
        gl.disableVertexAttribArray(loc.a_corner);
        gl.blendEquation(gl.FUNC_ADD);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
    }

    // Pass 2: fog over the map, cut where the mask is clear.
    render(gl) {
      if (!this.visible) return;
      const { p, loc } = this.fogProg;
      gl.useProgram(p);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.uniform1i(loc.u_mask, 0);
      gl.uniform3fv(loc.u_color, this.color);
      gl.uniform1f(loc.u_opacity, this.opacity);
      this.unbindVao();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.triangle);
      gl.enableVertexAttribArray(loc.a_pos);
      gl.vertexAttribPointer(loc.a_pos, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disableVertexAttribArray(loc.a_pos);
    }
  }

  return { level, stats, mercX, mercY, FogLayer };
});
