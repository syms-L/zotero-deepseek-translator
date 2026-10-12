/**
 * Generates the raster application icons shipped inside the XPI.
 *
 * Why a generator instead of committed binaries with no provenance:
 * the plugin must not depend on any external image tooling at build time, and
 * the artwork must be reproducible. This script writes real PNG files using
 * only Node's built-in zlib, so `npm run build` can regenerate them anywhere.
 *
 * The vector icons used by the item pane (16/20 px) are hand-written SVGs and
 * are NOT generated here; see addon/content/icons/.
 *
 * Usage: node scripts/generate-icons.mjs
 */

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "addon", "content", "icons");

const BRAND = [0x4d, 0x6b, 0xfe]; // DeepSeek blue
const GLYPH = [0xff, 0xff, 0xff];

// ---------------------------------------------------------------------------
// Minimal PNG encoder (8-bit RGBA, non-interlaced)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter type: None
    rgba.copy(raw, dst + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Geometry (normalised 0..1 coordinates, scaled by the icon size)
// ---------------------------------------------------------------------------

function sdRoundRect(px, py, cx, cy, halfW, halfH, radius) {
  const qx = Math.abs(px - cx) - (halfW - radius);
  const qy = Math.abs(py - cy) - (halfH - radius);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    radius
  );
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0
      ? 0
      : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// "A" (left) + "文" (right): the two glyphs together read as "translate".
const STROKES = [
  // A
  { a: [0.3, 0.25], b: [0.1, 0.76], w: 0.11 },
  { a: [0.3, 0.25], b: [0.5, 0.76], w: 0.11 },
  { a: [0.185, 0.6], b: [0.415, 0.6], w: 0.1 },
  // 文
  { a: [0.74, 0.18], b: [0.74, 0.29], w: 0.09 },
  { a: [0.55, 0.43], b: [0.93, 0.43], w: 0.105 },
  { a: [0.585, 0.53], b: [0.895, 0.8], w: 0.105 },
  { a: [0.895, 0.53], b: [0.585, 0.8], w: 0.105 },
];

function sampleAt(x, y) {
  // Returns [r, g, b, a]; only two colours are used, so this is a coverage test.
  const bg = sdRoundRect(x, y, 0.5, 0.5, 0.48, 0.48, 0.21);
  if (bg > 0) {
    return null; // transparent
  }
  for (const { a, b, w } of STROKES) {
    if (distToSegment(x, y, a[0], a[1], b[0], b[1]) <= w / 2) {
      return GLYPH;
    }
  }
  return BRAND;
}

function render(size, samples = 4) {
  const rgba = Buffer.alloc(size * size * 4);
  const step = 1 / (size * samples);
  const total = samples * samples;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let hits = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px * samples + sx + 0.5) * step;
          const y = (py * samples + sy + 0.5) * step;
          const c = sampleAt(x, y);
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            hits++;
          }
        }
      }
      const idx = (py * size + px) * 4;
      if (hits === 0) continue;
      rgba[idx] = Math.round(r / hits);
      rgba[idx + 1] = Math.round(g / hits);
      rgba[idx + 2] = Math.round(b / hits);
      // Alpha is pre-multiplied against white for the fringes, which keeps the
      // edges from looking grey on dark window backgrounds.
      rgba[idx + 3] = Math.round((hits / total) * 255);
    }
  }
  return rgba;
}

mkdirSync(OUT_DIR, { recursive: true });

for (const size of [48, 96]) {
  const file = join(OUT_DIR, `deepseek-translator-${size}.png`);
  writeFileSync(file, encodePng(size, size, render(size)));
  console.log(`wrote ${file} (${size}x${size})`);
}
