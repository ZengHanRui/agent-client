/**
 * 生成应用图标（纯 Node，无第三方图像库）。
 *
 * 视觉与桌面端一致：近黑圆角方块 + 白色四角星（星芒），单色、无渐变。
 * 输出 build/icon.png（256）与 build/icon.ico（内嵌同一张 PNG，Vista+ 格式）。
 *
 *   node build/make-icon.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIZE = 256;
const SS = 3; // 超采样倍数，用来做抗锯齿
const W = SIZE * SS;

const BG = [10, 10, 10];
const STAR = [245, 245, 245];

const radius = 56 * SS;
const half = W / 2;
const starA = 82 * SS;
const starB = 82 * SS;

/** 点在圆角矩形内？ */
function inRoundedRect(x, y) {
  const r = radius;
  const left = r;
  const right = W - r;
  const top = r;
  const bottom = W - r;
  if (x >= left && x <= right && y >= 0 && y <= W) return true;
  if (y >= top && y <= bottom && x >= 0 && x <= W) return true;
  const cx = x < left ? left : right;
  const cy = y < top ? top : bottom;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** 四角星：|x/a|^0.5 + |y/b|^0.5 <= 1，形成内凹边缘。 */
function inStar(x, y) {
  const dx = Math.abs(x - half) / starA;
  const dy = Math.abs(y - half) / starB;
  return Math.sqrt(dx) + Math.sqrt(dy) <= 1;
}

// 逐像素累加（超采样后取平均）
const acc = new Float64Array(W * W);
for (let y = 0; y < W; y += 1) {
  for (let x = 0; x < W; x += 1) {
    const px = x + 0.5;
    const py = y + 0.5;
    if (!inRoundedRect(px, py)) continue;
    acc[y * W + x] = inStar(px, py) ? 1 : 0;
  }
}

// 降采样到 256，alpha 由覆盖决定，颜色按覆盖率在底色与星色间插值
const rgba = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    let cover = 0;
    let star = 0;
    for (let sy = 0; sy < SS; sy += 1) {
      for (let sx = 0; sx < SS; sx += 1) {
        const i = (y * SS + sy) * W + (x * SS + sx);
        const sx0 = x * SS + sx;
        const sy0 = y * SS + sy;
        const inside = inRoundedRect(sx0 + 0.5, sy0 + 0.5) ? 1 : 0;
        cover += inside;
        star += acc[i];
      }
    }
    const total = SS * SS;
    const alpha = cover / total;
    const starRatio = cover === 0 ? 0 : star / cover;
    const r = Math.round(BG[0] + (STAR[0] - BG[0]) * starRatio);
    const g = Math.round(BG[1] + (STAR[1] - BG[1]) * starRatio);
    const b = Math.round(BG[2] + (STAR[2] - BG[2]) * starRatio);
    const o = (y * SIZE + x) * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = Math.round(alpha * 255);
  }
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

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0;
  rgba.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

// ── ICO：头 + 1 个目录项 + 内嵌 PNG（256×256 用 0 表示）────────────────
const dir = Buffer.alloc(16);
dir[0] = 0; // width 256
dir[1] = 0; // height 256
dir[2] = 0; // palette
dir[3] = 0; // reserved
dir.writeUInt16LE(1, 4); // color planes
dir.writeUInt16LE(32, 6); // bpp
dir.writeUInt32LE(png.length, 8);
dir.writeUInt32LE(22, 12);

const icoHeader = Buffer.alloc(6);
icoHeader.writeUInt16LE(0, 0);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(1, 4);

mkdirSync(HERE, { recursive: true });
writeFileSync(join(HERE, 'icon.png'), png);
writeFileSync(join(HERE, 'icon.ico'), Buffer.concat([icoHeader, dir, png]));
console.log(`icon.png ${png.length}B · icon.ico ${icoHeader.length + dir.length + png.length}B`);
