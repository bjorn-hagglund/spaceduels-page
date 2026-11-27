/*
 * raster.js — high-resolution PNG export in the browser (e.g. a 500 x 70 cm sheet at 300 dpi
 * = ~59 000 x 8 300 px, far beyond what one <canvas> can hold).
 *
 * The image is rendered in strips of tiles; each tile is an SVG of just that region (containing
 * only the figures touching it), drawn onto a small canvas. Rows are streamed straight into a
 * deflate stream, so memory stays low. The PNG gets a pHYs chunk with the chosen dpi so print
 * software sees the right physical size.
 *
 * window.GreenRaster.renderPng({ widthPx, heightPx, unitsW, unitsH, regionSvg, transparent, dpi },
 *                              onProgress) -> Promise<Blob>
 */
(function (root) {
  'use strict';

  const CRC = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC[n] = c >>> 0;
  }
  function crc32(parts) {
    let c = 0xffffffff;
    for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC[(c ^ p[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const head = new Uint8Array(8), t = new TextEncoder().encode(type);
    new DataView(head.buffer).setUint32(0, data.length);
    head.set(t, 4);
    const tail = new Uint8Array(4);
    new DataView(tail.buffer).setUint32(0, crc32([t, data]));
    return [head, data, tail];
  }

  function loadImage(svg) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('could not render a tile')); };
      img.src = url;
    });
  }

  async function renderPng(o, onProgress) {
    const W = o.widthPx, H = o.heightPx;
    const ch = o.transparent ? 4 : 3;           // RGBA when transparent, RGB otherwise
    // tile ≤ 8192 px wide and ≤ 16 Mpx; a strip of rows ≤ ~64 MB
    const TW = Math.min(W, 8192);
    const BH = Math.max(1, Math.min(H, Math.floor(16e6 / TW), Math.floor(64e6 / (W * ch + 1))));
    const upx = o.unitsW / W, upy = o.unitsH / H; // sheet units per pixel

    // deflate stream; collect output while we write
    const cs = new CompressionStream('deflate');
    const writer = cs.writable.getWriter();
    const idat = [];
    const reading = (async () => {
      const reader = cs.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        idat.push(...chunk('IDAT', value));
      }
    })();

    const canvas = document.createElement('canvas');
    canvas.width = TW; canvas.height = BH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rowBytes = W * ch + 1;
    const tilesX = Math.ceil(W / TW), bands = Math.ceil(H / BH);
    let done = 0;
    for (let b = 0; b < bands; b++) {
      const y0 = b * BH, bh = Math.min(BH, H - y0);
      const band = new Uint8Array(rowBytes * bh); // filter byte 0 (None) per row is already 0
      for (let t = 0; t < tilesX; t++) {
        const x0 = t * TW, tw = Math.min(TW, W - x0);
        const svg = o.regionSvg(x0 * upx, y0 * upy, tw * upx, bh * upy, tw, bh);
        const img = await loadImage(svg);
        ctx.clearRect(0, 0, TW, BH);
        ctx.drawImage(img, 0, 0, tw, bh);
        const px = ctx.getImageData(0, 0, tw, bh).data;
        for (let y = 0; y < bh; y++) {
          let di = y * rowBytes + 1 + x0 * ch, si = y * tw * 4;
          if (ch === 4) band.set(px.subarray(si, si + tw * 4), di);
          else for (let x = 0; x < tw; x++, si += 4) { band[di++] = px[si]; band[di++] = px[si + 1]; band[di++] = px[si + 2]; }
        }
        done++;
        if (onProgress) onProgress(done / (tilesX * bands));
      }
      await writer.write(band);
    }
    await writer.close();
    await reading;

    const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
    dv.setUint32(0, W); dv.setUint32(4, H);
    ihdr[8] = 8; ihdr[9] = ch === 4 ? 6 : 2; // 8-bit RGBA / RGB
    const phys = new Uint8Array(9), pv = new DataView(phys.buffer);
    const ppm = Math.round((o.dpi || 300) / 0.0254);
    pv.setUint32(0, ppm); pv.setUint32(4, ppm); phys[8] = 1; // pixels per metre
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    return new Blob([sig, ...chunk('IHDR', ihdr), ...chunk('pHYs', phys), ...idat, ...chunk('IEND', new Uint8Array(0))], { type: 'image/png' });
  }

  // Region renderer for a single standalone SVG (e.g. one figure): rewrite its root viewBox.
  function regionFromSvg(svg) {
    const m = /<svg\b[^>]*>/.exec(svg);
    const inner = svg.slice(m.index + m[0].length);
    return (x, y, w, h, pxW, pxH) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="${pxW}" height="${pxH}" viewBox="${x} ${y} ${w} ${h}" preserveAspectRatio="none">` + inner;
  }

  root.GreenRaster = { renderPng, regionFromSvg };
})(typeof self !== 'undefined' ? self : this);
