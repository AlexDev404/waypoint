// Draws the Waypoint icon (a map pin) into public/icons/{16,32,48,128}.png.
// Pure Node: a tiny PNG encoder over zlib, with 4x4 supersampling for anti-aliasing.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/icons");
fs.mkdirSync(outDir, { recursive: true });

// Waypoint's colors, from trail maps: a terrain gradient from sunlit moss (top left)
// to shaded pine (bottom right), with a map-paper cream pin.
const MOSS = [78, 122, 69]; // #4E7A45
const PINE = [23, 61, 46]; // #173D2E
const bgAt = (x, y) => {
  const t = Math.min(1, Math.max(0, (x + y + 2) / 4));
  return MOSS.map((c, i) => c + (PINE[i] - c) * t);
};
const FG = [241, 230, 207]; // #F1E6CF

// Coverage of the map pin at a point in unit space (-1..1, y down). Returns true if inked.
// A circle head joined by tangent lines to a point below, with a round hole in the head.
const HEAD = { x: 0, y: -0.2, r: 0.46 };
const TIP = { x: 0, y: 0.74 };
const HOLE = 0.17;
function inked(x, y) {
  const dx = x - HEAD.x, dy = y - HEAD.y;
  const d = Math.hypot(dx, dy);
  if (d <= HOLE) return false;
  if (d <= HEAD.r) return true;
  // Cone from the tip, tangent to the head circle.
  const L = TIP.y - HEAD.y;
  const tan = HEAD.r / Math.sqrt(L * L - HEAD.r * HEAD.r);
  const tangentY = HEAD.y + (HEAD.r * HEAD.r) / L; // where the tangent lines touch the circle
  return y >= tangentY && y <= TIP.y && Math.abs(x - TIP.x) <= (TIP.y - y) * tan;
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
      const BG = bgAt(((i + 0.5) / size) * 2 - 1, ((j + 0.5) / size) * 2 - 1);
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
