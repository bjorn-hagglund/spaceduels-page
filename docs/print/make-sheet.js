#!/usr/bin/env node
// Fill a print sheet with packed, randomly rotated figures.
//
//   node make-sheet.js --template 70x500cm.svg --out wrap.svg
//   node make-sheet.js --width 500.6 --height 70.6 --figure 15 --pen 0.5 --gap 3 \
//        --colors "#69ad2d:2,#e0508f,#3d8fd6,#f2b632" --bg "#f4efe4" --seed party-1
//
// --template reads the full (bleed) size from a Vistaprint-style SVG (width/height attrs).
// Colours: comma separated, optional ":weight". --bg none = transparent.
// Other: --mutation 0.1 (fraction of figures with one very long part) --sizeVar 0.15 --rotation 180 --noOffEdge --noFillGaps --minScale 0.5 --effort 1
//        --style style.json (figure style settings, e.g. exported from the figure page)
// Print PDF: --pdf wrap.pdf [--bleed 3] [--rgb] [--noFlatten]   (CMYK + flattened by default)
const fs = require('fs');
const GS = require('./sheet.js');
const PDF = require('./pdf.js');

const a = process.argv.slice(2);
const get = (k, d) => { const i = a.indexOf('--' + k); return i >= 0 && a[i + 1] !== undefined ? a[i + 1] : d; };
const has = (k) => a.includes('--' + k);

const o = {};
const tpl = get('template');
if (tpl) {
  const head = fs.readFileSync(tpl, 'utf8').slice(0, 4000);
  const toCm = (v) => {
    const m = /^([\d.]+)\s*(cm|mm|in|pt|px)?$/.exec(v || '');
    if (!m) return null;
    const n = +m[1], u = m[2] || 'px';
    return u === 'cm' ? n : u === 'mm' ? n / 10 : u === 'in' ? n * 2.54 : u === 'pt' ? (n / 72) * 2.54 : (n / 96) * 2.54;
  };
  const w = toCm((/<svg[^>]*\swidth="([^"]+)"/.exec(head) || [])[1]);
  const h = toCm((/<svg[^>]*\sheight="([^"]+)"/.exec(head) || [])[1]);
  if (!w || !h) { console.error('could not read width/height from template'); process.exit(1); }
  o.widthCm = +w.toFixed(2); o.heightCm = +h.toFixed(2);
}
if (get('width')) o.widthCm = +get('width');
if (get('height')) o.heightCm = +get('height');
if (get('figure')) o.figureHeightCm = +get('figure');
if (get('sizeVar')) o.sizeVariation = +get('sizeVar');
if (get('pen')) o.penMm = +get('pen');
if (get('gap')) o.gapMm = +get('gap');
if (get('rotation')) o.rotation = +get('rotation');
if (get('minScale')) o.minScale = +get('minScale');
if (get('effort')) o.effort = +get('effort');
if (get('mutation')) o.mutation = +get('mutation');
if (get('bg')) o.background = get('bg');
if (get('seed')) o.seed = get('seed');
if (has('noOffEdge')) o.offEdge = false;
if (has('noFillGaps')) o.fillGaps = false;
if (get('colors')) o.colors = get('colors').split(',').map((s) => { const [c, w] = s.trim().split(':'); return { color: c, weight: w ? +w : 1 }; });
if (get('style')) o.figure = JSON.parse(fs.readFileSync(get('style'), 'utf8'));
if (has('inkAsFill')) o.figure = Object.assign(o.figure || {}, { inkAsFill: true });

const out = get('out', 'sheet.svg');
const opts = Object.assign({}, GS.SHEET_DEFAULTS, o);
console.log(`Sheet ${opts.widthCm} x ${opts.heightCm} cm, figures ~${opts.figureHeightCm} cm, pen ${opts.penMm} mm, gap ${opts.gapMm} mm`);
let last = 0;
const r = GS.buildSync(opts, (p) => {
  if (p.ms - last > 2000) { last = p.ms; process.stdout.write(`\r${p.phase}: ${p.placed} figures, ${Math.round(p.progress * 100)}%      `); }
});
fs.writeFileSync(out, r.svg);
const pdfOut = get('pdf');
if (pdfOut) {
  PDF.svgToPdf(r.svg, { bleedMm: +get('bleed', 3), colorMode: has('rgb') ? 'rgb' : 'cmyk', flatten: !has('noFlatten'), title: 'Green figures ' + opts.seed })
    .then((bytes) => {
      fs.writeFileSync(pdfOut, bytes);
      const mb = bytes.length / 1048576;
      console.log(`PDF: ${mb.toFixed(1)} MB -> ${pdfOut}${mb > 30 ? '  (WARNING: over the 30 MB Vistaprint limit)' : ''}`);
    });
}
console.log(`\rDone: ${r.count} figures, ${(r.coverage * 100).toFixed(1)}% ink+marker coverage, ${(r.ms / 1000).toFixed(1)} s, ${(r.svg.length / 1048576).toFixed(1)} MB -> ${out}`);
