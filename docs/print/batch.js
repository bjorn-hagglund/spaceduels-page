#!/usr/bin/env node
// Batch-generate unique figures as SVG files.
//   node batch.js --count 50 --out out --prefix wrap --height 1000 --pen 3.2 [--inkAsFill] [--noEyeWhite]
// Any DEFAULTS key from greenman.js can be passed as --key value.
const fs = require('fs');
const path = require('path');
const GM = require('./greenman.js');

const args = process.argv.slice(2);
const o = { count: 20, out: 'out', prefix: 'greenman', start: 1 };
const gen = {};
for (let i = 0; i < args.length; i++) {
  const k = args[i].replace(/^--/, '');
  const nxt = args[i + 1];
  const isVal = nxt !== undefined && !nxt.startsWith('--');
  if (k === 'noEyeWhite') { gen.eyeWhite = false; continue; }
  if (k === 'inkAsFill') { gen.inkAsFill = true; continue; }
  if (k === 'scalingStroke') { gen.nonScalingStroke = false; continue; }
  if (!isVal) { console.error('missing value for --' + k); process.exit(1); }
  i++;
  if (k in o) o[k] = isNaN(+nxt) ? nxt : +nxt;
  else if (k === 'pen') gen.penWidth = +nxt;
  else if (k in GM.DEFAULTS) gen[k] = typeof GM.DEFAULTS[k] === 'number' ? +nxt : nxt;
  else { console.error('unknown option --' + k); process.exit(1); }
}
fs.mkdirSync(o.out, { recursive: true });
for (let n = o.start; n < o.start + o.count; n++) {
  const seed = `${o.prefix}-${n}`;
  const r = GM.generate(seed, gen);
  const file = path.join(o.out, `${seed}.svg`);
  fs.writeFileSync(file, r.svg);
  console.log(`${file}  ${r.width}x${r.height}`);
}
