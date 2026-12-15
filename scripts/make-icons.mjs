// Draws the Helmsman icon (a ship's wheel) into public/icons/{16,32,48,128}.png.
// Pure Node: a tiny PNG encoder over zlib, with 4x4 supersampling for anti-aliasing.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/icons");
fs.mkdirSync(outDir, { recursive: true });

const BG = [217, 119, 87]; // warm orange tile
const FG = [255, 255, 255];

// Coverage of the wheel at a point in unit space (-1..1). Returns true if inked.
function inked(x, y) {
  const r = Math.hypot(x, y);
  const a = Math.atan2(y, x);
  if (r >= 0.5 && r <= 0.64) return true; // rim
  if (r <= 0.17) return true; // hub
  for (let k = 0; k < 8; k++) {
    const t = (k * Math.PI) / 4;
    // distance from the spoke line through the centre at angle t
    const d = Math.abs(Math.sin(a - t)) * r;
    const along = Math.cos(a - t) * r;
    if (along > 0 && along <= 0.86 && d <= 0.055) return true; // spoke + handle shaft
    if (along > 0.7 && along <= 0.9 && d <= 0.09) return true; // handle knob
  }
  return false;
}

function tile(x, y) {
  // rounded square, corner radius 0.38 in unit space (-1..1)
  const rr = 0.38, e = 1 - rr;
  const dx = Math.max(Math.abs(x) - e, 0), dy = Math.max(Math.abs(y) - e, 0);
  return Math.hypot(dx, dy) <= rr;
}

function render(size) {
  const ss = 4;
  const px = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let tileHits = 0, inkHits = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = ((i + (sx + 0.5) / ss) / size) * 2 - 1;
          const y = ((j + (sy + 0.5) / ss) / size) * 2 - 1;
          if (tile(x, y)) {
            tileHits++;
            if (inked(x, y)) inkHits++;
          }
        }
      }
      const n = ss * ss;
      const alpha = tileHits / n;
      const ink = tileHits ? inkHits / tileHits : 0;
      const o = (j * size + i) * 4;
      for (let c = 0; c < 3; c++) px[o + c] = Math.round(BG[c] * (1 - ink) + FG[c] * ink);
      px[o + 3] = Math.round(alpha * 255);
    }
  }
  return png(size, size, px);
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const s of [16, 32, 48, 128]) fs.writeFileSync(path.join(outDir, `${s}.png`), render(s));
console.log("icons written to", path.relative(process.cwd(), outDir));
