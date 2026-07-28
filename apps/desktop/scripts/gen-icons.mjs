/**
 * Placeholder icon generator — PLACEHOLDER ARTWORK, real artwork is still TODO.
 *
 * This box has no rasteriser (no ImageMagick / rsvg / inkscape / Pillow), and pulling in `sharp`
 * for a placeholder would be silly, so the icons are drawn procedurally into an RGBA buffer and
 * encoded as PNG with nothing but `node:zlib`. 4x supersampling gives clean edges.
 *
 * Outputs (all under `build/`):
 *   icon.svg                 the source shape, for whoever draws the real thing
 *   icon.png                 1024x1024 — electron-builder's macOS/Linux master
 *   icon.ico                 Windows multi-size icon (PNG-in-ICO, Vista+)
 *   icons/<size>x<size>.png  Linux (deb/AppImage) icon set
 *   tray/{idle,syncing,error,disconnected}.png  state-coloured tray icons
 *   tray/trayTemplate.png    macOS template icon (black + alpha only)
 *
 * Run with `npm run icons --workspace @lowscramble/desktop`.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILD_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const SS = 4; // supersampling factor

// ── tiny RGBA canvas ─────────────────────────────────────────────────────────

function createCanvas(size) {
  return { size, data: new Uint8ClampedArray(size * size * 4) };
}

function blend(canvas, x, y, [r, g, b, a]) {
  if (x < 0 || y < 0 || x >= canvas.size || y >= canvas.size || a <= 0) return;
  const i = (y * canvas.size + x) * 4;
  const src = a / 255;
  const dstA = canvas.data[i + 3] / 255;
  const outA = src + dstA * (1 - src);
  if (outA === 0) return;
  canvas.data[i] = (r * src + canvas.data[i] * dstA * (1 - src)) / outA;
  canvas.data[i + 1] = (g * src + canvas.data[i + 1] * dstA * (1 - src)) / outA;
  canvas.data[i + 2] = (b * src + canvas.data[i + 2] * dstA * (1 - src)) / outA;
  canvas.data[i + 3] = outA * 255;
}

/** Fill every pixel where `inside(x, y)` is true. */
function fillShape(canvas, inside, colorAt) {
  for (let y = 0; y < canvas.size; y++) {
    for (let x = 0; x < canvas.size; x++) {
      if (inside(x + 0.5, y + 0.5)) blend(canvas, x, y, colorAt(x + 0.5, y + 0.5));
    }
  }
}

/** Punch a hole: set alpha to 0 wherever `inside(x, y)` is true. */
function eraseShape(canvas, inside) {
  for (let y = 0; y < canvas.size; y++) {
    for (let x = 0; x < canvas.size; x++) {
      if (inside(x + 0.5, y + 0.5)) {
        const i = (y * canvas.size + x) * 4;
        canvas.data[i] = 0;
        canvas.data[i + 1] = 0;
        canvas.data[i + 2] = 0;
        canvas.data[i + 3] = 0;
      }
    }
  }
}

const roundedRect = (x, y, w, h, r) => (px, py) => {
  if (px < x || py < y || px > x + w || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
};

const disc = (cx, cy, r) => (px, py) => (px - cx) ** 2 + (py - cy) ** 2 <= r * r;

const annulus = (cx, cy, rOuter, rInner) => (px, py) => {
  const d2 = (px - cx) ** 2 + (py - cy) ** 2;
  return d2 <= rOuter * rOuter && d2 >= rInner * rInner;
};

const and = (...fns) => (px, py) => fns.every((f) => f(px, py));
const not = (fn) => (px, py) => !fn(px, py);
const solid = (color) => () => color;

/** Box-filter down from the supersampled canvas to the target size. */
function downsample(canvas, target) {
  const out = createCanvas(target);
  const factor = canvas.size / target;
  for (let y = 0; y < target; y++) {
    for (let x = 0; x < target; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = Math.floor(y * factor); sy < Math.floor((y + 1) * factor); sy++) {
        for (let sx = Math.floor(x * factor); sx < Math.floor((x + 1) * factor); sx++) {
          const i = (sy * canvas.size + sx) * 4;
          const pa = canvas.data[i + 3] / 255;
          r += canvas.data[i] * pa;
          g += canvas.data[i + 1] * pa;
          b += canvas.data[i + 2] * pa;
          a += canvas.data[i + 3];
          n++;
        }
      }
      const i = (y * target + x) * 4;
      const alpha = a / n;
      const weight = alpha === 0 ? 0 : n * (alpha / 255);
      out.data[i] = weight === 0 ? 0 : r / weight;
      out.data[i + 1] = weight === 0 ? 0 : g / weight;
      out.data[i + 2] = weight === 0 ? 0 : b / weight;
      out.data[i + 3] = alpha;
    }
  }
  return out;
}

// ── PNG encoding ─────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, payload) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(payload.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, payload])), 0);
  return Buffer.concat([head, typeBuf, payload, crcBuf]);
}

function encodePng(canvas) {
  const { size, data } = canvas;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    for (let x = 0; x < size * 4; x++) {
      raw[y * (size * 4 + 1) + 1 + x] = data[y * size * 4 + x];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Windows .ico containing PNG images (supported since Vista). */
function encodeIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, buf }, i) => {
    const at = i * 16;
    dir[at] = size >= 256 ? 0 : size;
    dir[at + 1] = size >= 256 ? 0 : size;
    dir[at + 2] = 0; // palette
    dir[at + 3] = 0; // reserved
    dir.writeUInt16LE(1, at + 4); // colour planes
    dir.writeUInt16LE(32, at + 6); // bits per pixel
    dir.writeUInt32LE(buf.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += buf.length;
  });
  return Buffer.concat([header, dir, ...pngs.map((p) => p.buf)]);
}

// ── the artwork ──────────────────────────────────────────────────────────────

const INK = [255, 255, 255, 255];
const BG_TOP = [37, 47, 84];
const BG_BOTTOM = [14, 20, 40];
const ACCENT = [125, 165, 255, 255];

/** App icon: rounded-square, vertical gradient, a padlock with a scrambled-band keyhole. */
function drawAppIcon(size) {
  const c = createCanvas(size);
  const u = size / 100;

  fillShape(
    c,
    roundedRect(0, 0, size, size, 22 * u),
    (_x, y) => {
      const t = y / size;
      return [
        BG_TOP[0] + (BG_BOTTOM[0] - BG_TOP[0]) * t,
        BG_TOP[1] + (BG_BOTTOM[1] - BG_TOP[1]) * t,
        BG_TOP[2] + (BG_BOTTOM[2] - BG_TOP[2]) * t,
        255,
      ];
    },
  );

  // Shackle: upper half of an annulus.
  fillShape(
    c,
    and(annulus(50 * u, 42 * u, 20 * u, 13.5 * u), (_px, py) => py <= 42 * u),
    solid(ACCENT),
  );

  // Lock body.
  fillShape(c, roundedRect(26 * u, 40 * u, 48 * u, 38 * u, 8 * u), solid(INK));

  // Keyhole: a disc plus a tapering slot, cut out of the body.
  const keyhole = (px, py) => disc(50 * u, 55 * u, 6.5 * u)(px, py) || roundedRect(47 * u, 55 * u, 6 * u, 14 * u, 3 * u)(px, py);
  fillShape(c, and(keyhole, roundedRect(26 * u, 40 * u, 48 * u, 38 * u, 8 * u)), solid([20, 26, 48, 255]));

  return c;
}

/**
 * Tray glyph: the padlock silhouette drawn in the STATE colour itself.
 *
 * A white-on-transparent glyph disappears on a light task bar and a black one disappears on a dark
 * one; a saturated state colour is legible on both, and it is the colour that carries the meaning
 * here anyway (green idle / blue syncing / red error / grey disconnected).
 */
function drawTrayIcon(size, color) {
  const c = createCanvas(size);
  const u = size / 100;
  const body = roundedRect(16 * u, 40 * u, 68 * u, 46 * u, 11 * u);
  fillShape(c, and(annulus(50 * u, 42 * u, 26 * u, 17 * u), (_px, py) => py <= 42 * u), solid(color));
  fillShape(c, body, solid(color));
  eraseShape(c, and(disc(50 * u, 62 * u, 9 * u), body));
  return c;
}

const TRAY_STATES = {
  idle: [70, 200, 130, 255],
  syncing: [90, 160, 255, 255],
  error: [240, 90, 80, 255],
  disconnected: [150, 155, 170, 255],
};

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">
  <!-- PLACEHOLDER artwork for LowScramble. Real icon design is still TODO. -->
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#252f54"/>
      <stop offset="100%" stop-color="#0e1428"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="100" height="100" rx="22" fill="url(#bg)"/>
  <path d="M33.25 42 a16.75 16.75 0 0 1 33.5 0" fill="none" stroke="#7da5ff" stroke-width="6.5"/>
  <rect x="26" y="40" width="48" height="38" rx="8" fill="#ffffff"/>
  <circle cx="50" cy="55" r="6.5" fill="#141a30"/>
  <rect x="47" y="55" width="6" height="14" rx="3" fill="#141a30"/>
</svg>
`;

// ── emit ─────────────────────────────────────────────────────────────────────

function write(relativePath, buf) {
  const target = join(BUILD_DIR, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, buf);
  return target;
}

function renderApp(size) {
  return encodePng(downsample(drawAppIcon(size * SS), size));
}

function renderTray(size, dot) {
  return encodePng(downsample(drawTrayIcon(size * SS, dot), size));
}

const LINUX_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

write('icon.svg', Buffer.from(SVG, 'utf8'));
write('icon.png', renderApp(1024));
for (const size of LINUX_SIZES) write(join('icons', `${size}x${size}.png`), renderApp(size));
write('icon.ico', encodeIco(ICO_SIZES.map((size) => ({ size, buf: renderApp(size) }))));

for (const [state, dot] of Object.entries(TRAY_STATES)) {
  write(join('tray', `${state}.png`), renderTray(32, dot));
  write(join('tray', `${state}@2x.png`), renderTray(64, dot));
}
// macOS template: black + alpha only, no colour, no state dot.
write(join('tray', 'trayTemplate.png'), encodePng(downsample(drawTrayIconTemplate(32 * SS), 32)));
write(join('tray', 'trayTemplate@2x.png'), encodePng(downsample(drawTrayIconTemplate(64 * SS), 64)));

function drawTrayIconTemplate(size) {
  return drawTrayIcon(size, [0, 0, 0, 255]);
}

console.log(`Wrote placeholder icons to ${BUILD_DIR} (REAL ARTWORK IS STILL TODO).`);
