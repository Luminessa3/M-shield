/**
 * 生成题目素材（离线跑，不在用户请求的路径上做）：
 *   pnpm --filter @mshield/api exec tsx scripts/build-assets.ts
 *
 *   滑块拼图：从小小API 的随机壁纸接口取图，裁成 520×260，在随机位置抠一块带缺口的拼块，
 *             背景上留下一个暗色的洞。一组 = 一张背景 + 一块拼块，洞和拼块形状严丝合缝。
 *   点字：     用浏览器把常用汉字画成带一点旋转和噪点的小图，一个字几张。
 *
 * 输出到 apps/api/assets/：puzzles/、glyphs/ 各有一个 index.json，文件名带内容哈希。
 * 服务端出题时只读索引，不做任何图像处理。
 *
 * 依赖：sharp（裁图、合成）、playwright-core + 本机的 Edge（渲染字形）。
 * 壁纸接口是第三方服务，取不到图时这个脚本报错退出；已经生成过的素材不受影响。
 * 环境变量 ASSET_BACKGROUNDS 控制取多少张壁纸（默认 36）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { downloadImage, fetchWallpaper } from '../src/modules/assets/wallpaper';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', 'assets');
const BACKGROUNDS = Number(process.env.ASSET_BACKGROUNDS ?? 48);
const VARIANTS_PER_BG = 2;
const BG_W = 520;
const BG_H = 260;
const PIECE = 62;
/** 形状的凸起会超出 62×62，所以拼块图上下各多留 10 像素。 */
const PIECE_PAD = 10;
/**
 * 每个字几张字形图。默认 1：平台限制部署包最多 1000 个文件，素材要省着用；
 * 变体只是观感上的多样，对防识别没有实质贡献（起作用的是干扰线和旋转）。
 */
const GLYPH_VARIANTS = Number(process.env.ASSET_GLYPH_VARIANTS ?? 1);
const GLYPH_SIZE = 112;

/** 点字用的字表：千字文里挑的字，都是常见字，字形各不相同。 */
const CHARS = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光果珍李柰菜重芥姜海咸河淡鳞潜羽翔龙师火帝鸟官人皇始制文字乃服衣裳推位让国有虞陶唐吊民伐罪周发殷汤坐朝问道垂拱平章爱育黎首臣伏戎羌遐迩一体率宾归王鸣凤在竹白驹食场化被草木赖及万方'.split('');

const BROWSERS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sha = (bytes: Buffer | string, len = 12): string => createHash('sha256').update(bytes).digest('hex').slice(0, len);

function hashName(prefix: string, bytes: Buffer, ext: string): string {
  return `${prefix}-${sha(bytes)}.${ext}`;
}

/** 可重复的随机数：同一个小黑子得到同一串数。 */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 拼块的形状：圆角方块，四条边上随机凸出或凹进几个半圆。
 * 返回 SVG 的 path。同一个 path 既用来裁拼块，也画背景上的洞，所以两者一定对得上。
 */
function piecePath(size: number, rng: () => number): string {
  const r = 10;
  const bumps: string[] = [];
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    if (rng() < 0.6) {
      const t = 0.3 + rng() * 0.4;
      const br = 9 + rng() * 5;
      const sweep = rng() < 0.5 ? 0 : 1;
      const a = (br * 2).toFixed(1);
      if (edge === 'top') bumps.push(`M${(size * t - br).toFixed(1)},0 a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} ${a},0`);
      if (edge === 'right') bumps.push(`M${size},${(size * t - br).toFixed(1)} a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} 0,${a}`);
      if (edge === 'bottom') bumps.push(`M${(size * t + br).toFixed(1)},${size} a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} -${a},0`);
      if (edge === 'left') bumps.push(`M0,${(size * t + br).toFixed(1)} a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} 0,-${a}`);
    }
  }
  const base = `M${r},0 H${size - r} a${r},${r} 0 0 1 ${r},${r} V${size - r} a${r},${r} 0 0 1 -${r},${r} H${r} a${r},${r} 0 0 1 -${r},-${r} V${r} a${r},${r} 0 0 1 ${r},-${r} Z`;
  return `${base} ${bumps.join(' ')}`;
}

function svg(width: number, height: number, inner: string): Buffer {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${inner}</svg>`);
}

async function buildPuzzles(): Promise<void> {
  const dir = join(OUT, 'puzzles');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  type Piece = { id: string; x: number; y: number; w: number; h: number; buf: Buffer };
  const pieces: Piece[] = [];
  const backgrounds: Array<{ id: string; file: string; w: number; h: number; pieces: Array<{ id: string }> }> = [];
  const seen = new Set<string>();
  let ok = 0;
  let attempts = 0;
  const failures: string[] = [];
  const pieceH = PIECE + PIECE_PAD * 2;
  while (ok < BACKGROUNDS && attempts < BACKGROUNDS * 4) {
    attempts += 1;
    try {
      const url = (await fetchWallpaper()).url;
      if (seen.has(url)) continue;
      seen.add(url);
      const img = await downloadImage(url);
      const base = sharp(img.bytes).rotate().resize(BG_W, BG_H, { fit: 'cover', position: 'centre' });
      const plain = await base.clone().jpeg({ quality: 82 }).toBuffer();
      const stats = await sharp(plain).stats();
      // 太单调的图（纯色、渐变）做拼图没有意义，跳过。
      if (stats.channels.slice(0, 3).every((c) => c.stdev < 18)) continue;
      const bgHash = sha(plain);
      const rng = seeded(parseInt(bgHash.slice(0, 8), 16));
      for (let v = 0; v < VARIANTS_PER_BG; v += 1) {
        const x = Math.round(70 + rng() * (BG_W - PIECE - 140));
        const y = Math.round(24 + rng() * (BG_H - PIECE - 48));
        const path = piecePath(PIECE, rng);
        const mask = await sharp(svg(PIECE, pieceH, `<path d="${path}" transform="translate(0,${PIECE_PAD})" fill="#fff"/>`), { density: 144 }).resize(PIECE, pieceH).png().toBuffer();
        const region = await base.clone().extract({ left: x, top: y - PIECE_PAD, width: PIECE, height: pieceH }).ensureAlpha().png().toBuffer();
        const pieceBuf = await sharp(region).composite([{ input: mask, blend: 'dest-in' }]).png({ compressionLevel: 9 }).toBuffer();
        const id = `${bgHash}-p${v}`;
        pieces.push({ id, x, y: y - PIECE_PAD, w: PIECE, h: pieceH, buf: pieceBuf });

        const hole = await sharp(svg(BG_W, BG_H, `<path d="${path}" transform="translate(${x},${y})" fill="rgba(0,0,0,0.62)" stroke="rgba(255,255,255,0.92)" stroke-width="2"/>`), { density: 144 }).resize(BG_W, BG_H).png().toBuffer();
        const bgBuf = await base.clone().composite([{ input: hole, blend: 'over' }]).jpeg({ quality: 82 }).toBuffer();
        const bgFile = hashName(`${bgHash}-v${v}`, bgBuf, 'jpg');
        writeFileSync(join(dir, bgFile), bgBuf);
        backgrounds.push({ id: `${bgHash}-v${v}`, file: bgFile, w: BG_W, h: BG_H, pieces: [{ id }] });
      }
      ok += 1;
      process.stdout.write(`  滑块背景 ${ok}/${BACKGROUNDS}\r`);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
      await sleep(500);
    }
  }
  if (backgrounds.length === 0) throw new Error('一张滑块素材都没生成，检查壁纸接口是否可用');

  // 所有拼块合成一张图集。平台限制部署包里最多 200 个图片文件，拼块和字形都靠图集来省文件数；
  // 浏览器端用 CSS 背景图按偏移裁出每一块（见 apps/sdk/src/common/puzzle.ts）。
  const cols = 10;
  const rows = Math.ceil(pieces.length / cols);
  const sheet = sharp({ create: { width: cols * PIECE, height: rows * pieceH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(
    pieces.map((p, i) => ({ input: p.buf, left: (i % cols) * PIECE, top: Math.floor(i / cols) * pieceH })),
  );
  const sheetBuf = await sheet.png({ compressionLevel: 9 }).toBuffer();
  const sheetFile = hashName('pieces', sheetBuf, 'png');
  writeFileSync(join(dir, sheetFile), sheetBuf);
  const byId = new Map(pieces.map((p, i) => [p.id, { ...p, sx: (i % cols) * PIECE, sy: Math.floor(i / cols) * pieceH }]));
  for (const bg of backgrounds) {
    const p = byId.get(bg.pieces[0]!.id)!;
    bg.pieces = [{ id: p.id, file: sheetFile, sx: p.sx, sy: p.sy, w: p.w, h: p.h, x: p.x, y: p.y }];
  }
  const imageCount = backgrounds.length + 1;
  const sheets = { [sheetFile]: { w: cols * PIECE, h: rows * pieceH } };
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: sha(`${backgrounds.map((b) => b.file).join(',')},${sheetFile}`, 10), sheets, backgrounds }, null, 0));
  console.log(`\n滑块素材：${backgrounds.length} 组，${pieces.length} 块拼块合成 1 张图集（${(sheetBuf.length / 1024).toFixed(0)} KB）；图片文件共 ${imageCount} 个`);
}

async function buildGlyphs(): Promise<void> {
  const dir = join(OUT, 'glyphs');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error('没有找到 Edge 或 Chrome，无法渲染字形');
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<html><body></body></html>');
    const rendered: Array<{ id: string; char: string; buf: Buffer }> = [];
    let index = 0;
    for (const char of CHARS) {
      for (let v = 0; v < GLYPH_VARIANTS; v += 1) {
        // 这段代码要在浏览器里跑。写成字符串而不是直接传函数：tsx 会给函数注入 __name 之类的辅助代码，浏览器里没有定义。
        const dataUrl = (await page.evaluate(
          `(([ch, seed, size]) => {
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            let s = seed >>> 0;
            const rnd = () => {
              s = (s + 0x6d2b79f5) >>> 0;
              let t = s;
              t = Math.imul(t ^ (t >>> 15), t | 1);
              t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
              return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
            ctx.translate(size / 2, size / 2);
            ctx.rotate((rnd() - 0.5) * 0.36);
            const fontSize = size * (0.66 + rnd() * 0.12);
            ctx.font = (rnd() < 0.3 ? '600 ' : '400 ') + fontSize + 'px "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = 'hsl(' + Math.round(200 + rnd() * 40) + ' 45% ' + Math.round(22 + rnd() * 18) + '%)';
            ctx.fillText(ch, 0, 2);
            for (let i = 0; i < 3; i += 1) {
              ctx.beginPath();
              ctx.strokeStyle = 'rgba(60,70,90,' + (0.1 + rnd() * 0.12) + ')';
              ctx.lineWidth = 1 + rnd() * 1.5;
              ctx.moveTo((rnd() - 0.5) * size, (rnd() - 0.5) * size);
              ctx.bezierCurveTo((rnd() - 0.5) * size, (rnd() - 0.5) * size, (rnd() - 0.5) * size, (rnd() - 0.5) * size, (rnd() - 0.5) * size, (rnd() - 0.5) * size);
              ctx.stroke();
            }
            return canvas.toDataURL('image/png');
          })(${JSON.stringify([char, index * 7919 + v * 104729 + 13, GLYPH_SIZE])})`,
        )) as string;
        const bytes = Buffer.from(dataUrl.split(',')[1]!, 'base64');
        rendered.push({ id: `g${index}`, char, buf: bytes });
        index += 1;
      }
    }
    // 每 36 个字形（6×6）合成一张图集。
    const PER_SHEET = 36;
    const GRID = 6;
    const glyphs: Array<{ id: string; file: string; char: string; sx: number; sy: number; w: number; h: number }> = [];
    const sheetFiles: string[] = [];
    const sheets: Record<string, { w: number; h: number }> = {};
    for (let s = 0; s * PER_SHEET < rendered.length; s += 1) {
      const part = rendered.slice(s * PER_SHEET, (s + 1) * PER_SHEET);
      const sheetBuf = await sharp({ create: { width: GRID * GLYPH_SIZE, height: GRID * GLYPH_SIZE, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite(part.map((g, i) => ({ input: g.buf, left: (i % GRID) * GLYPH_SIZE, top: Math.floor(i / GRID) * GLYPH_SIZE })))
        .png({ compressionLevel: 9 })
        .toBuffer();
      const file = hashName(`glyphs-${s}`, sheetBuf, 'png');
      writeFileSync(join(dir, file), sheetBuf);
      sheetFiles.push(file);
      sheets[file] = { w: GRID * GLYPH_SIZE, h: GRID * GLYPH_SIZE };
      part.forEach((g, i) => glyphs.push({ id: g.id, file, char: g.char, sx: (i % GRID) * GLYPH_SIZE, sy: Math.floor(i / GRID) * GLYPH_SIZE, w: GLYPH_SIZE, h: GLYPH_SIZE }));
    }
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: sha(sheetFiles.join(','), 10), sheets, glyphs }, null, 0));
    console.log(`点字素材：${CHARS.length} 个字 × ${GLYPH_VARIANTS} 张 = ${glyphs.length} 张字形，合成 ${sheetFiles.length} 张图集`);
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  await buildPuzzles();
  await buildGlyphs();
  const images = readdirSync(OUT, { recursive: true }).filter((f) => /\.(png|jpe?g|gif|webp|svg)$/i.test(f));
  console.log(`素材已写入 ${OUT}（图片文件 ${images.length} 个）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
