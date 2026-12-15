// Turns drawn source pictures into an installable icon pack (icon mod).
//
//   npm run icons:build -- <pack-id> <source-folder> ["English name"] ["中文名稱"] ["credit"]
//
// <source-folder> holds one picture per entry of scripts/icon-pack/icons.json, at
// <source-folder>/<file>.png (or .webp / .jpg), e.g. machines/melter.png,
// machines/welder-horizontal.png, items/bolt.png. Missing pictures are reported and fall back to
// the classic icon in the game.
//
// Each picture is cut out (a transparent background is kept; a flat background colour is removed,
// see cutOut), trimmed, and fitted into the same canvas shapes and sizes the classic pack uses.
// Output: src/client/assets/icon-packs/<pack-id>/{machines,items}/<name>-<size>.webp and pack.json.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

const [packId, sourceDir, nameEn, nameZh, credit] = process.argv.slice(2);
if (!packId || !sourceDir || !/^[a-z0-9-]+$/.test(packId) || packId === 'classic') {
  console.error('Usage: npm run icons:build -- <pack-id (a-z, 0-9, -)> <source-folder> ["English name"] ["中文名稱"] ["credit"]');
  process.exit(1);
}

const root = process.cwd();
const entries = JSON.parse(readFileSync(join(root, 'scripts/icon-pack/icons.json'), 'utf8'));
const outDir = join(root, 'src/client/assets/icon-packs', packId);
for (const group of ['machines', 'items']) {
  rmSync(join(outDir, group), { recursive: true, force: true });
  mkdirSync(join(outDir, group), { recursive: true });
}

/**
 * Removes a flat background colour, with a soft edge. A white or grey background is removed only
 * where it touches the picture's edges, so light parts of the subject stay. A saturated chroma-key
 * colour (magenta, green screen) is removed everywhere, including holes enclosed by the subject.
 */
function cutOut(px, w, h) {
  const at = (x, y) => (y * w + x) * 4;
  // Already transparent: keep the model's own alpha.
  const corners = [at(0, 0), at(w - 1, 0), at(0, h - 1), at(w - 1, h - 1)];
  if (corners.every((i) => px[i + 3] < 128)) return;
  const bg = [0, 1, 2].map((c) => corners.reduce((s, i) => s + px[i + c], 0) / 4);
  const chroma = Math.max(...bg) - Math.min(...bg) > 150;
  const dist = (p) => { const r = px[p * 4] - bg[0], g = px[p * 4 + 1] - bg[1], b = px[p * 4 + 2] - bg[2]; return Math.sqrt(r * r + g * g + b * b); };
  const HARD = 28, SOFT = 80;
  const gone = new Uint8Array(w * h);
  if (chroma) {
    for (let p = 0; p < w * h; p++) if (dist(p) <= HARD) gone[p] = 1;
  } else {
    const stack = [];
    for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
    for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
    while (stack.length) {
      const p = stack.pop();
      if (gone[p] || dist(p) > HARD) continue;
      gone[p] = 1;
      const x = p % w, y = (p - x) / w;
      if (x > 0) stack.push(p - 1);
      if (x < w - 1) stack.push(p + 1);
      if (y > 0) stack.push(p - w);
      if (y < h - 1) stack.push(p + w);
    }
  }
  for (let p = 0; p < w * h; p++) {
    if (gone[p]) { px[p * 4 + 3] = 0; continue; }
    const x = p % w, y = (p - x) / w;
    const nearGone = (x > 0 && gone[p - 1]) || (x < w - 1 && gone[p + 1]) || (y > 0 && gone[p - w]) || (y < h - 1 && gone[p + w]);
    const d = dist(p);
    if (nearGone && d < SOFT) px[p * 4 + 3] = Math.round(px[p * 4 + 3] * (d - HARD) / (SOFT - HARD));
  }
}

function findSource(file) {
  for (const ext of ['png', 'webp', 'jpg', 'jpeg']) {
    const path = join(sourceDir, `${file}.${ext}`);
    if (existsSync(path)) return path;
  }
  return null;
}

const missing = [];
let made = 0;
for (const e of entries) {
  const src = findSource(e.file);
  if (!src) { missing.push(e.file); continue; }
  const { data, info } = await sharp(src).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  cutOut(data, info.width, info.height);
  const cut = sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } });
  const trimmed = await sharp(await cut.png().toBuffer()).trim({ threshold: 1 }).png().toBuffer();
  for (const size of e.sizes) {
    // Square pictures keep a small margin like the classic set; long machines fill their long edge.
    const long = size, short = Math.round(size * Math.min(e.width, e.height) / Math.max(e.width, e.height));
    const [cw, ch] = e.view === 'vertical' ? [short, long] : e.view === 'horizontal' ? [long, short] : [size, size];
    const pad = e.view === 'square' ? Math.round(size * 0.05) : Math.round(size * 0.01);
    const inner = await sharp(trimmed)
      .resize(Math.max(1, cw - 2 * pad), Math.max(1, ch - 2 * pad), { fit: 'inside', kernel: 'lanczos3' })
      .png().toBuffer();
    const meta = await sharp(inner).metadata();
    await sharp({ create: { width: cw, height: ch, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: inner, left: Math.round((cw - meta.width) / 2), top: Math.round((ch - meta.height) / 2) }])
      .webp({ quality: 88, alphaQuality: 100, effort: 4 })
      .toFile(join(outDir, `${e.file}-${size}.webp`));
  }
  made++;
}

const manifestPath = join(outDir, 'pack.json');
const old = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
const manifest = {
  ...old,
  name: { en: nameEn ?? old.name?.en ?? packId, zh: nameZh ?? old.name?.zh ?? nameEn ?? packId },
  ...(credit ?? old.credit ? { credit: credit ?? old.credit } : {}),
};
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`${packId}: ${made} of ${entries.length} pictures converted into ${outDir}`);
if (missing.length) console.log(`Missing (the classic icon is used instead):\n  ${missing.join('\n  ')}`);
