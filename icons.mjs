/**
 * Generates the extension icons (chrome/icons, firefox/icons) with no external
 * dependencies: a brand-blue (#00aff0) rounded square carrying the white "OFC"
 * wordmark.
 *
 * Rendering notes:
 *  - Everything is anti-aliased by supersampling (4x4 subsamples per device
 *    pixel), so the tile corners and letter curves stay smooth.
 *  - At 48px and up the letters are drawn as smooth vector shapes (ring for O,
 *    ring-with-a-gap for C, bars for F).
 *  - At 16px and 32px a sub-pixel stroke would just wash out into the tile, so
 *    those sizes use a compact 3x5 bitmap face snapped to the pixel grid, which
 *    stays crisp and readable instead of turning into a white blob.
 *
 * Run with: node icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));

// OnlyFans brand blue for the tile, white for the letters.
const BRAND = [0x00, 0xaf, 0xf0];
const WHITE = [0xff, 0xff, 0xff];

const SIZES = [16, 32, 48, 128];
const OUT_DIRS = ['chrome/icons', 'firefox/icons'];

const WORD = 'OFC';

// Compact 3x5 bitmap face, used for the two small sizes.
const FACE_SMALL = {
  O: ['.#.', '#.#', '#.#', '#.#', '.#.'],
  F: ['###', '#..', '##.', '#..', '#..'],
  C: ['.##', '#..', '#..', '#..', '.##'],
};
const BITMAP_UNITS = (3 * 3 + 2) ; // 3 glyphs of width 3, single-column gaps
const GAP = 1; // blank columns between bitmap letters

// Vector letterform proportions, relative to the cap height H = 1.
const BW = 0.74; // letter box width
const STROKE = 0.17; // stroke thickness
const LETTER_GAP = 0.26;
const WORD_UNITS = 3 * BW + 2 * LETTER_GAP;

/** The size below which the bitmap face is used instead of vector shapes. */
const VECTOR_MIN = 48;

/** Fraction of the tile that the wordmark is allowed to span. */
const TEXT_WIDTH_FRACTION = 0.88;
const TEXT_HEIGHT_FRACTION = 0.62;

function marginFor(size) {
  return Math.max(2, Math.round(size * 0.1));
}

// ---------------------------------------------------------------------------
// Render one icon size to RGBA.
// ---------------------------------------------------------------------------
const SUBSAMPLES = 4;
const STEP = 1 / SUBSAMPLES;
const SAMPLES_PER_PX = SUBSAMPLES * SUBSAMPLES;

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);

  // --- Rounded tile geometry (device pixels) ---
  const margin = marginFor(size);
  const radius = Math.min(size / 2 - margin, size * 0.24);
  const x0 = margin;
  const x1 = size - margin;
  const y0 = margin;
  const y1 = size - margin;

  function insideTile(px, py) {
    const cx = Math.min(Math.max(px, x0 + radius), x1 - radius);
    const cy = Math.min(Math.max(py, y0 + radius), y1 - radius);
    const dx = px - cx;
    const dy = py - cy;
    return dx * dx + dy * dy <= radius * radius;
  }

  // --- Glyph coverage function ---
  const safe = size - 2 * margin;
  const inText = buildTextTest(size, safe);

  // --- Composite ---
  const rgbaAt = (o) => [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3] / 255];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let tileHits = 0;
      let textHits = 0;
      for (let sy = 0; sy < SUBSAMPLES; sy++) {
        for (let sx = 0; sx < SUBSAMPLES; sx++) {
          const px = x + (sx + 0.5) * STEP;
          const py = y + (sy + 0.5) * STEP;
          if (insideTile(px, py)) tileHits++;
          if (inText(px, py)) textHits++;
        }
      }

      const o = (y * size + x) * 4;
      const tileA = tileHits / SAMPLES_PER_PX;
      const textA = textHits / SAMPLES_PER_PX;

      if (tileA === 0 && textA === 0) continue;

      // Standard "source over" of the white text on top of the blue tile.
      const baseA = tileA;
      const outA = textA + baseA * (1 - textA);
      for (let c = 0; c < 3; c++) {
        const base = BRAND[c];
        rgba[o + c] = Math.round(
          (WHITE[c] * textA + base * baseA * (1 - textA)) / outA
        );
      }
      rgba[o + 3] = Math.round(outA * 255);
    }
  }

  return rgba;
}

/** Returns a point-in-wordmark predicate for the given icon size. */
function buildTextTest(size, safe) {
  if (size < VECTOR_MIN) {
    // --- 3x5 bitmap face, snapped to whole device pixels ---
    const scale = Math.max(1, Math.floor(safe / BITMAP_UNITS));
    const gw = 3;
    const gh = 5;
    const wW = BITMAP_UNITS * scale;
    const wH = gh * scale;
    const wx = Math.floor((size - wW) / 2);
    const wy = Math.floor((size - wH) / 2);

    const rects = [];
    for (let li = 0; li < WORD.length; li++) {
      const rows = FACE_SMALL[WORD[li]];
      for (let ry = 0; ry < gh; ry++) {
        for (let rx = 0; rx < gw; rx++) {
          if (rows[ry][rx] !== '#') continue;
          rects.push([
            wx + (li * (gw + GAP) + rx) * scale,
            wy + ry * scale,
            scale,
            scale,
          ]);
        }
      }
    }
    return (px, py) => {
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (px >= r[0] && px < r[0] + r[2] && py >= r[1] && py < r[1] + r[3]) {
          return true;
        }
      }
      return false;
    };
  }

  // --- Smooth vector letterforms ---
  const H = Math.min(
    safe * TEXT_HEIGHT_FRACTION,
    (safe * TEXT_WIDTH_FRACTION) / WORD_UNITS
  );
  const bw = BW * H;
  const stroke = STROKE * H;
  const gap = LETTER_GAP * H;
  const wW = WORD_UNITS * H;
  const wx = (size - wW) / 2;
  const wy = (size - H) / 2;

  // Letter origins (left edge of each letter box).
  const ox = [0, bw + gap, 2 * (bw + gap)].map((d) => wx + d);

  // O: an elliptical ring.
  const oCx = ox[0] + bw / 2;
  const oCy = wy + H / 2;
  const oRx = bw / 2;
  const oRy = H / 2;
  const inRx = Math.max(0.5, oRx - stroke);
  const inRy = Math.max(0.5, oRy - stroke);

  // C: the same ring with a wedge removed from the right-hand side.
  const cCx = ox[2] + bw / 2;
  const cCut = 0.62; // half-angle of the opening, in radians

  // F: stem + top bar + middle bar.
  const fX = ox[1];
  const fTopEnd = fX + bw;
  const fMidEnd = fX + bw * 0.78;
  const fMidY = wy + H * 0.44;

  const inRing = (px, py, cx, cy, rx, ry, irx, iry) => {
    const dxo = (px - cx) / rx;
    const dyo = (py - cy) / ry;
    const outer = dxo * dxo + dyo * dyo;
    if (outer > 1) return false;
    const dxi = (px - cx) / irx;
    const dyi = (py - cy) / iry;
    return dxi * dxi + dyi * dyi >= 1;
  };

  return (px, py) => {
    // O
    if (inRing(px, py, oCx, oCy, oRx, oRy, inRx, inRy)) return true;

    // C (ring minus a right-facing wedge)
    if (inRing(px, py, cCx, oCy, oRx, oRy, inRx, inRy)) {
      const ang = Math.atan2((py - oCy) / oRy, (px - cCx) / oRx);
      if (Math.abs(ang) > cCut) return true;
    }

    // F
    if (px >= fX && px < fTopEnd) {
      if (py >= wy && py < wy + stroke) return true; // top bar
      if (py >= fMidY && py < fMidY + stroke && px < fMidEnd) return true; // middle
      if (px < fX + stroke && py >= wy && py < wy + H) return true; // stem
    }

    return false;
  };
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder (8-bit RGBA).
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Emit every size into both extension folders.
// ---------------------------------------------------------------------------
for (const dir of OUT_DIRS) {
  mkdirSync(join(ROOT, dir), { recursive: true });
  for (const size of SIZES) {
    const png = encodePNG(size, size, render(size));
    const file = join(ROOT, dir, `icon${size}.png`);
    writeFileSync(file, png);
    const style = size < VECTOR_MIN ? 'bitmap 3x5' : 'vector';
    console.log(`wrote ${dir}/icon${size}.png (${png.length} bytes, ${style})`);
  }
}
