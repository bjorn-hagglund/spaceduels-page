# Green figure generator

Procedural ballpoint + green marker figures, styled after `greenman.jpg`.
Transparent background, vector output, ready to drop into a collage.

## Use it

* **Interactive:** open `index.html` in Edge/Chrome (double-click; no server needed). It has two tabs,
  **Figure** and **Sheet**, which share the same settings. On the Figure tab:
  * *New figure* / arrow keys / space = new seeds. The strip at the bottom shows neighbouring seeds.
  * The sliders change pose, proportions, line wobble, gaps and overshoots, marker texture and spill.
  * *Download SVG / PNG*, or *Copy SVG* and paste it into your editor.
* **Batch:** `node batch.js --count 50 --out out --prefix wrap`
  * Options: `--height 1200 --pen 4 --pose 1.3 --wobble 1.5 --start 100 --inkAsFill --noEyeWhite`
    (any setting in `DEFAULTS` in `greenman.js` works as `--name value`).

Same seed + same settings = the same figure. Change either to get a new one.

### Crossing limbs and mutations

* Arms and legs can take wide poses (waving, folded across the body, crossed legs).
  A limb that crosses another part becomes its own layer, drawn **in front of or behind** at random,
  with a complete pen outline. Where it joins the body there is no line across the shoulder or hip.
  A limb that would lie *along* another part instead of crossing it is re-posed.
* **Hands & feet** (Figure tab, also used by the sheet): sliders for finger spread, length, thickness and palm size,
  in % relative to the original compact paw, plus a *Gap check* that makes sure paper shows between the three
  fingers / toes (nudging them apart a little at a time if needed; 0% = off).
* **Dramatic mutation**: with the given chance, one part (torso, neck, an arm or a leg) gets
  2–3× longer and a little bendy. On the figure page set it with the *Chance* and *Length* sliders. On the sheet,
  *Dramatic mutations (%)* (default 10 %) or `--mutation 0.1`.

## Pen width stays constant

* All ink is computed in output pixels. When the generator varies limb lengths, head size or overall
  height, the line width does not change.
* With **Keep pen width when rescaled** (default), the SVG uses `vector-effect: non-scaling-stroke`.
  The line keeps its width when you rescale the figure later in a browser or Inkscape.
* For apps that ignore this (e.g. Illustrator: use its "Scale Strokes & Effects" off instead), or to be safe for
  print: set the final **Figure height** and **Pen width** here and export with **Ink as filled shapes**.
  Then place the figure at 100%.
* Rough print guide: at 300 dpi, height 1000 px ≈ 85 mm, pen 3.2 px ≈ 0.27 mm (a typical ballpoint).

## SVG layers

Each file has groups `…-marker` (green fill + clipped streaks), `…-eyes` (white), `…-ink` (pen),
with ids unique per seed, so many figures can be pasted into one document without clashes.

## Print sheet (wrapping paper)

* **Interactive:** go to the **Sheet** tab in `index.html` (`sheet.html` redirects there) and set the paper size, figure size, pen width (mm), gap,
  rotation, marker colours (with weights), background and ink colour. Then click *Generate sheet*
  and *Download SVG*. A full 500 × 70 cm sheet takes about 25 s and makes a ~10 MB SVG with ~400 figures.
  The sheet always uses the current Figure-tab style (pose, wobble, marker texture, eyes, ink as fills …).
  If you change settings after generating, a note tells you the sheet is out of date. *Quick preview* builds only the
  first 100 cm, so you can check the look in a few seconds (download is disabled for previews).
* **CLI:** `node make-sheet.js --template 70x500cm.svg --out wrap.svg --colors "#69ad2d:2,#e0508f,#3d8fd6,#f2b632" --bg "#f4efe4"`
  (see the header of `make-sheet.js` for all options).
* Size: by default the file covers the full bleed area (500.6 × 70.6 cm = 500 × 70 cm + 3 mm each side),
  so the background reaches the cut edge. The template's guide lines are not included.
* Packing: figures are rasterised to a 1 mm grid and placed where they touch their neighbours
  the most without overlapping. Small figures fill the holes left at the end. The pen width is the same on every figure.
* **Print PDF** (*Download PDF for print* on the Sheet tab, or `node make-sheet.js ... --pdf wrap.pdf`), made to follow
  Vistaprint's *Artwork Guidelines*:
  * a vector, single-page PDF (~4 MB for the full 500 × 70 cm sheet, well under their 30 MB limit)
  * the page is the full bleed size. **BleedBox** = page and **TrimBox** = page minus the bleed (default 3 mm),
    so "Use Document Bleed Settings" works
  * **CMYK** colours, converted with a model of offset-press inks (light black generation, 300 % ink
    limit) so the colours stay bright. Very hot pinks / blues are outside what CMYK can print and come out a bit softer.
    Untick *Convert colours to CMYK* (`--rgb`) to leave RGB and let the printer convert
  * **no transparency**: the semi-transparent marker streaks are pre-mixed into solid colours (untick *Flatten
    transparency*, `--noFlatten`, to keep real transparency)
* **PNG** (*Download PNG* on the Sheet tab): default 300 dpi (photo-print standard), tagged with the dpi so print software
  sees the right physical size. Big sheets are rendered in tiles and streamed, so even 500 × 70 cm at 300 dpi
  (59 126 × 8 339 px, ~120 MB) works. PNG is always RGB; for Vistaprint use the PDF.
  The Figure tab's *Download PNG* is tagged 300 dpi too, so it prints at the mm size shown there.
* Paper presets on the Sheet tab: **A4**, **A3** (no bleed), **70 × 500** (Vistaprint, 3 mm bleed) and ⇄ to swap
  portrait / landscape.
* The SVG download is still there for editing in Inkscape/Illustrator, but use the PDF for uploading.
