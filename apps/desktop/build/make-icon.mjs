/**
 * 生成应用图标（纯 Node，无第三方图像库）。
 *
 * 视觉：近白圆角方块 + 近黑圆角笔画字母 A（单色、无渐变、无阴影），
 * 白底在深色任务栏/壁纸上也清晰，黑白与桌面端主题一致。
 * 输出 build/icon.png（256）与 build/icon.ico（16/32/48/64/128/256 多尺寸 PNG 条目，
 * 小尺寸单独栅格化，避免 256 缩放后笔画糊掉）。
 *
 *   node build/make-icon.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

const BG = [245, 245, 245];
const MARK = [10, 10, 10];

// 归一化几何（0..1）：圆角方块铺满画布，字母 A 由三段圆角笔画（胶囊）组成
const CORNER = 0.22;
const STROKE = 0.082; // 笔画半径（线宽 = 2 * STROKE）
const APEX = [0.5, 0.2];
const LEFT_FOOT = [0.235, 0.79];
const RIGHT_FOOT = [0.765, 0.79];
const BAR_Y = 0.615;
const BAR_FROM = [0.33, BAR_Y];
const BAR_TO = [0.67, BAR_Y];

function insideRoundedSquare(x, y, radius) {
  const r = radius;
  const left = r;
  const right = 1 - r;
  const top = r;
  const bottom = 1 - r;
  if (x >= left && x <= right) return y >= 0 && y <= 1;
  if (y >= top && y <= bottom) return x >= 0 && x <= 1;
  const cx = x < left ? left : right;
  const cy = y < top ? top : bottom;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  let t = lengthSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function insideMark(x, y) {
  const r = STROKE;
  if (distToSegment(x, y, APEX[0], APEX[1], LEFT_FOOT[0], LEFT_FOOT[1]) <= r) return true;
  if (distToSegment(x, y, APEX[0], APEX[1], RIGHT_FOOT[0], RIGHT_FOOT[1]) <= r) return true;
  if (distToSegment(x, y, BAR_FROM[0], BAR_FROM[1], BAR_TO[0], BAR_TO[1]) <= r) return true;
  return false;
}

/** 按目标尺寸直接栅格化（每个尺寸独立超采样，16px 也保持锐利）。 */
function render(size) {
  const ss = size <= 32 ? 10 : size <= 64 ? 6 : 4;
  const rgba = Buffer.alloc(size * size * 4);
  const total = ss * ss;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let cover = 0;
      let mark = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        for (let sx = 0; sx < ss; sx += 1) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;
          if (!insideRoundedSquare(u, v, CORNER)) continue;
          cover += 1;
          if (insideMark(u, v)) mark += 1;
        }
      }
      const alpha = cover / total;
      const markRatio = cover === 0 ? 0 : mark / cover;
      const o = (y * size + x) * 4;
      rgba[o] = Math.round(BG[0] + (MARK[0] - BG[0]) * markRatio);
      rgba[o + 1] = Math.round(BG[1] + (MARK[1] - BG[1]) * markRatio);
      rgba[o + 2] = Math.round(BG[2] + (MARK[2] - BG[2]) * markRatio);
      rgba[o + 3] = Math.round(alpha * 255);
    }
  }
  return rgba;
}

// ── 最小 PNG 编码（8-bit RGBA，filter 0）────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── ICO：头 + 多尺寸目录项 + 各尺寸内嵌 PNG（256 宽高写 0）──────────────
const images = ICO_SIZES.map((size) => ({ size, png: encodePng(size, render(size)) }));

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);

const entries = [];
let offset = 6 + 16 * images.length;
for (const { size, png } of images) {
  const dir = Buffer.alloc(16);
  dir[0] = size >= 256 ? 0 : size;
  dir[1] = size >= 256 ? 0 : size;
  dir[2] = 0;
  dir[3] = 0;
  dir.writeUInt16LE(1, 4); // color planes
  dir.writeUInt16LE(32, 6); // bpp
  dir.writeUInt32LE(png.length, 8);
  dir.writeUInt32LE(offset, 12);
  entries.push(dir);
  offset += png.length;
}

const ico = Buffer.concat([header, ...entries, ...images.map((item) => item.png)]);
const png256 = images[images.length - 1].png;

mkdirSync(HERE, { recursive: true });
writeFileSync(join(HERE, 'icon.png'), png256);
writeFileSync(join(HERE, 'icon.ico'), ico);
console.log(
  `icon.png ${png256.length}B · icon.ico ${ico.length}B（${ICO_SIZES.join('/')} ${images.length} 个尺寸）`,
);
