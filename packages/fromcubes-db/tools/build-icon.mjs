import { readFileSync, writeFileSync } from 'node:fs';
import { decodePng, toMask, downsample, traceContours, simplify, encodePng } from './png-trace.mjs';

// ---- trace the mark ----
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

const loops0 = traceContours(downsample(crop, side, side, 192), 192, 192)
  .map((l) => simplify(l, 1.2))
  .filter((l) => l.length > 2);
let ax = 1e9,
  ay = 1e9,
  bx = -1e9,
  by = -1e9;
for (const l of loops0)
  for (const [x, y] of l) {
    if (x < ax) ax = x;
    if (x > bx) bx = x;
    if (y < ay) ay = y;
    if (y > by) by = y;
  }
const w = bx - ax,
  h = by - ay;

// ---- layout ----
// Node-RED's icons are 40x60, but the canvas is only a window: widening it to
// fit the drawing costs a little rendered size and loses nothing, where leaving
// it at 40 would cut the badge off at the edge.
const CW = 44,
  CH = 60;
// CY is set so the pair sits centred top-to-bottom once the badge is placed —
// the mark alone is not the thing being centred.
const CUBE = 39,
  CX = 21.4,
  CY = 25.75;
const s = CUBE / Math.max(w, h);
const cube = loops0.map((l) =>
  l.map(([x, y]) => [CX + (x - ax - w / 2) * s, CY + (y - ay - h / 2) * s]),
);

// Badge: up and to the right of centre, so the pair reads on the diagonal.
// Sized so its right edge stays inside the canvas at this x.
// The badge is at the right edge — 0.2 units of canvas left over. Everything
// beyond that came from moving the mark left instead, since the alternative
// was shrinking the badge.
const BS = 21 / 24,
  BX = 24.2,
  BY = 33.25,
  SW = 2.4;
const P = (x, y) => [BX + x * BS, BY + y * BS];
const arc = (cx, cy, rx, ry, a0, a1, n = 32) =>
  Array.from({ length: n + 1 }, (_, i) => {
    const a = a0 + ((a1 - a0) * i) / n;
    return P(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  });
const badge = [
  arc(12, 5, 9, 3, 0, Math.PI * 2),
  [P(3, 5), P(3, 19)],
  [P(21, 5), P(21, 19)],
  arc(12, 19, 9, 3, 0, Math.PI),
  arc(12, 12, 9, 3, 0, Math.PI),
];

// What the drawing actually occupies, stroke included — the badge's outer edge
// sits SW/2 beyond its path, so placing by path coordinates alone clips it.
{
  const ext = (pts, pad = 0) =>
    pts.reduce(
      (b, [x, y]) => [
        Math.min(b[0], x - pad),
        Math.min(b[1], y - pad),
        Math.max(b[2], x + pad),
        Math.max(b[3], y + pad),
      ],
      [1e9, 1e9, -1e9, -1e9],
    );
  const c = ext(cube.flat());
  const b = ext(badge.flat(), SW / 2);
  const fmt = (v) => v.map((n) => n.toFixed(1)).join(' .. ');
  console.log('mark  x', fmt([c[0], c[2]]), ' y', fmt([c[1], c[3]]));
  console.log('badge x', fmt([b[0], b[2]]), ' y', fmt([b[1], b[3]]));
  console.log(
    'free  left',
    Math.min(c[0], b[0]).toFixed(1),
    ' right',
    (CW - Math.max(c[2], b[2])).toFixed(1),
    ' top',
    Math.min(c[1], b[1]).toFixed(1),
    ' bottom',
    (CH - Math.max(c[3], b[3])).toFixed(1),
  );
}

// ---- cut the badge (plus a margin) out of the mark ----
// Done geometrically rather than by painting a halo in the background colour,
// because an icon must not assume what is behind it.
const S = 8,
  W = CW * S,
  H = CH * S;
const grid = new Uint8Array(W * H);
for (let y = 0; y < H; y++) {
  const sy = (y + 0.5) / S,
    xs = [];
  for (const poly of cube)
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i],
        [x2, y2] = poly[(i + 1) % poly.length];
      if (y1 === y2) continue;
      if (sy >= Math.min(y1, y2) && sy < Math.max(y1, y2))
        xs.push(x1 + ((sy - y1) / (y2 - y1)) * (x2 - x1));
    }
  xs.sort((a, b) => a - b);
  for (let i = 0; i + 1 < xs.length; i += 2)
    for (
      let x = Math.max(0, Math.ceil(xs[i] * S - 0.5));
      x <= Math.min(W - 1, Math.floor(xs[i + 1] * S - 0.5));
      x++
    )
      grid[y * W + x] = 1;
}
const KNOCK = SW + 3.0;
for (const poly of badge)
  for (let i = 0; i + 1 < poly.length; i++) {
    const [x1, y1] = poly[i],
      [x2, y2] = poly[i + 1];
    const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * S),
      r = (KNOCK * S) / 2;
    for (let t = 0; t <= n; t++) {
      const px = (x1 + ((x2 - x1) * t) / n) * S,
        py = (y1 + ((y2 - y1) * t) / n) * S;
      for (let y = Math.floor(py - r); y <= py + r; y++)
        for (let x = Math.floor(px - r); x <= px + r; x++) {
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          if ((x - px) ** 2 + (y - py) ** 2 <= r * r) grid[y * W + x] = 0;
        }
    }
  }

// The grid above is only used to preview the result; the shipped path stays the
// crisp original trace and the cut-out is expressed as a mask, so no edge is
// rasterised and retraced.
const d = cube
  .map((l) => 'M' + l.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join('L') + 'Z')
  .join('');
console.log(
  'mark:',
  cube.length,
  'loops,',
  cube.reduce((n, l) => n + l.length, 0),
  'points,',
  d.length,
  'chars',
);

const BADGE = `    <ellipse cx="12" cy="5" rx="9" ry="3"/>
    <path d="M3 5V19A9 3 0 0 0 21 19V5"/>
    <path d="M3 12A9 3 0 0 0 21 12"/>`;
const gOpen = (stroke, width) =>
  `<g transform="translate(${BX} ${BY}) scale(${BS.toFixed(4)})" fill="none" stroke="${stroke}"\n     stroke-width="${(width / BS).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round">`;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CW}" height="${CH}" viewBox="0 0 ${CW} ${CH}">
  <!-- The fromcubes mark, traced from the project artwork by tools/build-icon.mjs.
       The badge is cut out of the mark with a mask rather than hidden behind a
       halo painted in the background colour: an icon cannot know what is behind
       it, and masking keeps the traced edges exact instead of re-rasterising them.
       The badge is the "database" icon from Lucide (https://lucide.dev), ISC —
       see THIRD-PARTY-NOTICES.md. -->
  <mask id="fc-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="${CW}" height="${CH}">
    <rect width="${CW}" height="${CH}" fill="#ffffff"/>
    ${gOpen('#000000', KNOCK)}
${BADGE}
    </g>
  </mask>
  <path fill="#10181d" fill-rule="evenodd" mask="url(#fc-cut)" d="${d}"/>
  ${gOpen('#0b6a70', SW)}
${BADGE}
  </g>
</svg>
`;
writeFileSync(new URL('../nodes/icons/fromcubes-db.svg', import.meta.url), svg);
console.log('svg', svg.length, 'bytes');

// ---- preview on two very different backgrounds ----
for (const [bg, name] of [
  [[0xaf, 0xca, 0xd8], 'node'],
  [[0xff, 0xff, 0xff], 'white'],
]) {
  const px = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    px[o] = bg[0];
    px[o + 1] = bg[1];
    px[o + 2] = bg[2];
    px[o + 3] = 255;
  }
  for (let i = 0; i < W * H; i++)
    if (grid[i]) {
      const o = i * 4;
      px[o] = 0x10;
      px[o + 1] = 0x18;
      px[o + 2] = 0x1d;
    }
  for (const poly of badge)
    for (let i = 0; i + 1 < poly.length; i++) {
      const [x1, y1] = poly[i],
        [x2, y2] = poly[i + 1];
      const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * S),
        r = (SW * S) / 2;
      for (let t = 0; t <= n; t++) {
        const cx = (x1 + ((x2 - x1) * t) / n) * S,
          cy = (y1 + ((y2 - y1) * t) / n) * S;
        for (let y = Math.floor(cy - r); y <= cy + r; y++)
          for (let x = Math.floor(cx - r); x <= cx + r; x++) {
            if (x < 0 || y < 0 || x >= W || y >= H) continue;
            if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
            const o = (y * W + x) * 4;
            px[o] = 0x0b;
            px[o + 1] = 0x6a;
            px[o + 2] = 0x70;
          }
      }
    }
  writeFileSync(new URL(`preview-${name}.png`, import.meta.url), encodePng(W, H, px));

  const sw = Math.round(CW / 2) * 3,
    sh = Math.round(CH / 2) * 3,
    sm = Buffer.alloc(sw * sh * 4);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) {
      const f = W / sw;
      let r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let yy = Math.floor(y * f); yy < (y + 1) * f; yy++)
        for (let xx = Math.floor(x * f); xx < (x + 1) * f; xx++) {
          const o = (yy * W + xx) * 4;
          r += px[o];
          g += px[o + 1];
          b += px[o + 2];
          n++;
        }
      const o = (y * sw + x) * 4;
      sm[o] = r / n;
      sm[o + 1] = g / n;
      sm[o + 2] = b / n;
      sm[o + 3] = 255;
    }
  writeFileSync(new URL(`preview-${name}-small.png`, import.meta.url), encodePng(sw, sh, sm));
}
console.log('previews written');
