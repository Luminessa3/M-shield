/**
 * 发布包的冒烟测试：真的把 release/server.mjs 跑起来，从外面当它是线上服务来检查。
 *   - 进程能起、迁移能跑、健康检查通过
 *   - 控制台页面、脚本、素材能取到；未知地址按接口返回 JSON 404
 *   - 登录 → 建站 → 浏览器打开受保护的站点 → 无感验证 → 进入源站
 *   - 冷启动时间（进程启动到健康检查通过）
 *
 * 运行：pnpm --filter @mshield/api exec node scripts/release-smoke.mjs [发布目录]
 * 数据库：按 mshield.env 里的配置来。配了外部 Postgres 就真的连它（建一个测试站点、记几条事件，测完删掉站点）；
 * 没配就用 PGlite，目录指到临时目录。不想碰外部数据库时设 RELEASE_SMOKE_SKIP_EXTERNAL_DB=1。
 * 这个测试直接启动 node，不经过 run.sh；run.sh 加载配置那一步由 build-release.mjs 用真实的 sh 验证。
 */
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const release = resolve(process.argv[2] ?? join(here, '..', 'release'));
const PORT = Number(process.env.RELEASE_SMOKE_PORT ?? 4789);
const BASE = `http://127.0.0.1:${PORT}`;
const BROWSERS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
const HIDE = `Object.defineProperty(Navigator.prototype,'webdriver',{get:function(){return false},configurable:true});(function(){var d=console.debug.bind(console);console.debug=function(){var a=Array.prototype.map.call(arguments,function(x){return typeof x==='object'&&x!==null?'[object]':x});d.apply(console,a)}})();`;
const HUMAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/**
 * 运维会话。控制台启用了自家的人机验证（MESHIELD_SELF_CAPTCHA_SITEKEY）之后，脚本没法通过登录接口拿会话——这正是它该有的效果。
 * 用 make-session.ts 直接建一个（要数据库凭据，和 reset-password 一个级别，不是网页后门）。返回会话令牌。
 */
function opsSession(email, env) {
  const repoRoot = resolve(here, '..', '..', '..');
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const out = execSync(`${pnpm} --filter @mshield/api exec tsx scripts/make-session.ts ${JSON.stringify(email)}`, { cwd: repoRoot, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9_-]{40,}$/.test(l))
    .pop();
}

async function main() {
  assert.ok(existsSync(join(release, 'server.mjs')), `发布目录里没有 server.mjs：${release}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'mshield-release-smoke-'));
  const envText = existsSync(join(release, 'mshield.env')) ? readFileSync(join(release, 'mshield.env'), 'utf8') : '';
  const hasPostgres = /^MESHIELD_DATABASE_URL=\S+/m.test(envText);
  // 和 run.sh 一样把 mshield.env 里的配置加载进环境（run.sh 用 POSIX shell 点进来；这里用 JS 解析，值的单引号要去掉）。
  // shell 加载这一步本身由 build-release.mjs 用真实的 sh 验证过。
  const fileEnv = Object.fromEntries(
    envText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map((l) => {
      const i = l.indexOf('=');
      let value = l.slice(i + 1);
      if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) value = value.slice(1, -1).replace(/'\\''/g, "'");
      else if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
      return [l.slice(0, i), value];
    }),
  );

    // 测试里的源站是本机的假站；生产默认不许源站指向内网，所以这一项只在这次测试里放开。
    // 对外地址和监听地址也改成本机的：配置里写的是线上域名。
    const smokeEnv = { ...process.env, ...fileEnv, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(PORT), MESHIELD_PGLITE_DIR: join(dataDir, 'pglite'), MESHIELD_CORS_ORIGINS: `http://127.0.0.1:${PORT}`, MESHIELD_PUBLIC_URL: BASE, MESHIELD_ALLOW_PRIVATE_ORIGINS: 'true' };
    // 配了外部数据库就真的连它（会建一个测试站点、记几条事件，测完删掉站点）——发布包连不连得上配置里的数据库，正是这里要回答的问题。
    // 设 RELEASE_SMOKE_SKIP_EXTERNAL_DB=1 可以不用外部数据库（这时下面的「数据库」标签写的是 PGlite）。
    const usesExternalDb = hasPostgres && process.env.RELEASE_SMOKE_SKIP_EXTERNAL_DB !== '1';
    if (!usesExternalDb) delete smokeEnv.MESHIELD_DATABASE_URL;
    const dbLabel = usesExternalDb ? '外部 Postgres' : 'PGlite';
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: release,
      env: smokeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));

  const t0 = Date.now();
  let ready = false;
  for (let i = 0; i < 150; i += 1) {
    try {
      const res = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // 还没起来
    }
    await sleep(200);
  }
  const coldMs = Date.now() - t0;
  if (!ready) {
    console.log(logs.slice(-3000));
    throw new Error('服务没有起来');
  }
  check('发布包：服务启动、健康检查通过', ready, `冷启动 ${coldMs} ms（${dbLabel}）`);
  // 数据库必须是配置里指定的那一个：2026-12-21 线上出过「配置了外部数据库、服务却悄悄用回临时库」的事。
  const readyBody = await (await fetch(`${BASE}/readyz`)).json();
  check('发布包：数据库可用，而且是配置里指定的那一个', readyBody.ok === true && readyBody.database === (usesExternalDb ? 'postgres' : 'pglite'), `database=${readyBody.database}，期望 ${usesExternalDb ? 'postgres' : 'pglite'}`);
  // 离线 IP 库随发布包走（assets/geo/）。没带上时 ASN/国家规则和机房识别会悄悄退化成「只认边缘透传的头」，所以要在这里看见。
  check('发布包：离线 IP 库已带上（ASN / 国家规则、机房识别靠它）', readyBody.geo === true, readyBody.geo ? '已加载' : '未加载：检查 apps/api/assets/geo/ 下有没有 dbip-*-lite-*.csv.gz');
  const index = await fetch(`${BASE}/`, { headers: { accept: 'text/html' } });
  const indexText = await index.text();
  check('发布包：根路径是控制台页面', index.status === 200 && /<div id="root">/.test(indexText) && indexText.includes('/assets/'));
  const assetMatch = /src="(\/assets\/index-[^"]+\.js)"/.exec(indexText);
  const asset = await fetch(`${BASE}${assetMatch?.[1] ?? '/assets/none.js'}`);
  check('发布包：控制台脚本能取到、长缓存', asset.status === 200 && /immutable/.test(asset.headers.get('cache-control') ?? ''));
  const spa = await fetch(`${BASE}/sites/abc/setup`, { headers: { accept: 'text/html' } });
  check('发布包：前端路由的地址也给控制台页面（不缓存）', spa.status === 200 && /no-cache/.test(spa.headers.get('cache-control') ?? '') && /<div id="root">/.test(await spa.text()));
  const api404 = await fetch(`${BASE}/api/v1/nope`, { headers: { accept: 'text/html' } });
  check('发布包：未知接口是 JSON 404', api404.status === 404 && (api404.headers.get('content-type') ?? '').includes('json'));
  const ping = await (await fetch(`${BASE}/shield/api/v1/ping`)).json();
  const script = await fetch(`${BASE}/shield/cdn/v/${ping.build}/captcha.js`);
  check('发布包：访客脚本能取到', script.status === 200, `脚本版本 ${ping.build}`);
  // 「稳定版」地址：接入代码默认用它。始终是最新脚本、缓存 5 分钟，所以脚本更新后别人网页里不用改代码。
  const stable = await fetch(`${BASE}/shield/cdn/stable/captcha.js`);
  check('发布包：脚本的稳定版地址可取、缓存 5 分钟', stable.status === 200 && (await stable.text()) === (await script.text()) && /max-age=300/.test(stable.headers.get('cache-control') ?? ''), `${stable.status} ${stable.headers.get('cache-control') ?? ''}`);
  // 题目素材只给图片。索引文件记着每个字形是哪个字、每张背景的缺口在哪，给了它脚本不用看图就能查表解题（2026-12-21 发现线上在给）。
  const packIndex = JSON.parse(readFileSync(join(release, 'assets', 'puzzles', 'index.json'), 'utf8'));
  const sampleImage = packIndex.backgrounds[0].file;
  const glyphSheet = Object.keys(JSON.parse(readFileSync(join(release, 'assets', 'glyphs', 'index.json'), 'utf8')).sheets)[0];
  const [indexPuzzles, indexGlyphs, image, glyphImage] = await Promise.all([fetch(`${BASE}/shield/assets/puzzles/index.json`), fetch(`${BASE}/shield/assets/glyphs/index.json`), fetch(`${BASE}/shield/assets/puzzles/${sampleImage}`), fetch(`${BASE}/shield/assets/glyphs/${glyphSheet}`)]);
  check(
    '发布包：题目素材的图片能取到，索引文件和字形图集取不到',
    image.status === 200 && (image.headers.get('content-type') ?? '').startsWith('image/') && indexPuzzles.status === 404 && indexGlyphs.status === 404 && glyphImage.status === 404,
    `${sampleImage} → ${image.status}；两个索引 → ${indexPuzzles.status} / ${indexGlyphs.status}；字形图集 → ${glyphImage.status}`,
  );

  // 读配置里的站长账号来登录（没有就跳过登录后的检查）。
  const email = fileEnv.MESHIELD_BOOTSTRAP_EMAIL?.trim();
  const password = fileEnv.MESHIELD_BOOTSTRAP_PASSWORD?.trim();
  // 控制台启用了自家的人机验证时，登录接口会拒绝没有凭证的密码登录（CAPTCHA_REQUIRED）——这是设计如此，
  // 所以这里先确认「会被拒」，再像 live-check 那样用运维脚本开一个会话。
  const selfCaptcha = Boolean(fileEnv.MESHIELD_SELF_CAPTCHA_SITEKEY?.trim());
  if (email && password) {
    let cookie = '';
    let opsToken = '';
    const login = await fetch(`${BASE}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ email, password }) });
    if (selfCaptcha) {
      const body = await login.json().catch(() => null);
      check('发布包：密码登录要先过自家的人机验证（脚本直接登录会被拒）', login.status === 403 && ['CAPTCHA_REQUIRED', 'CAPTCHA_INVALID'].includes(body?.error?.code), `HTTP ${login.status} ${JSON.stringify(body ?? {}).slice(0, 120)}`);
      opsToken = opsSession(email, fileEnv) ?? '';
      cookie = opsToken ? `mshield_sid=${opsToken}` : '';
      check('发布包：用运维脚本开一个控制台会话', opsToken !== '', opsToken ? '已建立' : 'make-session 没有输出 token');
    } else {
      check('发布包：站长账号能登录', login.status === 200, `HTTP ${login.status}`);
      cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    }
    const site = cookie
      ? await (
          await fetch(`${BASE}/api/v1/sites`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: BASE, cookie },
            body: JSON.stringify({ name: `发布冒烟 ${Date.now()}`, slug: `rel-${Date.now().toString(36)}`, hostnames: ['smoke.example.com'], origin: { url: 'http://127.0.0.1:9' }, initialMode: 'protect' }),
          })
        ).json()
      : {};
    check('发布包：能建站并拿到 siteKey', /^sk_[0-9a-f]{20}$/.test(site.site?.siteKey ?? ''));
    if (site.site) {
      // 把源站指到一个本机的假站，再用浏览器走一遍。
      const origin = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1 id="origin-ok">源站内容</h1></body></html>');
      });
      await new Promise((r) => origin.listen(0, '127.0.0.1', r));
      const put = await fetch(`${BASE}/api/v1/sites/${site.site.id}/origin`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: BASE, cookie }, body: JSON.stringify({ url: `http://127.0.0.1:${origin.address().port}`, requireSignature: false }) });
      assert.equal(put.status, 200, await put.text());
      const executablePath = BROWSERS.find((p) => existsSync(p));
      if (executablePath) {
        const browser = await chromium.launch({ channel: 'msedge', headless: true }).catch(() => chromium.launch({ executablePath, headless: true }));
        const context = await browser.newContext({ locale: 'zh-CN', userAgent: HUMAN_UA });
        const page = await context.newPage();
        await page.addInitScript(HIDE);
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => {
          if (m.type() !== 'error') return;
          // 拦截页是 403 下发的、未登录时会话检查是 401：这两条是预期行为，不算错误。
          if (/status of 403/.test(m.text()) || /Failed to load resource.*401/.test(m.text())) return;
          errors.push(m.text());
        });
        const t1 = Date.now();
        await page.goto(`${BASE}/s/${site.site.slug}/`, { waitUntil: 'domcontentloaded' });
        await page.locator('#origin-ok').waitFor({ timeout: 20_000 });
        check('发布包：浏览器走通「打开站点 → 验证 → 源站」', true, `${Date.now() - t1} ms`);
        const clear = (await context.cookies([`${BASE}/s/${site.site.slug}/`])).find((c) => c.name === '__mshield_clearance');
        check('发布包：通行令牌写进了 Cookie', Boolean(clear?.httpOnly), clear ? `Secure=${clear.secure}` : '没找到');
        // 控制台页面能渲染；登录这一步按有没有自防护分两种走法。
        await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
        check('发布包：控制台登录页渲染', await page.getByRole('button', { name: /登\s*录/ }).isVisible());
        if (selfCaptcha) {
          // 登录页带着自家的人机验证组件；脚本不去点它，把运维会话塞进浏览器，直接看登录后的页面。
          const widget = page.locator('.ms-captcha, .mshield-captcha');
          await widget.first().waitFor({ timeout: 15_000 }).catch(() => undefined);
          check('发布包：登录页带着自家的人机验证组件', (await widget.count()) > 0);
          await context.addCookies([{ name: 'mshield_sid', value: opsToken, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
          await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
        } else {
          await page.getByLabel('邮箱').fill(email);
          await page.getByLabel('密码').fill(password);
          await page.getByRole('button', { name: /登\s*录/ }).click();
          await page.waitForURL((u) => new URL(u.toString()).pathname === '/', { timeout: 20_000 });
        }
        await page.getByText('总请求', { exact: true }).first().waitFor({ timeout: 20_000 });
        check('发布包：控制台登录后进入总览', true);
        check('发布包：页面没有脚本错误', errors.length === 0, errors.slice(0, 3).join(' | '));
        await browser.close();
        // 实例休眠或重启后令牌还在不在，取决于数据库；这里至少确认事件落了库。
        const events = await (await fetch(`${BASE}/api/v1/sites/${site.site.id}/events?limit=5`, { headers: { cookie } })).json();
        check('发布包：验证过程记成了事件', events.items?.some((e) => e.kind === 'challenge' && e.challenge?.outcome === 'passed') ?? false);
      }
      await new Promise((r) => origin.close(() => r()));
      const del = await fetch(`${BASE}/api/v1/sites/${site.site.id}`, { method: 'DELETE', headers: { cookie, origin: BASE } });
      check('发布包：清理测试站点', del.status === 204);
    }
  } else {
    console.log('配置里没有站长账号，跳过登录相关的检查');
  }

  child.kill();
  await new Promise((r) => child.on('exit', r));
  rmSync(dataDir, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n发布包检查：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
