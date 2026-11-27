/*
 * pdf.js — convert a sheet SVG (as produced by sheet.js / greenman.js) into a print PDF.
 *
 * Follows the Vistaprint artwork guidelines:
 *   - PDF, vector (no images), single page, exact sheet size incl. bleed
 *   - BleedBox = full page, TrimBox = page minus the bleed (for "Use Document Bleed Settings")
 *   - all colours converted to CMYK (DeviceCMYK) with a press model, or kept RGB (colorMode: 'rgb')
 *   - transparency flattened by default: semi-transparent marker streaks are pre-mixed with the
 *     marker colour underneath, ink is made opaque (no blend modes / soft masks at all)
 *   - Flate-compressed content stream, to stay well under 30 MB
 *
 * Supports only the SVG subset our generator writes: <svg>, <g transform|clip-path|style attrs>,
 * <defs>/<clipPath>/<path>, <path d fill stroke ...>, <rect>, <title>. Paths use M/L/H/V/Z.
 *
 * Browser: window.GreenPdf.svgToPdf(svg, opts) -> Promise<Uint8Array>
 * Node:    require('./pdf.js').svgToPdf(svg, opts) -> Promise<Uint8Array>
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GreenPdf = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_PT = 14400; // largest page side Acrobat accepts without UserUnit (200 in)

  // ---------------------------------------------------------------- colour
  function hexToRgb(hex) {
    let h = String(hex || '').trim().replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (!/^[0-9a-f]{6}$/i.test(h)) {
      const named = { white: 'ffffff', black: '000000', none: null };
      h = named[String(hex).toLowerCase()] ?? '000000';
      if (h === null) return null;
    }
    const n = parseInt(h, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  // RGB -> CMYK without an ICC profile.
  // The naive formula (K = 1 - max(r,g,b) ...) assumes ideal inks and puts lots of black into
  // mid-tones, which prints muddy. Instead we model a typical coated offset press
  // (approximate on-paper sRGB colours of the Neugebauer primaries, Yule-Nielsen dot gain)
  // and search the CMYK that this model predicts closest to the screen colour (in Lab),
  // with a light black generation and a 300 % total ink limit.
  const lin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const PRIM = { // sRGB 0-255 of solid ink combinations on coated paper (approx. FOGRA39)
    w: [255, 255, 255], c: [0, 158, 224], m: [226, 0, 122], y: [255, 237, 0],
    cm: [46, 49, 143], cy: [0, 150, 64], my: [226, 6, 19], cmy: [40, 36, 35], k: [29, 29, 27],
  };
  const YN = 2.2; // Yule-Nielsen n (dot gain)
  const P = {};
  for (const key in PRIM) P[key] = PRIM[key].map((v) => Math.pow(lin(v / 255), 1 / YN));
  function pressRgbLin(c, m, y, k) {
    const w = { w: (1 - c) * (1 - m) * (1 - y), c: c * (1 - m) * (1 - y), m: (1 - c) * m * (1 - y), y: (1 - c) * (1 - m) * y,
      cm: c * m * (1 - y), cy: c * (1 - m) * y, my: (1 - c) * m * y, cmy: c * m * y };
    const out = [0, 0, 0];
    for (const key in w) for (let i = 0; i < 3; i++) out[i] += w[key] * P[key][i];
    // black on top: blend towards the colour multiplied by solid K (also Yule-Nielsen)
    for (let i = 0; i < 3; i++) {
      const under = Math.pow(out[i], YN), withK = under * Math.pow(P.k[i], YN) / Math.pow(P.w[i], YN);
      out[i] = Math.pow((1 - k) * Math.pow(under, 1 / YN) + k * Math.pow(withK, 1 / YN), YN);
    }
    return out;
  }
  function linToLab([r, g, b]) {
    const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b, Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
  }
  const cmykCache = new Map();
  function rgbToCmyk(rgb) {
    const key = rgb.map((v) => Math.round(v * 255)).join(',');
    if (cmykCache.has(key)) return cmykCache.get(key);
    const target = linToLab(rgb.map(lin));
    const [r, g, b] = rgb;
    if (r > 0.995 && g > 0.995 && b > 0.995) { cmykCache.set(key, [0, 0, 0, 0]); return [0, 0, 0, 0]; }
    // light GCR: black only for the dark part of the colour
    const grey = 1 - Math.max(r, g, b);
    const k = grey > 0.45 ? Math.min(0.95, (grey - 0.45) / 0.55 * 0.95) : 0;
    const err = (c, m, y) => {
      if (c + m + y + k > 3) return 1e9;
      const lab = linToLab(pressRgbLin(c, m, y, k));
      return (lab[0] - target[0]) ** 2 + (lab[1] - target[1]) ** 2 + (lab[2] - target[2]) ** 2;
    };
    let best = [0, 0, 0], be = 1e18;
    for (let c = 0; c <= 1.0001; c += 0.1) for (let m = 0; m <= 1.0001; m += 0.1) for (let y = 0; y <= 1.0001; y += 0.1) {
      const e = err(c, m, y);
      if (e < be) { be = e; best = [c, m, y]; }
    }
    for (let step = 0.05; step >= 0.004; step /= 2) {
      let improved = true;
      while (improved) {
        improved = false;
        for (let i = 0; i < 3; i++) for (const s of [-step, step]) {
          const t = best.slice(); t[i] = Math.min(1, Math.max(0, t[i] + s));
          const e = err(t[0], t[1], t[2]);
          if (e < be - 1e-9) { be = e; best = t; improved = true; }
        }
      }
    }
    const res = [best[0], best[1], best[2], k];
    cmykCache.set(key, res);
    return res;
  }
  const mixRgb = (a, b, t) => [a[0] * t + b[0] * (1 - t), a[1] * t + b[1] * (1 - t), a[2] * t + b[2] * (1 - t)];
  const n3 = (v) => { const r = Math.round(v * 1000) / 1000; return (r === 0 ? 0 : r).toString(); };
  const cmykOp = (rgb, op) => rgbToCmyk(rgb).map(n3).join(' ') + ' ' + op;

  // ---------------------------------------------------------------- geometry
  const mul = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
  function parseTransform(s) {
    let m = [1, 0, 0, 1, 0, 0];
    const re = /(\w+)\s*\(([^)]*)\)/g;
    let t;
    while ((t = re.exec(s || ''))) {
      const a = t[2].split(/[\s,]+/).filter(Boolean).map(Number);
      let n = null;
      if (t[1] === 'translate') n = [1, 0, 0, 1, a[0] || 0, a[1] || 0];
      else if (t[1] === 'scale') n = [a[0], 0, 0, a[1] ?? a[0], 0, 0];
      else if (t[1] === 'rotate') {
        const r = ((a[0] || 0) * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
        n = [c, sn, -sn, c, 0, 0];
        if (a.length === 3) n = mul(mul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
      } else if (t[1] === 'matrix') n = a.slice(0, 6);
      if (n) m = mul(m, n);
    }
    return m;
  }
  const f1 = (v) => { const r = Math.round(v * 10) / 10; return (r === 0 ? 0 : r).toString(); };
  const f5 = (v) => { const r = Math.round(v * 1e5) / 1e5; return (r === 0 ? 0 : r).toString(); };

  // SVG path data (absolute/relative M L H V Z) -> PDF path operators
  function pathOps(d, out) {
    const tok = d.match(/[MmLlHhVvZz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) || [];
    let i = 0, cmd = 'M', x = 0, y = 0, sx = 0, sy = 0, first = true;
    const num = () => +tok[i++];
    const parts = [];
    while (i < tok.length) {
      if (/[A-Za-z]/.test(tok[i])) { cmd = tok[i++]; if (cmd === 'Z' || cmd === 'z') { parts.push('h'); x = sx; y = sy; first = true; continue; } }
      switch (cmd) {
        case 'M': x = num(); y = num(); parts.push(f1(x) + ' ' + f1(y) + ' m'); sx = x; sy = y; cmd = 'L'; break;
        case 'm': x += num(); y += num(); parts.push(f1(x) + ' ' + f1(y) + ' m'); sx = x; sy = y; cmd = 'l'; break;
        case 'L': x = num(); y = num(); parts.push(f1(x) + ' ' + f1(y) + ' l'); break;
        case 'l': x += num(); y += num(); parts.push(f1(x) + ' ' + f1(y) + ' l'); break;
        case 'H': x = num(); parts.push(f1(x) + ' ' + f1(y) + ' l'); break;
        case 'h': x += num(); parts.push(f1(x) + ' ' + f1(y) + ' l'); break;
        case 'V': y = num(); parts.push(f1(x) + ' ' + f1(y) + ' l'); break;
        case 'v': y += num(); parts.push(f1(x) + ' ' + f1(y) + ' l'); break;
        default: i++; // unsupported command: skip a token
      }
      first = false;
    }
    out.push(parts.join('\n'));
    return !first || parts.length > 0;
  }

  function attrs(s) {
    const o = {};
    const re = /([\w:-]+)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(s))) o[m[1]] = m[2];
    return o;
  }
  function lengthToPt(v) {
    const m = /^\s*([\d.]+)\s*(cm|mm|in|pt|px)?\s*$/.exec(v || '');
    if (!m) return null;
    const n = +m[1], u = m[2] || 'px';
    return u === 'cm' ? (n / 2.54) * 72 : u === 'mm' ? (n / 25.4) * 72 : u === 'in' ? n * 72 : u === 'pt' ? n : n * 0.75;
  }

  // ---------------------------------------------------------------- SVG -> content stream
  function convert(svg, opts) {
    const flatten = opts.flatten !== false;
    const rgbMode = opts.colorMode === 'rgb';
    const colOp = (rgb, stroke) => (rgbMode ? rgb.map(n3).join(' ') + (stroke ? ' RG' : ' rg') : cmykOp(rgb, stroke ? 'K' : 'k'));
    const rootTag = /<svg\b([^>]*)>/.exec(svg);
    if (!rootTag) throw new Error('not an SVG');
    const ra = attrs(rootTag[1]);
    const vb = (ra.viewBox || '').split(/[\s,]+/).map(Number);
    let wPt = lengthToPt(ra.width), hPt = lengthToPt(ra.height);
    if (vb.length !== 4) throw new Error('SVG needs a viewBox');
    if (!wPt || !hPt) { wPt = vb[2] * 0.75; hPt = vb[3] * 0.75; }
    const userUnit = Math.max(1, Math.ceil(Math.max(wPt, hPt) / MAX_PT));
    const W = wPt / userUnit, H = hPt / userUnit;

    const out = [];
    // SVG user space (y down) -> PDF page space (y up)
    const sx = W / vb[2], sy = H / vb[3];
    out.push('q');
    out.push([sx, 0, 0, -sy, -vb[0] * sx, H + vb[1] * sy].map(f5).join(' ') + ' cm');

    const clips = {};
    const gstates = new Map(); // alpha -> name (only when not flattening)
    const stack = [{ fill: '#000000', stroke: 'none', sw: 1, rule: 'nonzero', cap: 'butt', join: 'miter', fo: 1, so: 1 }];
    let inDefs = 0, clipId = null, inTitle = false;
    let base = [1, 1, 1]; // colour under translucent marker strokes (last opaque marker fill)
    let last = { w: null, J: null, j: null };
    const re = /<(\/?)([a-zA-Z]+)\b([^>]*?)(\/?)>/g;
    let m;
    const styleOf = (frame, a) => {
      const s = Object.assign({}, frame);
      if (a.fill !== undefined) s.fill = a.fill;
      if (a.stroke !== undefined) s.stroke = a.stroke;
      if (a['stroke-width'] !== undefined) s.sw = +a['stroke-width'];
      if (a['fill-rule'] !== undefined) s.rule = a['fill-rule'];
      if (a['stroke-linecap'] !== undefined) s.cap = a['stroke-linecap'];
      if (a['stroke-linejoin'] !== undefined) s.join = a['stroke-linejoin'];
      s.fo = a['fill-opacity'] !== undefined ? +a['fill-opacity'] : a.opacity !== undefined ? +a.opacity : 1;
      s.so = a['stroke-opacity'] !== undefined ? +a['stroke-opacity'] : a.opacity !== undefined ? +a.opacity : 1;
      return s;
    };
    const gsName = (alpha) => {
      const k = Math.round(alpha * 100) / 100;
      if (!gstates.has(k)) gstates.set(k, 'GS' + gstates.size);
      return gstates.get(k);
    };
    function draw(s, pathWriter) {
      const fillRgb = s.fill && s.fill !== 'none' ? hexToRgb(s.fill) : null;
      const strokeRgb = s.stroke && s.stroke !== 'none' ? hexToRgb(s.stroke) : null;
      if (!fillRgb && !strokeRgb) return;
      const ops = [];
      let alpha = 1;
      if (fillRgb) {
        let c = fillRgb;
        if (s.fo < 1) { if (flatten) c = s.fo >= 0.8 ? c : mixRgb(c, base, s.fo); else alpha = s.fo; }
        ops.push(colOp(c, false));
        if (s.fo >= 1 && s.rule === 'evenodd') base = fillRgb; // marker body colour
      }
      if (strokeRgb) {
        let c = strokeRgb;
        if (s.so < 1) { if (flatten) c = s.so >= 0.8 ? c : mixRgb(c, base, s.so); else alpha = s.so; }
        ops.push(colOp(c, true));
        if (last.w !== s.sw) { ops.push(f5(s.sw) + ' w'); last.w = s.sw; }
        const J = s.cap === 'round' ? 1 : s.cap === 'square' ? 2 : 0, j = s.join === 'round' ? 1 : s.join === 'bevel' ? 2 : 0;
        if (last.J !== J) { ops.push(J + ' J'); last.J = J; }
        if (last.j !== j) { ops.push(j + ' j'); last.j = j; }
      }
      const wrap = alpha < 1;
      if (wrap) out.push('q /' + gsName(alpha) + ' gs');
      out.push(ops.join(' '));
      pathWriter(out);
      const eo = s.rule === 'evenodd';
      out.push(fillRgb && strokeRgb ? (eo ? 'B*' : 'B') : fillRgb ? (eo ? 'f*' : 'f') : 'S');
      if (wrap) { out.push('Q'); last = { w: null, J: null, j: null }; }
    }

    while ((m = re.exec(svg))) {
      const [, close, tag, rest, selfClose] = m;
      if (inTitle && !(close && tag === 'title')) continue;
      if (close) {
        if (tag === 'g' && !inDefs) { stack.pop(); out.push('Q'); last = { w: null, J: null, j: null }; }
        else if (tag === 'defs') inDefs--;
        else if (tag === 'clipPath') clipId = null;
        else if (tag === 'title') inTitle = false;
        continue;
      }
      const a = attrs(rest);
      switch (tag) {
        case 'title': if (!selfClose) inTitle = true; break;
        case 'defs': if (!selfClose) inDefs++; break;
        case 'clipPath': clipId = a.id; clips[clipId] = []; break;
        case 'g': {
          if (inDefs) break;
          const s = styleOf(stack[stack.length - 1], a);
          stack.push(s);
          out.push('q');
          if (a.transform) out.push(parseTransform(a.transform).map(f5).join(' ') + ' cm');
          const cp = /url\(#([^)]+)\)/.exec(a['clip-path'] || '');
          if (cp && clips[cp[1]]) {
            for (const c of clips[cp[1]]) {
              pathOps(c.d, out);
              out.push(c.rule === 'evenodd' ? 'W* n' : 'W n');
            }
          }
          if (selfClose) { stack.pop(); out.push('Q'); }
          break;
        }
        case 'path': {
          if (!a.d) break;
          if (clipId) { clips[clipId].push({ d: a.d, rule: a['clip-rule'] || 'nonzero' }); break; }
          if (inDefs) break;
          draw(styleOf(stack[stack.length - 1], a), (o) => pathOps(a.d, o));
          break;
        }
        case 'rect': {
          if (inDefs) break;
          const x = +a.x || 0, y = +a.y || 0, w = +a.width, h = +a.height;
          draw(styleOf(stack[stack.length - 1], a), (o) => o.push([x, y, w, h].map(f5).join(' ') + ' re'));
          break;
        }
        default: break;
      }
    }
    out.push('Q');
    return { content: out.join('\n'), W, H, userUnit, gstates };
  }

  // ---------------------------------------------------------------- compression
  async function deflate(bytes) {
    if (typeof process !== 'undefined' && process.versions && process.versions.node && typeof require === 'function') {
      return new Uint8Array(require('zlib').deflateSync(bytes, { level: 9 }));
    }
    const cs = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(cs).arrayBuffer());
  }

  // ---------------------------------------------------------------- PDF file
  async function svgToPdf(svg, opts) {
    opts = opts || {};
    const { content, W, H, userUnit, gstates } = convert(svg, opts);
    const enc = new TextEncoder();
    const stream = await deflate(enc.encode(content));
    const bleed = ((opts.bleedMm ?? 3) / 25.4) * 72 / userUnit;
    const box = (i) => `[${f5(i)} ${f5(i)} ${f5(W - i)} ${f5(H - i)}]`;
    const esc = (s) => String(s).replace(/[\\()]/g, (c) => '\\' + c).replace(/[^\x20-\x7e]/g, '?');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
    let gsDict = '';
    if (gstates.size) {
      gsDict = '/ExtGState << ' + [...gstates].map(([a, name]) => `/${name} << /Type /ExtGState /ca ${a} /CA ${a} >>`).join(' ') + ' >>';
    }
    const objs = [];
    objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objs[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
    objs[3] = `<< /Type /Page /Parent 2 0 R /MediaBox ${box(0)} /BleedBox ${box(0)} /TrimBox ${box(bleed)} /CropBox ${box(0)}` +
      (userUnit > 1 ? ` /UserUnit ${userUnit}` : '') + ` /Resources << ${gsDict} >> /Contents 4 0 R >>`;
    objs[5] = `<< /Title (${esc(opts.title || 'Green figures')}) /Producer (green figures generator) /CreationDate (${date}) >>`;

    const parts = [];
    let pos = 0;
    const push = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); pos += b.length; };
    const offsets = [];
    const version = userUnit > 1 ? '1.6' : '1.4';
    push(`%PDF-${version}\n%\xe2\xe3\xcf\xd3\n`.replace(/[\x80-\xff]/g, '~')); // binary-ish marker
    for (let i = 1; i <= 5; i++) {
      offsets[i] = pos;
      if (i === 4) {
        push(`4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`);
        push(stream);
        push('\nendstream\nendobj\n');
      } else push(`${i} 0 obj\n${objs[i]}\nendobj\n`);
    }
    const xref = pos;
    let x = 'xref\n0 6\n0000000000 65535 f \n';
    for (let i = 1; i <= 5; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    push(x + `trailer\n<< /Size 6 /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const outBytes = new Uint8Array(pos);
    let o = 0;
    for (const p of parts) { outBytes.set(p, o); o += p.length; }
    return outBytes;
  }

  return { svgToPdf, rgbToCmyk, hexToRgb };
});
