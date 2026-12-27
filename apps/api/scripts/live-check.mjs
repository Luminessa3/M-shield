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
import { execSync } from 'node:child_process';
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

/**
 * 运维会话。控制台启用了自家的人机验证之后，脚本没法通过登录接口拿会话——这正是它该有的效果。
 * 用 make-session.ts 直接建一个（要数据库凭据，和 reset-password 一个级别，不是网页后门）。
 * 返回 Cookie 头和 token 本身（浏览器上下文要单独塞）。
 */
function opsSession(email) {
  const repoRoot = resolve(here, '..', '..', '..');
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const out = execSync(`${pnpm} --filter @mshield/api exec tsx scripts/make-session.ts ${JSON.stringify(email)}`, { cwd: repoRoot, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
  const token = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9_-]{40,}$/.test(l))
    .pop();
  return { token: token ?? '', cookie: token ? `mshield_sid=${token}` : '' };
}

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
  // 离线 IP 库（DB-IP Lite）随发布包走。没有它，ASN/国家规则、ASN 名单和机房识别都悄悄退化成「只认边缘透传的头」。
  check('线上：离线 IP 库已加载（ASN / 国家规则、ASN 名单、机房识别靠它）', ready.body?.geo === true, ready.body?.geo ? '已加载' : '未加载');
  const trace = await (await fetch(`${BASE}/cdn-cgi/trace`)).text();
  const ipLine = trace.split('\n').find((l) => l.startsWith('ip=')) ?? '';
  check('线上：从边缘的转发头里解析出访客 IP', /^ip=\d{1,3}(\.\d{1,3}){3}$|^ip=[0-9a-f:]+$/.test(ipLine) && !/ip=(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ipLine), ipLine);

  // 控制台启用了自家的人机验证（MESHIELD_SELF_CAPTCHA_SITEKEY）：密码登录必须先过验证，脚本拿不到凭证。
  // 所以这里先确认「会被拦」，再走运维脚本开会话。注意 2026-12-23 之前 .env.prod 里那一行写成了 `KEY = value`，
  // POSIX shell 不认，这个功能一直没真正开启——这条检查同时也在盯那个坑。
  const login = await json('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  const captchaRequired = login.status === 403 && ['CAPTCHA_REQUIRED', 'CAPTCHA_INVALID'].includes(login.body?.error?.code);
  check('线上：密码登录要先过自家的人机验证（脚本直接登录会被拒）', captchaRequired, `HTTP ${login.status} ${JSON.stringify(login.body ?? {}).slice(0, 160)}`);
  const ops = opsSession(EMAIL);
  check('线上：用运维脚本开一个控制台会话', ops.cookie.length > 0, ops.cookie ? '已建立' : 'make-session 没有输出 token');
  if (!ops.cookie) return finish();
  const cookie = ops.cookie;
  const integration = await json('/api/v1/integration', { headers: { cookie } });
  check('线上：接入信息里的地址是站点自己的', integration.body?.baseUrl === BASE && String(integration.body?.captchaScript ?? '') === `${BASE}/shield/cdn/stable/captcha.js`, `${integration.body?.baseUrl} build=${integration.body?.build}`);
  // 「稳定版」地址：始终是最新脚本、缓存 5 分钟（接入代码默认用它）。
  const stable = await fetch(`${BASE}/shield/cdn/stable/captcha.js`);
  check('线上：脚本的稳定版地址可取、缓存 5 分钟', stable.status === 200 && /max-age=300/.test(stable.headers.get('cache-control') ?? '') && !/immutable/.test(stable.headers.get('cache-control') ?? ''), `${stable.status} ${stable.headers.get('cache-control') ?? ''}`);

  const stamp = Date.now().toString(36);
  const ORIGIN = process.env.LIVE_ORIGIN ?? 'https://example.com';
  const created = await json('/api/v1/sites', { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: `线上验证 ${stamp}`, slug: `live-${stamp}`, hostnames: ['live-check.example.com'], origin: { url: ORIGIN, requireSignature: false }, initialMode: 'protect' }) });
  check('线上：建站', created.status === 201, `HTTP ${created.status}${created.status !== 201 ? ` ${JSON.stringify(created.body).slice(0, 200)}` : ''}`);
  const site = created.body?.site;
  if (!site) return finish({ cookie });
  try {
    const script = await fetch(`${BASE}/shield/cdn/v/${integration.body.build}/captcha.js`);
    check('线上：访客脚本能取到', script.status === 200 && /javascript/.test(script.headers.get('content-type') ?? ''));
    // 保存策略。必须用 base64 形式：平台边缘的防火墙会把请求体里含「敏感路径」的请求当成攻击拦掉（空响应体的 403），
    // 而策略里的蜜罐路径正是这类字符串——2026-12-22 之前线上一直存不了策略，当时的检查没有在线上保存过策略，所以没发现。
    const policyState = await json(`/api/v1/sites/${site.id}/policy`, { headers: { cookie } });
    const policyDocument = policyState.body?.current?.document;
    const encoded = await json(`/api/v1/sites/${site.id}/policy`, { method: 'PUT', headers: { cookie }, body: JSON.stringify({ documentBase64: Buffer.from(JSON.stringify(policyDocument), 'utf8').toString('base64'), note: '线上检查：保存策略' }) });
    check('线上：保存策略成功', encoded.status === 200 && encoded.body?.activeVersion === 2, `HTTP ${encoded.status}，版本 ${encoded.body?.activeVersion ?? '?'}`);
    // 对照：原样明文保存。在这个平台上预期被边缘拦掉；只记录，不计入失败（换个平台可能是通的）。
    const plain = await json(`/api/v1/sites/${site.id}/policy`, { method: 'PUT', headers: { cookie }, body: JSON.stringify({ document: policyDocument, note: '线上检查：明文保存' }) });
    console.log(`     （对照）明文保存策略：HTTP ${plain.status}${plain.status === 403 ? '，被平台边缘防火墙拦掉，所以控制台用 base64 形式' : plain.status === 200 ? '，这个平台不拦' : ''}`);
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
      // 登录页一进来就该看到我们自己的验证组件（不再等连错几次才出现）。
      await cp.locator('.ms-captcha').first().waitFor({ timeout: 15_000 }).catch(() => undefined);
      const widgetVisible = await cp.locator('.ms-captcha-row').first().isVisible().catch(() => false);
      check('线上：控制台登录页展示自家的人机验证组件', widgetVisible);
      if (widgetVisible) {
        const brandHref = (await cp.locator('a.ms-captcha-brand').first().getAttribute('href').catch(() => '')) ?? '';
        check('线上：组件右下角的品牌链接指向控制台自己', brandHref === BASE, brandHref || '没有品牌链接');
      }
      // 脚本过不了自己的验证，所以用运维会话进控制台。
      await consoleCtx.addCookies([{ name: 'mshield_sid', value: ops.token, url: BASE, httpOnly: true, secure: true, sameSite: 'Lax' }]);
      await cp.goto(BASE, { waitUntil: 'networkidle' });
      await cp.getByText('总请求', { exact: true }).first().waitFor({ timeout: 30_000 });
      check('线上：带运维会话进入控制台总览', true);
      await cp.goto(`${BASE}/sites/${site.id}/setup`, { waitUntil: 'networkidle' });
      // 接入指引按「嵌入式 → 组件 → 整站代理」排，默认显示第一个页签；「访问地址」在整站代理那一页里。
      await cp.getByText('自己不会做？把这段提示词发给 AI', { exact: false }).first().waitFor({ timeout: 20_000 });
      check('线上：接入指引页可用（顶部有「把提示词发给 AI」卡片）', true);
      // 只提供两种接入方式（整站代理已从产品里去掉）。
      check(
        '线上：接入指引只有嵌入式防护盾和人机验证组件两个页签',
        (await cp.getByRole('tab', { name: '嵌入式防护盾' }).isVisible()) && (await cp.getByRole('tab', { name: '人机验证组件' }).isVisible()) && (await cp.getByRole('tab', { name: '整站代理' }).count()) === 0,
      );
      check('线上：控制台没有脚本错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

      // 人机验证组件右下角「隐私 · 帮助」两个链接的落地页：访客没登录，必须能匿名打开。
      const anonCtx = await browser.newContext({ locale: 'zh-CN' });
      const ap = await anonCtx.newPage();
      for (const [path, heading] of [
        ['/privacy', '隐私说明'],
        ['/help', '帮助'],
      ]) {
        await ap.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
        const h1 = (await ap.locator('h1').first().innerText().catch(() => '')).trim();
        check(`线上：${path} 匿名可打开且标题是「${heading}」`, h1 === heading, h1 || '没有 h1');
      }
      const logoRes = await ap.request.get(`${BASE}/logo.svg`);
      check('线上：favicon 图标可取到', logoRes.status() === 200 && /image\/svg\+xml/.test(logoRes.headers()['content-type'] ?? ''), `${logoRes.status()} ${logoRes.headers()['content-type'] ?? ''}`);
      await anonCtx.close();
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
      if (/^ja3=[0-9a-f]{32}$/.test(ja3)) {
        check('线上：拿到浏览器的 TLS 指纹', true, `${ja3}（浏览器自己发的请求）`);
      } else {
        // 2026-12-22 起观测到平台边缘不再透传 TLS 指纹（/cdn-cgi/trace 回 ja3=unknown）。这是平台侧的能力变化，不归我们控制；
        // 没有指纹时那几个信号自动失效，不影响其它判定，所以只如实记一笔，不算失败。
        check('线上：TLS 指纹（平台这次没有提供，相关信号自动失效）', traceText.includes('ja3='), ja3 || '没有 ja3 这一行');
      }
      check('线上：验证过程没有脚本错误', errors.length === 0, errors.slice(0, 3).join(' | '));
      await ctx.close();
    } finally {
      await browser.close();
    }

    const events = await json(`/api/v1/sites/${site.id}/events?limit=10`, { headers: { cookie } });
    const items = events.body?.items ?? [];
    // 这次访客可能被无感放行、也可能被要求交互验证，取决于风险评分；两种都算「验证过程被记成了事件」。
    check(
      '线上：验证过程记成了事件（无感或交互验证都算）',
      items.some((e) => (e.kind === 'challenge' && e.challenge?.outcome === 'passed') || (e.kind === 'request' && (e.action === 'silent' || e.action === 'pass'))),
      items.map((e) => `${e.kind}:${e.action}${e.challenge ? `(${e.challenge.outcome})` : ''}`).join(' '),
    );
    const silent = items.find((e) => e.kind === 'request' && e.action === 'silent');
    check('线上：事件里的访客 IP 是真实 IP', Boolean(silent?.ip) && !/^(10\.|127\.)/.test(silent?.ip ?? ''), silent?.ip ?? '没有请求事件');

    // 账号体系和邮件。本地能发信不代表线上能发：平台容器的出网受限，必须从线上真发一次才算数。
    // 用「注册验证码」这个接口来试，因为它发信失败会报 502（找回密码接口为了不暴露邮箱是否注册，失败也回 ok）。
    const authSettings = await json('/api/v1/auth/settings');
    check('线上：公开的注册设置能取到', authSettings.status === 200 && typeof authSettings.body?.registrationOpen === 'boolean', JSON.stringify(authSettings.body));
    const me = await json('/api/v1/auth/me', { headers: { cookie } });
    check('线上：会话信息里有系统角色', me.body?.user?.systemRole === 'admin', `systemRole=${me.body?.user?.systemRole ?? '?'}`);
    const adminUsers = await json('/api/v1/admin/users?pageSize=1', { headers: { cookie } });
    check('线上：系统管理接口可用', adminUsers.status === 200 && typeof adminUsers.body?.total === 'number', `HTTP ${adminUsers.status}，用户数 ${adminUsers.body?.total ?? '?'}`);
    if (authSettings.body?.emailConfigured && process.env.LIVE_TEST_EMAIL === '1') {
      // 这一跑会真的发一封邮件，默认不跑（免得每次检查都浪费发信额度）：要验证「平台容器连不连得上邮件服务」时，
      // 设 LIVE_TEST_EMAIL=1 再跑。用「注册验证码」这个接口来试，因为它发信失败会报 502（找回密码接口为了不暴露邮箱是否注册，失败也回 ok）。
      const adminSettings = await json('/api/v1/admin/settings', { headers: { cookie } });
      const sent = await json('/api/v1/auth/email-code', { method: 'POST', body: JSON.stringify({ email: EMAIL, purpose: 'register', inviteCode: adminSettings.body?.inviteCode ?? undefined }) });
      check('线上：邮件服务可用（从线上真发了一封验证码邮件到站长邮箱）', sent.status === 200 && sent.body?.emailRequired === true, `HTTP ${sent.status} ${JSON.stringify(sent.body ?? {}).slice(0, 120)}`);
    } else {
      console.log(`     邮件真发信的检查没有跑（${authSettings.body?.emailConfigured ? '要跑请设 LIVE_TEST_EMAIL=1' : '邮件服务没有配置'}）。容器重启、休眠唤醒都不会发信，只有访客点「发送验证码」才会。`);
    }
    // 普通用户的界面：首页是登录页；未登录时系统管理的页面会送去登录。
    const anonAdmin = await json('/api/v1/admin/stats');
    check('线上：没登录访问不了系统管理', anonAdmin.status === 401, `HTTP ${anonAdmin.status}`);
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
