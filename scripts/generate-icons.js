/** @fileoverview 无外部图像依赖地生成应用 PNG、Windows ICO 与 macOS ICNS 品牌图标。 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 预计算的 CRC-32 查找表，用于写入 PNG 数据块校验值。 */
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * 计算缓冲区的 CRC-32 校验值。
 *
 * @param buf 输入字节缓冲区。
 * @returns 无符号 32 位 CRC 校验值。
 */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 构造符合 PNG 规范的单个数据块（长度 + 类型 + 数据 + CRC）。
 *
 * @param type 四字符 ASCII 块类型。
 * @param data 块载荷字节。
 * @returns 完整编码后的 PNG 块缓冲区。
 */
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * 将原始 RGBA 像素缓冲区编码为 PNG 文件字节。
 *
 * @param width 图像宽度（像素）。
 * @param height 图像高度（像素）。
 * @param rgba 按行排列的 RGBA 像素数据。
 * @returns 完整 PNG 文件缓冲区。
 */
function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // 行滤波类型：None（无滤波）。
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位深度：每通道 8 位。
  ihdr[9] = 6; // 颜色类型：RGBA。
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

// 用于绘制清晰 "SB" 徽标字母的 5x7 点阵字体。
const GLYPH_S = [
  0b01111,
  0b10000,
  0b10000,
  0b01110,
  0b00001,
  0b00001,
  0b11110
];
const GLYPH_B = [
  0b11110,
  0b10001,
  0b10001,
  0b11110,
  0b10001,
  0b10001,
  0b11110
];

/**
 * 采样 5x7 点阵字形在指定坐标处的像素点亮状态。
 *
 * @param glyph 字形行位图数组。
 * @param gx 横坐标（0–4）。
 * @param gy 纵坐标（0–6）。
 * @returns 该坐标像素属于前景字形时返回 true。
 */
function sampleGlyph(glyph, gx, gy) {
  if (gx < 0 || gx >= 5 || gy < 0 || gy >= 7) return false;
  const row = glyph[Math.floor(gy)];
  return ((row >> (4 - Math.floor(gx))) & 1) === 1;
}

/**
 * 渲染指定尺寸的品牌圆角渐变图标 RGBA 像素数据。
 *
 * @param size 正方形图标边长（像素）。
 * @returns 长度为 size * size * 4 的 RGBA 缓冲区。
 */
function renderBrandIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const pad = size * 0.06;
  const radius = size * 0.22;
  const minBound = pad;
  const maxBound = size - pad;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;

      // 使用圆角矩形有向距离场（SDF）实现抗锯齿边缘。
      const qx = Math.max(minBound + radius - cx, 0, cx - (maxBound - radius));
      const qy = Math.max(minBound + radius - cy, 0, cy - (maxBound - radius));
      const dist = Math.hypot(qx, qy) - radius;
      if (cx < minBound || cx > maxBound || cy < minBound || cy > maxBound) {
        if (dist > 0.8) continue;
      }
      const edgeAlpha = Math.max(0, Math.min(1, 0.5 - dist));
      if (edgeAlpha <= 0) continue;

      // 与侧边栏品牌徽章一致的对角渐变色：#0894ff -> #c959dd -> #ff9004。
      const t = Math.max(0, Math.min(1, ((cx - minBound) + (cy - minBound)) / (2 * (maxBound - minBound))));
      let r, g, b;
      if (t < 0.5) {
        const k = t * 2;
        r = 8 + (201 - 8) * k;
        g = 148 + (89 - 148) * k;
        b = 255 + (221 - 255) * k;
      } else {
        const k = (t - 0.5) * 2;
        r = 201 + (255 - 201) * k;
        g = 89 + (144 - 89) * k;
        b = 221 + (4 - 221) * k;
      }

      // 顶部柔和内高光。
      const highlight = Math.max(0, 1 - (cy - minBound) / ((maxBound - minBound) * 0.35)) * 0.16;
      r = r + (255 - r) * highlight;
      g = g + (255 - g) * highlight;
      b = b + (255 - b) * highlight;

      // 绘制居中的 "SB" 字母字形。
      const nx = (cx - size * 0.5) / (size * 0.56) + 0.5; // 文本框水平归一化坐标 0..1（共 11 列：5 + 1 间距 + 5）。
      const ny = (cy - size * 0.5) / (size * 0.38) + 0.5; // 文本框垂直归一化坐标 0..1（共 7 行）。
      let inText = false;
      if (nx >= 0 && nx < 1 && ny >= 0 && ny < 1) {
        const col = nx * 11;
        const row = ny * 7;
        if (col < 5) inText = sampleGlyph(GLYPH_S, col, row);
        else if (col >= 6) inText = sampleGlyph(GLYPH_B, col - 6, row);
      }

      if (inText) {
        r = 255;
        g = 255;
        b = 255;
      }

      const idx = (y * size + x) * 4;
      buf[idx] = Math.round(r);
      buf[idx + 1] = Math.round(g);
      buf[idx + 2] = Math.round(b);
      buf[idx + 3] = Math.round(edgeAlpha * 255);
    }
  }
  return buf;
}

/**
 * 将多尺寸 PNG 图像条目封装为 Windows ICO 文件缓冲区。
 *
 * @param pngEntries 包含尺寸与对应 PNG 数据的条目列表。
 * @returns 完整 ICO 文件缓冲区。
 */
function buildIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // 资源类型：1 表示 ICO 图标。
  header.writeUInt16LE(count, 4);

  let dataOffset = header.length;
  const payloads = [header];

  pngEntries.forEach(({ size, png }, idx) => {
    const entryOffset = 6 + idx * 16;
    header[entryOffset] = size >= 256 ? 0 : size;
    header[entryOffset + 1] = size >= 256 ? 0 : size;
    header[entryOffset + 2] = 0;
    header[entryOffset + 3] = 0;
    header.writeUInt16LE(1, entryOffset + 4); // 颜色平面数。
    header.writeUInt16LE(32, entryOffset + 6); // 每像素位数（32 位 RGBA）。
    header.writeUInt32LE(png.length, entryOffset + 8);
    header.writeUInt32LE(dataOffset, entryOffset + 12);
    dataOffset += png.length;
    payloads.push(png);
  });

  return Buffer.concat(payloads);
}

/**
 * 确保 resources 目录下存在 icon.png 与 icon.ico，不存在或指定强制模式时重新生成。
 *
 * @param options 图标生成选项，`force` 为 true 时忽略已有文件重新绘制。
 * @returns 生成的 PNG 与 ICO 文件路径。
 */
export function ensureIcons({ force = false } = {}) {
  const resourcesDir = path.join(root, 'resources');
  fs.mkdirSync(resourcesDir, { recursive: true });
  const pngPath = path.join(resourcesDir, 'icon.png');
  const icoPath = path.join(resourcesDir, 'icon.ico');

  if (!force && fs.existsSync(pngPath) && fs.existsSync(icoPath) && fs.statSync(icoPath).size > 100) {
    return { pngPath, icoPath };
  }

  const sizes = [16, 32, 48, 64, 128, 256];
  const rendered = sizes.map(size => ({
    size,
    png: encodeRgbaPng(size, size, renderBrandIconRgba(size))
  }));

  const png512 = encodeRgbaPng(512, 512, renderBrandIconRgba(512));
  fs.writeFileSync(pngPath, png512);
  fs.writeFileSync(icoPath, buildIco(rendered));
  return { pngPath, icoPath };
}

/**
 * 在 macOS 上使用 sips 与 iconutil 生成多分辨率 .icns 图标文件。
 *
 * @param outputIcnsPath 目标 .icns 输出路径。
 * @returns 成功生成时返回 true；非 macOS 平台或转换失败时返回 false。
 */
export function generateMacIcns(outputIcnsPath) {
  if (process.platform !== 'darwin') return false;
  const { pngPath } = ensureIcons();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shabimianshi-iconset-'));
  const iconsetDir = path.join(tempRoot, 'AppIcon.iconset');
  fs.mkdirSync(iconsetDir, { recursive: true });
  try {
    const specs = [
      [16, 'icon_16x16.png'],
      [32, 'icon_16x16@2x.png'],
      [32, 'icon_32x32.png'],
      [64, 'icon_32x32@2x.png'],
      [128, 'icon_128x128.png'],
      [256, 'icon_128x128@2x.png'],
      [256, 'icon_256x256.png'],
      [512, 'icon_256x256@2x.png'],
      [512, 'icon_512x512.png']
    ];
    for (const [sz, name] of specs) {
      execFileSync('sips', ['-z', String(sz), String(sz), pngPath, '--out', path.join(iconsetDir, name)], { stdio: 'ignore' });
    }
    fs.copyFileSync(pngPath, path.join(iconsetDir, 'icon_512x512@2x.png'));
    fs.mkdirSync(path.dirname(outputIcnsPath), { recursive: true });
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', outputIcnsPath], { stdio: 'ignore' });
    return fs.existsSync(outputIcnsPath);
  } catch {
    return false;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const force = process.argv.includes('--force');
  const { pngPath, icoPath } = ensureIcons({ force });
  console.log('Application icons ready:', pngPath, icoPath);
}
