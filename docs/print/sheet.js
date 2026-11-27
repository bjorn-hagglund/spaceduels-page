/*
 * sheet.js — pack many unique figures onto a print sheet (e.g. 500 x 70 cm wrapping paper).
 *
 * Browser: window.GreenSheet (load greenman.js first). Node: require('./sheet.js').
 *
 * Packing: each figure's silhouette is rasterised into an occupancy grid (default 1 mm cells)
 * at several random rotations. Candidate positions are sampled from free cells near a
 * "frontier" that sweeps along the sheet; among the non-overlapping ones, the candidate
 * that touches the most already-placed neighbours wins. That interlocks arms and legs
 * tightly without any grid structure. A final pass fills leftover holes with smaller figures.
 *
 * Units in the SVG: 0.1 mm. Pen width is set in mm and is identical for every figure.
 */
(function (root, factory) {
  const GM = root.GreenMan || (typeof require === 'function' ? require('./greenman.js') : null);
  const api = factory(GM);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GreenSheet = api;
})(typeof self !== 'undefined' ? self : this, function (GM) {
  'use strict';

  const U = 10; // SVG units per mm

  const SHEET_DEFAULTS = {
    widthCm: 500.6,       // full file size incl. 3 mm bleed on each side (Vistaprint 500 x 70 cm)
    heightCm: 70.6,
    figureHeightCm: 15,   // nominal figure height
    sizeVariation: 0.15,  // ± fraction
    penMm: 0.5,
    gapMm: 3,             // minimum distance between figures (ink to ink)
    rotation: 180,        // max degrees from upright (180 = any orientation)
    offEdge: true,        // figures may run off the sheet edges (cropped)
    fillGaps: true,       // fill leftover holes with smaller figures
    minScale: 0.5,
    background: '#ffffff',// 'none' for transparent
    colors: [{ color: '#69ad2d', weight: 1 }],
    seed: 'sheet-1',
    cellMm: 1,            // packing grid resolution
    effort: 1,            // more = more candidates tried per figure (tighter, slower)
    mutation: 0.1,        // fraction of figures with one dramatically long body part
    figure: {},           // style params passed to GreenMan.generate (wobble, pose, inkColor, ...)
  };

  // ------------------------------------------------------------ raster helpers
  const diskCache = new Map();
  function disk(r) {
    if (diskCache.has(r)) return diskCache.get(r);
    const out = [];
    const ri = Math.ceil(r);
    for (let y = -ri; y <= ri; y++) for (let x = -ri; x <= ri; x++) if (x * x + y * y <= r * r + 0.01) out.push(x, y);
    diskCache.set(r, out);
    return out;
  }
  function dilate(src, w, h, r) {
    if (r <= 0) return src.slice();
    const dst = src.slice(), d = disk(r);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!src[i]) continue;
      // only boundary cells need stamping
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && src[i - 1] && src[i + 1] && src[i - w] && src[i + w]) continue;
      for (let k = 0; k < d.length; k += 2) {
        const xx = x + d[k], yy = y + d[k + 1];
        if (xx >= 0 && yy >= 0 && xx < w && yy < h) dst[yy * w + xx] = 1;
      }
    }
    return dst;
  }

  // Rasterise a figure outline rotated by `ang` around its centre into cell space.
  function rasterFigure(fig, ang, cellU, rA, rG, ringW, rng) {
    const cs = Math.cos(ang), sn = Math.sin(ang), k = 1 / cellU;
    const cx = fig.width / 2, cy = fig.height / 2;
    const layers = fig.outlineCoarse.map((layer) => layer.map((l) => l.map((p) => {
      const x = p[0] - cx, y = p[1] - cy;
      return [(x * cs - y * sn) * k, (x * sn + y * cs) * k];
    })));
    const loops = [].concat(...layers);
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const l of loops) for (const p of l) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    const m = Math.ceil(Math.max(rG, rA + ringW)) + 2;
    const ox = Math.floor(x0) - m, oy = Math.floor(y0) - m;
    const w = Math.ceil(x1) + m - ox + 1, h = Math.ceil(y1) + m - oy + 1;
    const R = new Uint8Array(w * h);
    // scanline even-odd fill, one layer at a time (layers overlap; OR them)
    for (const layer of layers) {
    const edges = [];
    for (const l of layer) for (let i = 0; i < l.length; i++) {
      const a = l[i], b = l[(i + 1) % l.length];
      if (a[1] === b[1]) continue;
      edges.push(a[1] < b[1] ? [a[0], a[1], b[0], b[1]] : [b[0], b[1], a[0], a[1]]);
    }
    edges.sort((p, q) => p[1] - q[1]);
    const xs = [];
    let active = [], next = 0;
    for (let j = 0; j < h; j++) {
      const yc = oy + j + 0.5;
      while (next < edges.length && edges[next][1] <= yc) active.push(edges[next++]);
      active = active.filter((e) => e[3] > yc);
      xs.length = 0;
      for (const e of active) if (e[1] <= yc) xs.push(e[0] + ((yc - e[1]) / (e[3] - e[1])) * (e[2] - e[0]));
      xs.sort((p, q) => p - q);
      for (let t = 0; t + 1 < xs.length; t += 2) {
        const a = Math.max(0, Math.ceil(xs[t] - ox - 0.5)), b = Math.min(w - 1, Math.floor(xs[t + 1] - ox - 0.5));
        for (let i = a; i <= b; i++) R[j * w + i] = 1;
      }
    }
    }
    const A = dilate(R, w, h, rA);
    const ringM = dilate(A, w, h, ringW);
    // cells relative to the figure centre cell (centre is at local (-ox, -oy))
    const acells = [], ring = [];
    let rawCount = 0;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const v = j * w + i;
      if (R[v]) rawCount++;
      if (A[v]) acells.push(i + ox, j + oy);
      else if (ringM[v]) ring.push(i + ox, j + oy);
    }
    // shuffle test cells so collisions are found early
    const n = acells.length / 2;
    for (let i = n - 1; i > 0; i--) {
      const r = Math.floor(rng.next() * (i + 1));
      let t = acells[2 * i]; acells[2 * i] = acells[2 * r]; acells[2 * r] = t;
      t = acells[2 * i + 1]; acells[2 * i + 1] = acells[2 * r + 1]; acells[2 * r + 1] = t;
    }
    return { ang, R, w, h, ox, oy, rG, acells: Int32Array.from(acells), ring: Int32Array.from(ring), rawCount };
  }

  // ------------------------------------------------------------ main
  function* build(opts) {
    const O = Object.assign({}, SHEET_DEFAULTS, opts || {});
    O.figure = Object.assign({}, O.figure || {});
    const rng = GM.makeRng(O.seed + ':sheet');
    const cell = O.cellMm, cellU = cell * U;
    const sheetW = Math.round(O.widthCm * 10 * U), sheetH = Math.round(O.heightCm * 10 * U);
    const W = Math.ceil(sheetW / cellU), H = Math.ceil(sheetH / cellU);
    const occ = new Uint8Array(W * H);
    const colFree = new Int32Array(W).fill(H);
    const penU = O.penMm * U;
    const rA = Math.max(1, Math.round((O.penMm / 2 + 0.6) / cell)); // ink + overshoot margin
    const rG = rA + O.gapMm / cell;
    const ringW = Math.max(2, Math.round(3 / cell));
    const figHU = O.figureHeightCm * 10 * U;
    const effort = Math.max(0.2, O.effort);

    const colors = (O.colors && O.colors.length ? O.colors : SHEET_DEFAULTS.colors).filter((c) => (c.weight ?? 1) > 0);
    const totalW = colors.reduce((s, c) => s + (c.weight ?? 1), 0);
    const pickColor = () => {
      let t = rng.next() * totalW;
      for (const c of colors) { t -= c.weight ?? 1; if (t <= 0) return c.color; }
      return colors[colors.length - 1].color;
    };

    let figIndex = 0;
    function newFigure(scale) {
      const seed = O.seed + '-' + figIndex++;
      const g = GM.generate(seed, Object.assign({}, O.figure, {
        height: figHU * scale,
        penWidth: penU,
        markerColor: pickColor(),
        nonScalingStroke: false, // the sheet is scaled to cm, so strokes must scale with it
        precision: 1,
        simplify: 0.2,
        fieldStep: 3,
        mutation: O.mutation,
      }));
      g.scale = scale;
      const keep = Math.max(1, Math.floor(cellU / 8));
      g.outlineCoarse = (g.outlineLayers || [g.outline]).map((layer) => layer.map((l) => l.filter((_, i) => i % keep === 0)));
      g.outline = g.outlineLayers = null;
      return g;
    }

    function test(mask, cx, cy) {
      const a = mask.acells, n = a.length;
      let inside = 0;
      for (let k = 0; k < n; k += 2) {
        const x = cx + a[k], y = cy + a[k + 1];
        if (x < 0 || y < 0 || x >= W || y >= H) { if (!O.offEdge) return -1; continue; }
        if (occ[y * W + x]) return -1;
        inside++;
      }
      if (inside < 0.45 * (n / 2)) return -1;
      const r = mask.ring;
      let c = 0;
      for (let k = 0; k < r.length; k += 2) {
        const x = cx + r[k], y = cy + r[k + 1];
        if (x < 0 || y < 0 || x >= W || y >= H) c += O.offEdge ? 0.35 : 1;
        else if (occ[y * W + x]) c++;
      }
      return c / (r.length / 2);
    }

    const randAngle = () => ((rng.next() * 2 - 1) * Math.min(180, O.rotation) * Math.PI) / 180;

    // Try to place `fig`; free cells are drawn by `sampleFree()`; `bias(cx)` adds to the score.
    function tryPlace(fig, sampleFree, bias, nRot, nPos) {
      let best = null;
      for (let r = 0; r < nRot; r++) {
        const mask = rasterFigure(fig, randAngle(), cellU, rA, rG, ringW, rng);
        const nA = mask.acells.length / 2;
        for (let t = 0; t < nPos; t++) {
          const f = sampleFree();
          if (!f) break;
          // align a random cell of the figure onto the free cell
          const k = Math.floor(rng.next() * nA) * 2;
          const cx = f[0] - mask.acells[k], cy = f[1] - mask.acells[k + 1];
          const s = test(mask, cx, cy);
          if (s < 0) continue;
          const score = s + bias(cx) + rng.next() * 0.02;
          if (!best || score > best.score) best = { score, mask, cx, cy };
        }
      }
      return best;
    }

    const placed = [];
    let coveredRaw = 0;
    function place(fig, p) {
      const { mask, cx, cy } = p;
      const G = dilate(mask.R, mask.w, mask.h, mask.rG);
      for (let j = 0; j < mask.h; j++) for (let i = 0; i < mask.w; i++) {
        const v = j * mask.w + i;
        if (!G[v]) continue;
        const x = cx + i + mask.ox, y = cy + j + mask.oy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const q = y * W + x;
        if (!occ[q]) { occ[q] = 1; colFree[x]--; }
        if (mask.R[v]) coveredRaw++;
      }
      placed.push({ fig, x: (cx + 0.5) * cellU, y: (cy + 0.5) * cellU, deg: (mask.ang * 180) / Math.PI });
    }

    // ---- pass 1: frontier sweep along the sheet
    let fx = 0, push = 0, pending = null;
    const span = Math.max(40, (figHU / cellU) * 0.9);
    const t0 = Date.now();
    const win = Math.max(5, Math.round(20 / cell));
    const freeAvg = (x) => { let s = 0, n = 0; for (let i = x; i < Math.min(W, x + win); i++, n++) s += colFree[i]; return n ? s / n : 0; };
    while (true) {
      while (fx < W && freeAvg(fx) < 0.22 * H) fx++;
      const fxe = fx + push;
      if (fxe >= W + (O.offEdge ? span * 0.3 : 0)) break;
      if (!pending) pending = newFigure(1 + (rng.next() * 2 - 1) * O.sizeVariation);
      const lo = Math.max(0, Math.floor(fxe - span * 0.25)), hi = Math.min(W - 1, Math.ceil(fxe + span));
      const sampleFree = () => {
        for (let t = 0; t < 40; t++) {
          const x = lo + Math.floor(rng.next() * (hi - lo + 1)), y = Math.floor(rng.next() * H);
          if (!occ[y * W + x]) return [x, y];
        }
        return null;
      };
      const bias = (cx) => -0.5 * Math.max(0, cx - fxe) / span;
      const p = tryPlace(pending, sampleFree, bias, Math.round(5 * effort), Math.round(70 * effort));
      if (p) { place(pending, p); pending = null; push = Math.max(0, push - 2); }
      else push += Math.max(4, Math.round(8 / cell));
      yield { phase: 'Packing', placed: placed.length, progress: Math.min(1, fxe / W) * (O.fillGaps ? 0.75 : 1), ms: Date.now() - t0 };
    }

    // ---- pass 2: fill holes with smaller figures
    if (O.fillGaps) {
      const levels = [0.8, 0.65, 0.5, 0.4].filter((s) => s >= O.minScale - 1e-9);
      for (let li = 0; li < levels.length; li++) {
        const free = [];
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!occ[y * W + x]) free.push(y * W + x);
        const sampleFree = () => {
          for (let t = 0; t < 40 && free.length; t++) {
            const i = Math.floor(rng.next() * free.length), q = free[i];
            if (!occ[q]) return [q % W, (q / W) | 0];
            free[i] = free[free.length - 1]; free.pop();
          }
          return null;
        };
        let fails = 0, pendingTries = 0;
        pending = null;
        const maxFails = Math.round(10 * effort);
        while (fails < maxFails && free.length) {
          if (!pending || pendingTries >= 2) { pending = newFigure(levels[li] * (1 + (rng.next() * 2 - 1) * 0.06)); pendingTries = 0; }
          const p = tryPlace(pending, sampleFree, () => 0, Math.round(4 * effort), Math.round(120 * effort));
          if (p) { place(pending, p); pending = null; fails = 0; }
          else { fails++; pendingTries++; }
          yield { phase: 'Filling gaps (' + Math.round(levels[li] * 100) + '%)', placed: placed.length, progress: 0.75 + 0.25 * ((li + fails / maxFails) / levels.length), ms: Date.now() - t0 };
        }
      }
    }

    // ---- assemble SVG
    const bg = O.background && O.background !== 'none' ? O.background : null;
    const parts = placed.map((p) => {
      const f = p.fig;
      return {
        x: p.x, y: p.y, r: Math.hypot(f.width, f.height) / 2, // bounding circle (rotation-proof)
        svg: `<g transform="translate(${Math.round(p.x)} ${Math.round(p.y)}) rotate(${p.deg.toFixed(1)}) translate(${(-f.width / 2).toFixed(0)} ${(-f.height / 2).toFixed(0)})">
${f.body}
</g>`,
      };
    });
    const bgRect = (x, y, w, h) => (bg ? `<rect id="background" x="${x}" y="${y}" width="${w}" height="${h}" fill="${bg}"/>` : '');
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${O.widthCm}cm" height="${O.heightCm}cm" viewBox="0 0 ${sheetW} ${sheetH}">`,
      `<title>green figures sheet ${String(O.seed).replace(/[<&"]/g, '')}</title>`,
      bgRect(0, 0, sheetW, sheetH),
      '<g id="figures">', ...parts.map((p) => p.svg), '</g></svg>',
    ].filter(Boolean).join('\n');
    // An SVG of just one region (in sheet units), rendered at pxW x pxH, containing only the
    // figures that touch it. Used for tiled high-resolution raster export.
    const regionSvg = (x, y, w, h, pxW, pxH) => {
      const inside = parts.filter((p) => p.x + p.r >= x && p.x - p.r <= x + w && p.y + p.r >= y && p.y - p.r <= y + h);
      return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${pxW}" height="${pxH}" viewBox="${x} ${y} ${w} ${h}" preserveAspectRatio="none">`,
        bgRect(x - 1, y - 1, w + 2, h + 2),
        ...inside.map((p) => p.svg), '</svg>',
      ].join('\n');
    };
    return {
      svg,
      regionSvg,
      unitsW: sheetW, unitsH: sheetH, transparent: !bg,
      count: placed.length,
      coverage: coveredRaw / (W * H),
      widthCm: O.widthCm, heightCm: O.heightCm,
      ms: Date.now() - t0,
    };
  }

  // Run to completion synchronously (Node / simple use).
  function buildSync(opts, onProgress) {
    const it = build(opts);
    let r;
    while (!(r = it.next()).done) if (onProgress) onProgress(r.value);
    return r.value;
  }

  return { build, buildSync, SHEET_DEFAULTS };
});
