/*
 * greenman.js — procedural "ballpoint + green marker" stick figures.
 *
 * Works in the browser (window.GreenMan) and in Node (require('./greenman.js')).
 *
 * Pipeline:
 *   1. Build a random skeleton (pose, proportions, head, eyes, 3-fingered hands/feet).
 *   2. Turn it into a signed distance field (union of tapered capsules + ellipses,
 *      smooth-blended at joints) and trace the silhouette with marching squares.
 *   3. Green marker fill = silhouette traced at a slightly wandering level
 *      (spills over / falls short of the line), plus translucent marker streaks.
 *   4. Ballpoint ink = the silhouette re-drawn as several separate wobbly pen
 *      strokes that break at corners, overshoot, leave small gaps, sometimes retrace.
 *
 * All ink work happens in OUTPUT pixels, so the pen width (and hand tremor) is the
 * same no matter how big the figure or any of its parts are.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GreenMan = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Design units: the reference drawing is ~1550 units tall.
  const NOMINAL_H = 1550;

  const DEFAULTS = {
    height: 1000,        // nominal figure height in output px (actual varies with proportions)
    penWidth: 3.2,       // ballpoint line width in output px — constant regardless of size
    pose: 1.0,           // how much joint angles vary
    mutation: 0,         // chance (0..1) that one body part becomes dramatically long
    mutationStrength: 1, // how long a mutated part gets
    proportion: 1.0,     // how much lengths / head size vary
    headScale: 1.0,
    thickness: 20,       // limb tube radius in design units
    // hands & feet (fractions relative to the original compact paw; 0 = original)
    digitSpread: 0.1,     // extra angle between fingers / toes
    digitLength: 0.2,     // longer fingers / toes
    digitThickness: -0.15,// thinner fingers / toes
    palmSize: -0.15,      // smaller palm / sole
    digitGap: 0.5,        // gap check strength (0 = off): spreads digits that would merge
    wobble: 1.0,         // pen line wobble
    breaks: 1.0,         // gaps / overshoots / stroke breaks
    marker: 1.0,         // marker streak strength
    spill: 1.0,          // marker fill misregistration
    colorJitter: 1.0,    // per-figure green variation
    eyeWhite: true,      // white eyes (false = transparent holes)
    nonScalingStroke: true, // vector-effect so pen width survives rescaling in other apps
    inkAsFill: false,    // convert ink strokes to filled outlines (for apps ignoring the above)
    inkColor: '#2b2858',
    markerColor: '#69ad2d', // base marker colour; light/dark streak shades are derived from it
    precision: 1,        // decimals in path coordinates (0 = smaller files)
    fieldStep: 0,        // silhouette sampling step in output units (0 = auto)
    simplify: 0.12,      // path simplification tolerance in output units (0 = off)
    eyeColor: '#ffffff',
  };

  // ---------------------------------------------------------------- random
  function hashSeed(s) {
    s = String(s);
    let h = 1779033703 ^ s.length;
    for (let i = 0; i < s.length; i++) {
      h = Math.imul(h ^ s.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  }
  function makeRng(seed) {
    let a = hashSeed(seed);
    const next = () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
      next,
      range: (lo, hi) => lo + (hi - lo) * next(),
      gauss: () => {
        let u = 0, v = 0;
        while (!u) u = next();
        while (!v) v = next();
        return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
      },
      chance: (p) => next() < p,
    };
  }
  function makeNoise1(rng) {
    const t = new Float32Array(256);
    for (let i = 0; i < 256; i++) t[i] = rng.next() * 2 - 1;
    return (x) => {
      const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
      return t[i & 255] * (1 - u) + t[(i + 1) & 255] * u;
    };
  }
  function makeNoise2(rng) {
    const t = new Float32Array(256), p = new Uint8Array(512);
    for (let i = 0; i < 256; i++) { t[i] = rng.next() * 2 - 1; p[i] = i; }
    for (let i = 255; i > 0; i--) { const j = Math.floor(rng.next() * (i + 1)); const s = p[i]; p[i] = p[j]; p[j] = s; }
    for (let i = 0; i < 256; i++) p[i + 256] = p[i];
    const v = (x, y) => t[p[(x & 255) + p[y & 255]]];
    return (x, y) => {
      const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
      const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
      const a = v(ix, iy) * (1 - ux) + v(ix + 1, iy) * ux;
      const b = v(ix, iy + 1) * (1 - ux) + v(ix + 1, iy + 1) * ux;
      return a * (1 - uy) + b * uy;
    };
  }

  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const rad = (d) => (d * Math.PI) / 180;
  const dirv = (deg) => [Math.cos(rad(deg)), Math.sin(rad(deg))];

  // ---------------------------------------------------------------- skeleton
  function buildFigure(r, P, rm) {
    const prims = [];   // SDF primitives (union order matters for smooth blending); p.g = body part group
    const chains = [];  // polylines along limbs, for marker streaks
    let curG = 'core';  // group of the prims being added: core | armL | armR | legL | legR
    const pv = P.pose, pr = P.proportion;
    const L = (base, sd) => base * clamp(1 + r.gauss() * sd * pr, 1 - 2.2 * sd * pr, 1 + 2.2 * sd * pr);
    const A = (base, sd) => base + clamp(r.gauss(), -2.2, 2.2) * sd * pv;
    const R = P.thickness * clamp(1 + r.gauss() * 0.08 * pr, 0.8, 1.2);

    const cap = (a, b, ra, rb, k) => prims.push({ t: 0, ax: a[0], ay: a[1], bx: b[0], by: b[1], ra, rb, k, g: curG });
    const ell = (c, rx, ry, rotDeg, k) => prims.push({ t: 1, cx: c[0], cy: c[1], rx, ry, rot: rad(rotDeg), k, g: curG });

    // Dramatic mutation: one body part becomes very long (own RNG so poses don't shift).
    let mut = null;
    if (rm && rm.next() < P.mutation) {
      const parts = ['torso', 'neck', 'neck', 'armL', 'armR', 'legL', 'legR'];
      mut = {
        part: parts[Math.floor(rm.next() * parts.length)],
        seg: ['upper', 'lower', 'both', 'both'][Math.floor(rm.next() * 4)],
        f: 1 + rm.range(0.9, 2.2) * P.mutationStrength,
      };
    }
    const mutLen = (part, seg) => {
      if (!mut || mut.part !== part) return 1;
      if (part === 'torso' || part === 'neck') return mut.f;
      return mut.seg === 'both' ? mut.f : mut.seg === seg ? 1 + (mut.f - 1) * 1.4 : 1;
    };
    const mutBend = (part) => (mut && mut.part === part ? 2.2 : 1); // long parts get a bit bendy

    // A slightly bent bone: two capsules through a displaced midpoint.
    function bone(a, angDeg, len, r0, r1, k, chain, bendMul) {
      const d = dirv(angDeg);
      const b = [a[0] + d[0] * len, a[1] + d[1] * len];
      const bend = clamp(r.gauss(), -2, 2) * 0.03 * len * (0.5 + 0.5 * pv) * (bendMul || 1);
      const m = [(a[0] + b[0]) / 2 - d[1] * bend, (a[1] + b[1]) / 2 + d[0] * bend];
      const rm = (r0 + r1) / 2;
      cap(a, m, r0, rm, k);
      cap(m, b, rm, r1, 0);
      if (chain) { chain.pts.push(m, b); }
      return b;
    }

    // Three-fingered hand or foot.
    // All random values are drawn up front, so the optional clear-digits pass (which may
    // rebuild the paw a few times) never shifts the randomness of the rest of the figure.
    function paw(at, angDeg, rr, isFoot) {
      const d = dirv(angDeg);
      const pc = [at[0] + d[0] * rr * 0.55, at[1] + d[1] * rr * 0.55];
      const spread0 = r.range(32, 50) * (isFoot ? 1.1 : 1);
      const base = (isFoot ? 60 : 52) * (R / 19);
      const jit = [], lens = [], bends = [];
      for (let i = 0; i < 3; i++) {
        jit.push(r.gauss() * 7 * pv);
        lens.push(r.range(0.75, 1.25) * clamp(1 + r.gauss() * 0.08 * pr, 0.8, 1.2));
        bends.push(clamp(r.gauss(), -2, 2));
      }
      const pm = Math.max(0.3, 1 + P.palmSize);
      const palm = [1.3 * pm, 1.05 * pm];
      let thick = Math.max(0.2, 1 + P.digitThickness);
      let spreadMul = Math.max(0.1, 1 + P.digitSpread), lenMul = Math.max(0.2, 1 + P.digitLength);
      const gapK = clamp(P.digitGap, 0, 1);
      // a visible paper gap between two fingers needs more than one pen width
      const penD = P._penDesign || 5;
      const start = prims.length;
      for (let attempt = 0; attempt < 7; attempt++) {
        prims.length = start;
        ell(pc, rr * palm[0], rr * palm[1], angDeg, 8);
        const fingers = [];
        for (let i = 0; i < 3; i++) {
          const a = angDeg + spread0 * spreadMul * (i - 1) + jit[i];
          const len = base * lens[i] * lenMul;
          const fd = dirv(a);
          const b = [pc[0] + fd[0] * len, pc[1] + fd[1] * len];
          const bend = bends[i] * 0.03 * len;
          const m = [(pc[0] + b[0]) / 2 - fd[1] * bend, (pc[1] + b[1]) / 2 + fd[0] * bend];
          const r0 = rr * 0.64 * thick, r1 = rr * 0.6 * thick, rm = (r0 + r1) / 2;
          cap(pc, m, r0, rm, 5);
          cap(m, b, rm, r1, 0);
          fingers.push({ fd, len });
        }
        if (gapK <= 0) break;
        // check the notch between neighbouring digits: open near the tips, and deep enough
        const own = prims.slice(start);
        prepPrims(own);
        let ok = true;
        const sorted = fingers.slice().sort((f, g) => Math.atan2(f.fd[1], f.fd[0]) - Math.atan2(g.fd[1], g.fd[0]));
        for (let i = 0; i < 2 && ok; i++) {
          const f = sorted[i], g = sorted[i + 1];
          for (const [t, need] of [[0.8, (penD * 1.25 + 3) * gapK], [0.6, (penD * 0.6 + 1) * gapK]]) {
            const x = pc[0] + (f.fd[0] * f.len + g.fd[0] * g.len) * t / 2;
            const y = pc[1] + (f.fd[1] * f.len + g.fd[1] * g.len) * t / 2;
            if (sdf(own, x, y) < need) { ok = false; break; }
          }
        }
        if (ok) break;
        // nudge a bit at a time: wider, longer and slightly thinner
        spreadMul *= 1.08; lenMul *= 1.05; thick *= 0.96;
      }
    }

    // --- spine
    const P0 = [0, 0];
    const torsoAng = A(-90, 4), torsoLen = L(340, 0.1) * mutLen('torso');
    const C = [Math.cos(rad(torsoAng)) * torsoLen, Math.sin(rad(torsoAng)) * torsoLen];
    const neckAng = A(-90, 7 * mutBend('neck')), neckLen = L(150, 0.15) * mutLen('neck') * (mut && mut.part === 'neck' ? 1.3 : 1);
    const Hn = [C[0] + Math.cos(rad(neckAng)) * neckLen, C[1] + Math.sin(rad(neckAng)) * neckLen];

    // --- head (added first so its big smooth blend doesn't swallow the neck)
    const headW = L(530, 0.1) * P.headScale, headH = L(290, 0.09) * P.headScale;
    const tilt = A(0, 7);
    const up = dirv(-90 + tilt), rt = dirv(tilt);
    const Hc = [Hn[0] + up[0] * headH * 0.42, Hn[1] + up[1] * headH * 0.42];
    const lobes = [-1, 1].map((side) => {
      const lr = headH * r.range(0.44, 0.52);
      const off = Math.max(headW / 2 - lr, lr * 0.85); // keep the two lobes apart
      const dy = r.gauss() * 8 * pr;
      const c = [Hc[0] + rt[0] * off * side + up[0] * dy, Hc[1] + rt[1] * off * side + up[1] * dy];
      return { c, lr };
    });
    ell(lobes[0].c, lobes[0].lr * 1.05, lobes[0].lr, tilt + r.gauss() * 6, 0);
    ell(lobes[1].c, lobes[1].lr * 1.05, lobes[1].lr, tilt + r.gauss() * 6, 40);
    const mid = [Hc[0] + up[0] * headH * 0.05, Hc[1] + up[1] * headH * 0.05];
    ell(mid, headW * r.range(0.24, 0.32), headH * r.range(0.46, 0.52), tilt, 40);

    // eyes
    const look = [clamp(r.gauss() * 0.3, -0.5, 0.5), clamp(r.gauss() * 0.25, -0.45, 0.45)];
    const eyes = lobes.map(({ c, lr }) => {
      let rx = lr * r.range(0.5, 0.62);
      rx = Math.min(rx, lr - R * 1.4);
      const ry = Math.min(rx * r.range(1.0, 1.2), lr - R * 1.2);
      const side = Math.sign((c[0] - Hc[0]) * rt[0] + (c[1] - Hc[1]) * rt[1]);
      const outw = side * lr * r.range(0.02, 0.14);
      const ec = [
        c[0] + rt[0] * (outw + r.gauss() * lr * 0.05) + up[0] * r.gauss() * lr * 0.05,
        c[1] + rt[1] * (outw + r.gauss() * lr * 0.05) + up[1] * r.gauss() * lr * 0.05,
      ];
      const erot = tilt + r.gauss() * 8;
      const lx = look[0] + r.gauss() * 0.08, ly = look[1] + r.gauss() * 0.08;
      return { c: ec, rx, ry, rot: erot, lx, ly };
    });
    // never let the eyes touch: shrink (and if needed push apart) until a green band remains
    {
      const [eL, eR] = eyes;
      const d = Math.hypot(eR.c[0] - eL.c[0], eR.c[1] - eL.c[1]);
      const need = eL.rx + eR.rx + R * 1.1;
      if (need > d) {
        const f = Math.max(0.6, (d - R * 1.1) / (eL.rx + eR.rx));
        for (const e of eyes) { e.rx *= f; e.ry *= f; }
        const still = eL.rx + eR.rx + R * 1.1 - d;
        if (still > 0) {
          const s = still / 2;
          for (const [e, sg] of [[eL, -1], [eR, 1]]) {
            const dx = (eR.c[0] - eL.c[0]) / d, dy = (eR.c[1] - eL.c[1]) / d;
            e.c[0] += dx * s * sg; e.c[1] += dy * s * sg;
          }
        }
      }
    }
    for (const e of eyes) {
      e.pupil = [e.c[0] + rt[0] * e.lx * e.rx - up[0] * e.ly * e.ry, e.c[1] + rt[1] * e.lx * e.rx - up[1] * e.ly * e.ry];
    }

    // --- neck & torso
    const spine = { r: R, pts: [P0], g: 'core' };
    bone(Hn, neckAng + 180, neckLen, R * 0.92, R * 0.95, 14, null, mutBend('neck')); // head -> chest
    bone(P0, torsoAng, torsoLen, R, R * 0.97, 4, spine, mutBend('torso'));
    spine.pts.push(Hn);
    chains.push(spine);

    // Fraction of a limb's centre line (away from its joint) buried inside earlier parts.
    // High = the limb runs along another part instead of crossing it -> looks merged, retry.
    function buriedFraction(start, J) {
      const mine = prims.slice(start), others = prims.slice(0, start);
      prepPrims(mine); prepPrims(others);
      let tot = 0, bad = 0;
      for (const p of mine) {
        if (p.t !== 0) continue;
        const n = Math.max(1, Math.ceil(Math.sqrt(p.l2) / (R * 0.6)));
        for (let i = 0; i <= n; i++) {
          const x = p.ax + p.dx * (i / n), y = p.ay + p.dy * (i / n);
          if (Math.hypot(x - J[0], y - J[1]) < R * 3.5) continue;
          tot++;
          if (sdf(others, x, y) < R * 0.35) bad++;
        }
      }
      return tot ? bad / tot : 0;
    }
    function withRetry(g, J, buildFn) {
      const s0 = prims.length, c0 = chains.length;
      for (let t = 0; t < 14; t++) {
        prims.length = s0; chains.length = c0;
        curG = g;
        buildFn();
        if (buriedFraction(s0, J) < 0.18) break;
      }
    }

    // --- arms
    const arm = (side, g) => {
      const ch = { r: R * 0.88, pts: [C], g };
      let upperAng = side < 0 ? A(172, 24) : A(8, 24);
      upperAng = side < 0 ? clamp(upperAng, 110, 250) : clamp(upperAng, -70, 70);
      // elbow bend: usually hanging down, sometimes waving up, sometimes folded across
      let bend = r.chance(0.14 * Math.min(1.5, pv)) ? -A(85, 20) : A(72, 38);
      bend = clamp(bend, -130, 150);
      const foreAng = upperAng + (side < 0 ? -bend : bend);
      const E = bone(C, upperAng, L(265, 0.12) * mutLen(g, 'upper'), R * 0.95, R * 0.9, 9, ch, mutBend(g));
      const W = bone(E, foreAng, L(245, 0.12) * mutLen(g, 'lower'), R * 0.9, R * 0.78, 9, ch, mutBend(g));
      chains.push(ch);
      paw(W, foreAng + r.gauss() * 18 * pv, R * 0.95, false);
    };

    // --- legs
    const lift = r.chance(0.4 * Math.min(1, pv)) ? (r.chance(0.5) ? -1 : 1) : 0;
    const hips = { legL: [-R * 0.3, 0], legR: [R * 0.3, 0] };
    const leg = (side, g) => {
      const hip = hips[g];
      const lifted = lift === side;
      let thigh = side < 0 ? (lifted ? A(140, 12) : A(105, 15)) : (lifted ? A(40, 12) : A(75, 15));
      thigh = side < 0 ? clamp(thigh, 60, 178) : clamp(thigh, 2, 120);
      const shin = clamp(A(side < 0 ? 93 : 87, 22), 30, 150);
      const ch = { r: R * 0.9, pts: [hip], g };
      const K = bone(hip, thigh, L(350, 0.1) * (lifted ? 0.85 : 1) * mutLen(g, 'upper'), R, R * 0.9, 9, ch, mutBend(g));
      const Ft = bone(K, shin, L(400, 0.1) * mutLen(g, 'lower'), R * 0.9, R * 0.78, 9, ch, mutBend(g));
      chains.push(ch);
      const footAng = shin - side * clamp(A(18, 16), -15, 55);
      paw(Ft, footAng, R * 1.0, true);
    };
    withRetry('legL', hips.legL, () => leg(-1, 'legL'));
    withRetry('legR', hips.legR, () => leg(1, 'legR'));
    // arms last, so they are checked against legs too
    withRetry('armL', C, () => arm(-1, 'armL'));
    withRetry('armR', C, () => arm(1, 'armR'));

    const joints = { armL: C.slice(), armR: C.slice(), legL: hips.legL.slice(), legR: hips.legR.slice() };
    const head = { c: Hc, w: headW, h: headH, tilt };

    // random mirror
    if (r.chance(0.5)) {
      for (const p of prims) {
        if (p.t === 0) { p.ax = -p.ax; p.bx = -p.bx; } else { p.cx = -p.cx; p.rot = -p.rot; }
      }
      for (const ch of chains) for (const pt of ch.pts) pt[0] = -pt[0];
      for (const e of eyes) { e.c[0] = -e.c[0]; e.pupil[0] = -e.pupil[0]; e.rot = -e.rot; }
      for (const k in joints) joints[k][0] = -joints[k][0];
      Hc[0] = -Hc[0];
      head.tilt = -tilt;
    }
    return { prims, chains, eyes, head, joints, R, mutation: mut ? mut.part : null };
  }

  // ---------------------------------------------------------------- SDF
  function smin(a, b, k) {
    const h = Math.max(k - Math.abs(a - b), 0) / k;
    return Math.min(a, b) - h * h * k * 0.25;
  }
  function prepPrims(prims) {
    for (const p of prims) {
      if (p.t === 0) {
        p.dx = p.bx - p.ax; p.dy = p.by - p.ay; p.l2 = p.dx * p.dx + p.dy * p.dy || 1e-9;
        const m = Math.max(p.ra, p.rb) + p.k + 2;
        p.x0 = Math.min(p.ax, p.bx) - m; p.x1 = Math.max(p.ax, p.bx) + m;
        p.y0 = Math.min(p.ay, p.by) - m; p.y1 = Math.max(p.ay, p.by) + m;
      } else {
        p.cs = Math.cos(p.rot); p.sn = Math.sin(p.rot);
        const m = Math.max(p.rx, p.ry) + p.k + 2;
        p.x0 = p.cx - m; p.x1 = p.cx + m; p.y0 = p.cy - m; p.y1 = p.cy + m;
      }
    }
  }
  function sdPrim(p, x, y) {
    if (p.t === 0) {
      const px = x - p.ax, py = y - p.ay;
      let t = (px * p.dx + py * p.dy) / p.l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = px - p.dx * t, qy = py - p.dy * t;
      return Math.sqrt(qx * qx + qy * qy) - (p.ra + (p.rb - p.ra) * t);
    }
    const lx0 = x - p.cx, ly0 = y - p.cy;
    const lx = lx0 * p.cs + ly0 * p.sn, ly = -lx0 * p.sn + ly0 * p.cs;
    const k0 = Math.hypot(lx / p.rx, ly / p.ry);
    const k1 = Math.hypot(lx / (p.rx * p.rx), ly / (p.ry * p.ry));
    if (k1 < 1e-9) return -Math.min(p.rx, p.ry);
    return (k0 * (k0 - 1)) / k1;
  }
  function sdf(prims, x, y) {
    let d = 1e9;
    for (let i = 0; i < prims.length; i++) {
      const p = prims[i];
      if (x < p.x0 || x > p.x1 || y < p.y0 || y > p.y1) {
        // far away: cheap lower bound is enough unless it could be the min
        if (d < 1e8) {
          const bx = Math.max(p.x0 - x, 0, x - p.x1), by = Math.max(p.y0 - y, 0, y - p.y1);
          if (Math.hypot(bx, by) > d) continue;
        }
      }
      const di = sdPrim(p, x, y);
      d = p.k > 0 && d < 1e8 ? smin(d, di, p.k) : Math.min(d, di);
    }
    return d;
  }
  function sampleField(prims, step, noiseFn) {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const p of prims) { x0 = Math.min(x0, p.x0); y0 = Math.min(y0, p.y0); x1 = Math.max(x1, p.x1); y1 = Math.max(y1, p.y1); }
    x0 -= 30; y0 -= 30; x1 += 30; y1 += 30;
    const W = Math.ceil((x1 - x0) / step) + 1, H = Math.ceil((y1 - y0) / step) + 1;
    const v = new Float32Array(W * H);
    // Coarse-to-fine: sample every F-th node; blocks whose corners are all far from the
    // surface (same sign, |d| > band) get interpolated values; only the band near the
    // outline is evaluated exactly. The band leaves room for noise and fill-level shifts.
    const F = 4, Wc = Math.ceil((W - 1) / F) + 2, Hc = Math.ceil((H - 1) / F) + 2;
    const c = new Float32Array(Wc * Hc);
    for (let cj = 0; cj < Hc; cj++)
      for (let ci = 0; ci < Wc; ci++) c[cj * Wc + ci] = sdf(prims, x0 + ci * F * step, y0 + cj * F * step);
    const band = F * step * 1.5 + 24;
    for (let cj = 0; cj < Hc - 1; cj++) {
      for (let ci = 0; ci < Wc - 1; ci++) {
        const a = c[cj * Wc + ci], b = c[cj * Wc + ci + 1], d = c[(cj + 1) * Wc + ci], e = c[(cj + 1) * Wc + ci + 1];
        const far = (a > band && b > band && d > band && e > band) || (a < -band && b < -band && d < -band && e < -band);
        for (let jj = 0; jj < F; jj++) {
          const j = cj * F + jj;
          if (j >= H) break;
          const y = y0 + j * step, ty = jj / F;
          for (let ii = 0; ii < F; ii++) {
            const i = ci * F + ii;
            if (i >= W) break;
            const x = x0 + i * step;
            if (far) {
              const tx = ii / F;
              v[j * W + i] = (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty;
            } else v[j * W + i] = sdf(prims, x, y) + noiseFn(x, y);
          }
        }
      }
    }
    return { W, H, x0, y0, step, v };
  }

  // Marching squares -> closed loops (design units).
  function marching(field, levelFn) {
    const { W, H, x0, y0, step, v } = field;
    const f = new Float32Array(W * H);
    for (let j = 0; j < H; j++)
      for (let i = 0; i < W; i++)
        f[j * W + i] = v[j * W + i] - (levelFn ? levelFn(x0 + i * step, y0 + j * step) : 0);
    // force a clean outside border
    for (let i = 0; i < W; i++) { f[i] = Math.max(f[i], 1); f[(H - 1) * W + i] = Math.max(f[(H - 1) * W + i], 1); }
    for (let j = 0; j < H; j++) { f[j * W] = Math.max(f[j * W], 1); f[j * W + W - 1] = Math.max(f[j * W + W - 1], 1); }

    const adj = new Map();
    const link = (a, b) => {
      let x = adj.get(a); if (!x) adj.set(a, (x = [])); x.push(b);
      let y = adj.get(b); if (!y) adj.set(b, (y = [])); y.push(a);
    };
    const pt = (id) => {
      const n = id >> 1, i = n % W, j = (n / W) | 0;
      const fa = f[n];
      if ((id & 1) === 0) { const fb = f[n + 1]; const t = fa / (fa - fb); return [x0 + (i + t) * step, y0 + j * step]; }
      const fb = f[n + W]; const t = fa / (fa - fb); return [x0 + i * step, y0 + (j + t) * step];
    };
    for (let j = 0; j < H - 1; j++) {
      for (let i = 0; i < W - 1; i++) {
        const n = j * W + i;
        const tl = f[n] < 0, tr = f[n + 1] < 0, br = f[n + W + 1] < 0, bl = f[n + W] < 0;
        const c = (tl ? 8 : 0) | (tr ? 4 : 0) | (br ? 2 : 0) | (bl ? 1 : 0);
        if (c === 0 || c === 15) continue;
        const T = n * 2, B = (n + W) * 2, Lf = n * 2 + 1, Rt = (n + 1) * 2 + 1;
        switch (c) {
          case 1: case 14: link(Lf, B); break;
          case 2: case 13: link(B, Rt); break;
          case 3: case 12: link(Lf, Rt); break;
          case 4: case 11: link(T, Rt); break;
          case 6: case 9: link(T, B); break;
          case 7: case 8: link(Lf, T); break;
          case 5: case 10: {
            const center = (f[n] + f[n + 1] + f[n + W] + f[n + W + 1]) / 4 < 0;
            if ((c === 5) === center) { link(Lf, T); link(B, Rt); } else { link(Lf, B); link(T, Rt); }
            break;
          }
        }
      }
    }
    const seen = new Set(), loops = [];
    for (const start of adj.keys()) {
      if (seen.has(start)) continue;
      const loop = [];
      let prev = -1, cur = start;
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        loop.push(pt(cur));
        const nb = adj.get(cur);
        const nx = nb[0] !== prev ? nb[0] : nb[1];
        prev = cur; cur = nx;
      }
      if (loop.length > 8) loops.push(loop);
    }
    return loops;
  }

  // ---------------------------------------------------------------- polyline utils
  function signedArea(p) {
    let a = 0;
    for (let i = 0, n = p.length; i < n; i++) { const q = p[i], w = p[(i + 1) % n]; a += q[0] * w[1] - w[0] * q[1]; }
    return a / 2;
  }
  function resample(p, sp, closed) {
    const pts = closed ? p.concat([p[0]]) : p;
    const out = [pts[0].slice()];
    let carry = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
      let d = sp - carry;
      while (d <= seg) { const t = d / seg; out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); d += sp; }
      carry = seg - (d - sp);
    }
    if (closed && out.length > 1) {
      const l = out[out.length - 1];
      if (Math.hypot(l[0] - out[0][0], l[1] - out[0][1]) < sp * 0.5) out.pop();
    } else if (!closed) out.push(pts[pts.length - 1].slice());
    return out;
  }
  function normals(p) {
    const n = p.length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const a = p[Math.max(0, i - 1)], b = p[Math.min(n - 1, i + 1)];
      let tx = b[0] - a[0], ty = b[1] - a[1];
      const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
      out[i] = [-ty, tx];
    }
    return out;
  }

  // Ramer–Douglas–Peucker (iterative)
  function simplifyPts(p, tol) {
    const n = p.length;
    if (n < 4 || !(tol > 0)) return p;
    const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]], t2 = tol * tol;
    while (stack.length) {
      const [a, b] = stack.pop();
      const ax = p[a][0], ay = p[a][1], dx = p[b][0] - ax, dy = p[b][1] - ay, l2 = dx * dx + dy * dy || 1e-12;
      let best = -1, bd = t2;
      for (let i = a + 1; i < b; i++) {
        let t = ((p[i][0] - ax) * dx + (p[i][1] - ay) * dy) / l2; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = p[i][0] - ax - dx * t, ey = p[i][1] - ay - dy * t, d = ex * ex + ey * ey;
        if (d > bd) { bd = d; best = i; }
      }
      if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i]);
    return out;
  }

  // ---------------------------------------------------------------- ink
  const SP = 2.2; // output-px spacing of ink polylines

  function extendEnd(pts, amount) {
    const n = pts.length;
    if (amount > 0) {
      const a = pts[Math.max(0, n - 4)], b = pts[n - 1];
      let tx = b[0] - a[0], ty = b[1] - a[1]; const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
      for (let d = SP; d <= amount; d += SP) pts.push([b[0] + tx * d, b[1] + ty * d]);
    } else {
      let k = Math.round(-amount / SP);
      while (k-- > 0 && pts.length > 4) pts.pop();
    }
  }

  function wobbleStroke(pts, r, n1, P, extraOffset) {
    const nm = normals(pts);
    const a = r.range(0, 200), b = r.range(0, 200);
    const d0 = r.gauss() * 0.5 * P.wobble, d1 = r.gauss() * 0.5 * P.wobble;
    const amp = 0.9 * P.wobble;
    const len = (pts.length - 1) * SP || 1;
    return pts.map((p, i) => {
      const s = i * SP;
      const o = amp * (n1(a + s / 42) + 0.3 * n1(b + s / 9)) + d0 + (d1 - d0) * (s / len) + (extraOffset || 0);
      return [p[0] + nm[i][0] * o, p[1] + nm[i][1] * o];
    });
  }

  function loopToStrokes(loop, r, n1, P, hidden) {
    let pts = resample(loop, SP, true);
    // smooth away marching-squares facets (closed [1,2,1] passes)
    for (let pass = 0; pass < 3; pass++) {
      const m = pts.length;
      pts = pts.map((p, i) => { const a = pts[(i - 1 + m) % m], b = pts[(i + 1) % m]; return [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4]; });
    }
    const n = pts.length;
    if (n < 6) return [];
    const w = Math.max(2, Math.round(7 / SP));
    const sgn = Math.sign(signedArea(pts)) || 1;
    const turn = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = pts[(i - w + n) % n], b = pts[i], c = pts[(i + w) % n];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
      turn[i] = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    }
    let breaks = [];
    for (let i = 0; i < n; i++) {
      const t = Math.abs(turn[i]);
      if (t < 0.5) continue;
      let isMax = true;
      for (let k = -2 * w; k <= 2 * w && isMax; k++) if (k && Math.abs(turn[(i + k + n) % n]) > t) isMax = false;
      if (!isMax) continue;
      const concave = turn[i] * sgn < 0;
      if (concave ? r.chance(0.9) : r.chance(0.1 * P.breaks)) breaks.push(i);
    }
    let vis = null;
    if (hidden) {
      vis = pts.map((p) => !hidden(p));
      if (!vis.some(Boolean)) return [];
      if (vis.some((v) => !v)) {
        for (let i = 0; i < n; i++) if (vis[i] !== vis[(i - 1 + n) % n]) breaks.push(i);
        breaks = [...new Set(breaks)].sort((x, y) => x - y);
      } else vis = null;
    }
    if (!breaks.length) breaks.push(Math.floor(r.next() * n));
    // split long runs
    const maxLen = () => r.range(150, 420) / Math.max(0.35, P.breaks);
    const all = [];
    for (let k = 0; k < breaks.length; k++) {
      const s = breaks[k];
      const e = k + 1 < breaks.length ? breaks[k + 1] : breaks[0] + n;
      if (vis && !vis[s % n]) continue; // hidden stretch (inside the part this limb joins)
      let pos = s;
      while ((e - pos) * SP > maxLen() * 1.3) {
        const cut = pos + Math.round((maxLen() * r.range(0.6, 1)) / SP);
        if (cut >= e - 4) break;
        all.push([pos, cut]); pos = cut;
      }
      all.push([pos, e]);
    }
    const strokes = [];
    for (const [s, e] of all) {
      if (e - s < 2) continue;
      let run = [];
      for (let i = s; i <= e; i++) run.push(pts[i % n].slice());
      // ends: overshoot (positive) or fall short (negative)
      for (let end = 0; end < 2; end++) {
        let amt = r.gauss() * 2.6 * P.breaks + 1.2 * P.breaks;
        if (r.chance(0.2 * P.breaks)) amt += r.range(3, 9) * P.breaks;
        if (vis && !vis[(end === 0 ? s - 1 + n : e) % n]) amt = Math.min(amt, 1.5);
        if (end === 0) { run.reverse(); extendEnd(run, amt); run.reverse(); } else extendEnd(run, amt);
      }
      if (run.length < 3) continue;
      strokes.push({ pts: wobbleStroke(run, r, n1, P), op: r.range(0.82, 1) });
      // occasional retrace of part of the stroke
      if (run.length > 20 && r.chance(0.12 * P.breaks)) {
        const a = Math.floor(r.range(0, 0.4) * run.length), b = Math.floor(r.range(0.6, 1) * run.length);
        strokes.push({ pts: wobbleStroke(run.slice(a, b), r, n1, P, r.gauss() * 1.4), op: r.range(0.45, 0.7) });
      }
    }
    return strokes;
  }

  // An ellipse drawn as one pen loop that doesn't quite close / overlaps a bit.
  function ellipseStroke(c, rx, ry, rot, r, n1, P, turns, shrink) {
    const cs = Math.cos(rot), sn = Math.sin(rot);
    const per = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
    const th0 = r.range(0, Math.PI * 2);
    const total = Math.PI * 2 * (turns || 1) + r.range(-0.08, 0.45) * P.breaks;
    const steps = Math.max(10, Math.ceil((per * total) / (Math.PI * 2) / SP));
    const spiral = r.gauss() * 0.03, ns = r.range(0, 100);
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const u = i / steps, th = th0 + u * total;
      const m = (1 + n1(ns + th * 1.3) * 0.03 * P.wobble + spiral * (u - 0.5)) * (1 - (shrink || 0) * u);
      const lx = Math.cos(th) * rx * m, ly = Math.sin(th) * ry * m;
      pts.push([c[0] + lx * cs - ly * sn, c[1] + lx * sn + ly * cs]);
    }
    return { pts, op: r.range(0.85, 1) };
  }
  function ellipsePoly(c, rx, ry, rot, n1, ns, amp) {
    const cs = Math.cos(rot), sn = Math.sin(rot), pts = [];
    const steps = Math.max(16, Math.ceil((rx + ry) * 1.6 / SP));
    for (let i = 0; i < steps; i++) {
      const th = (i / steps) * Math.PI * 2, m = 1 + n1(ns + th * 1.3) * amp;
      const lx = Math.cos(th) * rx * m, ly = Math.sin(th) * ry * m;
      pts.push([c[0] + lx * cs - ly * sn, c[1] + lx * sn + ly * cs]);
    }
    return pts;
  }

  function strokePolygon(pts, w) {
    const h = w / 2, n = pts.length, nm = normals(pts);
    const left = [], right = [];
    for (let i = 0; i < n; i++) {
      left.push([pts[i][0] + nm[i][0] * h, pts[i][1] + nm[i][1] * h]);
      right.push([pts[i][0] - nm[i][0] * h, pts[i][1] - nm[i][1] * h]);
    }
    const capPts = (c, nrm) => {
      const a0 = Math.atan2(nrm[1], nrm[0]), out = [];
      for (let k = 1; k < 8; k++) { const a = a0 - (Math.PI * k) / 8; out.push([c[0] + Math.cos(a) * h, c[1] + Math.sin(a) * h]); }
      return out;
    };
    const endCap = capPts(pts[n - 1], nm[n - 1]);
    const startCap = capPts(pts[0], [-nm[0][0], -nm[0][1]]);
    return left.concat(endCap, right.reverse(), startCap);
  }

  // ---------------------------------------------------------------- colour
  function hsl(h, s, l) {
    h = ((h % 360) + 360) % 360;
    s = clamp(s, 0, 100) / 100; l = clamp(l, 2, 97) / 100;
    const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const hx = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
    return '#' + hx(f(0)) + hx(f(8)) + hx(f(4));
  }

  function hexToHsl(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    const n = m ? parseInt(m[1], 16) : 0x69ad2d;
    const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
    let h = 0, s = 0;
    if (d > 0) {
      s = d / (1 - Math.abs(2 * l - 1));
      h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
    }
    return [h, s * 100, l * 100];
  }

  // ---------------------------------------------------------------- main
  const LIMBS = ['armL', 'armR', 'legL', 'legR'];

  function generate(seed, opts) {
    const P = Object.assign({}, DEFAULTS, opts || {});
    seed = String(seed);
    const S = P.height / NOMINAL_H;
    const rPose = makeRng(seed + ':pose');
    const rInk = makeRng(seed + ':ink');
    const rFill = makeRng(seed + ':fill');
    const rLayer = makeRng(seed + ':layer');
    const n1 = makeNoise1(makeRng(seed + ':n1'));
    const nOut = makeNoise2(makeRng(seed + ':outline'));
    const nSpill = makeNoise2(makeRng(seed + ':spill'));

    P._penDesign = P.penWidth / S; // pen width in design units (for the clear-digits check)
    const fig = buildFigure(rPose, P, makeRng(seed + ':mutation'));
    prepPrims(fig.prims);
    const R = fig.R;
    const pw = P.penWidth;

    // ---- layering: a limb that crosses another part (away from its own joint) becomes
    // its own layer, randomly in front of or behind the rest, with a complete outline.
    const sep = {};
    const order = LIMBS.slice();
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rLayer.next() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (const g of order) {
      const mine = fig.prims.filter((p) => p.g === g);
      const others = fig.prims.filter((p) => p.g !== g && !sep[p.g]);
      const J = fig.joints[g];
      let crosses = false;
      for (const p of mine) {
        if (p.t !== 0 || crosses) continue;
        const n = Math.max(1, Math.ceil(Math.sqrt(p.l2) / (R * 0.5)));
        for (let i = 0; i <= n && !crosses; i++) {
          const x = p.ax + p.dx * (i / n), y = p.ay + p.dy * (i / n);
          if (Math.hypot(x - J[0], y - J[1]) < R * 3.5) continue;
          if (sdf(others, x, y) < R * 1.05) crosses = true;
        }
      }
      if (crosses) sep[g] = rLayer.chance(0.5) ? 1 : -1;
    }
    const core = { groups: ['core'].concat(LIMBS.filter((g) => !sep[g])), z: 0, J: null };
    const limbLayers = LIMBS.filter((g) => sep[g]).map((g) => ({ groups: [g], z: sep[g], J: fig.joints[g] }));
    for (let i = limbLayers.length - 1; i > 0; i--) { const j = Math.floor(rLayer.next() * (i + 1)); [limbLayers[i], limbLayers[j]] = [limbLayers[j], limbLayers[i]]; }
    const layers = limbLayers.filter((l) => l.z < 0).concat([core], limbLayers.filter((l) => l.z > 0));
    for (const l of layers) { l.prims = fig.prims.filter((p) => l.groups.includes(p.g)); l.isCore = l === core; }

    // ---- per-layer silhouettes
    const step = clamp((P.fieldStep || 2.2) / S, 1.5, 8);
    const outlineNoise = (x, y) => nOut(x / 45, y / 45) * 1.8 + nOut(x / 12 + 50, y / 12) * 0.5;
    const fillLevel = (x, y) => {
      const nv = nSpill(x / 70, y / 70);
      let lv = -0.15 * pw;
      lv += P.spill * Math.max(0, nv - 0.42) * 12;   // spills past the line
      lv -= P.spill * Math.max(0, -nv - 0.45) * 10;  // falls short, leaving paper gaps
      return lv / S;
    };
    const fdx = rFill.gauss() * 0.8 * P.spill, fdy = rFill.gauss() * 0.8 * P.spill;
    for (const l of layers) {
      const field = sampleField(l.prims, step, outlineNoise);
      l.ink = marching(field, null).map((loop) => loop.map((p) => [p[0] * S, p[1] * S]));
      l.fill = marching(field, fillLevel).map((loop) => loop.map((p) => [p[0] * S + fdx, p[1] * S + fdy]));
    }

    // Where a separate limb meets the part it is attached to, neither outline may cross
    // the other's shape (otherwise you'd see a line across the shoulder / hip).
    const jointR = R * 4, hideThr = (0.35 * pw) / S;
    for (const X of layers) {
      const tests = [];
      for (const Y of layers) {
        if (Y === X) continue;
        const js = [X.J, Y.J].filter(Boolean);
        for (const J of js) tests.push([Y.prims, J]);
      }
      X.hidden = tests.length ? (p) => {
        const x = p[0] / S, y = p[1] / S;
        for (const [prims, J] of tests)
          if (Math.hypot(x - J[0], y - J[1]) < jointR && sdf(prims, x, y) < -hideThr) return true;
        return false;
      } : null;
    }

    // eyes (output px) — part of the core layer
    const eyes = fig.eyes.map((e) => ({ c: [e.c[0] * S, e.c[1] * S], rx: e.rx * S, ry: e.ry * S, rot: rad(e.rot), pupil: [e.pupil[0] * S, e.pupil[1] * S] }));
    const eyeHoles = eyes.map((e) => ellipsePoly(e.c, e.rx, e.ry, e.rot, n1, rFill.range(0, 100), 0.02));

    // bounds
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const l of layers) for (const loop of l.ink.concat(l.fill)) for (const p of loop) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
    }
    const margin = Math.ceil(pw * 2 + 14);
    const ox = -x0 + margin, oy = -y0 + margin;
    const Wd = Math.ceil(x1 - x0 + 2 * margin), Hd = Math.ceil(y1 - y0 + 2 * margin);
    const q = Math.pow(10, P.precision);
    // relative path commands, rounding the running position so it never drifts
    const pathOf = (pts, closed) => {
      pts = simplifyPts(pts, P.simplify);
      let px = Math.round((pts[0][0] + ox) * q), py = Math.round((pts[0][1] + oy) * q);
      let s = 'M' + px / q + ' ' + py / q + 'l';
      let first = true;
      for (let i = 1; i < pts.length; i++) {
        const nx = Math.round((pts[i][0] + ox) * q), ny = Math.round((pts[i][1] + oy) * q);
        if (nx === px && ny === py) continue;
        const dx = (nx - px) / q, dy = (ny - py) / q;
        s += (first || dx < 0 ? '' : ' ') + dx + (dy < 0 ? '' : ' ') + dy;
        first = false; px = nx; py = ny;
      }
      if (first) s += '0 0';
      return closed ? s + 'z' : s;
    };

    // colours
    const cj = P.colorJitter;
    const [h0, s0, l0] = hexToHsl(P.markerColor);
    const hue = h0 + rFill.gauss() * 5 * cj, sat = s0 + rFill.gauss() * 5 * cj, lig = l0 + rFill.gauss() * 3 * cj;
    const base = hsl(hue, sat, lig);
    const pal = [hsl(hue + 4, sat + 6, lig + 13), hsl(hue - 14, sat + 10, lig + 20), hsl(hue + 6, sat, lig - 9), hsl(hue, sat - 4, lig + 6)];

    // marker streaks (follow the limbs like real marker strokes), sorted into layers
    const layerOf = (g) => layers.find((l) => l.groups.includes(g)) || core;
    for (const l of layers) l.streaks = [];
    const mk = P.marker;
    if (mk > 0) {
      for (const ch of fig.chains) {
        const passes = 1 + (rFill.chance(0.6) ? 1 : 0);
        for (let k = 0; k < passes; k++) {
          const pts = ch.pts.map((p) => [p[0] * S + rFill.gauss() * ch.r * S * 0.25, p[1] * S + rFill.gauss() * ch.r * S * 0.25]);
          layerOf(ch.g).streaks.push({ d: pathOf(resample(pts, 6, false), false), w: ch.r * S * rFill.range(0.7, 1.4), c: pal[Math.floor(rFill.next() * pal.length)], o: rFill.range(0.2, 0.42) * mk });
        }
      }
      // head: back-and-forth zigzag scribble + a light highlight
      const hd = fig.head, ht = rad(hd.tilt), cs = Math.cos(ht), sn = Math.sin(ht);
      const toW = (lx, ly) => [(hd.c[0] + lx * cs - ly * sn) * S, (hd.c[1] + lx * sn + ly * cs) * S];
      for (let pass = 0; pass < 2; pass++) {
        const zz = [];
        const stepX = rFill.range(26, 40);
        let flip = rFill.chance(0.5) ? 1 : -1;
        for (let lx = -hd.w / 2 - 10; lx <= hd.w / 2 + 10; lx += stepX * rFill.range(0.7, 1.3)) {
          zz.push(toW(lx, flip * (hd.h / 2 + 10) * rFill.range(0.6, 1.05)));
          flip = -flip;
        }
        core.streaks.push({ d: pathOf(zz, false), w: rFill.range(22, 34) * S, c: pal[pass === 0 ? 2 : 0], o: rFill.range(0.1, 0.2) * mk });
      }
      const hlx = rFill.gauss() * hd.w * 0.06, hly = -hd.h * rFill.range(0.1, 0.3);
      const hl = [];
      for (let k = 0; k < 4; k++) hl.push(toW(hlx + rFill.gauss() * 6 + k * 4, hly + (k - 1.5) * 26));
      for (const [wm, om] of [[1.6, 0.35], [1, 0.6]])
        core.streaks.push({ d: pathOf(hl, false), w: rFill.range(30, 44) * wm * S, c: pal[1], o: rFill.range(0.25, 0.45) * om * mk });
      // darker pooling where marker strokes overlapped
      for (let k = 0; k < 4; k++) {
        const ch = fig.chains[Math.floor(rFill.next() * fig.chains.length)];
        const p = ch.pts[Math.floor(rFill.next() * ch.pts.length)];
        layerOf(ch.g).streaks.push({ d: pathOf([[p[0] * S, p[1] * S], [p[0] * S + rFill.gauss() * 6, p[1] * S + rFill.gauss() * 6]], false), w: ch.r * S * rFill.range(1.2, 2), c: pal[2], o: rFill.range(0.15, 0.3) * mk });
      }
    }

    // ink strokes per layer
    for (const l of layers) {
      l.strokes = [];
      for (const loop of l.ink) l.strokes = l.strokes.concat(loopToStrokes(loop, rInk, n1, P, l.hidden));
    }
    for (const e of eyes) core.strokes.push(ellipseStroke(e.c, e.rx, e.ry, e.rot, rInk, n1, P, 1));
    for (const e of eyes) {
      const pr = pw * rInk.range(0.95, 1.3);
      core.strokes.push(ellipseStroke(e.pupil, pr, pr * rInk.range(1, 1.35), rInk.range(0, 3), rInk, n1, P, rInk.range(1.8, 2.6), rInk.range(0.5, 0.8)));
    }

    // ---- assemble SVG: back limbs, body, front limbs — each with fill, (eyes), ink
    const uid = 'gm' + hashSeed(seed + JSON.stringify(opts || {})).toString(36);
    const out = [];
    out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Hd}" viewBox="0 0 ${Wd} ${Hd}">`);
    out.push(`<title>greenman ${seed.replace(/[<&"]/g, '')}</title>`);
    layers.forEach((l, li) => {
      const id = `${uid}-${l.isCore ? 'body' : l.groups[0]}`;
      const fillD = l.fill.map((loop) => pathOf(loop, true)).join('') + (l.isCore ? eyeHoles.map((h) => pathOf(h, true)).join('') : '');
      out.push(`<g id="${id}">`);
      if (fillD) {
        out.push(`<defs><clipPath id="${id}-clip"><path clip-rule="evenodd" d="${fillD}"/></clipPath></defs>`);
        out.push(`<g id="${id}-marker">`);
        out.push(`<path fill="${base}" fill-rule="evenodd" d="${fillD}"/>`);
        if (l.streaks.length) {
          out.push(`<g clip-path="url(#${id}-clip)" fill="none" stroke-linecap="round" stroke-linejoin="round">`);
          for (const s of l.streaks) out.push(`<path d="${s.d}" stroke="${s.c}" stroke-width="${Math.round(s.w * 10) / 10}" stroke-opacity="${Math.round(s.o * 100) / 100}"/>`);
          out.push('</g>');
        }
        out.push('</g>');
      }
      if (l.isCore && P.eyeWhite) {
        out.push(`<g id="${uid}-eyes" fill="${P.eyeColor}">`);
        for (const h of eyeHoles) out.push(`<path d="${pathOf(h, true)}"/>`);
        out.push('</g>');
      }
      if (P.inkAsFill) {
        out.push(`<g id="${id}-ink" fill="${P.inkColor}" stroke="none">`);
        for (const s of l.strokes) out.push(`<path fill-opacity="${Math.round(s.op * 100) / 100}" d="${pathOf(strokePolygon(s.pts, pw), true)}"/>`);
      } else {
        const ve = P.nonScalingStroke ? ' vector-effect="non-scaling-stroke"' : '';
        out.push(`<g id="${id}-ink" fill="none" stroke="${P.inkColor}" stroke-width="${pw}" stroke-linecap="round" stroke-linejoin="round">`);
        for (const s of l.strokes) out.push(`<path${ve} stroke-opacity="${Math.round(s.op * 100) / 100}" d="${pathOf(s.pts, false)}"/>`);
      }
      out.push('</g>');
      out.push('</g>');
    });
    out.push('</svg>');
    // body = everything inside <svg> except the title (for embedding in sheets)
    const body = out.slice(2, -1).join('\n');
    // silhouettes per layer (fill each separately; overlapping layers must not cancel out)
    const outlineLayers = layers.map((l) => l.ink.map((loop) => loop.map((p) => [p[0] + ox, p[1] + oy])));
    return {
      svg: out.join('\n'), body, outlineLayers, outline: [].concat(...outlineLayers),
      width: Wd, height: Hd, seed, uid,
      mutation: fig.mutation, layers: layers.map((l) => (l.isCore ? 'body' : (l.z > 0 ? 'front:' : 'back:') + l.groups[0])),
    };
  }

  return { generate, DEFAULTS, NOMINAL_H, makeRng };
});
