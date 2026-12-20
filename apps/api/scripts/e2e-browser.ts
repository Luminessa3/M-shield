/**
 * 真实浏览器里的端到端测试。用本机的 Edge（无头）走一遍访客会走的路：
 *   A. 整站代理：打开页面 → 看到验证页 → 自动通过 → 进入源站
 *   B. 整站代理 + 滑块：真人样的拖动能过
 *   C. 人机验证组件：滑块、点字各过一次，拿到的凭证能过 siteverify
 *   D. 嵌入式防护盾：放在网站自己的页面里，无感通过后 Cookie 里有了通行令牌；
 *      正式接法（网站自己的验证页 + 后端认 Cookie）能走通；换了网络、后端配置有误、浏览器禁用 Cookie 时不无声卡住、不死循环
 *   E. 自动化工具过不了：旧无头模式、带自动化标记的新无头 + 匀速直线拖动
 * 前面的场景模拟真人（新无头模式，藏掉自动化标记）；每个场景都要求页面脚本错误为 0。
 *
 * 运行：pnpm e2e（先 pnpm sdk && pnpm assets）
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { issueToken, verifyToken } from '@mshield/shield-core';
import { openPuzzle } from '../src/shield/puzzles';
import { buildServer } from '../src/server';
import { testConfig } from '../src/testkit';
import { api, body, createSite } from '../test/helpers';

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = resolve(here, '../../sdk/dist');
const ASSETS_DIR = resolve(here, '../assets');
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
    logs.errors.push(`console: ${text}`);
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
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  const originUrl = `http://127.0.0.1:${(origin.address() as { port: number }).port}`;

  // ---------- 防护盾（控制面 + 网关同进程） ----------
  const config = testConfig({});
  config.shield = { ...config.shield, clientDir: CLIENT_DIR, assetsDir: ASSETS_DIR, publicUrl: null, trustedHops: 0 };
  const { app, shield } = await buildServer(config, { logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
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
  const normalPolicy = async (): Promise<void> => setPolicy({ mode: 'protect', challenge: { ...(await currentChallenge()), interactiveType: 'auto' } });

  // 两个浏览器：「真人」用新无头模式（UA、window.chrome 都和有界面的一样），「默认无头」用旧无头模式（很多自动化工具的默认值）。
  const human: Browser = await chromium.launch({ channel: 'msedge', headless: true });
  const bot: Browser = await chromium.launch({ executablePath, headless: true });

  let lastDiag: Diag | null = null;
  let lastLogs: PageLogs | null = null;
  let lastPage: Page | null = null;
  const run = async (name: string, fn: () => Promise<string | void>): Promise<void> => {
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

  try {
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

    await run('C2 人机验证组件：点字', async () => {
      const { page, logs } = await newPage();
      await page.goto(`${originUrl}/captcha-click`, { waitUntil: 'domcontentloaded' });
      await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
      const challenge = page.waitForResponse((r) => r.url().includes('/captcha/challenge') && r.request().method() === 'POST', { timeout: 10_000 });
      await page.locator('.ms-captcha-row').click();
      const issued = (await (await challenge).json()) as { challengeId: string; clickText?: { prompt: string[] } };
      const sealed = openPuzzle(issued.challengeId, puzzleKey);
      assert.ok(sealed && sealed.k === 'click', '应出点字题');
      await page.locator('.ms-cell').first().waitFor({ timeout: 10_000 });
      for (const id of sealed.order) {
        await page.locator(`.ms-cell[data-id="${id}"]`).click();
        await sleep(120 + Math.random() * 200);
      }
      await page.locator('.ms-captcha.is-done').waitFor({ timeout: 10_000 });
      const token = await page.evaluate(() => (window as unknown as { mshieldCaptcha: { getResponse: () => string } }).mshieldCaptcha.getResponse());
      assert.ok(token && token.length > 40);
      assertClean(logs);
      await page.context().close();
      return `按顺序点击「${issued.clickText!.prompt.join('')}」通过`;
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
  } finally {
    await human.close();
    await bot.close();
    await app.close();
    await new Promise<void>((r) => origin.close(() => r()));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
