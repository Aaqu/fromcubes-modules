import { readFileSync, writeFileSync } from 'node:fs';
import {
  decodePng,
  toMask,
  downsample,
  traceContours,
  simplify,
  rasterise,
  encodePng,
} from './png-trace.mjs';

// ---- trace the logo ----
const png = decodePng(readFileSync(new URL('fromcubes-mark.png', import.meta.url)));
const mask = toMask(png);
let minX = 1e9,
  minY = 1e9,
  maxX = -1,
  maxY = -1;
for (let y = 0; y < png.height; y++)
  for (let x = 0; x < png.width; x++)
    if (mask[y * png.width + x]) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
const side = Math.max(maxX - minX + 1, maxY - minY + 1);
const ox = Math.round((minX + maxX) / 2 - side / 2),
  oy = Math.round((minY + maxY) / 2 - side / 2);
const crop = new Uint8Array(side * side);
for (let y = 0; y < side; y++)
  for (let x = 0; x < side; x++) {
    const sx = ox + x,
      sy = oy + y;
    crop[y * side + x] =
      sx >= 0 && sy >= 0 && sx < png.width && sy < png.height ? mask[sy * png.width + sx] : 0;
  }

const N = 192;
const loops = traceContours(downsample(crop, side, side, N), N, N)
  .map((l) => simplify(l, 1.2))
  .filter((l) => l.length > 2);

// tighten to the traced art's own bounds so scaling is exact
let ax = 1e9,
  ay = 1e9,
  bx = -1e9,
  by = -1e9;
for (const l of loops)
  for (const [x, y] of l) {
    if (x < ax) ax = x;
    if (x > bx) bx = x;
    if (y < ay) ay = y;
    if (y > by) by = y;
  }
const w = bx - ax,
  h = by - ay;

// ---- place on Node-RED's 40x60 canvas ----
const CUBE = 33,
  CX = 20,
  CY = 19;
const s = CUBE / Math.max(w, h);
const place = ([x, y]) => [
  +(CX + (x - ax - w / 2) * s).toFixed(2),
  +(CY + (y - ay - h / 2) * s).toFixed(2),
];
const placed = loops.map((l) => l.map(place));

const d = placed.map((l) => 'M' + l.map((p) => p.join(' ')).join('L') + 'Z').join('');
console.log(
  'path length',
  d.length,
  'chars,',
  placed.reduce((n, l) => n + l.length, 0),
  'points',
);

// ---- preview: fill the cube, stroke the database badge ----
const SCALE = 9,
  W = 40 * SCALE,
  H = 60 * SCALE;
const rgba = rasterise(placed, W, H, SCALE);

function dot(px, py, r) {
  for (let y = Math.floor(py - r); y <= py + r; y++)
    for (let x = Math.floor(px - r); x <= px + r; x++) {
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      if ((x - px) ** 2 + (y - py) ** 2 > r * r) continue;
      const o = (y * W + x) * 4;
      rgba[o] = 20;
      rgba[o + 1] = 24;
      rgba[o + 2] = 29;
      rgba[o + 3] = 255;
    }
}
function stroke(pts, width) {
  const r = (width * SCALE) / 2;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x1, y1] = pts[i],
      [x2, y2] = pts[i + 1];
    const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * SCALE);
    for (let t = 0; t <= steps; t++)
      dot((x1 + ((x2 - x1) * t) / steps) * SCALE, (y1 + ((y2 - y1) * t) / steps) * SCALE, r);
  }
}
// Lucide "database" placed bottom-right, in canvas units
const BX = 11,
  BY = 38.5,
  BS = 18 / 24;
const P = (x, y) => [BX + x * BS, BY + y * BS];
const arc = (cx, cy, rx, ry, a0, a1, n = 24) =>
  Array.from({ length: n + 1 }, (_, i) => {
    const a = a0 + ((a1 - a0) * i) / n;
    return P(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  });
const SW = 1.7;
stroke(arc(12, 5, 9, 3, 0, Math.PI * 2), SW); // top ellipse
stroke([P(3, 5), P(3, 19)], SW); // left side
stroke([P(21, 5), P(21, 19)], SW); // right side
stroke(arc(12, 19, 9, 3, 0, Math.PI), SW); // bottom curve
stroke(arc(12, 12, 9, 3, 0, Math.PI), SW); // middle band
writeFileSync(new URL('preview-icon.png', import.meta.url), encodePng(W, H, rgba));

// actual palette size, 20x30
const SMALL_W = 20 * 2,
  SMALL_H = 30 * 2;
const small = Buffer.alloc(SMALL_W * SMALL_H * 4);
for (let y = 0; y < SMALL_H; y++)
  for (let x = 0; x < SMALL_W; x++) {
    const f = W / SMALL_W;
    let hit = 0,
      tot = 0;
    for (let yy = Math.floor(y * f); yy < (y + 1) * f; yy++)
      for (let xx = Math.floor(x * f); xx < (x + 1) * f; xx++) {
        tot++;
        if (rgba[(yy * W + xx) * 4 + 3]) hit++;
      }
    const o = (y * SMALL_W + x) * 4,
      a = Math.round((255 * hit) / tot);
    small[o] = 20;
    small[o + 1] = 24;
    small[o + 2] = 29;
    small[o + 3] = a;
  }
writeFileSync(
  new URL('preview-icon-small.png', import.meta.url),
  encodePng(SMALL_W, SMALL_H, small),
);
console.log('previews written');

// ---- emit the icon ----
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60" viewBox="0 0 40 60">
  <!-- The fromcubes mark, traced from square-image.png: only the black artwork,
       as one even-odd path so the cut-outs stay cut out. Beside it the "database"
       icon from Lucide (https://lucide.dev), ISC — see THIRD-PARTY-NOTICES.md.
       White, which is what Node-RED's palette expects. -->
  <path fill="#ffffff" fill-rule="evenodd" d="${d}"/>
  <g transform="translate(11 38.5) scale(0.75)" fill="none" stroke="#ffffff"
     stroke-width="2.27" stroke-linecap="round" stroke-linejoin="round">
    <ellipse cx="12" cy="5" rx="9" ry="3"/>
    <path d="M3 5V19A9 3 0 0 0 21 19V5"/>
    <path d="M3 12A9 3 0 0 0 21 12"/>
  </g>
</svg>
`;
writeFileSync(new URL('../nodes/icons/fromcubes-db.svg', import.meta.url), svg);
console.log('svg', svg.length, 'bytes');
