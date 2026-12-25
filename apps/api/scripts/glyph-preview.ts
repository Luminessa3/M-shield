import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { AssetPack } from '../src/shield/puzzles';
import { encodeMaskPng, warpGlyph, type AlphaImage } from '../src/shield/glyphwarp';

/**
 * 临时脚本：把一批字形变形前后的样子拼成一张图，人眼看一下「还能不能认出来」。
 * 跑法：pnpm --filter @mshield/api exec tsx scripts/glyph-preview.ts [输出路径]
 * 不做任何判定，只是给人看。
 */
const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ?? join(here, '..', '.preview', 'glyphs.png');

/** 把一张透明度图染成某种颜色（模拟客户端染色），返回 RGBA 原始像素。 */
function tint(img: AlphaImage, rgb: [number, number, number]): Buffer {
  const buf = Buffer.alloc(img.width * img.height * 4);
  for (let i = 0; i < img.data.length; i += 1) {
    const a = img.data[i]!;
    buf[i * 4] = rgb[0];
    buf[i * 4 + 1] = rgb[1];
    buf[i * 4 + 2] = rgb[2];
    buf[i * 4 + 3] = a;
  }
  return buf;
}

async function main(): Promise<void> {
  const pack = await AssetPack.load(resolve(here, '..', 'assets'));
  const chars = pack.randomChars(24);
  // 第三个参数是「题面上一个字的显示尺寸」，默认 150（放大看细节）；传 54 就是实际观看大小。
  const cell = Number(process.argv[3] ?? 150);
  const tiles: Buffer[] = [];
  for (const profile of ['legacy', 'hard'] as const) {
    for (const ch of chars) {
      const glyph = pack.randomGlyph(ch);
      const pixels = glyph ? pack.glyphPixels(glyph) : null;
      if (!pixels) continue;
      const warped = warpGlyph(pixels, Math.random, profile);
      const rgba = await sharp(tint(warped, [255, 210, 63]), { raw: { width: warped.width, height: warped.height, channels: 4 } })
        .resize(cell - 8, cell - 8, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer();
      const canvas = sharp({ create: { width: cell, height: cell, channels: 4, background: { r: 24, g: 32, b: 48, alpha: 1 } } }).composite([{ input: rgba, gravity: 'center' }]);
      tiles.push(await canvas.png().toBuffer());
    }
  }
  const cols = 12;
  const rows = Math.ceil(tiles.length / cols);
  const montage = sharp({ create: { width: cols * cell, height: rows * cell, channels: 4, background: { r: 16, g: 20, b: 30, alpha: 1 } } }).composite(tiles.map((buf, i) => ({ input: buf, left: (i % cols) * cell, top: Math.floor(i / cols) * cell })));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, await montage.png().toBuffer());
  console.log(`写得 ${out}（上排 legacy，下排 hard；${tiles.length} 个字形）`);
}

void main();
