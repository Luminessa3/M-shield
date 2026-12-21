/**
 * 对线上服务做一遍浏览器级别的验证。和 release-smoke 的区别：那个是把发布包在本地跑起来测，这个打的是真实地址。
 *
 *   MSHIELD_LIVE_URL=https://xxx.traesite.cn pnpm --filter @mshield/api exec node scripts/live-check.mjs
 *
 * 做的事：登录 → 建一个源站是 https://example.com 的站 → 无头 Edge 打开受保护的地址 → 无感验证 → 看到 example.com 的内容
 * → 检查 Cookie、控制台页面、脚本和素材 → 删掉测试站点。
 * 站长账号从 apps/api/.env.prod 里读。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.MESHIELD_LIVE_URL ?? '').replace(/\/$/, '');
if (!BASE) {
  console.error('请用 MESHIELD_LIVE_URL 指定线上地址');
  process.exit(1);
}
const envText = readFileSync(resolve(here, '..', '.env.prod'), 'utf8');
const env = Object.fromEntries(
  envText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && /^[A-Z_][A-Z0-9_]*=/.test(l)).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i), l.slice(i + 1)];
  }),
);
const EMAIL = process.env.LIVE_EMAIL ?? env.MESHIELD_BOOTSTRAP_EMAIL ?? '';
const PASSWORD = process.env.LIVE_PASSWORD ?? env.MESHIELD_BOOTSTRAP_PASSWORD ?? '';
const HIDE = `Object.defineProperty(Navigator.prototype,'webdriver',{get:function(){return false},configurable:true});(function(){var d=console.debug.bind(console);console.debug=function(){var a=Array.prototype.map.call(arguments,function(x){return typeof x==='object'&&x!==null?'[object]':x});d.apply(console,a)}})();`;
const HUMAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const json = async (path, init = {}) => {
  const hasBody = init.body !== undefined;
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...(hasBody ? { 'content-type': 'application/json' } : {}), origin: BASE, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
};

async function main() {
  const started = Date.now();
  // 事件是攒一秒再批量落库的，查之前等一下。
  const shield = { recorderFlush: () => new Promise((r) => setTimeout(r, 1500)) };
  const health = await json('/healthz');
  check('线上：健康检查', health.status === 200, `${Date.now() - started} ms`);
  const ready = await json('/readyz');
  // 线上必须用外部数据库。2026-12-21 出过配置没生效、服务悄悄用回临时库的事（数据不持久），只打印不报错是发现不了的。
  const expectDb = process.env.LIVE_EXPECT_DATABASE ?? 'postgres';
  check('线上：数据库就绪，而且是持久化的那一个', ready.body?.ok === true && ready.body?.database === expectDb, `database=${ready.body?.database}，期望 ${expectDb}`);
  const trace = await (await fetch(`${BASE}/cdn-cgi/trace`)).text();
  const ipLine = trace.split('\n').find((l) => l.startsWith('ip=')) ?? '';
  check('线上：从边缘的转发头里解析出访客 IP', /^ip=\d{1,3}(\.\d{1,3}){3}$|^ip=[0-9a-f:]+$/.test(ipLine) && !/ip=(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ipLine), ipLine);

  const login = await json('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  check('线上：站长账号登录', login.status === 200, `HTTP ${login.status}${login.status !== 200 ? ` ${JSON.stringify(login.body).slice(0, 160)}` : ''}`);
  if (login.status !== 200) return finish();
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const setCookie = login.headers.getSetCookie()[0] ?? '';
  check('线上：会话 Cookie 带 Secure、HttpOnly、SameSite', /Secure/i.test(setCookie) && /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie.split(';').slice(1).map((s) => s.trim()).join('; '));
  const integration = await json('/api/v1/integration', { headers: { cookie } });
  check('线上：接入信息里的地址是站点自己的', integration.body?.baseUrl === BASE && String(integration.body?.captchaScript ?? '').startsWith(`${BASE}/shield/cdn/v/`), `${integration.body?.baseUrl} build=${integration.body?.build}`);

  const stamp = Date.now().toString(36);
  const ORIGIN = process.env.LIVE_ORIGIN ?? 'https://example.com';
  const created = await json('/api/v1/sites', { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: `线上验证 ${stamp}`, slug: `live-${stamp}`, hostnames: ['live-check.example.com'], origin: { url: ORIGIN, requireSignature: false }, initialMode: 'protect' }) });
  check('线上：建站', created.status === 201, `HTTP ${created.status}${created.status !== 201 ? ` ${JSON.stringify(created.body).slice(0, 200)}` : ''}`);
  const site = created.body?.site;
  if (!site) return finish({ cookie });
  try {
    const script = await fetch(`${BASE}/shield/cdn/v/${integration.body.build}/captcha.js`);
    check('线上：访客脚本能取到', script.status === 200 && /javascript/.test(script.headers.get('content-type') ?? ''));
    // 题目素材：图片能取到；索引文件不能。索引记着每个字形是哪个字、每张背景的缺口在哪，2026-12-21 发现线上在给，
    // 脚本不用看图、查表就能解题。样本图片的文件名从本地素材目录的索引里拿（线上已经不给索引了）。
    const localIndex = JSON.parse(readFileSync(resolve(here, '..', 'assets', 'puzzles', 'index.json'), 'utf8'));
    const sample = localIndex.backgrounds[0];
    const [bgRes, pieceRes, indexPuzzles, indexGlyphs] = await Promise.all([
      fetch(`${BASE}/shield/assets/puzzles/${sample.file}`),
      sample?.pieces?.[0] ? fetch(`${BASE}/shield/assets/puzzles/${sample.pieces[0].file}`) : Promise.resolve(null),
      fetch(`${BASE}/shield/assets/puzzles/index.json`),
      fetch(`${BASE}/shield/assets/glyphs/index.json`),
    ]);
    check(
      '线上：题目素材的图片能取到，索引文件取不到',
      bgRes.status === 200 && /image\//.test(bgRes.headers.get('content-type') ?? '') && pieceRes?.status === 200 && /image\//.test(pieceRes.headers.get('content-type') ?? '') && indexPuzzles.status === 404 && indexGlyphs.status === 404,
      `${sample.file} → ${bgRes.status}，拼块图集 → ${pieceRes?.status}，两个索引 → ${indexPuzzles.status} / ${indexGlyphs.status}`,
    );

    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
      // 1) 控制台
      const consoleCtx = await browser.newContext({ locale: 'zh-CN' });
      const cp = await consoleCtx.newPage();
      const consoleErrors = [];
      cp.on('pageerror', (e) => consoleErrors.push(e.message));
      cp.on('console', (m) => {
        if (m.type() === 'error' && !/Failed to load resource.*401/.test(m.text())) consoleErrors.push(m.text());
      });
      await cp.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
      check('线上：控制台登录页渲染', await cp.getByRole('button', { name: /登\s*录/ }).isVisible(), `${new URL(cp.url()).host}`);
      await cp.getByLabel('邮箱').fill(EMAIL);
      await cp.getByLabel('密码').fill(PASSWORD);
      await cp.getByRole('button', { name: /登\s*录/ }).click();
      await cp.waitForURL((u) => new URL(u.toString()).pathname === '/', { timeout: 30_000 });
      await cp.getByText('总请求', { exact: true }).first().waitFor({ timeout: 30_000 });
      check('线上：控制台登录后进入总览', true);
      await cp.goto(`${BASE}/sites/${site.id}/setup`, { waitUntil: 'networkidle' });
      await cp.getByText('访问地址', { exact: true }).waitFor({ timeout: 20_000 });
      check('线上：接入指引页可用', await cp.getByText(/\/s\/live-[a-z0-9]+\/$/).first().isVisible());
      check('线上：控制台没有脚本错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
      await consoleCtx.close();

      // 2) 整站代理 + 无感验证（模拟真人：普通 UA、藏掉自动化标记）。
      // 源站默认用 example.com；平台的出网是受限的，连不出去时用 LIVE_ORIGIN 换一个平台上能访问的地址。
      const ORIGIN = process.env.LIVE_ORIGIN ?? 'https://example.com';
      const ORIGIN_TEXT = process.env.LIVE_ORIGIN_TEXT ?? 'Example Domain';
      const ctx = await browser.newContext({ locale: 'zh-CN', userAgent: HUMAN_UA });
      const page = await ctx.newPage();
      await page.addInitScript(HIDE);
      const errors = [];
      const failedRequests = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()} ${r.failure()?.errorText ?? ''}`));
      page.on('response', (r) => {
        if (r.status() >= 400 && !/\/s\/live-[a-z0-9]+\/$/.test(r.url())) failedRequests.push(`${r.status()} ${r.url()}`);
      });
      page.on('console', (m) => {
        if (m.type() === 'error' && !/status of 403/.test(m.text())) errors.push(m.text());
      });
      const proxied = `${BASE}/s/${site.slug}/`;
      const t0 = Date.now();
      await page.goto(proxied, { waitUntil: 'domcontentloaded' });
      const reached = await page
        .getByText(ORIGIN_TEXT, { exact: false })
        .first()
        .waitFor({ timeout: 30_000 })
        .then(() => true)
        .catch(() => false);
      check('线上：浏览器走通「打开受保护的站点 → 验证 → 源站内容」', reached, `${Date.now() - t0} ms`);
      if (!reached) {
        const text = await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '(读不到)');
        console.log(`        页面 ${page.url()}\n        内容：${text.slice(0, 300).replace(/\s+/g, ' ')}\n        失败的请求：${failedRequests.slice(0, 5).join(' | ') || '（无）'}\n        脚本错误：${errors.slice(0, 3).join(' | ') || '（无）'}`);
        await shield.recorderFlush();
        const ev = await json(`/api/v1/sites/${site.id}/events?limit=8`, { headers: { cookie } });
        for (const e of ev.body?.items ?? []) console.log(`        事件 ${e.kind}/${e.action} ${JSON.stringify(e.reasons)} ${e.status ?? ''} ${e.path ?? ''}`);
      }
      const clear = (await ctx.cookies([proxied])).find((c) => c.name === '__mshield_clearance');
      check('线上：通行令牌 Cookie：Secure + HttpOnly，路径限定在站点下', Boolean(clear?.secure && clear?.httpOnly) && clear?.path === `/s/${site.slug}`, clear ? `path=${clear.path} secure=${clear.secure} httpOnly=${clear.httpOnly}` : '没找到');
      const traceText = await page.evaluate(async () => (await fetch('/cdn-cgi/trace', { cache: 'no-store' })).text());
      const ja3 = traceText.split('\n').find((l) => l.startsWith('ja3=')) ?? '';
      check('线上：拿到浏览器的 TLS 指纹', /^ja3=[0-9a-f]{32}$/.test(ja3), `${ja3}（浏览器自己发的请求）`);
      check('线上：验证过程没有脚本错误', errors.length === 0, errors.slice(0, 3).join(' | '));
      await ctx.close();
    } finally {
      await browser.close();
    }

    const events = await json(`/api/v1/sites/${site.id}/events?limit=10`, { headers: { cookie } });
    const items = events.body?.items ?? [];
    check('线上：验证过程记成了事件', items.some((e) => e.kind === 'challenge' && e.challenge?.outcome === 'passed'), items.map((e) => `${e.kind}:${e.action}`).join(' '));
    const silent = items.find((e) => e.kind === 'request' && e.action === 'silent');
    check('线上：事件里的访客 IP 是真实 IP', Boolean(silent?.ip) && !/^(10\.|127\.)/.test(silent?.ip ?? ''), silent?.ip ?? '没有请求事件');
  } finally {
    const del = await json(`/api/v1/sites/${site.id}`, { method: 'DELETE', headers: { cookie } });
    check('线上：清理测试站点', del.status === 204, `HTTP ${del.status}`);
  }
  return finish();
}

function finish(extra = {}) {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n线上检查：${results.length - failed.length}/${results.length} 通过`);
  void extra;
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
void assert;
