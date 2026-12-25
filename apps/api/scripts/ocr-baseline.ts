/**
 * 模板匹配基线：量出「会认图的定制 bot」能把这个点字题认出多少。
 *
 * 攻击模型（写在前面，方便判断数字的意义）：
 *   1. 题的 prompt 里直接给了要点的三个字（协议如此），所以攻击者**不需要开放式 OCR**，
 *      只需要「在这 6 个字形里找出 prompt 说的那 3 个字」——这是一个 6 选 3 的定位问题。
 *   2. 攻击者有本地字体。他用每种候选字体 × 多个旋转角 × 多个缩放，把 3 个目标字渲染成一堆模板；
 *      每个字形图先按字迹范围裁切、归一化到 48×48（消掉平移和整体缩放），再和模板做零均值归一化相关（ZNCC）。
 *   3. 每个目标字取「相关度最高的那个字形」，就是它猜的位置。三个都猜对 = 这一道题被攻破。
 *   字体他并不知道这个字用的是哪一种，所以四种都要试（这正是「多字体混合」抬高的成本）；
 *   字里的旋转角也不知道（服务端每道题随机 ±18°），所以也要扫。
 *
 * 量什么：
 *   - top-1 定位准确率：单个目标字猜对的比例，以及整道题（三个都对）的通过率；
 *   - 每题识别耗时（浏览器内 performance.now，纯匹配时间，不含传输）。
 *   - 失败样例（整道题没猜对）拼成 PNG 存下来，可以肉眼核对「攻击者到底看到了什么」。
 *
 * 跑法：
 *   pnpm --filter @mshield/api exec tsx scripts/ocr-baseline.ts                      # 新素材 + 新变形
 *   pnpm --filter @mshield/api exec tsx scripts/ocr-baseline.ts -- --assets <旧素材目录> --warp legacy
 * 旧素材目录：改造之前把 apps/api/assets 复制一份留着的目录（见报告里的命令）。
 * 其它参数：--puzzles 80 --out <目录>（默认写到系统临时目录，不进仓库）
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { existsSync } from 'node:fs';
import type { CaptchaChallenge, ClickTextPuzzle } from '@mshield/protocol';
import { body, createSite, type TestContext } from '../test/helpers';
import { BROWSER_HEADERS, testConfig, visitorHeaders } from '../src/testkit';
import { buildServer } from '../src/server';
import { openPuzzle } from '../src/shield/puzzles';
import type { EnvReport } from '@mshield/shield-core';

const here = dirname(fileURLToPath(import.meta.url));
const BROWSERS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'];

/** 参数字符串的解析：--key value 或 --flag。 */
function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith('--') ? process.argv[i + 1]! : fallback;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const ASSETS = resolve(arg('assets', resolve(here, '..', 'assets'))!);
const WARP = (arg('warp', 'hard') === 'legacy' ? 'legacy' : 'hard') as 'legacy' | 'hard';
const PUZZLES = Number(arg('puzzles', '80'));
const OUT = resolve(arg('out', join(tmpdir(), 'mshield-ocr'))!);

/** 攻击者试哪些字体（就是构建期的四种；缺的会回退到默认字体，等于白试一种，这正是我们想要的）。 */
const FONTS = ['Microsoft YaHei', 'SimHei', 'SimSun', 'KaiTi'];
/** 服务端把字旋转 ±18°，攻击者只能扫。6° 一档。 */
const ROTATIONS = [-18, -12, -6, 0, 6, 12, 18];
/** 缩放：字形已经被归一化到同一大小，这里的缩放只吸收变形带来的轻微胖瘦差。 */
const SCALES = [0.94, 1, 1.06];
/** 归一化到多大的网格上比。48 是常见的折中：再大就慢，再小就抹掉笔画细节。 */
const GRID = 48;

const CLEAN_ENV: EnvReport = {
  ua: BROWSER_HEADERS['user-agent'],
  platform: 'Win32',
  languages: ['zh-CN', 'zh'],
  plugins: 5,
  chrome: true,
  webdriver: false,
  cdp: false,
  screen: [1920, 1080],
  inner: [1903, 955],
  dpr: 1,
  touch: 0,
  webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  uaData: { platform: 'Windows', mobile: false },
  worker: true,
  cookieEnabled: true,
};

/**
 * 浏览器里跑的匹配代码。写成字符串：这个脚本经 tsx 运行，传函数会被注入 __name 之类的辅助代码，浏览器里没有定义。
 *
 * 参数：{ queries: dataURL[6], chars: [三个目标字], fonts, rotations, scales, grid }
 * 返回：{ located: [每个目标字猜中的字形下标], scores: [每个目标字的最高相关度], ms, montage?: dataURL }
 */
const MATCH_SCRIPT = `(async (input) => {
  const { queries, chars, fonts, rotations, scales, grid, wantMontage } = input;
  const load = (src) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode failed'));
    img.src = src;
  });
  /** 把一张图的不透明度按「字迹范围」裁切、双线性缩放到 grid×grid（0–1）。 */
  const toGrid = (img, grid) => {
    const W = img.naturalWidth || img.width;
    const H = img.naturalHeight || img.height;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, W, H);
    const alpha = (x, y) => data[(y * W + x) * 4 + 3] / 255;
    let minX = W, maxX = -1, minY = H, maxY = -1;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        if (data[(y * W + x) * 4 + 3] > 24) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const out = new Float32Array(grid * grid);
    if (maxX < 0) return out;
    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    // 等比缩放：长边贴满，短边居中——和人类的归一化一致。
    const k = grid / Math.max(w, h);
    const ox = (grid - w * k) / 2;
    const oy = (grid - h * k) / 2;
    for (let gy = 0; gy < grid; gy += 1) {
      for (let gx = 0; gx < grid; gx += 1) {
        const sx = minX + ((gx + 0.5 - ox) / k) - 0.5;
        const sy = minY + ((gy + 0.5 - oy) / k) - 0.5;
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const pick = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : alpha(x, y));
        const fx = sx - x0;
        const fy = sy - y0;
        const a = pick(x0, y0) * (1 - fx) + pick(x0 + 1, y0) * fx;
        const b = pick(x0, y0 + 1) * (1 - fx) + pick(x0 + 1, y0 + 1) * fx;
        out[gy * grid + gx] = a * (1 - fy) + b * fy;
      }
    }
    return out;
  };
  /** 零均值归一化：去掉平均亮度的影响，只剩形状。 */
  const normalize = (v) => {
    let sum = 0;
    for (let i = 0; i < v.length; i += 1) sum += v[i];
    const mean = sum / v.length;
    let norm = 0;
    const out = new Float32Array(v.length);
    for (let i = 0; i < v.length; i += 1) {
      const d = v[i] - mean;
      out[i] = d;
      norm += d * d;
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < out.length; i += 1) out[i] /= norm;
    return out;
  };
  const zncc = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
    return s;
  };
  /** 把模板渲染成 grid×grid 的归一化向量。 */
  const renderTemplate = (ch, font, rotDeg, scale) => {
    const size = 112;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.translate(size / 2, size / 2);
    ctx.rotate((rotDeg * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.font = '600 82px "' + font + '", "Segoe UI Symbol", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    ctx.fillText(ch, 0, 1);
    return normalize(toGrid(canvas, grid));
  };

  const t0 = performance.now();
  const queryVecs = [];
  const images = [];
  for (const src of queries) {
    const img = await load(src);
    images.push(img);
    queryVecs.push(normalize(toGrid(img, grid)));
  }
  const located = [];
  const scores = [];
  const best = [];
  for (let ci = 0; ci < chars.length; ci += 1) {
    let bestIdx = -1;
    let bestScore = -2;
    let bestVec = null;
    for (const font of fonts) {
      for (const rot of rotations) {
        for (const scale of scales) {
          const tpl = renderTemplate(chars[ci], font, rot, scale);
          for (let qi = 0; qi < queryVecs.length; qi += 1) {
            const score = zncc(tpl, queryVecs[qi]);
            if (score > bestScore) {
              bestScore = score;
              bestIdx = qi;
              bestVec = tpl;
            }
          }
        }
      }
    }
    located.push(bestIdx);
    scores.push(bestScore);
    best.push(bestVec);
  }
  const ms = performance.now() - t0;

  let montage = null;
  if (wantMontage) {
    // 上行：题面上的 6 个字（按原始图片）；下行：每个目标字的「最佳模板」。
    const cell = 120;
    const width = Math.max(queries.length, chars.length) * cell;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = cell * 2 + 20;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#101820';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < images.length; i += 1) {
      ctx.drawImage(images[i], i * cell + 4, 4, cell - 8, cell - 8);
      ctx.fillStyle = '#ffd23f';
      ctx.font = '16px monospace';
      ctx.fillText(String(i + 1), i * cell + 8, cell - 2);
    }
    for (let i = 0; i < best.length; i += 1) {
      const v = best[i];
      const img = ctx.createImageData(grid, grid);
      for (let p = 0; p < v.length; p += 1) {
        const a = Math.max(0, Math.min(1, v[p] * 6 + 0.4));
        img.data[p * 4] = 255;
        img.data[p * 4 + 1] = 210;
        img.data[p * 4 + 2] = 63;
        img.data[p * 4 + 3] = Math.round(a * 255);
      }
      const tmp = document.createElement('canvas');
      tmp.width = grid;
      tmp.height = grid;
      tmp.getContext('2d').putImageData(img, 0, 0);
      ctx.drawImage(tmp, i * cell + 4, cell + 20 + 4, cell - 8, cell - 8);
      ctx.fillStyle = '#8ef0a0';
      ctx.font = '16px monospace';
      ctx.fillText(chars[i] + ' #' + (located[i] + 1), i * cell + 8, cell + 20 + cell - 2);
    }
    montage = canvas.toDataURL('image/png');
  }
  return { located, scores, ms, montage };
})`;

async function match(page: Page, input: Record<string, unknown>): Promise<{ located: number[]; scores: number[]; ms: number; montage: string | null }> {
  return (await page.evaluate(`(${MATCH_SCRIPT})(${JSON.stringify(input)})`)) as { located: number[]; scores: number[]; ms: number; montage: string | null };
}

async function main(): Promise<void> {
  for (const p of ['puzzles/index.json', 'glyphs/index.json']) if (!existsSync(join(ASSETS, p))) throw new Error(`素材目录不完整：${join(ASSETS, p)}`);
  mkdirSync(OUT, { recursive: true });
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error('没有找到 Edge 或 Chrome');
  let browser: Browser | null = null;

  const config = testConfig({});
  config.shield = { ...config.shield, assetsDir: ASSETS };
  const { app, shield } = await buildServer(config, { logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: 'correct-horse-battery' } });
    const ctx = { app, db: app.db, config, a: { email: 'a@example.com', password: '', userId: '', accountId: '', cookie: `${login.cookies[0]!.name}=${login.cookies[0]!.value}` }, internalHeaders: () => ({}) } as unknown as TestContext;
    const site = await createSite(ctx, ctx.a, { name: '基线', slug: `ocr-baseline-${randomUUID().slice(0, 6)}`, hostnames: ['ocr.example.com'], initialMode: 'protect' });
    const siteKey = site.site.siteKey;
    // 一次要出几十道题：把「每分钟取题数」和「10 分钟取题数」都放开，否则测到一半就被限速了。
    const current = body<{ current: { document: Record<string, unknown> } }>(await app.inject({ method: 'GET', url: `/api/v1/sites/${site.site.id}/policy`, headers: { cookie: ctx.a.cookie } }));
    const doc = current.current.document as Record<string, unknown>;
    const challenge = doc.challenge as Record<string, unknown>;
    const policySave = await app.inject({
      method: 'PUT',
      url: `/api/v1/sites/${site.site.id}/policy`,
      headers: { cookie: ctx.a.cookie },
      payload: { document: { ...doc, rateLimits: { ...(doc.rateLimits as object), challengePerIpPerMinute: 1000 }, challenge: { ...challenge, takePer10Min: 1000, interactiveType: 'click-text' } } },
    });
    if (policySave.statusCode !== 200) throw new Error(`改策略失败：${policySave.statusCode} ${policySave.body}`);    shield.store.invalidate(site.site.id);
    const rt = await shield.store.bySiteKey(siteKey);
    if (!rt) throw new Error('站点加载失败');
    // 出题用的变形套路由这里决定（legacy 用于复现「改造前」）。
    shield.deps.pack.warpProfile = WARP;
    console.log(`素材 ${ASSETS}\n变形 ${WARP}，字形 ${shield.deps.pack.glyphs.length} 个，每道题 ${PUZZLES} 道，模板 ${FONTS.length} 字体 × ${ROTATIONS.length} 角度 × ${SCALES.length} 缩放`);

    browser = await chromium.launch({ executablePath, headless: true });
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    await page.setContent('<html><body></body></html>');

    const perGlyph: boolean[] = [];
    const perPuzzle: boolean[] = [];
    const times: number[] = [];
    const sizes: number[] = [];
    let saved = 0;
    for (let i = 0; i < PUZZLES; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/shield/api/v1/captcha/challenge', payload: { sitekey: siteKey, kind: 'click-text', env: CLEAN_ENV }, headers: visitorHeaders(`198.18.${Math.floor(i / 250) % 250}.${(i % 250) + 1}`) });
      if (res.statusCode !== 200) throw new Error(`取题失败：${res.statusCode} ${res.body}`);
      const challengeView = body<CaptchaChallenge>(res);
      const puzzle = challengeView.clickText as ClickTextPuzzle;
      const sealed = openPuzzle(challengeView.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
      sizes.push(Buffer.byteLength(res.body));
      // 真值：每个目标字对应题面上的哪一个字形（按位置对齐，封存的字框和题面的字一一对应）。
      const truth = sealed.targets.map((t) => puzzle.glyphs.findIndex((g) => g.x === t.x && g.y === t.y && g.w === t.w && g.h === t.h && g.r === t.r));
      const out = await match(page, { queries: puzzle.glyphs.map((g) => g.img), chars: puzzle.prompt, fonts: FONTS, rotations: ROTATIONS, scales: SCALES, grid: GRID, wantMontage: false });
      const hit = out.located.map((idx, k) => idx === truth[k]);
      perGlyph.push(...hit);
      perPuzzle.push(hit.every(Boolean));
      times.push(out.ms);
      if (!hit.every(Boolean) && saved < 12) {
        const withShot = await match(page, { queries: puzzle.glyphs.map((g) => g.img), chars: puzzle.prompt, fonts: FONTS, rotations: ROTATIONS, scales: SCALES, grid: GRID, wantMontage: true });
        if (withShot.montage) {
          const file = join(OUT, `miss-${String(saved + 1).padStart(2, '0')}-${WARP}.png`);
          writeFileSync(file, Buffer.from(withShot.montage.split(',')[1]!, 'base64'));
          saved += 1;
        }
      }
      if ((i + 1) % 10 === 0) process.stdout.write(`  ${i + 1}/${PUZZLES}\r`);
    }

    const pct = (pass: number, all: number): string => `${((pass / all) * 100).toFixed(1)}%（${pass}/${all}）`;
    const q = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
    const glyphHit = perGlyph.filter(Boolean).length;
    const puzzleHit = perPuzzle.filter(Boolean).length;
    const templatesPerChar = FONTS.length * ROTATIONS.length * SCALES.length;
    console.log(`\n=== 模板匹配基线（变形 ${WARP}，${PUZZLES} 道题）===`);
    console.log(`  单个目标字 top-1 定位准确率：${pct(glyphHit, perGlyph.length)}（随机猜是 1/6 ≈ 16.7%）`);
    console.log(`  整道题（三个目标字全对）成功率：${pct(puzzleHit, perPuzzle.length)}（随机猜是 1/216 ≈ 0.5%）`);
    console.log(`  每题匹配耗时：p50 ${q(times, 0.5).toFixed(0)}ms，p95 ${q(times, 0.95).toFixed(0)}ms，平均 ${Math.round(times.reduce((s, v) => s + v, 0) / times.length)}ms`);
    console.log(`  每个目标字要试 ${templatesPerChar} 个模板（${FONTS.length} 字体 × ${ROTATIONS.length} 角度 × ${SCALES.length} 缩放），每题 ${templatesPerChar * 3} 个`);
    console.log(`  响应体：平均 ${Math.round(sizes.reduce((s, v) => s + v, 0) / sizes.length)} 字节`);
    console.log(`  失败样例（一道题没全猜对）存了 ${saved} 张：${OUT}`);
  } finally {
    await browser?.close();
    await app.close();
  }
}

void main();
