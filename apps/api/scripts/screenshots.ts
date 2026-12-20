/**
 * 给几个界面截图，用来人工检查观感。输出到命令行参数给的目录（或系统临时目录）。
 * 运行：pnpm --filter @mshield/api exec tsx scripts/screenshots.ts [输出目录]
 */
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { buildServer } from '../src/server';
import { testConfig } from '../src/testkit';
import { api, body, createSite } from '../test/helpers';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(process.argv[2] ?? join(tmpdir(), 'opencode', 'mshield-deploy', 'shots'));
mkdirSync(OUT, { recursive: true });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const HIDE = `Object.defineProperty(Navigator.prototype, 'webdriver', { get: function () { return false; }, configurable: true });
(function () { var debug = console.debug.bind(console); console.debug = function () { var a = Array.prototype.map.call(arguments, function (x) { return typeof x === 'object' && x !== null ? '[object]' : x; }); debug.apply(console, a); }; })();`;
const HUMAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';

async function main(): Promise<void> {
  const demo = { api: '', build: '', sitekey: '' };
  const origin = http.createServer((req, res) => {
    const { api: a, build, sitekey } = demo;
    const pages: Record<string, string> = {
      '/': `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;padding:40px"><h1>这里是源站的内容</h1></body></html>`,
      '/captcha': `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:sans-serif;background:#f4f6fa;padding:60px}form{max-width:400px;margin:0 auto;background:#fff;padding:28px;border-radius:12px;box-shadow:0 4px 16px rgba(0,0,0,.06)}input{width:100%;padding:10px;margin:6px 0 14px;border:1px solid #ddd;border-radius:6px;box-sizing:border-box}button{width:100%;padding:10px;border:0;border-radius:6px;background:#3b6cf6;color:#fff;font-size:15px}</style></head><body><form><h2>登录</h2><input placeholder="邮箱"><input type="password" placeholder="密码"><div class="mshield-captcha" data-sitekey="${sitekey}" data-kind="slider"></div><button type="button">登录</button></form><script src="${a}/shield/cdn/v/${build}/captcha.js" async defer></script></body></html>`,
      '/embed': `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;padding:60px"><h1>网站自己的页面</h1><p>这一页放着嵌入式防护盾的脚本。</p><script src="${a}/shield/cdn/v/${build}/shield.js" data-sitekey="${sitekey}" data-cookie="__mshield_clearance"></script></body></html>`,
    };
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(pages[req.url ?? '/'] ?? '<h1>其它页面</h1>');
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  const originUrl = `http://127.0.0.1:${(origin.address() as { port: number }).port}`;
  const config = testConfig({});
  config.shield = { ...config.shield, clientDir: resolve(here, '../../sdk/dist'), assetsDir: resolve(here, '../assets'), trustedHops: 0 };
  const { app, shield } = await buildServer(config, { logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const apiOrigin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: 'correct-horse-battery' } });
  const ctx = { app, db: app.db, config, a: { email: 'a@example.com', password: '', userId: '', accountId: '', cookie: `${login.cookies[0]!.name}=${login.cookies[0]!.value}` }, internalHeaders: () => ({}) } as unknown as Parameters<typeof createSite>[0];
  const site = await createSite(ctx, ctx.a, { name: '截图', slug: 'shots', hostnames: ['shop.example.com'], origin: { url: originUrl }, initialMode: 'protect' });
  demo.api = apiOrigin;
  demo.build = shield.settings.build;
  demo.sitekey = site.site.siteKey;
  const setPolicy = async (patch: Record<string, unknown>): Promise<void> => {
    const current = body<{ current: { document: Record<string, unknown> } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`));
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: { ...current.current.document, ...patch } });
    if (res.statusCode !== 200) throw new Error(res.body);
    shield.store.invalidate(site.site.id);
  };
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const newPage = async (width = 1100, height = 760): Promise<import('playwright-core').Page> => {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', userAgent: HUMAN_UA, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.addInitScript(HIDE);
    return page;
  };
  const base = `${apiOrigin}/s/shots`;
  try {
    await setPolicy({ mode: 'emergency', challenge: { ...(body<{ current: { document: { challenge: object } } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).current.document.challenge), interactiveType: 'slider', appearance: { title: '正在验证您的访问', description: '为了保护网站安全，请拖动滑块完成拼图。', brandColor: '#0f9d58' } } });
    let page = await newPage();
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('.ms-thumb').waitFor({ timeout: 10_000 });
    await sleep(500);
    await page.screenshot({ path: join(OUT, '1-slider-desktop.png') });
    await page.context().close();

    page = await newPage(390, 844);
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('.ms-thumb').waitFor({ timeout: 10_000 });
    await sleep(500);
    await page.screenshot({ path: join(OUT, '2-slider-mobile.png') });
    await page.context().close();

    await setPolicy({ challenge: { ...body<{ current: { document: { challenge: object } } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).current.document.challenge, interactiveType: 'click-text' } });
    page = await newPage();
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('.ms-cell').first().waitFor({ timeout: 10_000 });
    await sleep(500);
    await page.screenshot({ path: join(OUT, '3-clicktext-desktop.png') });
    await page.context().close();

    await setPolicy({ mode: 'protect', challenge: { ...body<{ current: { document: { challenge: object } } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).current.document.challenge, interactiveType: 'slider' } });
    page = await newPage();
    await page.goto(`${originUrl}/captcha`, { waitUntil: 'load' });
    await page.locator('.ms-captcha').waitFor({ timeout: 10_000 });
    await sleep(300);
    await page.screenshot({ path: join(OUT, '4-captcha-idle.png') });
    await page.locator('.ms-captcha-row').click();
    await page.locator('.ms-thumb').waitFor({ timeout: 10_000 });
    await sleep(500);
    await page.screenshot({ path: join(OUT, '5-captcha-slider.png') });
    // 量一下弹层里各个元素的尺寸，布局问题靠数字说话。（代码以字符串形式送进浏览器：经 tsx 运行的脚本传函数会被注入 __name 之类的辅助代码。）
    const boxes = await page.evaluate(`(() => {
      const box = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return 'missing';
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return Math.round(r.width) + 'x' + Math.round(r.height) + ' display=' + cs.display + ' font=' + cs.fontSize + ' flex=' + cs.flex + ' outline=' + cs.outlineStyle;
      };
      const out = {};
      for (const sel of ['.ms-captcha', '.ms-captcha-row', '.ms-pop', '.ms-pop-head', '.ms-pop-head b', '.ms-pop-head button', '.ms-slider']) out[sel] = box(sel);
      return out;
    })()`);
    console.log(JSON.stringify(boxes, null, 1));
    await page.context().close();

    // 被拒绝的页面：用一个被封禁的访客身份不方便在浏览器里造，直接截托管的说明页。
    page = await newPage();
    await page.goto(`${apiOrigin}/shield/info`, { waitUntil: 'load' });
    await page.screenshot({ path: join(OUT, '6-info.png') });
    await page.context().close();
    console.log(`截图已写入 ${OUT}`);
  } finally {
    await browser.close();
    await app.close();
    await new Promise<void>((r) => origin.close(() => r()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
