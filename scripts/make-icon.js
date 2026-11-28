#!/usr/bin/env node
// Generates ClientCast.icns from a programmatically drawn 1024px PNG (no dependencies).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const out = process.argv[2];
if (!out) { console.error('usage: make-icon.js <output.icns>'); process.exit(2); }

const SIZE = 1024;
const px = Buffer.alloc(SIZE * SIZE * 4);
const set = (x, y, r, g, b, a = 255) => { const i = (y * SIZE + x) * 4; px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a; };
const inRounded = (x, y, x0, y0, w, h, rad) => {
  if (x < x0 || y < y0 || x >= x0 + w || y >= y0 + h) return false;
  const cx = Math.max(x0 + rad, Math.min(x, x0 + w - rad)); const cy = Math.max(y0 + rad, Math.min(y, y0 + h - rad));
  return (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad;
};
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    if (!inRounded(x, y, 64, 64, 896, 896, 200)) { set(x, y, 0, 0, 0, 0); continue; }
    const t = y / SIZE; set(x, y, Math.round(31 + 10 * t), Math.round(42 + 14 * t), Math.round(68 + 30 * t));
    if (inRounded(x, y, 224, 320, 576, 384, 48)) set(x, y, 232, 238, 252);
    if ((x - 400) ** 2 + (y - 512) ** 2 <= 96 ** 2) set(x, y, 229, 72, 77);
    if (inRounded(x, y, 544, 432, 160, 160, 16)) set(x, y, 59, 111, 224);
    if (inRounded(x, y, 384, 736, 256, 40, 20)) set(x, y, 232, 238, 252);
  }
}
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n += 1) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y += 1) { raw[y * (SIZE * 4 + 1)] = 0; px.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4); }
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-icon-'));
const iconset = path.join(work, 'ClientCast.iconset');
fs.mkdirSync(iconset);
const master = path.join(work, 'master.png');
fs.writeFileSync(master, png);
for (const [name, size] of [['icon_16x16', 16], ['icon_16x16@2x', 32], ['icon_32x32', 32], ['icon_32x32@2x', 64], ['icon_128x128', 128], ['icon_128x128@2x', 256], ['icon_256x256', 256], ['icon_256x256@2x', 512], ['icon_512x512', 512], ['icon_512x512@2x', 1024]]) {
  execFileSync('sips', ['-z', String(size), String(size), master, '--out', path.join(iconset, `${name}.png`)], { stdio: 'ignore' });
}
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', out]);
fs.rmSync(work, { recursive: true, force: true });
console.log(`wrote ${out}`);
