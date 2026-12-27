/**
 * 真实浏览器里的端到端测试。用本机的 Edge（无头）走一遍访客会走的路：
 *   A. 整站代理：打开页面 → 看到验证页 → 自动通过 → 进入源站
 *   B. 整站代理 + 交互题：滑块用真人样的拖动能过，点字用真人样的点击能过
 *   C. 人机验证组件：滑块、点字各过一次，拿到的凭证能过 siteverify；点字的「换一题」有反应且不计失败；
 *      连错三次显示「验证失败」和 10 分钟倒计时，别的访客不受影响
 *   D. 嵌入式防护盾：放在网站自己的页面里，无感通过后 Cookie 里有了通行令牌；
 *      正式接法（网站自己的验证页 + 后端认 Cookie）能走通；换了网络、后端配置有误、浏览器禁用 Cookie 时不无声卡住、不死循环
 *   E. 自动化工具过不了：旧无头模式、带自动化标记的新无头 + 匀速直线拖动
 *   F. 会截图点击的 AI 代理打点字题：它知道答案（直接读封存的目标框），但点的方式不像人。
 *      最粗率的（瞬移到字框正中就点）和像人一点的（沿直线匀速挪过去再点）都过不了，连错三次被限流；
 *      而上面 B2、C2、C3 里真人样的点击照常通过——这是「不误伤真人」的证据。
 * 前面的场景模拟真人（新无头模式，藏掉自动化标记）；每个场景都要求页面脚本错误为 0。
 *
 * 运行：pnpm e2e（先 pnpm sdk && pnpm assets）
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { ChainPuzzle, ClickGlyph, ClickTextPuzzle, FlashPuzzle, HoldPuzzle } from '@mshield/protocol';
import { PNG } from 'pngjs';
import { holdPointerAt, issueToken, pointInGlyph, verifyToken, type ClickGlyphBox } from '@mshield/shield-core';
import { openPuzzle } from '../src/shield/puzzles';
import { buildServer } from '../src/server';
import { BROWSER_HEADERS, testConfig } from '../src/testkit';
import { api, body, createSite } from '../test/helpers';

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = resolve(here, '../../sdk/dist');
const ASSETS_DIR = resolve(here, '../assets');
/** 关键状态的截图放在这里，供人复核观感（测试本身不靠截图判断）。 */
const SHOTS = join(tmpdir(), 'opencode', 'mshield-shots');
const BROWSERS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const results: Array<{ name: string; ok: boolean; ms?: number; detail?: string }> = [];

/** 普通桌面版 Edge 的 UA。 */
const HUMAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';

/** 在页面里的脚本跑之前，把无头浏览器的自动化标记藏起来，用来模拟真人。 */
const HIDE_AUTOMATION = `
  Object.defineProperty(Navigator.prototype, 'webdriver', { get: function () { return false; }, configurable: true });
  (function () {
    var debug = console.debug.bind(console);
    console.debug = function () {
      var args = Array.prototype.map.call(arguments, function (a) { return typeof a === 'object' && a !== null ? '[object]' : a; });
      debug.apply(console, args);
    };
  })();
`;

interface PageLogs {
  errors: string[];
  /** 主文档是 403 拦截页的次数。 */
  challengeDocuments: number;
}

function watch(page: Page): PageLogs {
  const logs: PageLogs = { errors: [], challengeDocuments: 0 };
  page.on('pageerror', (err) => logs.errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // 拦截页本身是以 403 下发的，浏览器会为这份主文档记一条「Failed to load resource: 403」。这是用 403 的必然结果，
    // 不是页面脚本的错误，单独计数，不计入错误。
    if (/Failed to load resource: the server responded with a status of 403/.test(text)) {
      logs.challengeDocuments += 1;
      return;
    }
    // 带上出错的地址，否则只看到一句「404」不知道是哪个文件。
    const where = msg.location().url;
    logs.errors.push(`console: ${text}${where ? ` ${where}` : ''}`);
  });
  return logs;
}

interface Diag {
  url: string;
  text: string;
  errors: string[];
}

/** 真人拖滑块的样子：先快后慢，冲过头一点再拉回来，纵向有一点抖动，每一步的间隔不均匀。 */
async function humanDrag(page: Page, from: { x: number; y: number }, distance: number): Promise<void> {
  await page.mouse.move(from.x - 3, from.y + 2);
  await sleep(60);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await sleep(40 + Math.random() * 60);
  const overshoot = 4 + Math.random() * 7;
  const steps = 26 + Math.floor(Math.random() * 10);
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const eased = 1 - (1 - t) ** 3;
    let x = from.x + (distance + overshoot) * eased;
    if (t > 0.8) x = from.x + distance + overshoot * (1 - (t - 0.8) / 0.2) ** 1.5;
    const y = from.y + Math.sin(t * 9) * 1.6 + (Math.random() - 0.5) * 1.8;
    await page.mouse.move(x, y);
    await sleep(8 + Math.random() * 22);
  }
  await sleep(90 + Math.random() * 120);
  await page.mouse.up();
}

/** 匀速直线：自动化工具最省事的拖法。 */
async function robotDrag(page: Page, distance: number): Promise<void> {
  const box = (await page.locator('.ms-thumb').boundingBox())!;
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + distance, start.y, { steps: 12 });
  await page.mouse.up();
}

/**
 * 找一个浏览器肯访问的空闲端口。Chromium 拒绝连接一批「不安全端口」（2049、6665–6669 等，见 Chromium 的
 * net/base/port_util.cc），随机端口撞上就 `net::ERR_UNSAFE_PORT`、页面打不开——这台机器的动态端口范围能落到这些值上
 * （2026-12-27 单独跑 G2 时撞到过 2049）。先探测、撞上就换，再把选好的端口交给真正的服务。
 */
const UNSAFE_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 5986, 5987, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
async function freeSafePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = await new Promise<number>((resolvePort, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const picked = (probe.address() as { port: number }).port;
        probe.close(() => resolvePort(picked));
      });
    });
    if (port > 1023 && !UNSAFE_PORTS.has(port)) return port;
  }
  throw new Error('找不到浏览器肯访问的空闲端口');
}

async function main(): Promise<void> {
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error('没有找到 Edge 或 Chrome');
  assert.ok(existsSync(resolve(CLIENT_DIR, 'build.json')), `没有找到构建好的脚本：${CLIENT_DIR}，先运行 pnpm sdk`);
  assert.ok(existsSync(resolve(ASSETS_DIR, 'puzzles', 'index.json')), `没有找到题目素材：${ASSETS_DIR}，先运行 pnpm assets`);

  // 嵌入式防护盾的假源站要「后端认 Cookie」：后端校验直接加载给站长复制的那份模块（docs/examples/node），
  // 验证页用控制台「接入指引」生成的那一页。这样真实浏览器走的就是站长照抄之后的接法。
  // 页面由控制台的片段生成，自带 data-mshield-challenge-page 标记（网站后端返回的验证页）。
  const { challengePageHtml } = await import('../../console/src/pages/site/setup/snippets');
  const { verifyMShieldToken } = createRequire(import.meta.url)(resolve(here, '../../../docs/examples/node/verify-token.js')) as {
    verifyMShieldToken: (token: string | null, o: { siteKey: string; secret: string; expectType: 'captcha' | 'clearance'; remoteIp?: string }) => Record<string, unknown> | null;
  };

  // ---------- 假源站：几个演示页 ----------
  const demo = { api: '', build: '', sitekey: '', secret: '', scriptUrl: '', hits: {} as Record<string, number> };
  const origin = http.createServer((req, res) => {
    const { api: shieldApi, build, sitekey } = demo;
    const script = `<script src="${shieldApi}/shield/cdn/v/${build}/captcha.js" async defer></script>`;
    // 嵌入式防护盾的正式接法：后端认 Cookie，没有有效令牌就返回网站自己的验证页（403）。
    // /embed-page 后端配置正确；/embed-page-bad 模拟站长把密钥配错了（后端永远不认令牌）。
    const guardSecret = req.url === '/embed-page' ? demo.secret : req.url === '/embed-page-bad' ? '后端把密钥配错了' : null;
    if (guardSecret !== null) {
      demo.hits[req.url] = (demo.hits[req.url] ?? 0) + 1;
      const line = String(req.headers.cookie ?? '')
        .split(';')
        .map((p) => p.trim())
        .find((p) => p.startsWith('__mshield_clearance='));
      const claims = verifyMShieldToken(line ? line.slice('__mshield_clearance='.length) : null, { siteKey: sitekey, secret: guardSecret, expectType: 'clearance', remoteIp: '127.0.0.1' });
      res.writeHead(claims ? 200 : 403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        claims
          ? '<!doctype html><html><body style="padding:40px;font-family:sans-serif"><h1 id="embed-home">网站自己的页面</h1><p>后端认出了通行令牌。</p></body></html>'
          : challengePageHtml(sitekey, demo.scriptUrl),
      );
      return;
    }
    // 注意：整站代理的访问地址带着 /s/<slug>/ 前缀，页面里的资源地址要用相对路径。写成 /style.css 这种根相对路径会指到防护盾的根路径上去。
    const pages: Record<string, string> = {
      '/': `<!doctype html><html><head><meta charset="utf-8"><title>源站首页</title><link rel="stylesheet" href="style.css"></head><body style="font-family:sans-serif;padding:40px"><h1 id="origin-home">这里是源站的内容</h1><p>受保护页面。</p><img src="logo.svg" width="80" alt=""><script src="app.js"></script></body></html>`,
      '/admin/': `<!doctype html><html><head><meta charset="utf-8"></head><body><h1 id="origin-admin">管理页</h1></body></html>`,
      '/captcha-demo': `<!doctype html><html><head><meta charset="utf-8"><title>登录</title></head><body style="padding:40px;font-family:sans-serif"><h1>登录</h1><form id="f" method="post" action="/login"><input name="email" placeholder="邮箱"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="slider" data-response-name="mshield-captcha-response"></div><button type="submit">登录</button></form>${script}</body></html>`,
      '/captcha-click': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="click-text"></div>${script}</body></html>`,
      '/captcha-hold': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="hold"></div>${script}</body></html>`,
      '/captcha-chain': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="chain"></div>${script}</body></html>`,
      '/captcha-flash': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="flash"></div>${script}</body></html>`,
      // 多语言：<script> 上的 data-lang 决定组件用什么语言（外壳文案和题面提示同一种）。
      // 用两个题面来测：点字题看「换一题 / 按顺序点击」，闪现题看「再看一次」，蓄力题看「按住」。
      '/captcha-en': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="click-text"></div><script src="${shieldApi}/shield/cdn/v/${build}/captcha.js" data-lang="en" async defer></script></body></html>`,
      '/captcha-flash-en': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="flash"></div><script src="${shieldApi}/shield/cdn/v/${build}/captcha.js" data-lang="en" async defer></script></body></html>`,
      '/captcha-hold-en': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="hold"></div><script src="${shieldApi}/shield/cdn/v/${build}/captcha.js" data-lang="en" async defer></script></body></html>`,
      '/captcha-ja': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="click-text"></div><script src="${shieldApi}/shield/cdn/v/${build}/captcha.js" data-lang="ja" async defer></script></body></html>`,
      '/embed-demo': `<!doctype html><html><head><meta charset="utf-8"></head><body style="padding:40px;font-family:sans-serif"><h1 id="embed-home">网站自己的页面</h1><script src="${shieldApi}/shield/cdn/v/${build}/shield.js" data-sitekey="${sitekey}" data-cookie="__mshield_clearance"></script></body></html>`,
    };
    const assets: Record<string, [string, string]> = {
      '/style.css': ['text/css', 'body{background:#fafafa}'],
      '/app.js': ['application/javascript', 'window.__originJs = true;'],
      '/logo.svg': ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="30" fill="#3b6cf6"/></svg>'],
    };
    const asset = assets[req.url ?? ''];
    if (asset) {
      res.writeHead(200, { 'content-type': asset[0] });
      res.end(asset[1]);
      return;
    }
    const html = pages[req.url ?? '/'] ?? `<!doctype html><html><body><h1 id="origin-page">${req.url}</h1></body></html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  });
  // 端口要先挑：随机端口撞上 Chromium 的「不安全端口」黑名单，页面就打不开（见 freeSafePort）。
  const originPort = await freeSafePort();
  await new Promise<void>((r) => origin.listen(originPort, '127.0.0.1', r));
  const originUrl = `http://127.0.0.1:${(origin.address() as { port: number }).port}`;

  // ---------- 防护盾（控制面 + 网关同进程） ----------
  const config = testConfig({});
  config.shield = { ...config.shield, clientDir: CLIENT_DIR, assetsDir: ASSETS_DIR, publicUrl: null, trustedHops: 0 };
  const { app, shield } = await buildServer(config, { logger: false });
  await app.listen({ host: '127.0.0.1', port: await freeSafePort() });
  const apiOrigin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const build = shield.settings.build;
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: 'correct-horse-battery' } });
  const ctx = { app, db: app.db, config, a: { email: 'a@example.com', password: '', userId: '', accountId: '', cookie: `${login.cookies[0]!.name}=${login.cookies[0]!.value}` }, internalHeaders: () => ({}) } as unknown as Parameters<typeof createSite>[0];
  const site = await createSite(ctx, ctx.a, { name: '浏览器测试', slug: 'e2e-demo', hostnames: ['shop.example.com'], origin: { url: originUrl }, initialMode: 'protect' });
  const secret = site.secret?.secret ?? '';
  const siteKey = site.site.siteKey;
  demo.api = apiOrigin;
  demo.build = build;
  demo.sitekey = siteKey;
  demo.secret = secret;
  demo.scriptUrl = `${apiOrigin}/shield/cdn/v/${build}/shield.js`;
  const setPolicy = async (patch: Record<string, unknown>): Promise<void> => {
    const current = body<{ current: { document: Record<string, unknown> } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`));
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: { ...current.current.document, ...patch } });
    assert.equal(res.statusCode, 200, res.body);
    shield.store.invalidate(site.site.id);
  };
  // 整个测试都从同一个 IP 发起，把每分钟的验证次数上限调高，免得后面的用例被前面用例的次数连累。
  await setPolicy({ pow: { baseBits: 8, maxBitsMobile: 20, attackMultiplier: 4 }, token: { ttlMinutes: 30, maxHours: 12 }, rateLimits: { perIpPerMinute: 600, perTokenPerMinute: 600, challengePerIpPerMinute: 1000 } });
  const rt = await shield.store.bySiteKey(siteKey);
  if (!rt) throw new Error('站点加载失败');
  const puzzleKey = rt.puzzleKey;
  const currentChallenge = async (): Promise<Record<string, unknown>> => body<{ current: { document: { challenge: Record<string, unknown> } } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).current.document.challenge;
  /** 紧急模式 + 只出滑块：保证一定会看到滑块题，方便用拖动来测。 */
  const emergencySlider = async (): Promise<void> => setPolicy({ mode: 'emergency', challenge: { ...(await currentChallenge()), interactiveType: 'slider' } });
  /** 紧急模式 + 只出点字：保证一定会看到点字题，方便用点击来测。 */
  const emergencyClickText = async (): Promise<void> => setPolicy({ mode: 'emergency', challenge: { ...(await currentChallenge()), interactiveType: 'click-text' } });
  /** 紧急模式 + 只出蓄力题：保证一定会看到蓄力题，方便按住松手来测。 */
  const emergencyHold = async (): Promise<void> => setPolicy({ mode: 'emergency', challenge: { ...(await currentChallenge()), interactiveType: 'hold' } });
  /** 紧急模式 + 只出接力题：保证一定会看到接力题（走整站代理的验证页，顺带覆盖 flow.ts 那一层）。 */
  const emergencyChain = async (): Promise<void> => setPolicy({ mode: 'emergency', challenge: { ...(await currentChallenge()), interactiveType: 'chain' } });
  const normalPolicy = async (): Promise<void> => setPolicy({ mode: 'protect', challenge: { ...(await currentChallenge()), interactiveType: 'auto' } });

  // 两个浏览器：「真人」用新无头模式（UA、window.chrome 都和有界面的一样），「默认无头」用旧无头模式（很多自动化工具的默认值）。
  const human: Browser = await chromium.launch({ channel: 'msedge', headless: true });
  const bot: Browser = await chromium.launch({ executablePath, headless: true });

  let lastDiag: Diag | null = null;
  let lastLogs: PageLogs | null = null;
  let lastPage: Page | null = null;
  /** 只想跑其中几条时设它（子串匹配场景名），其余场景直接跳过。 */
  const only = process.env.MSHIELD_E2E_ONLY ?? '';
  const run = async (name: string, fn: () => Promise<string | void>): Promise<void> => {
    // 只想跑其中几条时设 MSHIELD_E2E_ONLY（比如只跑 H2b 排查接力），其余场景直接跳过。
    if (only && !name.includes(only)) return;
    const started = Date.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, ms: Date.now() - started, detail });
      console.log(`  ok    ${name}${detail ? `：${detail}` : ''}（${Date.now() - started} ms）`);
    } catch (err) {
      results.push({ name, ok: false, ms: Date.now() - started, detail: err instanceof Error ? err.message : String(err) });
      console.log(`  FAIL  ${name}：${err instanceof Error ? `${err.message}${err.name === 'AssertionError' ? ` ${JSON.stringify((err as unknown as { actual?: unknown }).actual)}` : ''}` : String(err)}`);
      if (lastPage && !lastPage.isClosed()) {
        const text = await lastPage.locator('body').innerText({ timeout: 1_000 }).catch(() => '(读不到页面内容)');
        console.log(`        页面 ${lastPage.url()}\n        内容：${text.slice(0, 300).replace(/\s+/g, ' ')}`);
      } else if (lastDiag) {
        console.log(`        页面 ${lastDiag.url}\n        内容：${lastDiag.text.slice(0, 300).replace(/\s+/g, ' ')}`);
      }
      if (lastLogs) console.log(`        错误：${lastLogs.errors.join(' | ').slice(0, 600) || '（无）'}`);
      // 把服务端对这个访客的判定打出来，方便看清是被哪一项信号拦下的。
      await shield.recorder.flush();
      const ev = await app.inject({ method: 'GET', url: `/api/v1/sites/${site.site.id}/events?limit=2`, headers: { cookie: ctx.a.cookie } });
      for (const e of (ev.statusCode === 200 ? (ev.json() as { items: Array<EventLike> }).items : [])) {
        console.log(`        事件 ${e.kind}/${e.action} 风险分 ${e.score} ${JSON.stringify(e.reasons)}\n          命中 ${JSON.stringify(e.trace.signals.filter((s) => s.hit).map((s) => [s.key, s.detail]))}`);
      }
    }
  };
  interface EventLike {
    kind: string;
    action: string;
    reasons: string[];
    score: number;
    trace: { signals: Array<{ key: string; hit: boolean; detail: string | null }> };
  }
  const openPage = async (browser: Browser, hideAutomation: boolean): Promise<{ page: Page; logs: PageLogs }> => {
    // 无头模式（新旧都是）的 UA 里带着 HeadlessChrome。模拟真人时要像普通浏览器那样报 UA；
    // Playwright 会把它同时应用到请求头和 navigator.userAgent，两边一致。
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'zh-CN', ...(hideAutomation ? { userAgent: HUMAN_UA } : {}) });
    const page = await context.newPage();
    const logs = watch(page);
    lastLogs = logs;
    lastPage = page;
    // 必须用字符串：这个脚本经 tsx 运行，传函数的话会被注入 __name 之类的辅助代码，浏览器里没有定义。
    if (hideAutomation) await page.addInitScript(HIDE_AUTOMATION);
    const snap = setInterval(() => {
      void page.locator('body').innerText({ timeout: 500 }).then((text) => {
        lastDiag = { url: page.url(), text, errors: [...logs.errors] };
      }).catch(() => undefined);
    }, 1000);
    context.on('close', () => clearInterval(snap));
    return { page, logs };
  };
  const newPage = (): Promise<{ page: Page; logs: PageLogs }> => openPage(human, true);
  /**
   * 让这个页面的验证接口请求带上某个访客 IP（测试环境 trustedHops = 0，服务端按 x-forwarded-for 最右边的值认访客）。
   * 不用浏览器上下文的 extraHTTPHeaders：那样页面里的跨域请求会多出一次预检，而这个头不在允许的列表里，请求根本发不出去。
   * 要在打开页面之前调用。
   */
  const visitorIp = (page: Page, ip: string): Promise<void> =>
    page.route(/\/shield\/api\/v1\//, async (route) => {
      await route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': ip } });
    });
  const assertClean = (logs: PageLogs): void => assert.deepEqual(logs.errors, [], '页面不应有脚本错误或控制台错误');

  const sliderDistance = async (page: Page): Promise<number> => {
    const config = JSON.parse((await page.locator('#mshield-config').textContent()) ?? '{}') as { step?: { challenge?: { challengeId?: string; slider?: { bw: number } } } };
    const challengeId = config.step?.challenge?.challengeId;
    assert.ok(challengeId, '页面里应有滑块题');
    const sealed = openPuzzle(challengeId!, puzzleKey);
    assert.ok(sealed && sealed.k === 'slider', '应为滑块题');
    const width = (await page.locator('.ms-slider').boundingBox())!.width;
    return (sealed.x * width) / config.step!.challenge!.slider!.bw;
  };
  const solvePageSlider = async (page: Page): Promise<void> => {
    await page.locator('.ms-thumb').waitFor({ timeout: 10_000 });
    await sleep(300);
    const thumb = (await page.locator('.ms-thumb').boundingBox())!;
    await humanDrag(page, { x: thumb.x + thumb.width / 2, y: thumb.y + thumb.height / 2 }, await sliderDistance(page));
  };
  const bodyText = async (page: Page): Promise<string> => page.locator('body').innerText();

  /** 点字题的画布：题面的逻辑坐标 → 页面坐标。 */
  const canvasPoint = async (page: Page, x: number, y: number, width: number): Promise<{ x: number; y: number }> => {
    const box = (await page.locator('.ms-canvas').boundingBox())!;
    const scale = box.width / width;
    return { x: box.x + x * scale, y: box.y + y * scale };
  };
  /** 等题目把图片加载好、字画出来（提示语里出现「按顺序点击」）。 */
  const waitCanvasReady = (page: Page): Promise<void> =>
    page.waitForFunction(() => /按顺序点击/.test(document.querySelector('.ms-hint')?.textContent ?? ''), undefined, { timeout: 10_000 });
  /** 截一张图留档，文件名用序号，方便按顺序看。 */
  let shotIndex = 0;
  const shot = async (page: Page, name: string): Promise<void> => {
    shotIndex += 1;
    await page.screenshot({ path: join(SHOTS, `${String(shotIndex).padStart(2, '0')}-${name}.png`) }).catch(() => undefined);
  };
  /** 像真人那样把鼠标移到一个点再按下去：先快后慢，带一点垂直于移动方向的抖动（纵向抖动碰巧顺着移动方向时就不是抖动了），
   *  按下和抬起之间停一小会儿。 */
  let pointer = { x: 600, y: 420 };
  const humanClick = async (page: Page, target: { x: number; y: number }): Promise<void> => {
    const from = { ...pointer };
    const steps = 16 + Math.floor(Math.random() * 8);
    const len = Math.hypot(target.x - from.x, target.y - from.y) || 1;
    const nx = -(target.y - from.y) / len;
    const ny = (target.x - from.x) / len;
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const eased = 1 - (1 - t) ** 2;
      const wobble = Math.sin(t * 7) * 1.5 + (Math.random() - 0.5) * 0.9;
      await page.mouse.move(from.x + (target.x - from.x) * eased + nx * wobble, from.y + (target.y - from.y) * eased + ny * wobble);
      await sleep(10 + Math.random() * 18);
    }
    pointer = { x: target.x, y: target.y };
    await sleep(60 + Math.random() * 80);
    await page.mouse.down();
    await sleep(50 + Math.random() * 60);
    await page.mouse.up();
  };
  /**
   * 最粗率的「代理」的点击：page.mouse.click 直接落在目标上，中间不留任何移动事件（指针瞬移过去）。
   * 它知道答案：测试里直接读封存的目标框，相当于看图认出了字。
   */
  const teleportClick = async (page: Page, target: { x: number; y: number }): Promise<void> => {
    await page.mouse.click(target.x, target.y);
    pointer = { x: target.x, y: target.y };
  };
  /**
   * 「像人一点」的代理的点击：沿直线匀速挪过去（16 步、每步 20 毫秒）再按。有移动了，但路线是直线、速度是匀速、节奏是定死的。
   */
  const linearClick = async (page: Page, target: { x: number; y: number }): Promise<void> => {
    const from = { ...pointer };
    for (let k = 1; k <= 16; k += 1) {
      await page.mouse.move(from.x + ((target.x - from.x) * k) / 16, from.y + ((target.y - from.y) * k) / 16);
      await sleep(20);
    }
    pointer = { x: target.x, y: target.y };
    await page.mouse.down();
    await sleep(30);
    await page.mouse.up();
  };
  type ClickIssue = { issued: ClickTextPuzzle & { challengeId: string }; targets: ClickGlyphBox[]; challengeId: string };
  /** 把取题接口的返回整理成「题目 + 封在服务端的答案（要点的字的范围，按顺序）」。 */
  const asClick = (raw: { challengeId: string; clickText?: ClickTextPuzzle }, what = '应出点字题'): ClickIssue => {
    assert.ok(raw.clickText, what);
    const sealed = openPuzzle(raw.challengeId, puzzleKey);
    assert.ok(sealed && sealed.k === 'click', what);
    return { issued: { challengeId: raw.challengeId, ...raw.clickText }, targets: sealed.targets, challengeId: raw.challengeId };
  };
  /** 等取题接口的下一笔响应。 */
  const nextChallenge = (page: Page): Promise<{ challengeId: string; clickText?: ClickTextPuzzle }> =>
    page.waitForResponse((r) => r.url().includes('/captcha/challenge') && r.request().method() === 'POST', { timeout: 10_000 }).then(async (r) => (await r.json()) as { challengeId: string; clickText?: ClickTextPuzzle });
  /** 打开点字题所在的页面，点开组件，等到题出来、图画好。 */
  const openClickCaptcha = async (page: Page, url: string): Promise<ClickIssue> => {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
    const coming = nextChallenge(page);
    await page.locator('.ms-captcha-row').click();
    const issue = asClick(await coming);
    await waitCanvasReady(page);
    return issue;
  };
  /** 点「换一题」，等到新题出来。 */
  const refreshCaptcha = async (page: Page): Promise<ClickIssue> => {
    const coming = nextChallenge(page);
    await page.locator('.ms-pop-head button', { hasText: '换一题' }).click();
    const issue = asClick(await coming, '换一题后应仍是一道点字题');
    await waitCanvasReady(page);
    return issue;
  };
  /** 按顺序点击要点的字的正中（offsets 用来故意点偏：第 i 个点加上偏移量）。 */
  /** 字形图上墨迹的重心（题面坐标）。判分要求点在笔画附近，所以「真人」要点在字上，而不是字框的正中。 */
  const inkAim = (g: { x: number; y: number; w: number; h: number; r: number; img: string }): { x: number; y: number } => {
    const png = PNG.sync.read(Buffer.from(g.img.slice(g.img.indexOf(',') + 1), 'base64'));
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (let y = 0; y < png.height; y += 1) {
      for (let x = 0; x < png.width; x += 1) {
        if (png.data[(y * png.width + x) * 4 + 3]! > 128) {
          sx += x;
          sy += y;
          count += 1;
        }
      }
    }
    const nx = count > 0 ? sx / count / png.width : 0.5;
    const ny = count > 0 ? sy / count / png.height : 0.5;
    const dx = (nx - 0.5) * g.w;
    const dy = (ny - 0.5) * g.h;
    const a = (g.r * Math.PI) / 180;
    return { x: g.x + g.w / 2 + dx * Math.cos(a) - dy * Math.sin(a), y: g.y + g.h / 2 + dx * Math.sin(a) + dy * Math.cos(a) };
  };
  /** 按顺序点击要点的字的笔画重心（offsets 用来故意点偏）。 */
  const clickGlyphs = async (
    page: Page,
    issued: { width: number; glyphs: ClickGlyph[] },
    targets: ClickGlyphBox[],
    /**
     * readPauseMs：动第一下之前的「看题」时间。服务端对点字/接力/闪现有 900 毫秒的到达下限
     * （见 shield-core 的 answerTiming.ts），真人会先看清题面再动手，所以默认停一下；
     * 想复现「不看就点」的脚本时传 0。
     */
    opts: { readPauseMs?: number } = {},
  ): Promise<void> => {
    const pause = opts.readPauseMs ?? 320 + Math.random() * 260;
    if (pause > 0) await sleep(pause);
    for (const [i, t] of targets.entries()) {
      const glyph = issued.glyphs.find((g) => g.x === t.x && g.y === t.y && g.w === t.w && g.h === t.h && g.r === t.r);
      const aim = glyph ? inkAim(glyph) : { x: t.x + t.w / 2, y: t.y + t.h / 2 };
      await humanClick(page, await canvasPoint(page, aim.x, aim.y, issued.width));
      if (i < targets.length - 1) await sleep(140 + Math.random() * 220);
    }
  };
  /** 找 3 个肯定不在任何要点的字的范围里的位置（用和服务端同一个判定函数挑），用来故意点错。 */
  const wrongPoints = (issued: ClickTextPuzzle, targets: ClickGlyphBox[]): Array<{ x: number; y: number }> => {
    const far: Array<{ x: number; y: number }> = [];
    for (let y = 8; y < issued.height; y += 8) {
      for (let x = 8; x < issued.width; x += 8) {
        if (targets.every((t) => !pointInGlyph(x, y, t)) && far.every((p) => Math.hypot(p.x - x, p.y - y) > 40)) far.push({ x, y });
      }
    }
    assert.ok(far.length >= 3, '题面上应有能点错的空白处');
    return far.slice(0, 3);
  };
  const clickWrong = async (page: Page, issued: ClickTextPuzzle, targets: ClickGlyphBox[]): Promise<void> => {
    for (const p of wrongPoints(issued, targets)) {
      await humanClick(page, await canvasPoint(page, p.x, p.y, issued.width));
      await sleep(140 + Math.random() * 220);
    }
  };
  /** 这个访客在服务端的失败次数（没失败过就是 0）。 */
  const failCount = async (ip: string): Promise<number> =>
    ((await ctx.db.query('SELECT COALESCE(SUM(count), 0)::int AS n FROM rate_counters WHERE site_id = $1 AND key = $2', [site.site.id, `fail:${ip}`])).rows[0] as { n: number } | undefined)?.n ?? 0;
  /** 清掉连错拦截留下的标记和失败计数，免得影响后面的用例。 */
  const clearFailBlocks = async (): Promise<void> => {
    await ctx.db.query("DELETE FROM used_challenges WHERE site_id = $1 AND id LIKE 'failblock:%'", [site.site.id]);
    await ctx.db.query("DELETE FROM rate_counters WHERE site_id = $1 AND key LIKE 'fail:%'", [site.site.id]);
  };
  /** 数页面发出的验证接口请求。要在打开页面之前挂上。 */
  const countApiCalls = (page: Page): { challenge: number; verify: number } => {
    const counts = { challenge: 0, verify: 0 };
    page.on('request', (r) => {
      if (r.method() !== 'POST') return;
      if (r.url().includes('/captcha/challenge')) counts.challenge += 1;
      else if (r.url().includes('/captcha/verify')) counts.verify += 1;
    });
    return counts;
  };
  /** 等交卷接口的返回：通过（带凭证）/ 没过（带着下一道题）/ 被拦（带还要等多久）。 */
  const nextVerify = (page: Page): Promise<{ success: boolean; error?: string; retryAfterSec?: number; retry?: { challengeId: string; clickText?: ClickTextPuzzle } }> =>
    page.waitForResponse((r) => r.url().includes('/captcha/verify') && r.request().method() === 'POST', { timeout: 10_000 }).then(async (r) => (await r.json()) as { success: boolean; error?: string; retryAfterSec?: number; retry?: { challengeId: string; clickText?: ClickTextPuzzle } });

  // ---------- 蓄力题（S3） ----------

  /** 一次交卷的回应，两种入口归一化：都带着「接下来出示哪道题」，以及过没过、被没被拦。 */
  interface HoldReply {
    success: boolean;
    error?: string;
    retryAfterSec?: number;
    /** 这道题还没做完（下一阶段或下一轮）：接着出示它，不算失败。 */
    nextHold?: HoldPuzzle;
    /** 人机验证组件这条入口：没过、换了新题（shield 入口两种都表现成 interactive，分不出来）。 */
    retryHold?: HoldPuzzle;
  }
  type VerifyVia = 'captcha' | 'shield';
  const nextHoldReply = (page: Page, via: VerifyVia): Promise<HoldReply> =>
    page
      .waitForResponse((r) => r.url().includes(`/${via}/verify`) && r.request().method() === 'POST', { timeout: 15_000 })
      .then(async (r) => {
        const raw = (await r.json()) as Record<string, unknown>;
        if (via === 'captcha') {
          const c = raw as { success?: boolean; error?: string; retryAfterSec?: number; retry?: { hold?: HoldPuzzle }; next?: { hold?: HoldPuzzle } };
          return { success: c.success === true, error: c.error, retryAfterSec: c.retryAfterSec, nextHold: c.next?.hold, retryHold: c.retry?.hold };
        }
        const s = raw as { status?: string; retryAfterSec?: number; challenge?: { hold?: HoldPuzzle } };
        if (s.status === 'pass') return { success: true };
        if (s.status === 'interactive') return { success: false, nextHold: s.challenge?.hold };
        return { success: false, error: s.status === 'blocked' ? 'blocked' : 'invalid', retryAfterSec: s.retryAfterSec };
      });
  /** 打开蓄力题的人机验证组件页面，点开组件，等到题出来。 */
  const openHoldCaptcha = async (page: Page, url: string): Promise<HoldPuzzle> => {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
    const coming = page.waitForResponse((r) => r.url().includes('/captcha/challenge') && r.request().method() === 'POST', { timeout: 10_000 });
    await page.locator('.ms-captcha-row').click();
    const raw = (await (await coming).json()) as { challengeId: string; hold?: HoldPuzzle };
    assert.ok(raw.hold, '应出蓄力题');
    await page.locator('.ms-hold-btn').waitFor({ timeout: 10_000 });
    return raw.hold!;
  };
  /**
   * 打一轮蓄力题：按住按钮，按 mode 决定什么时候松手，返回服务端对「松开」的回应。
   *   human：按住、等指针进入高亮区之后 80–200 毫秒松手（真人样）；
   *   delayMs：只按「delayMs 之前的画面」判断——看到旧画面里指针在区里就松手，模拟延迟这么久的代理。
   * 同时核对页面画出来的指针位置和服务端公式算的是不是同一个（两边各写了一份公式，飘了这里会露出来）。
   */
  const playHoldRound = async (page: Page, hold: HoldPuzzle, mode: { human?: boolean; delayMs?: number }, via: VerifyVia): Promise<HoldReply> => {
    const zone = { from: hold.track.zoneFrom, w: hold.track.zoneWidth };
    const btn = (await page.locator('.ms-hold-btn').boundingBox())!;
    await page.mouse.move(btn.x + btn.width / 2, btn.y + btn.height / 2);
    // 先看一眼题再按：出题后 150 毫秒内按下去会被判「题刚出就按」（真人也来不及）。
    await sleep(280 + Math.random() * 160);
    if (mode.delayMs !== undefined) {
      // 在页面里逐帧记录「画面上指针在哪」，给「看到的是旧画面」用。
      // 必须用字符串：这个脚本经 tsx 运行，传函数的话会被注入 __name 之类的辅助代码，浏览器里没有定义。
      // 循环只装一次、按时间裁剪（只留最近 4 秒）：原来每轮都新装一个循环、又只留 600 条，帧率高的机器上
      // （无头浏览器空闲时 rAF 能到 120 fps 以上）到第 5 次尝试时 600 条已经覆盖不到 1 秒，「1 秒前的画面」永远找不到，
      // 整个用例就在第 5 次卡 15 秒后失败（2026-12-27 单独跑 G2 时 4 次里 3 次）。
      await page.evaluate(`(() => {
        const w = window;
        w.__holdFrames = [];
        if (!w.__holdTickOn) {
          w.__holdTickOn = true;
          const tick = () => {
            const frames = w.__holdFrames;
            const el = document.querySelector('.ms-hold');
            const pos = Number(el && el.getAttribute('data-pos'));
            const now = performance.now();
            if (Number.isFinite(pos)) frames.push([now, pos]);
            const cutoff = now - 4000;
            while (frames.length > 0 && frames[0][0] < cutoff) frames.shift();
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }
      })()`);
    }
    const downReply = nextHoldReply(page, via);
    await page.mouse.down();
    const down = await downReply;
    assert.ok(down.nextHold, `按下之后应回 armed 题：${JSON.stringify(down)}`);
    assert.equal(down.nextHold!.phase, 'armed', `按下之后应是 armed 阶段：${JSON.stringify(down)}`);
    const drawn = (await page.evaluate((atSel: string) => {
      const el = document.querySelector(atSel);
      return el ? { pos: Number(el.getAttribute('data-pos')), at: Number(el.getAttribute('data-at')) } : { pos: Number.NaN, at: Number.NaN };
    }, '.ms-hold')) as { pos: number; at: number };
    const expected = holdPointerAt(hold.track, drawn.at);
    assert.ok(Math.abs(expected - drawn.pos) < 2, `页面上的指针（${drawn.pos}）和服务端公式（${expected.toFixed(1)}）对不上：${JSON.stringify(down)}`);
    const from = zone.from + 2;
    const to = zone.from + zone.w - 2;
    if (mode.delayMs !== undefined) {
      // 等「delayMs 之前的某一帧」里指针在高亮区：这时候松手，等于用旧画面做决定。
      await page.waitForFunction(
        (arg: { from: number; to: number; delayMs: number }) => {
          const frames = (window as unknown as { __holdFrames?: Array<[number, number]> }).__holdFrames ?? [];
          const now = performance.now();
          return frames.some((f) => now - f[0] >= arg.delayMs && f[1] >= arg.from && f[1] <= arg.to);
        },
        { from, to, delayMs: mode.delayMs },
        { timeout: 15_000, polling: 50 },
      );
    } else {
      // 先按住一会儿再去等进区：保证是真的「按住」，不是一按一松。
      await sleep(350 + Math.random() * 150);
      await page.waitForFunction(
        (arg: { from: number; to: number }) => {
          const el = document.querySelector('.ms-hold');
          const pos = Number(el?.getAttribute('data-pos'));
          return Number.isFinite(pos) && pos >= arg.from && pos <= arg.to;
        },
        { from, to },
        { timeout: 15_000, polling: 'raf' },
      );
      await sleep(80 + Math.random() * 120);
    }
    const upReply = nextHoldReply(page, via);
    await page.mouse.up();
    return upReply;
  };
  /** 打完一整道蓄力题（最多三轮）。中途没过就带着新题回来；failed 表示这一次尝试没通过。 */
  const playHoldChain = async (page: Page, first: HoldPuzzle, mode: { human?: boolean; delayMs?: number }, via: VerifyVia): Promise<{ rounds: number; reply: HoldReply; failed: boolean }> => {
    let hold = first;
    for (let round = 1; round <= 3; round += 1) {
      const reply = await playHoldRound(page, hold, mode, via);
      if (reply.success) return { rounds: round, reply, failed: false };
      if (reply.retryHold) return { rounds: round, reply, failed: true };
      if (!reply.nextHold) return { rounds: round, reply, failed: true };
      hold = reply.nextHold;
    }
    throw new Error('一轮蓄力题转的圈数太多');
  };

  // ---------- 接力题（S6）与闪现题（S4） ----------

  /** 一次取题或交卷的原始回应。 */
  interface RawChallenge {
    challengeId: string;
    kind?: string;
    clickText?: ClickTextPuzzle;
    chain?: ChainPuzzle;
    flash?: FlashPuzzle;
  }
  interface CaptchaReply {
    success: boolean;
    error?: string;
    retryAfterSec?: number;
    /** 没过时换的新题。 */
    retry?: RawChallenge;
    /** 多步题还没做完时的下一步。 */
    next?: RawChallenge;
  }
  const nextIssueRaw = (page: Page): Promise<RawChallenge> =>
    page.waitForResponse((r) => r.url().includes('/captcha/challenge') && r.request().method() === 'POST', { timeout: 10_000 }).then(async (r) => (await r.json()) as RawChallenge);
  const nextCaptchaReply = (page: Page): Promise<CaptchaReply> =>
    page.waitForResponse((r) => r.url().includes('/captcha/verify') && r.request().method() === 'POST', { timeout: 20_000 }).then(async (r) => (await r.json()) as CaptchaReply);
  const nextReveal = (page: Page): Promise<{ revealsLeft?: number; revealsMax?: number; deadline?: number; error?: string }> =>
    page.waitForResponse((r) => r.url().includes('/captcha/reveal') && r.request().method() === 'POST', { timeout: 15_000 }).then(async (r) => (await r.json()) as { revealsLeft?: number; revealsMax?: number; deadline?: number; error?: string });
  /** 打开某个题型的组件页面，点开组件，等题面和字都出来（ready 是提示行里会出现的那句话）。 */
  const openKindCaptcha = async (page: Page, url: string, ready: RegExp): Promise<RawChallenge> => {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
    const coming = nextIssueRaw(page);
    await page.locator('.ms-captcha-row').click();
    const issue = await coming;
    await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
    await page.waitForFunction((source: string) => new RegExp(source).test(document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? ''), ready.source, { timeout: 10_000 });
    return issue;
  };
  /** 这个编号封存的答案（只给测试看：相当于看图认出了字）。 */
  const sealedOf = (id: string) => {
    const sealed = openPuzzle(id, puzzleKey);
    assert.ok(sealed, `解不开这道题：${id.slice(0, 12)}…`);
    return sealed!;
  };
  const chainTargets = (id: string): ClickGlyphBox[] => {
    const sealed = sealedOf(id);
    assert.ok(sealed.k === 'chain', '应为接力题');
    return sealed.targets;
  };
  const flashTargets = (id: string): ClickGlyphBox[] => {
    const sealed = sealedOf(id);
    assert.ok(sealed.k === 'flash', '应为闪现题');
    return sealed.targets;
  };
  const boxCenter = (box: ClickGlyphBox): { x: number; y: number } => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

  try {
    mkdirSync(SHOTS, { recursive: true });
    const base = `${apiOrigin}/s/e2e-demo`;

    await run('A 整站代理：无感验证后进入源站', async () => {
      const { page, logs } = await newPage();
      const t0 = Date.now();
      await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
      // 难度调得很低时，验证页几毫秒就过去了，DOM 里不一定抓得到。所以不要求看见它，用服务端的事件来确认确实验证过。
      await page.locator('#origin-home').waitFor({ timeout: 20_000 }).catch(() => {
        throw new Error('没有进入源站首页');
      });
      const ms = Date.now() - t0;
      assert.equal(await page.evaluate(() => (window as unknown as { __originJs?: boolean }).__originJs), true, '子资源（脚本）应正常加载');
      // 按完整的访问地址查 Cookie：令牌的路径是 /s/<slug>，只按域名查会被路径过滤掉。
      const clear = (await page.context().cookies([`${base}/`])).find((c) => c.name === '__mshield_clearance');
      assert.ok(clear && clear.httpOnly, '应写入 HttpOnly 的通行令牌 Cookie');
      assert.equal(clear!.path, '/s/e2e-demo');
      await shield.recorder.flush();
      const events = body<{ items: Array<{ kind: string; action: string; reasons: string[]; path: string | null; challenge: { type: string; outcome: string } | null }> }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?limit=50`)).items;
      assert.ok(events.some((e) => e.kind === 'request' && e.action === 'silent' && e.path === '/'), '应有一次无感验证的请求事件');
      assert.ok(events.some((e) => e.kind === 'challenge' && e.challenge?.outcome === 'passed'), '应有验证通过的事件');
      await page.goto(`${base}/admin/`, { waitUntil: 'load' });
      await page.locator('#origin-admin').waitFor({ timeout: 10_000 }).catch(() => {
        throw new Error('带令牌打开第二个页面时没有进入源站');
      });
      assertClean(logs);
      await page.context().close();
      return `首次进入耗时 ${ms} ms，脚本版本 ${build}`;
    });

    await run('B 整站代理：滑块验证（真人样的拖动）', async () => {
      await emergencySlider();
      const { page, logs } = await newPage();
      try {
        await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
        await solvePageSlider(page);
        await page.locator('#origin-home').waitFor({ timeout: 20_000 });
        assertClean(logs);
        return '拖动一次通过';
      } finally {
        await page.context().close();
        await normalPolicy();
      }
    });

    await run('B2 整站代理：点字验证（真人样的点击）', async () => {
      await emergencyClickText();
      const { page, logs } = await newPage();
      try {
        await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
        await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
        // 验证页把题目直接写在页面配置里（不用再请求一次）。
        const config = JSON.parse((await page.locator('#mshield-config').textContent()) ?? '{}') as { step?: { challenge?: { challengeId?: string; clickText?: ClickTextPuzzle } } };
        const shown = config.step?.challenge;
        assert.ok(shown?.challengeId && shown.clickText, '页面里应有点字题');
        const sealed = openPuzzle(shown.challengeId, puzzleKey);
        assert.ok(sealed && sealed.k === 'click', '应为点字题');
        await waitCanvasReady(page);
        assert.equal(await page.locator('.ms-pop-head').count(), 1, '验证页上只有一个标题行');
        await shot(page, 'shield-page-click-text');
        await sleep(300 + Math.random() * 300);
        await clickGlyphs(page, shown.clickText, sealed.targets);
        await page.locator('#origin-home').waitFor({ timeout: 20_000 });
        assertClean(logs);
        return `按顺序点击「${shown.clickText.prompt.join('')}」后进入源站`;
      } finally {
        await page.context().close();
        await normalPolicy();
      }
    });

    await run('C1 人机验证组件：滑块', async () => {
      const { page, logs } = await newPage();
      await page.goto(`${originUrl}/captcha-demo`, { waitUntil: 'domcontentloaded' });
      await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
      const challenge = page.waitForResponse((r) => r.url().includes('/captcha/challenge') && r.request().method() === 'POST', { timeout: 10_000 });
      await page.locator('.ms-captcha-row').click();
      const issued = (await (await challenge).json()) as { challengeId: string; slider?: { bw: number } };
      const sealed = openPuzzle(issued.challengeId, puzzleKey);
      assert.ok(sealed && sealed.k === 'slider', '应出滑块题');
      await page.locator('.ms-thumb').waitFor({ timeout: 10_000 });
      await sleep(300);
      const thumb = (await page.locator('.ms-thumb').boundingBox())!;
      const width = (await page.locator('.ms-slider').boundingBox())!.width;
      await humanDrag(page, { x: thumb.x + thumb.width / 2, y: thumb.y + thumb.height / 2 }, (sealed.x * width) / issued.slider!.bw);
      await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
      const token = await page.locator('input[name="mshield-captcha-response"]').inputValue();
      assert.ok(token.length > 40, '隐藏字段里应有凭证');
      assert.equal(verifyToken({ token, secret, type: 'captcha', siteKey, ipPrefix: null, uaHash: undefined }).ok, true, '凭证能用站点密钥离线校验');
      const check = await fetch(`${apiOrigin}/shield/api/v1/captcha/siteverify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret, response: token }) });
      assert.equal(((await check.json()) as { success: boolean }).success, true);
      assertClean(logs);
      await page.context().close();
      return '验证成功，凭证通过 siteverify';
    });

    await run('C1b 人机验证组件：右下角是 logo + 「M-Shield」链接，指向脚本所在的网站，新标签页打开', async () => {
      const { page, logs } = await newPage();
      const calls = countApiCalls(page);
      await page.goto(`${originUrl}/captcha-click`, { waitUntil: 'domcontentloaded' });
      await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
      const mark = page.locator('.ms-captcha-logo svg.ms-captcha-mark');
      await mark.waitFor({ timeout: 5_000 });
      const markBox = (await mark.boundingBox())!;
      assert.deepEqual([Math.round(markBox.width), Math.round(markBox.height)], [24, 24], 'logo 是 24×24 的内联 SVG');
      assert.equal(await page.locator('.ms-captcha-logo svg').count(), 1, 'logo 只有一段内联 SVG（不多发一个图片请求）');
      assert.equal(await page.locator('.ms-captcha-logo img').count(), 0, '没有用外部图片');
      // 靠右：在整行的右半边。
      const rowBox = (await page.locator('.ms-captcha-row').boundingBox())!;
      assert.ok(markBox.x > rowBox.x + rowBox.width / 2, `logo 应在靠右区域：logo 左边 ${markBox.x}，行 ${rowBox.x}+${rowBox.width}`);

      const brand = page.locator('.ms-captcha-logo a.ms-captcha-brand');
      const href = (await brand.getAttribute('href')) ?? '';
      assert.equal(new URL(href).origin, new URL(apiOrigin).origin, `「M-Shield」默认指向脚本自己所在的网站：${href}`);
      assert.equal(await brand.getAttribute('target'), '_blank');
      assert.equal(await brand.getAttribute('rel'), 'noopener noreferrer');
      assert.equal((await brand.getAttribute('aria-label')) ?? '', 'M-Shield 人机验证，由 M-Shield 提供', '整块链接要有给读屏的说明');
      // 小字是真链接（不是 span）：隐私、帮助都在官网下面。
      const small = page.locator('.ms-captcha-links a');
      assert.deepEqual(await small.allTextContents(), ['隐私', '帮助']);
      assert.equal(await small.nth(0).getAttribute('href'), `${href}/privacy`);
      assert.equal(await small.nth(1).getAttribute('href'), `${href}/help`);
      assert.equal(await small.nth(0).getAttribute('target'), '_blank');
      // 点「M-Shield」：新标签页打开官网，而且不该顺带触发人机验证（事件冒泡被拦在品牌块上）。
      const [popup] = await Promise.all([page.waitForEvent('popup'), brand.click()]);
      await popup.waitForLoadState('domcontentloaded').catch(() => undefined);
      assert.equal(popup.url().replace(/\/+$/, ''), href.replace(/\/+$/, ''), `新标签页打开的应是官网首页：${popup.url()}`);
      await popup.close();
      assert.equal(calls.challenge, 0, '点品牌链接不该触发验证');
      assert.equal(await page.locator('.ms-captcha.is-running, .ms-captcha.is-done').count(), 0, '组件还停在初始状态');
      await shot(page, 'captcha-brand');
      // 手机宽度：品牌块缩在右边，不压到文字上。
      await page.setViewportSize({ width: 360, height: 720 });
      await page.waitForTimeout(150);
      const textBox = (await page.locator('.ms-captcha-text').boundingBox())!;
      const logoBox = (await page.locator('.ms-captcha-logo').boundingBox())!;
      assert.ok(textBox.x + textBox.width <= logoBox.x + 1, `窄屏下文字不该顶到品牌块：文字到 ${textBox.x + textBox.width}，品牌从 ${logoBox.x} 开始`);
      await shot(page, 'captcha-brand-narrow');
      assertClean(logs);
      await page.context().close();
      return `logo 24×24 靠右，链接指向 ${href}，点开新标签页`;
    });

    await run('C2 人机验证组件：点字（壁纸背景、彩色字，按坐标点击）', async () => {
      const { page, logs } = await newPage();
      await visitorIp(page, '203.0.113.252');
      const { issued, targets } = await openClickCaptcha(page, `${originUrl}/captcha-click`);
      // 题面：壁纸做底、字有多种颜色；要点的字都在题面里。（画布上画的是跨域图片，浏览器不允许页面脚本读像素，
      // 所以「画出来了」靠提示语判断——图片全部加载并画完之后提示语才会变成「按顺序点击」；观感靠截图复核。）
      assert.ok(issued.background.url.includes('/shield/assets/puzzles/'), '背景是壁纸');
      assert.ok(new Set(issued.glyphs.map((g) => g.color)).size >= 3, '字不止一种颜色');
      // 字形是出题时逐题变形过的 PNG，直接放在题目里（data URL），不再发图集地址和格子坐标。
      // 这样同一个字每道题的图都不一样，别人把图集认一遍建「图 → 字」对照表没用。
      for (const g of issued.glyphs) {
        assert.match(g.img, /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
        assert.equal(g.ox, undefined, '不再发图集坐标');
        const png = PNG.sync.read(Buffer.from(g.img.slice(g.img.indexOf(',') + 1), 'base64'));
        assert.ok(png.width >= 112 && png.width <= 160 && png.height >= 112 && png.height <= 160, `字形尺寸 ${png.width}×${png.height}`);
      }
      assert.equal(new Set(issued.glyphs.map((g) => g.img)).size, issued.glyphs.length, '一道题里的字形图各不相同');
      assert.equal(await page.locator('.ms-pop-head').count(), 1, '只有一个标题行（题目自己不再画标题）');
      assert.equal(await page.locator('.ms-pop-head b').textContent(), '点字验证');
      assert.equal(await page.locator('.ms-click-foot button').isDisabled(), true, '还没点的时候「撤销」不可用');
      await shot(page, 'click-text');
      // 故意点不该点的字（干扰字）：点不准必须不过，而且换一道新题。2026-12-22 用户反馈「没点到也过」，这条就是防它回潮的。
      const isTarget = (g: (typeof issued.glyphs)[number]): boolean => targets.some((t) => t.x === g.x && t.y === g.y && t.w === g.w && t.h === g.h && t.r === g.r);
      const decoys = issued.glyphs.filter((g) => !isTarget(g));
      assert.ok(decoys.length >= 3, `题面上应有不少于 3 个干扰字：${decoys.length}`);
      const wrongRun = nextVerify(page);
      await sleep(200);
      for (const g of decoys.slice(0, 3)) {
        await humanClick(page, await canvasPoint(page, g.x + g.w / 2, g.y + g.h / 2, issued.width));
        await sleep(140 + Math.random() * 200);
      }
      const wrong = await wrongRun;
      assert.equal(wrong.success, false, '点干扰字必须不通过');
      assert.equal(await page.locator('.ms-captcha.is-done').count(), 0, '点错了不能打勾');
      assert.ok(wrong.retry?.clickText, '没过时换一道新题');
      const retry = asClick({ challengeId: wrong.retry.challengeId, clickText: wrong.retry.clickText }, '没过时换一道新题');
      await waitCanvasReady(page);
      await sleep(400 + Math.random() * 300);
      await clickGlyphs(page, retry.issued, retry.targets);
      await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
      await shot(page, 'click-text-done');
      const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
      assert.ok(token && token.length > 40);
      assertClean(logs);
      await page.context().close();
      return `点干扰字没过、换题后按顺序点击「${retry.issued.prompt.join('')}」通过，题面 ${issued.width}×${issued.height}，${issued.glyphs.length} 个字 ${new Set(issued.glyphs.map((g) => g.color)).size} 种颜色`;
    });

    await run('C3 人机验证组件：点字「换一题」有反应，且不计入失败', async () => {
      const IP = '203.0.113.253';
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      const calls = countApiCalls(page);
      const first = await openClickCaptcha(page, `${originUrl}/captcha-click`);
      // 图加载好之后换一题。
      const second = await refreshCaptcha(page);
      assert.notEqual(second.challengeId, first.challengeId, '换一题后应是一道新题');
      const firstImages = new Set(first.issued.glyphs.map((g) => g.img));
      assert.equal(second.issued.glyphs.filter((g) => firstImages.has(g.img)).length, 0, '换一题后每个字的图都变了（字形逐题变形）');
      await shot(page, 'click-text-refreshed');
      await sleep(300 + Math.random() * 200);
      // 点了两个字、做到一半时换一题：已点的圆圈应清掉，出一道新题。
      await humanClick(page, await canvasPoint(page, second.targets[0]!.x + second.targets[0]!.w / 2, second.targets[0]!.y + second.targets[0]!.h / 2, second.issued.width));
      await sleep(150);
      const third = await refreshCaptcha(page);
      assert.notEqual(third.challengeId, second.challengeId, '再换一题仍是新题');
      assert.equal(await page.locator('.ms-canvas').count(), 1, '题面上只有一个画布（旧题已撤掉）');
      assert.match((await page.locator('.ms-hint').textContent()) ?? '', /^按顺序点击 3 个/, '新题从头开始');
      assert.equal(calls.verify, 0, '换一题不交卷');
      assert.equal(calls.challenge, 3, '每次换一题取一道新题');
      assert.equal(await failCount(IP), 0, '换一题不计入失败次数');
      await sleep(300 + Math.random() * 200);
      await clickGlyphs(page, third.issued, third.targets);
      await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
      assertClean(logs);
      await page.context().close();
      return `换了两次题都出了新题（做到一半换题也行），之后点「${third.issued.prompt.join('')}」通过`;
    });

    await run('C4 人机验证组件：连错五次 → 验证失败 + 10 分钟倒计时，别的访客不受影响', async () => {
      const IP = '203.0.113.250';
      await clearFailBlocks();
      try {
        const { page, logs } = await newPage();
        await visitorIp(page, IP);
        const calls = countApiCalls(page);
        let issue = await openClickCaptcha(page, `${originUrl}/captcha-click`);
        let wait = 0;
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          await sleep(300 + Math.random() * 200);
          const verified = nextVerify(page);
          await clickWrong(page, issue.issued, issue.targets);
          const result = await verified;
          assert.equal(result.success, false);
          assert.equal(await failCount(IP), attempt, `第 ${attempt} 次连错`);
          if (attempt < 5) {
            // 前四次：只是这一题没过，服务端在同一个响应里带着下一道题，组件直接换题让访客接着做。
            assert.equal(result.error, 'wrong-answer');
            assert.equal(result.retryAfterSec, undefined, '还没到上限时不限时');
            assert.ok(result.retry?.clickText, '没过时带着下一道题');
            issue = asClick({ challengeId: result.retry.challengeId, clickText: result.retry.clickText }, '没过时带着下一道题，且仍是点字（不变成滑块）');
            await waitCanvasReady(page);
          } else {
            assert.equal(result.error, 'blocked', '第五次连错：验证失败');
            wait = result.retryAfterSec ?? 0;
            assert.ok(wait > 500 && wait <= 600, `告诉客户端还要等约 10 分钟：${wait}`);
          }
        }
        assert.equal(calls.challenge, 1, '五次用的是服务端接连给出的题，只取题一次');
        await page.locator('.ms-captcha.is-blocked').waitFor({ timeout: 10_000 });
        const text = (await page.locator('.ms-captcha-text').textContent()) ?? '';
        const sub0 = (await page.locator('.ms-captcha-sub').textContent()) ?? '';
        assert.equal(text, '验证失败');
        assert.match(sub0, /^10 分钟后可以重试$|^9 分 \d+ 秒后可以重试$/, `应显示约 10 分钟的倒计时：${sub0}`);
        await sleep(1300);
        const sub1 = (await page.locator('.ms-captcha-sub').textContent()) ?? '';
        assert.notEqual(sub1, sub0, '倒计时在走');
        await shot(page, 'click-text-blocked');
        // 拦截期间点组件不会再发请求。
        const before = { ...calls };
        await page.locator('.ms-captcha-row').click();
        await sleep(500);
        assert.deepEqual(calls, before, '拦截期间点组件不再取题、不交卷');
        // 服务端也拒绝给这个访客出题，并告诉客户端还要等多久。
        const denied = await page.evaluate(async ({ url, sitekey }: { url: string; sitekey: string }) => {
          const res = await fetch(`${url}/shield/api/v1/captcha/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sitekey, kind: 'click-text' }) });
          return { status: res.status, body: await res.json() };
        }, { url: apiOrigin, sitekey: siteKey });
        assert.equal(denied.status, 403);
        const err = (denied.body as { error: { code: string; message?: string }; retryAfterSec?: number }).error;
        const deniedWait = (denied.body as { retryAfterSec?: number }).retryAfterSec;
        assert.equal(err.code, 'blocked');
        assert.match(err.message ?? '', /请 10 分钟后再试。$/, `提示语里说清楚要等多久：${err.message}`);
        assert.ok(deniedWait !== undefined && deniedWait > 500 && deniedWait <= wait, `取题被拒时也带上还要等多久：${deniedWait}`);
        // 别的访客（另一个 IP）照常能取题。
        const other = await app.inject({ method: 'POST', url: '/shield/api/v1/captcha/challenge', headers: { ...BROWSER_HEADERS, 'x-forwarded-for': '203.0.113.251', 'content-type': 'application/json' }, payload: { sitekey: siteKey, kind: 'click-text' } });
        assert.equal(other.statusCode, 200, `别的访客应能取题：${other.body}`);
        assertClean(logs);
        await page.context().close();
        return `第五次连错后显示「验证失败 · ${sub0}」且倒计时在走；同一访客再取题被拒（${err.message}，还要等 ${deniedWait} 秒），别的访客照常`;
      } finally {
        await clearFailBlocks();
      }
    });

    /**
     * 「会截图点击的代理」打点字题：它知道答案（直接读封存的目标框，相当于看图认出了字），按指定的方式点，连做三次。
     * 返回三次交卷的错误码，以及服务端事件里记下的 click.* 信号（每次尝试一条）。
     * 用独立的访客 IP：失败计数和连错拦截不连累别的场景。
     */
    const agentScenario = async (
      ip: string,
      click: (page: Page, target: { x: number; y: number }) => Promise<void>,
      opts: { reaction: number; gap: number },
    ): Promise<{ errors: Array<string | undefined>; signals: string[][]; blocked: string }> => {
      await clearFailBlocks();
      try {
        const { page, logs } = await newPage();
        await visitorIp(page, ip);
        let issue = await openClickCaptcha(page, `${originUrl}/captcha-click`);
        // 打开组件时鼠标停在组件那一行上，代理从这里开始挪。
        const row = (await page.locator('.ms-captcha-row').boundingBox())!;
        pointer = { x: row.x + row.width / 2, y: row.y + row.height / 2 };
        const results: Array<{ success: boolean; error?: string; retryAfterSec?: number }> = [];
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          await sleep(opts.reaction);
          const verified = nextVerify(page);
          for (const [i, t] of issue.targets.entries()) {
            await click(page, await canvasPoint(page, t.x + t.w / 2, t.y + t.h / 2, issue.issued.width));
            if (i < issue.targets.length - 1) await sleep(opts.gap);
          }
          const result = await verified;
          results.push(result);
          if (result.retry?.clickText) {
            issue = asClick({ challengeId: result.retry.challengeId, clickText: result.retry.clickText }, '没过时带着下一道题，且仍是点字');
            await waitCanvasReady(page);
          }
        }
        await page.locator('.ms-captcha.is-blocked').waitFor({ timeout: 10_000 });
        const text = (await page.locator('.ms-captcha-text').textContent()) ?? '';
        const sub = (await page.locator('.ms-captcha-sub').textContent()) ?? '';
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assertClean(logs);
        await shot(page, 'agent-blocked');
        await page.context().close();
        // 服务端这边：三次尝试各记了一条验证事件，看里面命中的 click.* 信号。
        await shield.recorder.flush();
        const ev = await app.inject({ method: 'GET', url: `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=50`, headers: { cookie: ctx.a.cookie } });
        const events = (ev.statusCode === 200 ? (ev.json() as { items: EventLike[] }).items : []).filter((e) => e.kind === 'challenge');
        const signals = events.map((e) => e.trace.signals.filter((s) => s.hit && s.key.startsWith('click.')).map((s) => `${s.key}：${s.detail ?? ''}`));
        return {
          errors: results.map((r) => r.error),
          signals,
          blocked: `${text} · ${sub} · 凭证 ${token ? '有' : '无'} · 前四次 retryAfterSec ${results.slice(0, 4).map((r) => r.retryAfterSec).join('/')} · 第五次 retryAfterSec ${results[4]!.retryAfterSec}`,
        };
      } finally {
        await clearFailBlocks();
      }
    };

    await run('F1 会截图点击的代理（最粗率）：知道答案、瞬移到字框正中就点、间隔固定 800 毫秒、题目一出来 300 毫秒就点 → 五次都不过，被限流', async () => {
      const { errors, signals, blocked } = await agentScenario('203.0.113.240', teleportClick, { reaction: 300, gap: 800 });
      assert.deepEqual(errors, ['unhuman', 'unhuman', 'unhuman', 'unhuman', 'blocked'], `五次交卷的结果：${JSON.stringify(errors)}`);
      assert.equal(signals.length, 5, `应有五次验证事件：${JSON.stringify(signals)}`);
      for (const [i, hits] of signals.entries()) {
        assert.equal(hits.some((h) => h.startsWith('click.wrong')), false, `第 ${i + 1} 次位置都点对了，不该记「点错」：${JSON.stringify(hits)}`);
        const trail = hits.find((h) => h.startsWith('click.trail')) ?? '';
        assert.match(trail, /题目出来 \d+ 毫秒就点了第一次/, `第 ${i + 1} 次：${trail}`);
        assert.match(trail, /指针几乎没有移动（[01] 个采样）/, `第 ${i + 1} 次：${trail}`);
        // 「点击间隔几乎一样」只记录、不单独定罪，受计时抖动影响时有时无（F2 里也只观察不断言）。
      }
      assert.match(blocked, /^验证失败 · /);
      assert.match(blocked, /凭证 无/, '没有拿到凭证');
      return `五次交卷 ${errors.join('/')}；每次命中的 click.* 信号：${signals.map((hits) => hits.map((h) => h.replace(/^click\.trail：/, '')).join(' | ')).join(' ‖ ')}；界面：${blocked}`;
    });

    await run('F2 会截图点击的代理（像人一点）：知道答案、沿直线匀速挪 16 步再点、间隔固定、反应 700 毫秒 → 仍被拦', async () => {
      const { errors, signals, blocked } = await agentScenario('203.0.113.241', linearClick, { reaction: 700, gap: 250 });
      let rhythmSeen = 0;
      assert.deepEqual(errors, ['unhuman', 'unhuman', 'unhuman', 'unhuman', 'blocked'], `五次交卷的结果：${JSON.stringify(errors)}`);
      assert.equal(signals.length, 5, `应有五次验证事件：${JSON.stringify(signals)}`);
      for (const [i, hits] of signals.entries()) {
        const trail = hits.find((h) => h.startsWith('click.trail')) ?? '';
        assert.doesNotMatch(trail, /就点了第一次|几乎没有移动|瞬移/, `第 ${i + 1} 次反应时间够、也有移动，不该命中 a、b：${trail}`);
        assert.match(trail, /笔直的线/, `第 ${i + 1} 次应命中 d 笔直：${trail}`);
        assert.match(trail, /匀速挪过去/, `第 ${i + 1} 次应命中 e 匀速：${trail}`);
        // 「点击间隔几乎一样」只记录、不单独定罪（单独定罪会误伤真人），而且受计时抖动影响时有时无，所以只观察、不断言。
        rhythmSeen += /点击间隔几乎一样/.test(trail) ? 1 : 0;
      }
      assert.match(blocked, /^验证失败 · /);
      assert.match(blocked, /凭证 无/, '没有拿到凭证');
      return `五次交卷 ${errors.join('/')}；每次命中的 click.* 信号：${signals.map((hits) => hits.map((h) => h.replace(/^click\.trail：/, '')).join(' | ')).join(' ‖ ')}；另外观察到「点击间隔几乎一样」${rhythmSeen} 次；界面：${blocked}`;
    });

    await run('G1 蓄力题（真人样）：按住、指针进入高亮区后 80–200 毫秒松手，连过三轮拿到凭证', async () => {
      const IP = '203.0.113.242';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        const hold = await openHoldCaptcha(page, `${originUrl}/captcha-hold`);
        await shot(page, 'hold-first-round');
        const { rounds, reply, failed } = await playHoldChain(page, hold, { human: true }, 'captcha');
        assert.equal(failed, false, `真人样不该失败：${JSON.stringify(reply)}`);
        assert.equal(rounds, 3, `应打满三轮：${JSON.stringify(reply)}`);
        assert.equal(reply.success, true, JSON.stringify(reply));
        await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assert.ok(token.length > 40, '应拿到凭证');
        // 这个用例把访客 IP 伪装成 203.0.113.242，凭证绑在 203.0.113.0/24 上。
        assert.equal(verifyToken({ token, secret, type: 'captcha', siteKey, ipPrefix: '203.0.113.0/24', uaHash: undefined }).ok, true, '凭证能离线校验');
        assert.equal(await failCount(IP), 0, '真人样的一次都没失败');
        assertClean(logs);
        await shot(page, 'hold-done');
        return `三轮都过（按住、进区后松手），凭证可用`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    await run('G2 蓄力题：延迟 1 秒的代理（只按 1 秒前的画面判断）五次都不过，被限流', async () => {
      const IP = '203.0.113.243';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        let hold = await openHoldCaptcha(page, `${originUrl}/captcha-hold`);
        const attempts: Array<{ rounds: number; error?: string; success: boolean }> = [];
        /** 某一次尝试中途断了（等不到服务端回应之类）时的原因。带上它，偶发失败时才看得出是脚本的问题还是服务端的问题。 */
        let interrupted = '';
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          // 前几轮失败之后组件可能已经进入限流态（服务端按失败次数拦），这时没有「按住」可做了。
          if ((await page.locator('.ms-captcha.is-blocked').count()) > 0) break;
          let played: Awaited<ReturnType<typeof playHoldChain>>;
          try {
            played = await playHoldChain(page, hold, { delayMs: 1000 }, 'captcha');
          } catch (err) {
            // 兜底：等不到下一轮（组件已经变成「验证失败」）也算被拦住，不让整个用例超时。
            // 顺手把卡住那一刻的页面状态记下来：指针停在哪、帧记录了多少、组件显示什么。偶发失败时靠它定位。
            const stuck = await page
              .evaluate(() => {
                const frames = (window as unknown as { __holdFrames?: Array<[number, number]> }).__holdFrames ?? [];
                const holds = [...document.querySelectorAll('.ms-hold')].map((el) => ({ pos: el.getAttribute('data-pos'), at: el.getAttribute('data-at'), phase: el.getAttribute('data-phase'), shown: el.getClientRects().length > 0 }));
                return { holds, dateNow: Date.now(), frames: frames.length, firstFrame: frames[0], lastFrames: frames.slice(-3), now: performance.now(), text: (document.querySelector('.ms-captcha')?.textContent ?? '').slice(0, 160) };
              })
              .catch(() => null);
            interrupted = `${err instanceof Error ? err.message.split('\n')[0] : String(err)}；这次尝试的轨道 ${JSON.stringify(hold.track)}；卡住时 ${JSON.stringify(stuck)}`;
            break;
          }
          attempts.push({ rounds: played.rounds, error: played.reply.error, success: played.reply.success });
          if (played.reply.success) break;
          const next = played.reply.retryHold ?? played.reply.nextHold;
          if (!next) break;
          hold = next;
        }
        assert.ok(attempts.length >= 3, `至少尝试三次：${JSON.stringify(attempts)}；中断原因：${interrupted}`);
        assert.equal(attempts.filter((a) => a.success).length, 0, `1 秒延迟的代理不该过：${JSON.stringify(attempts)}`);
        // 诊断用：这个场景依赖服务端按失败次数限流，偶发失败时要能看出每次尝试服务端回了什么。
        console.log(`        G2 尝试：${attempts.length} 次 ${JSON.stringify(attempts.map((a) => ({ rounds: a.rounds, error: a.error, success: a.success })))}；失败计数 ${await failCount(IP)}${interrupted ? `；中断：${interrupted}` : ''}`);
        await page.locator('.ms-captcha.is-blocked').waitFor({ timeout: 10_000 }).catch(async (err: unknown) => {
          throw new Error(`五次尝试之后没有进入限流态（${err instanceof Error ? err.message.split('\n')[0] : String(err)}）：${attempts.length} 次尝试 ${JSON.stringify(attempts)}；失败计数 ${await failCount(IP)}${interrupted ? `；最后一次尝试中断：${interrupted}` : ''}`);
        });
        assert.ok((await failCount(IP)) >= 3, '失败计数至少三次');
        const sub = (await page.locator('.ms-captcha-sub').textContent()) ?? '';
        assert.match(sub, /^10 分钟后可以重试$|^9 分 \d+ 秒后可以重试$/, `应显示约 10 分钟的倒计时：${sub}`);
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assert.equal(token, undefined, '没有拿到凭证');
        assertClean(logs);
        await shot(page, 'hold-agent-blocked');
        return `${attempts.length} 次尝试分别在 ${attempts.map((a) => `第 ${a.rounds} 轮`).join('、')} 失败，界面：验证失败 · ${sub}`;
      } finally {
        await page.context().clearCookies().catch(() => undefined);
        await page.context().close();
        await clearFailBlocks();
      }
    });

    await run('G3 蓄力题：延迟 300 毫秒的代理（不计入验收，只记录通过率）', async () => {
      const IP = '203.0.113.244';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        let hold = await openHoldCaptcha(page, `${originUrl}/captcha-hold`);
        const log: string[] = [];
        let passed = 0;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const played = await playHoldChain(page, hold, { delayMs: 300 }, 'captcha');
          log.push(`第 ${attempt} 次：${played.rounds} 轮${played.reply.success ? '通过' : `没过（${played.reply.error ?? '?'}）`}`);
          if (played.reply.success) {
            passed += 1;
            break;
          }
          const next = played.reply.retryHold ?? played.reply.nextHold;
          if (!next) break;
          hold = next;
        }
        assert.ok(log.length >= 1, '至少要打完一次尝试');
        assertClean(logs);
        // 这一档不设「挡住」的目标（设计文档 6.5）：窗口要吸收真人的反应时间，就一定放得过它。
        return `300 毫秒档：${log.join('，')}`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    await run('G4 整站代理的验证页：蓄力题也能做完（flow.ts 按题型分发）', async () => {
      await emergencyHold();
      const { page, logs } = await newPage();
      try {
        await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
        await page.locator('.ms-hold-btn').waitFor({ timeout: 10_000 });
        const config = JSON.parse((await page.locator('#mshield-config').textContent()) ?? '{}') as { step?: { challenge?: { hold?: HoldPuzzle } } };
        const hold = config.step?.challenge?.hold;
        assert.ok(hold, '页面配置里应有蓄力题');
        const { rounds, reply } = await playHoldChain(page, hold!, { human: true }, 'shield');
        assert.equal(reply.success, true, JSON.stringify(reply));
        assert.equal(rounds, 3);        await page.locator('#origin-home').waitFor({ timeout: 20_000 });
        assertClean(logs);
        return '三轮都过，进入源站';
      } finally {
        await page.context().close();
        await normalPolicy();
      }
    });

    await run('G5 蓄力题：访客开了「减少动态效果」→ 自动改出点字题', async () => {
      const { page, logs } = await newPage();
      await page.emulateMedia({ reducedMotion: 'reduce' });
      try {
        await page.goto(`${originUrl}/captcha-hold`, { waitUntil: 'domcontentloaded' });
        await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
        const asked: string[] = [];
        page.on('request', (r) => {
          if (r.method() === 'POST' && r.url().includes('/captcha/challenge')) asked.push(String((r.postDataJSON() as { kind?: string } | null)?.kind ?? ''));
        });
        await page.locator('.ms-captcha-row').click();
        // 第一道是蓄力题，网页这边看到访客开了减少动态效果，再要一道点字题。
        await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
        assert.equal(await page.locator('.ms-hold-btn').count(), 0, '不该出示蓄力题');
        assert.deepEqual(asked, ['hold', 'click-text'], `两次取题的题型：${JSON.stringify(asked)}`);
        assertClean(logs);
        return '蓄力题换成了点字题';
      } finally {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.context().close();
      }
    });

    await run('G6 蓄力题：只用键盘（Tab 到按钮、按住空格、进区后松开）也能过', async () => {
      const IP = '203.0.113.245';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        await page.goto(`${originUrl}/captcha-hold`, { waitUntil: 'domcontentloaded' });
        await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
        const coming = page.waitForResponse((r) => r.url().includes('/captcha/challenge') && r.request().method() === 'POST', { timeout: 10_000 });
        // 只用键盘：Tab 过去按空格，点开组件（组件本身是 role=button、可聚焦的）。
        await page.locator('.ms-captcha-row').focus();
        await page.keyboard.press(' ');
        const first = (await (await coming).json()) as { hold?: HoldPuzzle };
        assert.ok(first.hold, '应出蓄力题');
        let hold = first.hold!;
        const rounds: number[] = [];
        for (let round = 1; round <= 3; round += 1) {
          await page.locator('.ms-hold-btn').focus();
          // 出题后 150 毫秒内按下去会被判「题刚出就按」，真人也来不及。
          await sleep(300);
          const downReply = nextHoldReply(page, 'captcha');
          await page.keyboard.down(' ');
          const down = await downReply;
          assert.ok(down.nextHold?.phase === 'armed', `键盘按下之后应是 armed：${JSON.stringify(down)}`);
          const from = hold.track.zoneFrom + 2;
          const to = hold.track.zoneFrom + hold.track.zoneWidth - 2;
          await sleep(350);
          await page.waitForFunction(
            (arg: { from: number; to: number }) => {
              const el = document.querySelector('.ms-hold');
              const pos = Number(el?.getAttribute('data-pos'));
              return Number.isFinite(pos) && pos >= arg.from && pos <= arg.to;
            },
            { from, to },
            { timeout: 15_000, polling: 'raf' },
          );
          await sleep(100);
          const upReply = nextHoldReply(page, 'captcha');
          await page.keyboard.up(' ');
          const up = await upReply;
          rounds.push(round);
          if (up.success) break;
          if (up.retryHold) {
            hold = up.retryHold;
            continue;
          }
          assert.ok(up.nextHold, `键盘松开之后应回下一轮：${JSON.stringify(up)}`);
          hold = up.nextHold!;
        }
        await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assert.ok(token.length > 40, '应拿到凭证');
        assertClean(logs);
        return `只用空格键打完 ${rounds.length} 轮，拿到凭证`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    // ---------- 接力题（S6） ----------

    await run('H1 接力题（真人样）：三步各点一个字，拿到凭证', async () => {
      const IP = '203.0.113.246';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        const issue = await openKindCaptcha(page, `${originUrl}/captcha-chain`, /点出/);
        assert.equal(issue.kind, 'chain');
        assert.equal(issue.chain!.steps, 3, '三步');
        assert.equal(issue.chain!.step, 1, '从第 1 步开始');
        assert.equal(issue.chain!.glyphs.length, 4, '每一步四个字点一个');
        await shot(page, 'chain-step-1');
        let id = issue.challengeId;
        /** 每一步的题面都要换成这一步的（字的图片和位置每步都不一样）。 */
        let current = issue.chain!;
        const played: string[] = [];
        for (let step = 1; step <= 3; step += 1) {
          const targets = chainTargets(id);
          assert.equal(targets.length, 1, '一步一个目标字');
          // 每一步都要重新看题：等字画出来、像人一样停一下再点。
          await page.waitForFunction((text: string) => (document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? '').includes(text), `第 ${step}/3 步`, { timeout: 10_000 });
          await sleep(500 + Math.random() * 300);
          const replyRun = nextCaptchaReply(page);
          await clickGlyphs(page, current, targets);
          const reply = await replyRun;
          if (step < 3) {
            assert.equal(reply.error, undefined, `第 ${step} 步过了不该报错：${JSON.stringify(reply)}`);
            assert.equal(reply.next?.chain?.step, step + 1, `应接着出第 ${step + 1} 步：${JSON.stringify(reply)}`);
            assert.ok(reply.next?.challengeId);
            id = reply.next!.challengeId;
            current = reply.next!.chain!;
            played.push(`第 ${step} 步过`);
          } else {
            assert.equal(reply.success, true, JSON.stringify(reply));
            played.push('第 3 步过 → 凭证');
          }
        }
        await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
        await shot(page, 'chain-done');
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assert.ok(token.length > 40, '应拿到凭证');
        assert.equal(verifyToken({ token, secret, type: 'captcha', siteKey, ipPrefix: '203.0.113.0/24', uaHash: undefined }).ok, true, '凭证能离线校验');
        assert.equal(await failCount(IP), 0, '真人样的一次都没失败');
        assertClean(logs);
        return `${played.join('，')}（三步共用一个 15 秒的截止时刻）`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    /**
     * 「延迟 1 秒的代理」：它的每一轮动作都按 1 秒前的画面决定点哪里。
     * 一步的画面在 1 秒之内是静止的，所以第 1 步它点得对；可步骤切换之后它手上还是上一步的画面
     * （设计文档 6.3 的「只给它看这么久之前的题目状态」），于是每一步都会点在上一步那个字的位置上——
     * 而每一步的字都重新摆过，那个位置现在是空白的（或者别的字）。
     *
     * 说明：这里不能证明「任何 1 秒延迟的代理都过不去」。一个每步都重新截图、并且认字全对的代理，
     * 三步各 1 秒多、总共不到 15 秒，是能过的；设计文档把 1 秒档的 25% 通过率归因于每步的识别错误，
     * 而我们这套模拟代理是全知的（直接读封存的答案），复现不了识别错误。这一条测的是「旧画面必然点空」。
     */
    await run('H2 接力题：只按 1 秒前的画面点 → 每步都点在上一步的位置，五次尝试都不过，被限流', async () => {
      const IP = '203.0.113.247';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        const issue = await openKindCaptcha(page, `${originUrl}/captcha-chain`, /点出/);
        let id = issue.challengeId;
        /** 它 1 秒前看到的那一屏里，目标字在哪。换了一步之后这个点就作废了。 */
        let stalePoint: { x: number; y: number } | null = null;
        const attempts: Array<{ steps: number; error?: string; success: boolean; staleHits: number }> = [];
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          let steps = 0;
          let staleHits = 0;
          let success = false;
          let error: string | undefined;
          for (let step = 1; step <= 3; step += 1) {
            const sealed = sealedOf(id);
            assert.ok(sealed.k === 'chain', '应为接力题');
            await page.waitForFunction((text: string) => (document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? '').includes(text), `第 ${step}/3 步`, { timeout: 10_000 });
            // 延迟 1 秒：这一秒里它用的还是手上那张旧图。
            const aim = stalePoint ?? boxCenter(sealed.targets[0]!);
            await sleep(1000);
            const replyRun = nextCaptchaReply(page);
            await teleportClick(page, await canvasPoint(page, aim.x, aim.y, 320));
            const reply = await replyRun;
            steps = step;
            if (reply.success) {
              success = true;
              break;
            }
            if (reply.next) {
              // 旧坐标点到了这一步的字上：出题时已经保证新目标字不摆在上一步目标字附近，正常不该发生。
              if (step > 1) staleHits += 1;
              stalePoint = aim;
              id = reply.next.challengeId;
              continue;
            }
            error = reply.error;
            // 没过：换了一条新链，从第 1 步重新开始，旧画面也作废。
            stalePoint = null;
            if (reply.retry) id = reply.retry.challengeId;
            break;
          }
          attempts.push({ steps, error, success, staleHits });
          if (success) break;
        }
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assert.equal(attempts.filter((a) => a.success).length, 0, `1 秒延迟的代理不该拿到凭证：${JSON.stringify(attempts)}`);
        assert.equal(token, undefined, '没有凭证');
        assert.equal(attempts.reduce((s, a) => s + a.staleHits, 0), 0, `每一步的字都重新摆过，旧画面里的坐标不该点到新目标字上：${JSON.stringify(attempts)}`);
        assert.equal(attempts[4]!.error, 'blocked', `第五次应被限流：${JSON.stringify(attempts[4])}`);
        assert.equal(await failCount(IP), 5);
        await page.locator('.ms-captcha.is-blocked').waitFor({ timeout: 10_000 });
        const sub = (await page.locator('.ms-captcha-sub').textContent()) ?? '';
        assert.match(sub, /^10 分钟后可以重试$|^9 分 \d+ 秒后可以重试$/, `应显示约 10 分钟的倒计时：${sub}`);
        assertClean(logs);
        await shot(page, 'chain-agent-blocked');
        return `五次尝试分别在第 ${attempts.map((a) => a.steps).join('、')} 步失败（旧画面坐标一次都没点到新目标字），界面：验证失败 · ${sub}`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    await run('H2b 整站代理的验证页：接力题也能做完（flow.ts 把 step 带上了）', async () => {
      await emergencyChain();
      const { page, logs } = await newPage();
      try {
        await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
        await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
        const config = JSON.parse((await page.locator('#mshield-config').textContent()) ?? '{}') as { step?: { challenge?: { challengeId?: string; chain?: ChainPuzzle } } };
        const shown = config.step?.challenge;
        assert.ok(shown?.challengeId && shown.chain, '页面配置里应有接力题');
        await page.waitForFunction(() => /点出/.test(document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? ''), undefined, { timeout: 10_000 });
        let id = shown!.challengeId;
        /** 每一步的题面都要换成这一步的（字的图片和位置每步都不一样，按上一步的图算不出这一步的笔画重心）。 */
        let current = shown!.chain!;
        const played: number[] = [];
        for (let step = 1; step <= 3; step += 1) {
          const targets = chainTargets(id);
          await page.waitForFunction((text: string) => (document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? '').includes(text), `第 ${step}/3 步`, { timeout: 10_000 });
          await sleep(450 + Math.random() * 250);
          // 整站代理这条入口回的是一步 ShieldStep：下一阶段也是 status=interactive。等页面进入源站即可，
          // 中途的下一步由 flow.ts 自己接着画。
          if (step < 3) {
            const nextStep = page.waitForResponse((r) => r.url().includes('/shield/verify') && r.request().method() === 'POST', { timeout: 15_000 });
            await clickGlyphs(page, current, targets);
            const body = (await (await nextStep).json()) as { status?: string; challenge?: { challengeId?: string; chain?: ChainPuzzle } };
            assert.equal(body.status, 'interactive', `第 ${step} 步过了应回下一步：${JSON.stringify(body)}`);
            assert.equal(body.challenge?.chain?.step, step + 1, `应接着出第 ${step + 1} 步：${JSON.stringify(body)}`);
            id = body.challenge!.challengeId!;
            current = body.challenge!.chain!;
          } else {
            await clickGlyphs(page, current, targets);
          }
          played.push(step);
        }
        await page.locator('#origin-home').waitFor({ timeout: 20_000 });
        assertClean(logs);
        return `三步都过（${played.length} 步），进入源站`;
      } finally {
        await page.context().close();
        await normalPolicy();
      }
    });

    // ---------- 闪现题（S4） ----------

    await run('H3 闪现题（真人样）：提示只显示一小会儿（默认 1200 毫秒），凭记忆点完三个字，拿到凭证', async () => {
      const IP = '203.0.113.248';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        const issue = await openKindCaptcha(page, `${originUrl}/captcha-flash`, /看仔细/);
        assert.equal(issue.kind, 'flash');
        const flash = issue.flash!;
        assert.equal(flash.glyphs.length, 6, '题面六个字');
        assert.equal(flash.prompt.length, 3, '按顺序点三个字');
        assert.ok(flash.hintMs >= 500 && flash.hintMs <= 3000, '提示时长在策略允许的范围内');
        assert.equal(flash.revealsMax, 2, '最多再看两次');
        // 提示消失之前，题面上写着要点的三个字。
        const shown = (await page.locator('.ms-prompt').innerText()).replace(/\s+/g, '');
        assert.ok(shown.includes(flash.prompt.join('')), `提示里应有「${flash.prompt.join('')}」：${shown}`);
        await shot(page, 'flash-hint');
        const targets = flashTargets(issue.challengeId);
        await sleep(flash.hintMs + 250);
        // 提示消失：DOM 里不再有那三个字（连起来也找不到），只剩一句「凭记忆」。
        const hidden = await page.locator('.ms-prompt').innerText();
        assert.equal(hidden.includes(flash.prompt.join('')), false, `提示消失后界面上不该还有答案：${hidden}`);
        assert.match(hidden, /提示已隐藏/);
        await shot(page, 'flash-hidden');
        const replyRun = nextCaptchaReply(page);
        await clickGlyphs(page, flash, targets);
        const reply = await replyRun;
        assert.equal(reply.success, true, JSON.stringify(reply));
        await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
        const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
        assert.ok(token.length > 40, '应拿到凭证');
        assert.equal(await failCount(IP), 0, '真人样的一次都没失败');
        assertClean(logs);
        return `提示显示 ${flash.hintMs} 毫秒 → 隐藏 → 按记忆点「${flash.prompt.join('')}」通过`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    await run('H4 闪现题：「再看一次」计次与上限；提示消失后磨蹭超过 6 秒不过；不看提示瞎点不过', async () => {
      const IP = '203.0.113.249';
      await clearFailBlocks();
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        const issue = await openKindCaptcha(page, `${originUrl}/captcha-flash`, /看仔细/);
        const flash = issue.flash!;
        const targets = flashTargets(issue.challengeId);
        // 提示时长是策略给的（默认 1.2 秒），别写死等待：等「再看一次」从不可点变成可点，就说明提示已经藏起来了。
        const waitHintHidden = () =>
          page.waitForFunction(() => {
            const b = document.querySelector('.ms-reveal');
            return b instanceof HTMLButtonElement && !b.disabled;
          }, undefined, { timeout: 10_000 });
        // ---- 再看一次：最多两次 ----
        await waitHintHidden();
        assert.equal((await page.locator('.ms-reveal').innerText()).includes('剩 2 次'), true);
        const firstReveal = nextReveal(page);
        await page.locator('.ms-reveal').click();
        assert.equal((await firstReveal).revealsLeft, 1, '第一次重看之后还剩 1 次');
        // 提示又出现了一次（同一道题、同样三个字）。
        const again = (await page.locator('.ms-prompt').innerText()).replace(/\s+/g, '');
        assert.ok(again.includes(flash.prompt.join('')), `重看时提示应再次出现：${again}`);
        await waitHintHidden();
        assert.equal((await page.locator('.ms-reveal').innerText()).includes('剩 1 次'), true, `按钮上应写着剩几次：${await page.locator('.ms-reveal').innerText()}`);
        const secondReveal = nextReveal(page);
        await page.locator('.ms-reveal').click();
        assert.equal((await secondReveal).revealsLeft, 0, '两次重看都用完了');
        await page.waitForFunction(() => (document.querySelector('.ms-prompt')?.textContent ?? '').includes('提示已隐藏'), undefined, { timeout: 10_000 });
        assert.equal(await page.locator('.ms-reveal').isDisabled(), true, '没有机会了，按钮不可用');        assert.match((await page.locator('.ms-reveal').innerText()) ?? '', /没有再看一次/);
        // ---- 磨蹭：一直不点，等组件在截止时刻自动交卷 ----
        const late = await nextCaptchaReply(page);
        assert.equal(late.success, false);
        assert.equal(late.error, 'too-slow', `提示消失 6 秒之后才交卷应报 too-slow：${JSON.stringify(late)}`);
        assert.ok(late.retry?.flash, '没过时换一道新的闪现题');
        await shot(page, 'flash-too-slow');
        // ---- 不看提示、瞎点：拿的不是要点的三个字 ----
        const nextId = late.retry!.challengeId;
        const nextFlash = late.retry!.flash!;
        await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
        await page.waitForFunction(() => (document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? '').includes('按记忆'), undefined, { timeout: 10_000 });
        const nextTargets = flashTargets(nextId);
        const isTarget = (g: { x: number; y: number; w: number; h: number; r: number }): boolean => nextTargets.some((t) => t.x === g.x && t.y === g.y && t.w === g.w && t.h === g.h && t.r === g.r);
        const decoys = nextFlash.glyphs.filter((g) => !isTarget(g));
        assert.ok(decoys.length >= 3, '题面上应有关键的干扰字');
        await sleep(500);
        const blindRun = nextCaptchaReply(page);
        for (const g of decoys.slice(0, 3)) {
          await humanClick(page, await canvasPoint(page, g.x + g.w / 2, g.y + g.h / 2, nextFlash.width));
          await sleep(140 + Math.random() * 180);
        }
        const blind = await blindRun;
        assert.equal(blind.success, false, '不看提示瞎点不该通过');
        assert.equal(blind.error, 'wrong-answer');
        assert.equal(await failCount(IP), 2, '磨蹭一次、瞎点一次');
        assertClean(logs);
        return `重看两次（剩 2 → 1 → 0，按钮变灰）；磨蹭 → ${late.error}；瞎点 → ${blind.error}`;
      } finally {
        await page.context().close();
        await clearFailBlocks();
      }
    });

    await run('K1 站点切到「关闭」：组件不出题直接通过（不再显示「验证未完成 / 出现错误」）', async () => {
      const IP = '198.18.0.63';
      await clearFailBlocks();
      await setPolicy({ mode: 'off' });
      const { page, logs } = await newPage();
      await visitorIp(page, IP);
      try {
        await page.goto(`${originUrl}/captcha-click`, { waitUntil: 'domcontentloaded' });
        // 「关闭」模式还是要点一下组件才开始（脚本不会在页面加载时自动跑），点完直接通过、不出题。
        await page.locator('.ms-captcha-row').click();
        await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
        const token = await page.locator('input[name="mshield-captcha-response"]').inputValue();
        assert.ok(token.length > 40, '应直接拿到凭证');
        assert.equal(verifyToken({ token, secret, type: 'captcha', siteKey, ipPrefix: '198.18.0.0/24', uaHash: undefined }).ok, true, '凭证可校验');
        assertClean(logs);
        await shot(page, 'captcha-site-off-pass');
        return '关闭模式下组件直接显示验证成功，没有出题';
      } finally {
        await page.context().close();
        await setPolicy({ mode: 'protect' });
        await clearFailBlocks();
      }
    });

    await run('D 嵌入式防护盾：网站自己的页面里无感通过', async () => {
      const { page, logs } = await newPage();
      await page.goto(`${originUrl}/embed-demo`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => ((window as unknown as { mshield?: { getToken: () => string | null } }).mshield?.getToken() ?? '').length > 40, undefined, { timeout: 20_000 });
      const token = await page.evaluate(() => (window as unknown as { mshield: { getToken: () => string } }).mshield.getToken());
      assert.equal(verifyToken({ token, secret, type: 'clearance', siteKey, ipPrefix: null, uaHash: undefined }).ok, true);
      assert.ok((await page.evaluate(() => document.cookie)).includes('__mshield_clearance='), 'Cookie 由页面脚本写入');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => ((window as unknown as { mshield?: { getToken: () => string | null } }).mshield?.getToken() ?? '').length > 40, undefined, { timeout: 10_000 });
      assert.equal(await page.locator('.ms-overlay').count(), 0, '已有令牌时不再显示任何界面');
      assertClean(logs);
      await page.context().close();
      return '令牌已写入 Cookie，离线校验通过';
    });

    /** 模拟「浏览器禁用 Cookie」。两种令牌的写法不同，要分别禁：
     *  嵌入式防护盾的令牌是页面脚本写的 → 把 document.cookie 换成写不进去的；
     *  整站代理的令牌是服务端用 Set-Cookie 写的 HttpOnly Cookie → 验证接口不交给浏览器发，由这里代为转发，
     *  响应里的 Set-Cookie 就到不了浏览器。（不能用 route.fetch()：它走的是绑定到浏览器上下文的请求通道，会先把 Cookie 写进去。）
     *  请求头原样带上：令牌绑定了 UA 哈希，换了 UA 代理就不认了。 */
    const BLOCK_JS_COOKIES = `
      Object.defineProperty(Document.prototype, 'cookie', { configurable: true, get: function () { return ''; }, set: function () {} });
    `;
    const blockJsCookies = async (page: Page): Promise<void> => page.addInitScript(BLOCK_JS_COOKIES);
    const FORWARDED_HEADERS = ['user-agent', 'accept', 'accept-language', 'content-type', 'origin', 'referer', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'];
    const blockSetCookie = async (page: Page): Promise<void> => {
      await page.route(/\/shield\/api\/v1\//, async (route) => {
        const req = route.request();
        const headers = Object.fromEntries(Object.entries(req.headers()).filter(([name]) => FORWARDED_HEADERS.includes(name)));
        const upstream = await fetch(req.url(), { method: req.method(), headers, body: req.postData() ?? undefined });
        await route.fulfill({ status: upstream.status, contentType: 'application/json', body: await upstream.text() });
      });
    };

    await run('D2 嵌入式防护盾（正式接法）：验证页 → 无感通过 → 自动刷新 → 后端放行', async () => {
      const { page, logs } = await newPage();
      demo.hits['/embed-page'] = 0;
      await page.goto(`${originUrl}/embed-page`, { waitUntil: 'domcontentloaded' });
      await page.locator('#embed-home').waitFor({ timeout: 20_000 });
      assert.equal(demo.hits['/embed-page'], 2, '第一次拿到验证页，刷新后拿到正式页面');
      assert.equal(await page.locator('[data-mshield-challenge]').count(), 0);
      assertClean(logs);
      await page.context().close();
      return '共两次请求：403 验证页 → 200';
    });

    await run('D3 嵌入式防护盾：换了网络（手上的令牌网段不符）→ 重新验证后进入', async () => {
      const { page, logs } = await newPage();
      // 手上有一个时间上没过期、但在别的网段签发的令牌：脚本会认为「已经有令牌了」，而后端核对网段，不认它。
      const stale = issueToken({ secret, type: 'clearance', siteKey, level: 'silent', ipPrefix: '203.0.113.0/24', uaHash: '', ttlSec: 1800 }).token;
      await page.context().addCookies([{ name: '__mshield_clearance', value: stale, url: `${originUrl}/` }]);
      demo.hits['/embed-page'] = 0;
      await page.goto(`${originUrl}/embed-page`, { waitUntil: 'domcontentloaded' });
      await page.locator('#embed-home').waitFor({ timeout: 12_000 });
      assert.equal(demo.hits['/embed-page'], 2, `应只经过一次验证页，实际请求了 ${demo.hits['/embed-page']} 次`);
      const fresh = (await page.context().cookies([`${originUrl}/`])).find((c) => c.name === '__mshield_clearance')!.value;
      assert.notEqual(fresh, stale, '应换成绑定当前网络的新令牌');
      assertClean(logs);
      await page.context().close();
      return '旧令牌换成了绑定当前网络的新令牌';
    });

    await run('D4 嵌入式防护盾：后端不认令牌（配置有误）→ 自动刷新有上限，并说明原因', async () => {
      const { page, logs } = await newPage();
      demo.hits['/embed-page-bad'] = 0;
      await page.goto(`${originUrl}/embed-page-bad`, { waitUntil: 'domcontentloaded' });
      await page.getByText('网站没有接受验证结果').waitFor({ timeout: 12_000 });
      // 再观察一会儿，确认停下之后不再刷新。
      await sleep(2500);
      const hits = demo.hits['/embed-page-bad']!;
      assert.ok(hits <= 5, `自动刷新应有上限（第一次 + 最多 4 次），实际请求了 ${hits} 次`);
      assert.equal(await page.locator('#embed-home').count(), 0);
      assertClean(logs);
      await page.context().close();
      return `一共 ${hits} 次请求后停下，并说明是网站没有接受验证结果`;
    });

    await run('D5 嵌入式防护盾：浏览器禁用 Cookie → 不循环刷新，提示打开 Cookie', async () => {
      const { page, logs } = await newPage();
      await blockJsCookies(page);
      demo.hits['/embed-page'] = 0;
      await page.goto(`${originUrl}/embed-page`, { waitUntil: 'domcontentloaded' });
      await page.getByText('浏览器没有保存验证结果').waitFor({ timeout: 12_000 });
      await sleep(1500);
      assert.equal((await page.context().cookies()).length, 0, '这个用例的前提：Cookie 确实没存上');
      assert.equal(demo.hits['/embed-page'], 1, `不应刷新，实际请求了 ${demo.hits['/embed-page']} 次`);
      assertClean(logs);
      await page.context().close();
      return '停在提示页，没有刷新';
    });

    await run('D6 整站代理：浏览器禁用 Cookie → 自动刷新有上限，提示打开 Cookie', async () => {
      const { page, logs } = await newPage();
      await blockSetCookie(page);
      await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
      await page.getByText('页面没能自动进入').waitFor({ timeout: 12_000 });
      assert.equal((await page.context().cookies()).length, 0, '这个用例的前提：Cookie 确实没存上');
      assert.ok(logs.challengeDocuments >= 2 && logs.challengeDocuments <= 5, `验证页应下发 2 到 5 次，实际 ${logs.challengeDocuments} 次`);
      assert.equal(await page.locator('#origin-home').count(), 0);
      assertClean(logs);
      await page.context().close();
      return `验证页下发了 ${logs.challengeDocuments} 次后停下，并提示确认 Cookie 设置`;
    });

    /** 自动化工具打滑块：它知道答案（第一次的落点是对的），但拖法是匀速直线。只要源站内容不出现就算防住了。 */
    const robotScenario = async (browser: Browser, label: string): Promise<string> => {
      await emergencySlider();
      const { page, logs } = await openPage(browser, false);
      try {
        await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
        const showedSlider = await page.locator('.ms-thumb').waitFor({ timeout: 4_000 }).then(() => true).catch(() => false);
        if (showedSlider) {
          await sleep(300);
          const distance = await sliderDistance(page);
          for (let i = 0; i < 3; i += 1) {
            if (!(await page.locator('.ms-thumb').isVisible().catch(() => false))) break;
            await robotDrag(page, distance);
            await sleep(900);
          }
        }
        assert.equal(await page.locator('#origin-home').count(), 0, '源站内容不应出现');
        const text = await bodyText(page);
        assert.ok(/再试一次|多次|无法|自动化/.test(text), `页面应提示没有通过：${text.slice(0, 120)}`);
        assertClean(logs);
        return showedSlider ? `出了滑块，匀速直线拖动没过（${label}）` : `连题都不给（${label}）`;
      } finally {
        await page.context().close();
        await normalPolicy();
      }
    };
    await run('E1 默认无头浏览器（旧无头模式）：过不了', () => robotScenario(bot, '旧无头'));
    await run('E2 新无头 + 自动化标记：过不了', () => robotScenario(human, '新无头'));

    await run('E3 默认无头浏览器调人机验证组件：直接拒绝', async () => {
      const { page, logs } = await openPage(bot, false);
      await page.goto(`${originUrl}/captcha-click`, { waitUntil: 'domcontentloaded' });
      await page.locator('.ms-captcha-row').click();
      await page.locator('.ms-captcha.is-done, .ms-captcha-sub:has-text("点击重试")').first().waitFor({ timeout: 10_000 });
      assert.equal(await page.locator('.ms-captcha.is-done').count(), 0, '不应验证成功');
      assert.match(await page.locator('.ms-captcha-sub').innerText(), /重试/);
      assertClean(logs);
      await page.context().close();
      return '取题就被拒绝';
    });

    // ---------- 多语言（组件这一面） ----------

    await run('I1 人机验证组件 data-lang="en"：外壳、题面、按钮全英文', async () => {
      const { page, logs } = await newPage();
      await page.goto(`${originUrl}/captcha-en`, { waitUntil: 'domcontentloaded' });
      await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
      const text = ((await page.locator('.ms-captcha-text').textContent()) ?? '').trim();
      const sub = ((await page.locator('.ms-captcha-sub').textContent()) ?? '').trim();
      assert.match(text, /^I'm not a robot$/, `主文案应是英文：${text}`);
      assert.match(sub, /human/i, `副文案应是英文：${sub}`);
      assert.deepEqual(await page.locator('.ms-captcha-links a').allTextContents(), ['Privacy', 'Help'], '右下角「隐私 · 帮助」也要翻');
      assert.equal(await page.locator('.ms-captcha-row').getAttribute('aria-label'), text, '整行的读屏说明跟主文案一致');
      assert.match((await page.locator('.ms-captcha-brand').getAttribute('aria-label')) ?? '', /^M-Shield human verification/, '品牌块的读屏说明要翻');
      assert.deepEqual(await page.getByText('点击进行人机验证').allTextContents(), [], '页面上不该再出现中文外壳文案');
      await shot(page, 'captcha-en-idle');
      // 点开：标题、换一题、题面提示、撤销都应是英文。
      await page.locator('.ms-captcha-row').click();
      await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
      const head = ((await page.locator('.ms-pop-head b').textContent()) ?? '').trim();
      const refreshText = ((await page.locator('.ms-pop-head button').textContent()) ?? '').trim();
      assert.equal(head, 'Click the characters', `题面标题应是英文：${head}`);
      assert.equal(refreshText, 'New puzzle', `「换一题」应是英文：${refreshText}`);
      assert.equal(((await page.locator('.ms-click-foot button').last().textContent()) ?? '').trim(), 'Undo', '「撤销」应是英文');
      assert.match((await page.locator('.ms-prompt').innerText()) ?? '', /^Click in order:/, '提示行前缀应是英文');
      await page.waitForFunction(() => /^Click the \d+ characters or symbols in order$/.test(document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? ''), undefined, { timeout: 10_000 });
      const hint = ((await page.locator('.ms-click-foot .ms-hint').textContent()) ?? '').trim();
      // 要点的字本身不变（还是那几个字），只有周围的说明文字是英文。
      assert.match(hint, /^Click the 3 characters or symbols in order$/, `题面提示应是英文：${hint}`);
      await shot(page, 'captcha-en-click');
      assertClean(logs);
      await page.context().close();
      return `主文案「${text}」，题面「${head}」，按钮「${refreshText}」/「Undo」`;
    });

    await run('I2 闪现题的「再看一次」、蓄力题的「按住松手」也是英文', async () => {
      // 闪现：提示只显示一会儿，之后「再看一次」才可点。
      let reveal = '';
      const flashPage = await newPage();
      try {
        await flashPage.page.goto(`${originUrl}/captcha-flash-en`, { waitUntil: 'domcontentloaded' });
        await flashPage.page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
        await flashPage.page.locator('.ms-captcha-row').click();
        await flashPage.page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
        reveal = ((await flashPage.page.locator('.ms-reveal').textContent()) ?? '').trim();
        assert.match(reveal, /^Show again \(\d+ left\)$/, `「再看一次」应是英文：${reveal}`);
        await flashPage.page.waitForFunction(() => /Hint hidden/.test(document.querySelector('.ms-prompt')?.textContent ?? ''), undefined, { timeout: 10_000 });
        // 组件的标题行按题型给文案，闪现题是「记住提示，按顺序点击」。
        assert.equal(((await flashPage.page.locator('.ms-pop-head b').textContent()) ?? '').trim(), 'Remember the hint, then click in order', '闪现题的标题应是英文');
        await shot(flashPage.page, 'captcha-en-flash');
        assertClean(flashPage.logs);
      } finally {
        await flashPage.page.context().close();
      }
      // 蓄力：按钮和「第几轮」的说明。
      const holdPage = await newPage();
      try {
        await holdPage.page.goto(`${originUrl}/captcha-hold-en`, { waitUntil: 'domcontentloaded' });
        await holdPage.page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
        await holdPage.page.locator('.ms-captcha-row').click();
        await holdPage.page.locator('.ms-hold-btn').waitFor({ timeout: 10_000 });
        const btn = ((await holdPage.page.locator('.ms-hold-btn').textContent()) ?? '').trim();
        const hint = ((await holdPage.page.locator('.ms-hold .ms-hint').textContent()) ?? '').trim();
        assert.equal(btn, 'Hold', `蓄力题的按钮应是英文：${btn}`);
        assert.match(hint, /^Round \d+ of \d+: hold the button and release inside the highlighted area$/, `蓄力题的说明应是英文：${hint}`);
        await shot(holdPage.page, 'captcha-en-hold');
        assertClean(holdPage.logs);
        return `「${reveal}」/「${btn}」/「${hint}」`;
      } finally {
        await holdPage.page.context().close();
      }
    });

    await run('I3 人机验证组件 data-lang="ja"：日语界面 + 截图', async () => {
      const { page, logs } = await newPage();
      await page.goto(`${originUrl}/captcha-ja`, { waitUntil: 'domcontentloaded' });
      await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
      const text = ((await page.locator('.ms-captcha-text').textContent()) ?? '').trim();
      assert.equal(text, '私はロボットではありません', `主文案应是日语：${text}`);
      assert.deepEqual(await page.locator('.ms-captcha-links a').allTextContents(), ['プライバシー', 'ヘルプ']);
      await page.locator('.ms-captcha-row').click();
      await page.locator('.ms-canvas').waitFor({ timeout: 10_000 });
      assert.equal(((await page.locator('.ms-pop-head b').textContent()) ?? '').trim(), '文字クリック認証');
      await page.waitForFunction(() => /^[0-9]+ 個の文字または記号を順番にクリック$/.test(document.querySelector('.ms-click-foot .ms-hint')?.textContent ?? ''), undefined, { timeout: 10_000 });
      const hint = ((await page.locator('.ms-click-foot .ms-hint').textContent()) ?? '').trim();
      await shot(page, 'captcha-ja-click');
      assertClean(logs);
      await page.context().close();
      return `「${text}」，题面提示「${hint}」`;
    });
    // ---------- 抗定制 bot：服务端时间权威 ----------

    await run('J1 反「不看题就答」：点字题一出来就交卷（不到 900 毫秒）→ 服务端记「题刚出就答」，判不过', async () => {
      // 这个场景测的是服务端的到达时间下限，不是组件。走接口最稳：浏览器里点三下要求图片已经解码，
      // 全量跑的时候（30 多个场景之后）解码偶尔会慢过半秒，导致点击被丢掉、等不到交卷响应（实测偶发）。
      const IP = '198.18.0.62';
      await clearFailBlocks();
      try {
        await emergencyClickText();
        const headers = { ...BROWSER_HEADERS, 'x-forwarded-for': IP, 'content-type': 'application/json' };
        const issued = await app.inject({ method: 'POST', url: '/shield/api/v1/captcha/challenge', headers, payload: { sitekey: siteKey, kind: 'click-text' } });
        assert.equal(issued.statusCode, 200, issued.body);
        const challenge = body<{ challengeId: string }>(issued);
        const sealed = openPuzzle(challenge.challengeId, puzzleKey);
        if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
        const points = sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2] as [number, number]);
        // 最粗率的代理：题目一到手就按答案点三下，间隔 10 毫秒，根本不等图片渲染。
        const clicks = points.map((p, i) => ({ t: 120 + i * 10, x: p[0], y: p[1] }));
        const trail: Array<[number, number, number]> = clicks.flatMap((c) => [
          [c.t - 2, c.x, c.y],
          [c.t, c.x, c.y],
        ]);
        const verified = await app.inject({
          method: 'POST',
          url: '/shield/api/v1/captcha/verify',
          headers,
          payload: { sitekey: siteKey, challengeId: challenge.challengeId, answer: { points }, clicks, trail, readyAt: 40 },
        });
        const result = body<{ success: boolean; error?: string }>(verified);
        assert.equal(result.success, false, `不到 900 毫秒就交卷应判不过：${JSON.stringify(result)}`);
        assert.equal(result.error, 'unhuman');
        // 服务端这边：事件里要有「题刚出就答」，并写清这种题的下限。
        await shield.recorder.flush();
        const ev = await app.inject({ method: 'GET', url: `/api/v1/sites/${site.site.id}/events?ip=${IP}&limit=5`, headers: { cookie: ctx.a.cookie } });
        const events = (ev.statusCode === 200 ? (ev.json() as { items: EventLike[] }).items : []).filter((e) => e.kind === 'challenge');
        const early = events[0]?.trace.signals.find((s) => s.key === 'puzzle.early' && s.hit);
        assert.ok(early, `事件里应有「题刚出就答」：${JSON.stringify(events[0]?.trace.signals.filter((s) => s.hit))}`);
        assert.match(early!.detail ?? '', /至少要 900 毫秒/, `应写清下限：${early!.detail}`);
        return `交卷结果 ${result.error}；服务端：${early!.detail}`;
      } finally {
        await clearFailBlocks();
      }
    });

    await run('J2 逐击上报：真实点击的间隔和服务端记录的到达间隔一致 → 通过；先一口气报完再慢慢点（时间轴是编的）→ 记「点击时间对不上」并判不过', async () => {
      /** 从页面里发一次逐击上报（走真实的跨域请求，带上这个访客的 IP）。 */
      const tap = async (target: Page, challengeId: string, seq: number, x: number, y: number): Promise<{ status: number; json: { ok?: boolean; duplicate?: boolean } }> => {
        const args = JSON.stringify([apiOrigin, siteKey, challengeId, seq, x, y]);
        return (await target.evaluate(`(async ([api, sitekey, challengeId, seq, x, y]) => {
          const res = await fetch(api + '/shield/api/v1/captcha/tap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sitekey, challengeId, seq, x, y }) });
          return { status: res.status, json: await res.json() };
        })(${args})`)) as { status: number; json: { ok?: boolean; duplicate?: boolean } };
      };
      /** 按顺序点三个要点的字；beforeClick 在每次点击之前调用（用来在同一个时刻发上报）。 */
      const answer = async (target: Page, issue: ClickIssue, opts: { gapMs: number; beforeClick?: (seq: number, box: ClickGlyphBox) => Promise<void> }): Promise<void> => {
        for (const [i, box] of issue.targets.entries()) {
          if (opts.beforeClick) await opts.beforeClick(i + 1, box);
          const glyph = issue.issued.glyphs.find((g) => g.x === box.x && g.y === box.y && g.w === box.w && g.h === box.h && g.r === box.r);
          const aim = glyph ? inkAim(glyph) : boxCenter(box);
          await humanClick(target, await canvasPoint(target, aim.x, aim.y, issue.issued.width));
          if (i < issue.targets.length - 1) await sleep(opts.gapMs);
        }
      };
      const signalsOf = async (ip: string): Promise<string[]> => {
        await shield.recorder.flush();
        const ev = await app.inject({ method: 'GET', url: `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=5`, headers: { cookie: ctx.a.cookie } });
        const events = (ev.statusCode === 200 ? (ev.json() as { items: EventLike[] }).items : []).filter((e) => e.kind === 'challenge');
        return events[0]?.trace.signals.filter((s) => s.hit).map((s) => `${s.key}：${s.detail ?? ''}`) ?? [];
      };

      // ① 真人：每点一下的同时报一次，间隔 ~450 毫秒 → 服务端看到的间隔和上报的一致。
      const human = await newPage();
      const humanIp = '198.18.0.62';
      const humanSignals = await (async () => {
        await visitorIp(human.page, humanIp);
        await emergencyClickText();
        await clearFailBlocks();
        try {
          const issue = await openClickCaptcha(human.page, `${originUrl}/captcha-click`);
          const verified = nextVerify(human.page);
          await answer(human.page, issue, {
            gapMs: 450,
            beforeClick: async (seq, box) => {
              const res = await tap(human.page, issue.challengeId, seq, box.x + box.w / 2, box.y + box.h / 2);
              assert.equal(res.status, 200, `逐击上报应被接受：${JSON.stringify(res)}`);
              assert.equal(res.json.ok, true);
            },
          });
          const result = await verified;
          assert.equal(result.success, true, `节奏一致时应通过：${JSON.stringify(result)}`);
          assertClean(human.logs);
          return await signalsOf(humanIp);
        } finally {
          await human.page.context().close();
          await clearFailBlocks();
        }
      })();
      assert.equal(humanSignals.some((s) => s.startsWith('click.serverGap')), false, `节奏一致时不该记「时间对不上」：${JSON.stringify(humanSignals)}`);

      // ② 伪造：三下连着报（服务端看着 5 毫秒一下），然后慢慢点（每下隔 900 毫秒）。
      const fake = await newPage();
      const fakeIp = '198.18.0.63';
      let fakeError = '';
      const fakeSignals = await (async () => {
        await visitorIp(fake.page, fakeIp);
        await emergencyClickText();
        await clearFailBlocks();
        try {
          const issue = await openClickCaptcha(fake.page, `${originUrl}/captcha-click`);
          for (const [i, box] of issue.targets.entries()) {
            const res = await tap(fake.page, issue.challengeId, i + 1, box.x + box.w / 2, box.y + box.h / 2);
            assert.equal(res.status, 200);
          }
          const verified = nextVerify(fake.page);
          await answer(fake.page, issue, { gapMs: 900 });
          const result = await verified;
          assert.equal(result.success, false, `时间轴对不上应判不过：${JSON.stringify(result)}`);
          fakeError = result.error ?? '';
          assert.equal(result.error, 'unhuman');
          assertClean(fake.logs);
          return await signalsOf(fakeIp);
        } finally {
          await fake.page.context().close();
          await clearFailBlocks();
        }
      })();
      const gapHit = fakeSignals.find((s) => s.startsWith('click.serverGap'));
      assert.ok(gapHit, `应记「点击时间对不上」：${JSON.stringify(fakeSignals)}`);
      assert.match(gapHit!, /累计偏差 \d+ 毫秒/);
      return `真人节奏：通过、无信号；编造时间轴：${fakeError}；服务端记「${gapHit!.replace(/^click\.serverGap：/, '')}」`;
    });
  } finally {
    await human.close();
    await bot.close();
    await app.close();
    await new Promise<void>((r) => origin.close(() => r()));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (shotIndex > 0) console.log(`截图（${shotIndex} 张）：${SHOTS}`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
