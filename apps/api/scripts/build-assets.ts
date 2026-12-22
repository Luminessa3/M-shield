/**
 * 生成题目素材（离线跑，不在用户请求的路径上做）：
 *   pnpm --filter @mshield/api exec tsx scripts/build-assets.ts
 *
 *   滑块拼图：从小小API 的随机壁纸接口取图，裁成 520×260，在随机位置抠一块带缺口的拼块，
 *             背景上留下一个暗色的洞。一组 = 一张背景 + 一块拼块，洞和拼块形状严丝合缝。
 *   点字：     用浏览器把常用汉字和符号画成纯白的遮罩小图（只有形状）。每个字的墨迹会被量出来、居中、放大到统一大小。
 *             这些图只是「母版」：出题时服务端会把每个字随机变形（切条错位、斜切、拉伸、笔画粗细），
 *             再以 data URL 放进题目（见 src/shield/glyphwarp.ts），所以同一个字每次出的图都不一样，
 *             别人没法建「图 → 字」的对照表。旋转和颜色在出题时由客户端处理。
 *
 * 输出到 apps/api/assets/：puzzles/、glyphs/ 各有一个 index.json，文件名带内容哈希。
 * 服务端启动时把字形图集解码进内存，出题时逐题变形；两个 index.json 和字形图集都不对外提供。
 * 依赖：sharp（裁图、合成）、pngjs（出题时切条、编码）、playwright-core + 本机的 Edge（渲染字形）。
 * 壁纸接口是第三方服务，取不到图时这个脚本报错退出；已经生成过的素材不受影响。
 * 环境变量 ASSET_BACKGROUNDS 控制取多少张壁纸（默认 48）。
 * 加 --glyphs-only 只重新生成字形，不去壁纸接口取图（改了字表或渲染方式时用）。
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
/** 点字用的字表：前一半是千字文里挑的常见字，字形各不相同；后面是符号（标点、数学符号、几何图形），题面上照样要按顺序点。 */
const HANZI = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光果珍李柰菜重芥姜海咸河淡鳞潜羽翔龙师火帝鸟官人皇始制文字乃服衣裳推位让国有虞陶唐吊民伐罪周发殷汤坐朝问道垂拱平章爱育黎首臣伏戎羌遐迩一体率宾归王鸣凤在竹白驹食场化被草木赖及万方';
// 只收大小适中、一眼能分清的。引号、顿号这类太小的点起来太难点，不收。
// 不收空心的形状（○◇□△▽）：画出来像一个空的选择框，访客分不清它是题面还是界面（2026-12-21 看截图发现）。实心的没有这个问题。
const SYMBOLS = '，。、；：！？（）【】《》「」＋－×÷＝≠≈≤≥∞√π℃‰※●◎◆■▲▼★☆→←↑↓￥＄￡＃＆＠';
const CHARS = (HANZI + SYMBOLS).split('');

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
  /** 挖坑之前的干净背景，给点字题当底色。 */
  const cleanBackgrounds: Array<{ id: string; file: string; w: number; h: number }> = [];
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
      // 干净背景：挖坑之前的原图，点字题用它当底色（否则点字题图片里会带着滑块的拼图坑）。
      const cleanBuf = await base.clone().jpeg({ quality: 82 }).toBuffer();
      const cleanFile = hashName(`${bgHash}-clean`, cleanBuf, 'jpg');
      writeFileSync(join(dir, cleanFile), cleanBuf);
      cleanBackgrounds.push({ id: `${bgHash}-clean`, file: cleanFile, w: BG_W, h: BG_H });
      const rng = seeded(parseInt(bgHash.slice(0, 8), 16));
      // 拼块要放在「有纹理」的地方：随机落在天空、雾、纯色墙面上时，拼块和缺口的图案几乎一样平，
      // 访客会觉得「图案和原图对不上」，也没法判断该拖到哪里（2026-12-22 用户反馈）。
      // 做法：先把整张图转成灰度原始像素，随机取若干候选位置，算窗口里的边缘强度，挑最清晰的那个。
      const gray = await base.clone().greyscale().raw().toBuffer({ resolveWithObject: true });
      const gw = gray.info.width;
      const gh = gray.info.height;
      const edgeScore = (cx: number, cy: number): number => {
        let score = 0;
        for (let py = cy; py < Math.min(cy + PIECE, gh - 1); py += 2) {
          for (let px = cx; px < Math.min(cx + PIECE, gw - 1); px += 2) {
            const i = py * gw + px;
            score += Math.abs(gray.data[i + 1]! - gray.data[i]!) + Math.abs(gray.data[i + gw]! - gray.data[i]!);
          }
        }
        return score;
      };
      for (let v = 0; v < VARIANTS_PER_BG; v += 1) {
        let best = { x: 0, y: 0, score: -1 };
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const cx = Math.round(70 + rng() * (BG_W - PIECE - 140));
          const cy = Math.round(24 + rng() * (BG_H - PIECE - 48));
          const score = edgeScore(cx, cy);
          if (score > best.score) best = { x: cx, y: cy, score };
        }
        const x = best.x;
        const y = best.y;
        const path = piecePath(PIECE, rng);
        const mask = await sharp(svg(PIECE, pieceH, `<path d="${path}" transform="translate(0,${PIECE_PAD})" fill="#fff"/>`), { density: 144 }).resize(PIECE, pieceH).png().toBuffer();
        const region = await base.clone().extract({ left: x, top: y - PIECE_PAD, width: PIECE, height: pieceH }).ensureAlpha().png().toBuffer();
        const pieceBuf = await sharp(region).composite([{ input: mask, blend: 'dest-in' }]).png({ compressionLevel: 9 }).toBuffer();
        const id = `${bgHash}-p${v}`;
        pieces.push({ id, x, y: y - PIECE_PAD, w: PIECE, h: pieceH, buf: pieceBuf });

        // 缺口：把这一块内容「模糊 + 压暗」，再按拼块的形状贴回去，最后补一圈白边。
        // 原来是叠一层半透明黑：缺口里还看得清原图，拼块放回去时一明一暗，看起来像两张图（2026-12-22 用户反馈）。
        // 模糊压暗之后，缺口就是「这里少了一块」的样子，拼块放回去时边缘和纹理自然衔接。
        const margin = 14;
        const patchW = PIECE + margin * 2;
        const patchH = pieceH + margin * 2;
        const blurred = await sharp(await base.clone().extract({ left: x - margin, top: y - PIECE_PAD - margin, width: patchW, height: patchH }).png().toBuffer())
          .blur(6)
          .modulate({ brightness: 0.62, saturation: 0.9 })
          .ensureAlpha()
          .png()
          .toBuffer();
        const patchMask = await sharp(svg(patchW, patchH, `<path d="${path}" transform="translate(${margin},${PIECE_PAD + margin})" fill="#fff"/>`), { density: 144 }).resize(patchW, patchH).png().toBuffer();
        const holeShape = await sharp(blurred).composite([{ input: patchMask, blend: 'dest-in' }]).png().toBuffer();
        const outline = await sharp(svg(BG_W, BG_H, `<path d="${path}" transform="translate(${x},${y})" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="2"/>`), { density: 144 }).resize(BG_W, BG_H).png().toBuffer();
        const bgBuf = await base
          .clone()
          .composite([
            { input: holeShape, left: x - margin, top: y - PIECE_PAD - margin },
            { input: outline, blend: 'over' },
          ])
          .jpeg({ quality: 82 })
          .toBuffer();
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
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: sha(`${backgrounds.map((b) => b.file).join(',')},${sheetFile},${cleanBackgrounds.map((b) => b.file).join(',')}`, 10), sheets, backgrounds, clean: cleanBackgrounds }, null, 0));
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
            // 纯白的遮罩，不画旋转、不画干扰线：旋转和颜色都留到出题时由客户端做，同一张图可以任意角度、任意颜色地用。
            const fontSize = size * (0.68 + rnd() * 0.08);
            ctx.font = (rnd() < 0.35 ? '700 ' : '600 ') + fontSize + 'px "Microsoft YaHei", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Source Han Sans SC", "Segoe UI Symbol", sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = '#ffffff';
            ctx.fillText(ch, 0, 2);
            // 量一下字迹的范围，把它挪到正中、放大到差不多占满格子。标点和符号的高低胖瘦差别很大，
            // 不归一化的话有的会贴着边，题面上很难点中。
            const data = ctx.getImageData(0, 0, size, size).data;
            let minX = size, maxX = -1, minY = size, maxY = -1;
            for (let y = 0; y < size; y += 1) {
              for (let x = 0; x < size; x += 1) {
                if (data[(y * size + x) * 4 + 3] > 24) {
                  if (x < minX) minX = x;
                  if (x > maxX) maxX = x;
                  if (y < minY) minY = y;
                  if (y > maxY) maxY = y;
                }
              }
            }
            if (maxX < 0) return '';
            const inkW = maxX - minX + 1;
            const inkH = maxY - minY + 1;
            const k = Math.min((size * 0.8) / inkW, (size * 0.8) / inkH, 1.4);
            const off = document.createElement('canvas');
            off.width = size;
            off.height = size;
            const octx = off.getContext('2d');
            octx.translate(size / 2 - ((minX + maxX + 1) / 2) * k, size / 2 - ((minY + maxY + 1) / 2) * k);
            octx.scale(k, k);
            octx.drawImage(canvas, 0, 0);
            return off.toDataURL('image/png');
          })(${JSON.stringify([char, index * 7919 + v * 104729 + 13, GLYPH_SIZE])})`,
        )) as string;
        if (!dataUrl) throw new Error(`字「${char}」（U+${char.codePointAt(0)!.toString(16)}）没有渲染出来：本机的字体里可能没有它，把它从字表里去掉`);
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
    console.log(`点字素材：${CHARS.length} 个字和符号 × ${GLYPH_VARIANTS} 张 = ${glyphs.length} 张字形（白色遮罩），合成 ${sheetFiles.length} 张图集`);
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const glyphsOnly = process.argv.includes('--glyphs-only');
  if (glyphsOnly) console.log('只重新生成字形（--glyphs-only），滑块素材保持不变');
  else await buildPuzzles();
  await buildGlyphs();
  const images = readdirSync(OUT, { recursive: true }).filter((f) => /\.(png|jpe?g|gif|webp|svg)$/i.test(f));
  console.log(`素材已写入 ${OUT}（图片文件 ${images.length} 个）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
