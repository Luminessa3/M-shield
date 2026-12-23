/**
 * 验证 docs/examples 里给站长复制的代码是对的：拿服务端真实签发的令牌，让每一份示例代码校验一遍。
 *   Node（jsonwebtoken）、Python（PyJWT）、Go（golang-jwt）：有效的要通过，错的（改过、过期、密钥不对、站点不对、换网段）要拒绝。
 *   Node 的两个 Express 中间件：起一个真的 Express 应用，带令牌能过、不带令牌给验证页或 403。
 *
 * 运行：pnpm examples（需要本机有 python 和 go；缺哪个就跳过哪个，并说明没有验证）
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { issueToken, ipPrefix, solvePow } from '@mshield/shield-core';
import { openPuzzle } from '../src/shield/puzzles';
import { BROWSER_HEADERS, createTestContext, visitorHeaders } from '../src/testkit';
import { createSite } from '../test/helpers';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const nodeDir = join(repo, 'docs', 'examples', 'node');
const pyFile = join(repo, 'docs', 'examples', 'python', 'verify_token.py');
const goDir = join(repo, 'docs', 'examples', 'go');

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
const check = (name: string, ok: boolean, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const ENV = {
  ua: BROWSER_HEADERS['user-agent'], platform: 'Win32', languages: ['zh-CN'], plugins: 5, chrome: true, webdriver: false, cdp: false, screen: [1920, 1080], inner: [1900, 900], dpr: 1, touch: 0,
  webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', uaData: { platform: 'Windows', mobile: false }, worker: true, cookieEnabled: true,
};
const BEHAVIOR = { mouse: 30, key: 1, touch: 0, scroll: 1, durationMs: 1500, visible: true, regular: false };

function has(cmd: string, versionFlag = '--version'): boolean {
  const r = spawnSync(cmd, [versionFlag], { stdio: 'ignore', shell: process.platform === 'win32' });
  return r.status === 0;
}

/**
 * 像人一样把鼠标移到每个字上点一下：指针轨迹带加减速和抖动，点击之间有找下一个字的停顿，远的字花的时间更长。
 * 抗自动化检查会看这些（反应时间、轨迹密度、笔直、匀速、节奏），所以示例里交的卷也要是「真人」的形状——
 * 它同时在说明脚本和组件实际发给服务的到底是什么。
 */
/** 笔画重心（题面坐标）：判分要求点在笔画所在的那一片，点字框正中不一定在笔画上。 */
function inkCenter(t: { x: number; y: number; w: number; h: number; r?: number; ink?: string }): { x: number; y: number } {
  if (!t.ink) return { x: t.x + t.w / 2, y: t.y + t.h / 2 };
  const bits = Buffer.from(t.ink, 'base64');
  let minX = 32, minY = 32, maxX = -1, maxY = -1;
  for (let gy = 0; gy < 32; gy += 1) for (let gx = 0; gx < 32; gx += 1) {
    const i = gy * 32 + gx;
    if ((bits[i >> 3]! & (1 << (i & 7))) === 0) continue;
    if (gx < minX) minX = gx;
    if (gx > maxX) maxX = gx;
    if (gy < minY) minY = gy;
    if (gy > maxY) maxY = gy;
  }
  if (maxX < 0) return { x: t.x + t.w / 2, y: t.y + t.h / 2 };
  const nx = (minX + maxX + 1) / 2 / 32;
  const ny = (minY + maxY + 1) / 2 / 32;
  const dx = (nx - 0.5) * t.w;
  const dy = (ny - 0.5) * t.h;
  const a = ((t.r ?? 0) * Math.PI) / 180;
  return { x: t.x + t.w / 2 + dx * Math.cos(a) - dy * Math.sin(a), y: t.y + t.h / 2 + dx * Math.sin(a) + dy * Math.cos(a) };
}

function humanClickSubmission(targets: Array<{ x: number; y: number; w: number; h: number; r?: number; ink?: string }>): {
  answer: { points: Array<[number, number]> };
  readyAt: number;
  clicks: Array<{ t: number; x: number; y: number }>;
  trail: Array<[number, number, number]>;
} {
  const trail: Array<[number, number, number]> = [];
  const clicks: Array<{ t: number; x: number; y: number }> = [];
  const round = (v: number): number => Math.round(v * 10) / 10;
  const readyAt = 700;
  let t = readyAt;
  let from = { x: 160, y: 100 };
  for (const [i, target] of targets.entries()) {
    const to = inkCenter(target);
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    // 找字、把鼠标移过去：远的要更久（接近费茨定律）。
    t += 600 + (i % 3) * 170;
    const steps = 14 + (i % 5) * 3;
    const duration = 260 + (i % 4) * 70 + distance * 1.6;
    for (let k = 1; k <= steps; k += 1) {
      const p = k / steps;
      const eased = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2; // 先加速后减速
      const wobble = Math.sin(p * Math.PI * (2 + (i % 3))) * (1.2 + (i % 2));
      trail.push([Math.round(t + p * duration), round(from.x + (to.x - from.x) * eased + wobble), round(from.y + (to.y - from.y) * eased - wobble * 0.7)]);
    }
    t += duration;
    clicks.push({ t: Math.round(t), x: round(to.x), y: round(to.y) });
    trail.push([Math.round(t), round(to.x), round(to.y)]);
    from = to;
  }
  return { answer: { points: clicks.map(({ x, y }) => [x, y] as [number, number]) }, readyAt, clicks, trail };
}

async function main() {
  const ctx = await createTestContext();
  try {
    const site = await createSite(ctx, ctx.a, { name: '示例校验', slug: 'examples-x', hostnames: ['examples.example.com'], initialMode: 'protect' });
    const secret = site.secret?.secret ?? '';
    const siteKey = site.site.siteKey;
    const IP = '203.0.113.7';
    const headers = visitorHeaders(IP);

    // 真实签发的两种令牌。
    let s = JSON.parse((await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: siteKey, env: ENV }, headers })).body);
    for (let i = 0; i < 4 && s.status === 'pow'; i += 1) {
      s = JSON.parse((await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/shield/verify', payload: { sitekey: siteKey, pow: { token: s.pow.token, counter: solvePow(s.pow.token, s.pow.bits)! }, env: ENV, behavior: BEHAVIOR }, headers })).body);
    }
    assert.equal(s.status, 'pass', '拿到通行令牌');
    const clearance: string = s.token;
    const issued = JSON.parse((await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/captcha/challenge', payload: { sitekey: siteKey, kind: 'slider', env: ENV }, headers })).body);
    const rt = await ctx.app.shield.store.bySiteKey(siteKey);
    const sealed = openPuzzle(issued.challengeId, rt!.puzzleKey);
    assert.ok(sealed && sealed.k === 'slider');
    // 出题后 150 毫秒内就交卷会被当成「没有渲染直接答」拒掉（S7 的到达过早检查）：模拟真人看题的时间。
    await new Promise((r) => setTimeout(r, 900));
    const verified = JSON.parse((await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/captcha/verify', payload: { sitekey: siteKey, challengeId: issued.challengeId, answer: sealed.x, keyboard: true, env: ENV, behavior: { ...BEHAVIOR, key: 5 } }, headers })).body);
    assert.equal(verified.success, true, '拿到表单凭证');
    const captcha: string = verified.token;
    const tampered = `${captcha.slice(0, -3)}abc`;
    // 没绑定网段的凭证：防护盾认不出访客 IP 时（本地联调、内网部署）签出来的就是这种，ipf 为空。
    const unbound = issueToken({ secret, type: 'captcha', siteKey, level: 'interactive', ipPrefix: null, uaHash: 'uah', ttlSec: 300 }).token;
    const otherSite = await createSite(ctx, ctx.a, { name: '示例校验乙', slug: 'examples-y', hostnames: ['examples2.example.com'] });
    // 把过期时间改成过去的，再用同一个密钥签名，模拟「签名对但过期」的凭证。
    const expiredFor = (token: string, key: string): string => {
      const [h, p] = token.split('.');
      const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
      payload.iat -= 7200;
      payload.exp -= 7200;
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = createHmac('sha256', key).update(`${h}.${body}`).digest('base64url');
      return `${h}.${body}.${sig}`;
    };

    const cases = [
      { name: '表单凭证', token: captcha, type: 'captcha', ok: true },
      { name: '通行令牌', token: clearance, type: 'clearance', ok: true },
      { name: '类型填错（把通行令牌当表单凭证）', token: clearance, type: 'captcha', ok: false },
      { name: '被改过的凭证', token: tampered, type: 'captcha', ok: false },
      { name: '过期的凭证', token: expiredFor(captcha, secret), type: 'captcha', ok: false },
      { name: '密钥不对', token: captcha, type: 'captcha', secret: 'wrong-secret-wrong-secret-wrong', ok: false },
      { name: '不是这个站点的凭证', token: captcha, type: 'captcha', siteKey: otherSite.site.siteKey, ok: false },
      { name: '访客在签发时的网段', token: captcha, type: 'captcha', ip: IP, ok: true },
      { name: '访客换了网段', token: captcha, type: 'captcha', ip: '198.51.100.9', ok: false },
      { name: '没绑定网段的凭证（签发时认不出访客 IP）', token: unbound, type: 'captcha', ip: IP, ok: true },
    ];

    // ---------- 控制台「源站」页生成的签名校验片段 ----------
    // 片段是给站长复制的字符串。把字符串当代码执行，装进真的 Express / Fastify 里，用真实签名去打。
    const { expressSnippet, fastifySnippet } = await import('../../console/src/pages/site/origin/snippets');
    const { signOriginRequest } = await import('../src/lib/crypto');
    const apiRequire = createRequire(join(repo, 'apps', 'api', 'package.json'));
    const keyId = 'key_test01';
    const originSecret = 'origin-secret-for-example-check';
    const good = signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId);
    const fakeReq = (header?: string) => ({ headers: { 'x-mshield-signature': header }, method: 'GET', originalUrl: '/goods?id=1', url: '/goods?id=1' });
    const fakeRes = () => {
      const r = { statusCode: 200, body: '', status(c: number) { r.statusCode = c; return r; }, send(b: string) { r.body = b; return r; } };
      return r;
    };
    {
      let guard: ((req: unknown, res: ReturnType<typeof fakeRes>, next: () => void) => void) | undefined;
      // 片段在加载时就读环境变量里的密钥，所以要先设好。
      process.env.MSHIELD_ORIGIN_SECRET = originSecret;
      new Function('require', 'app', expressSnippet(keyId))(apiRequire, { use: (fn: typeof guard) => (guard = fn) });
      const okRes = fakeRes();
      let passed = false;
      guard!(fakeReq(good), okRes, () => (passed = true));
      const badRes = fakeRes();
      let badPassed = false;
      guard!(fakeReq('v1=key_test01:1:deadbeef'), badRes, () => (badPassed = true));
      const noneRes = fakeRes();
      let nonePassed = false;
      guard!(fakeReq(undefined), noneRes, () => (nonePassed = true));
      check('控制台片段 Express 源站签名校验：有效签名放行、无效和缺失都 403', passed && badRes.statusCode === 403 && !badPassed && noneRes.statusCode === 403 && !nonePassed, `${okRes.statusCode}/${badRes.statusCode}/${noneRes.statusCode}`);
    }
    {
      const fastify = apiRequire('fastify') as typeof import('fastify');
      const guard = new Function('require', 'module', `${fastifySnippet(keyId)}\nreturn mshieldSignatureGuard;`)(apiRequire, { exports: {} }) as (app: import('fastify').FastifyInstance) => void;
      const app = fastify();
      // 按片段里的用法：对根实例直接调用，再注册路由。
      guard(app);
      app.get('/x', async () => ({ ok: true }));
      const ok = await app.inject({ method: 'GET', url: '/x', headers: { 'x-mshield-signature': signOriginRequest(originSecret, 'GET', '/x', keyId) } });
      const bad = await app.inject({ method: 'GET', url: '/x', headers: { 'x-mshield-signature': signOriginRequest('other-secret', 'GET', '/x', keyId) } });
      const none = await app.inject({ method: 'GET', url: '/x' });
      check('控制台片段 Fastify 源站签名校验：有效签名 200、错误密钥 403、缺失 403', ok.statusCode === 200 && bad.statusCode === 403 && none.statusCode === 403, `${ok.statusCode}/${bad.statusCode}/${none.statusCode}`);
      await app.close();
      // 反面验证：用 app.register() 的写法确实不保护根上的路由。片段改成插件的话，这个检查会提醒我们。
      const wrong = fastify();
      await wrong.register(async (instance) => guard(instance as never));
      wrong.get('/y', async () => ({ ok: true }));
      const leaked = await wrong.inject({ method: 'GET', url: '/y' });
      check('控制台片段：register 写法确实不保护根路由（所以片段里明确禁止）', leaked.statusCode === 200, `HTTP ${leaked.statusCode}`);
      await wrong.close();
    }

    // ---------- 控制台「接入指引」页生成的嵌入式防护盾中间件 ----------
    {
      const { clearanceMiddlewareExpress } = await import('../../console/src/pages/site/setup/snippets');
      const scriptUrl = 'https://shield.example/shield/cdn/v/abc/shield.js';
      let guard: ((req: unknown, res: ReturnType<typeof fakeRes>, next: () => void) => void) | undefined;
      // 片段在加载时读环境变量里的密钥，所以要先设好。
      process.env.MSHIELD_SECRET = secret;
      new Function('require', 'app', clearanceMiddlewareExpress(siteKey, scriptUrl))(createRequire(join(nodeDir, 'x.js')), { use: (fn: typeof guard) => (guard = fn) });
      const res = (accept: string, cookie?: string) => {
        const r = { statusCode: 200, body: '', type: () => r, status(c: number) { r.statusCode = c; return r; }, json: (b: unknown) => (r.body = JSON.stringify(b), r), send: (b: string) => (r.body = b, r) };
        return r;
      };
      const req = (accept: string, cookie?: string, path = '/page') => ({ headers: { accept, ...(cookie ? { cookie } : {}) }, method: 'GET', path });
      const page = res('text/html');
      let pagePassed = false;
      guard!(req('text/html'), page, () => (pagePassed = true));
      const apiRes = res('application/json');
      guard!(req('application/json'), apiRes, () => undefined);
      const okRes = res('text/html', `__mshield_clearance=${clearance}`);
      let okPassed = false;
      guard!(req('text/html', `__mshield_clearance=${clearance}`), okRes, () => (okPassed = true));
      check(
        '控制台片段 Express 嵌入式防护盾中间件：无令牌给验证页 / 接口 403 / 带令牌放行',
        // 验证页必须带 data-mshield-challenge-page：脚本靠它认出「这是后端返回的验证页」，在这种页面上手上有旧令牌也会重新验证。
        page.statusCode === 403 && page.body.includes(`data-sitekey="${siteKey}"`) && page.body.includes('data-mshield-challenge-page') && !pagePassed && apiRes.statusCode === 403 && JSON.parse(apiRes.body).error === 'challenge_required' && okPassed,
        `${page.statusCode}/${apiRes.statusCode}/${okPassed ? 'pass' : 'blocked'}`,
      );
    }

    // ---------- Node ----------
    execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'npm', process.platform === 'win32' ? ['/d', '/c', 'npm', 'install', '--no-audit', '--no-fund', '--loglevel=error'] : ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: nodeDir, stdio: 'ignore' });
    const nodeOk = cases.map((c) => spawnSync(process.execPath, [join(nodeDir, 'verify-token.js'), c.token, c.siteKey ?? siteKey, c.secret ?? secret, c.type, c.ip ?? '']).status === 0);
    check('示例 Node：有效通过、无效拒绝', cases.every((c, i) => c.ok === nodeOk[i]), cases.map((c, i) => `${c.ok === nodeOk[i] ? '✓' : '✗'}${c.name}`).join(' '));
    const { ipPrefixOf } = createRequire(import.meta.url)(join(nodeDir, 'verify-token.js')) as { ipPrefixOf: (ip: string) => string | null };
    // 最后一项是 IPv4 映射的写法：Node 服务监听双栈时，IPv4 访客的 socket 地址就是这种形式，必须按 IPv4 算。
    const SAMPLE_IPS = ['240e:346:0:0:0:0:0:1', '::1', '240e:346:e44:5a00:257e:c9e5:59d9:8ad5', '2001:db8:85a3:0:0:8a2e:370:7334', '2001:0:0:1:0:0:0:1', '::', 'fe80::1', '203.0.113.7', '198.51.100.9', '64:ff9b::1.2.3.4', '::ffff:203.0.113.7', '::FFFF:198.51.100.9'];
    const mismatches = SAMPLE_IPS.filter((ip) => ipPrefixOf(ip) !== ipPrefix(ip));
    check('示例 Node：网段写法和服务端一致', mismatches.length === 0, mismatches.map((ip) => `${ip}: ${ipPrefixOf(ip)} ≠ ${ipPrefix(ip)}`).join('；') || `${SAMPLE_IPS.length} 个地址`);

    // ---------- Node 的 Express 中间件 ----------
    const { mshieldGuard } = createRequire(import.meta.url)(join(nodeDir, 'express-guard.js')) as { mshieldGuard: (o: Record<string, unknown>) => import('express').RequestHandler };
    const { requireCaptcha } = createRequire(import.meta.url)(join(nodeDir, 'express-siteverify.js')) as { requireCaptcha: (siteKey: string, o?: Record<string, unknown>) => import('express').RequestHandler };
    const express = createRequire(import.meta.url)(join(nodeDir, 'node_modules', 'express')) as typeof import('express');
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use(mshieldGuard({ siteKey, scriptUrl: 'https://shield.example/shield.js', secret, skip: [/^\/login$/] }));
    app.post('/login', requireCaptcha(siteKey, { secret }), (req, res) => res.json({ ok: true, level: req.mshield?.lvl }));
    app.get('/', (_req, res) => res.send('<h1>home</h1>'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const browser = { accept: 'text/html,application/xhtml+xml', 'user-agent': BROWSER_HEADERS['user-agent'] };
    const home = await fetch(`${base}/`, { headers: browser });
    const homeText = await home.text();
    check('示例 Express 中间件：没有令牌打开网页 → 403 + 验证页', home.status === 403 && homeText.includes('data-mshield-challenge') && homeText.includes(`data-sitekey="${siteKey}"`), `HTTP ${home.status} ${/data-mshield-challenge/.test(homeText) ? '' : homeText.slice(0, 120)}`);
    const api = await fetch(`${base}/api/x`, { headers: { accept: 'application/json' } });
    check('示例 Express 中间件：没有令牌调接口 → 403 JSON', api.status === 403 && (await api.json()).error === 'challenge_required');
    const asset = await fetch(`${base}/app.css`);
    check('示例 Express 中间件：静态文件不受影响', asset.status === 404, `HTTP ${asset.status}`);
    const withToken = await fetch(`${base}/`, { headers: { ...browser, cookie: `__mshield_clearance=${clearance}` } });
    check('示例 Express 中间件：带通行令牌 → 放行', withToken.status === 200 && (await withToken.text()).includes('home'));
    const wrongType = await fetch(`${base}/`, { headers: { ...browser, cookie: `__mshield_clearance=${captcha}` } });
    check('示例 Express 中间件：拿表单凭证冒充通行令牌 → 不放行', wrongType.status === 403);
    const noCaptcha = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.c' }) });
    check('示例 Express 表单校验：没带凭证 → 403 captcha_required', noCaptcha.status === 403 && (await noCaptcha.json()).error === 'captcha_required');
    const formOk = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: 'a@b.c', 'mshield-captcha-response': captcha }).toString() });
    check('示例 Express 表单校验：表单编码带有效凭证 → 放行', formOk.status === 200, `HTTP ${formOk.status}`);
    const jsonBad = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ 'mshield-captcha-response': tampered }) });
    check('示例 Express 表单校验：带被改过的凭证 → 403', jsonBad.status === 403);
    server.close();

    // ---------- Python ----------
    if (has('python')) {
      const venv = mkdtempSync(join(tmpdir(), 'mshield-examples-py-'));
      try {
        const py = process.platform === 'win32' ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python');
        execFileSync('python', ['-m', 'venv', venv], { stdio: 'ignore' });
        execFileSync(py, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', 'PyJWT'], { stdio: 'ignore' });
        const pyOk = cases.map((c) => spawnSync(py, [pyFile, c.token, c.siteKey ?? siteKey, c.secret ?? secret, c.type, c.ip ?? ''], { encoding: 'utf8' }).status === 0);
        check('示例 Python：有效通过、无效拒绝', cases.every((c, i) => c.ok === pyOk[i]), cases.map((c, i) => `${c.ok === pyOk[i] ? '✓' : '✗'}${c.name}`).join(' '));
        const prefixes = spawnSync(py, ['-c', 'import sys, json; sys.path.insert(0, sys.argv[1]); from verify_token import ip_prefix_of; print(json.dumps([ip_prefix_of(x) for x in json.loads(sys.argv[2])]))', dirname(pyFile), JSON.stringify(SAMPLE_IPS)], { encoding: 'utf8' }).stdout.trim();
        const pyList = JSON.parse(prefixes) as (string | null)[];
        const pyMismatch = SAMPLE_IPS.filter((ip, i) => pyList[i] !== ipPrefix(ip));
        check('示例 Python：网段写法和服务端一致', pyMismatch.length === 0, pyMismatch.map((ip) => `${ip}: ${pyList[SAMPLE_IPS.indexOf(ip)]} ≠ ${ipPrefix(ip)}`).join('；') || `${SAMPLE_IPS.length} 个地址`);
        // 源站签名校验：用服务端签的签名去验。片段里的密钥编号和密钥是模块级变量，这里通过一个小启动脚本改掉再调用。
        const pyRunner = join(venv, 'check_signature.py');
        writeFileSync(pyRunner, [
          'import sys',
          'sys.path.insert(0, sys.argv[1])',
          'import origin_signature as o',
          'o.MSHIELD_KEY_ID = sys.argv[2]',
          'o.MSHIELD_SECRET = sys.argv[3]',
          'why = o.check_origin_signature(sys.argv[4], sys.argv[5], sys.argv[6])',
          "print('OK' if why is None else why)",
          'sys.exit(0 if why is None else 1)',
          '',
        ].join('\n'));
        const pySig = (header: string, method = 'GET', path = '/goods?id=1'): { ok: boolean; out: string } => {
          const r = spawnSync(py, [pyRunner, dirname(pyFile), keyId, originSecret, header, method, path], { encoding: 'utf8', env: { ...process.env, MSHIELD_ORIGIN_SECRET: originSecret } });
          return { ok: r.status === 0, out: `${r.status}:${(r.stdout || '').trim()}${(r.stderr || '').trim().split('\n').slice(-2).join(' / ').slice(0, 400)}` };
        };
        const pyCases = [
          pySig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId)),
          pySig(signOriginRequest('other', 'GET', '/goods?id=1', keyId)),
          pySig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId, Math.floor(Date.now() / 1000) - 400)),
          pySig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId), 'GET', '/goods?id=2'),
          pySig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId), 'POST'),
          pySig(`v1=key_other:1:${'0'.repeat(64)}`),
        ];
        check(
          '示例 Python：源站签名校验（有效通过；错误密钥、过期、路径或方法不符都拒绝）',
          pyCases.map((c) => c.ok).join() === 'true,false,false,false,false,false',
          pyCases.map((c) => c.out).join(' | '),
        );
      } finally {
        rmSync(venv, { recursive: true, force: true });
      }
    } else check('示例 Python', false, '本机没有 python，这份示例没有验证过');

    // ---------- Go ----------
    if (has('go', 'version')) {
      try {
        if (!existsSync(join(goDir, 'go.sum'))) execFileSync('go', ['mod', 'tidy'], { cwd: goDir, stdio: 'pipe' });
        const run = (args: string[]): boolean => spawnSync('go', ['run', '.', ...args], { cwd: goDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).status === 0;
        // 有效时程序退出码为 0，无效时为 1。
        const goOk = cases.map((c) => run([c.token, c.siteKey ?? siteKey, c.secret ?? secret, c.type, c.ip ?? '']));
        check('示例 Go：有效通过、无效拒绝', cases.every((c, i) => c.ok === goOk[i]), cases.map((c, i) => `${c.ok === goOk[i] ? '✓' : '✗'}${c.name}`).join(' '));
        // 网段写法：和服务端（shield-core 的 ipPrefix）逐个比对。
        const goPrefixes = JSON.parse(spawnSync('go', ['run', '.', '--prefixes', JSON.stringify(SAMPLE_IPS)], { cwd: goDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).stdout.trim() || '[]') as (string | null)[];
        const goMismatch = SAMPLE_IPS.filter((ip, i) => goPrefixes[i] !== ipPrefix(ip));
        check('示例 Go：网段写法和服务端一致', goMismatch.length === 0, goMismatch.map((ip) => `${ip}: ${goPrefixes[SAMPLE_IPS.indexOf(ip)]} ≠ ${ipPrefix(ip)}`).join('；') || `${SAMPLE_IPS.length} 个地址`);
        // 源站签名校验：用服务端签的签名去验。
        const sigEnv = { ...process.env, MSHIELD_ORIGIN_KEY_ID: keyId, MSHIELD_ORIGIN_SECRET: originSecret };
        const goSig = (header: string, method = 'GET', path = '/goods?id=1'): boolean => spawnSync('go', ['run', '.', '--signature', header, method, path], { cwd: goDir, encoding: 'utf8', env: sigEnv, stdio: ['ignore', 'pipe', 'pipe'] }).status === 0;
        check(
          '示例 Go：源站签名校验（有效通过；错误密钥、过期、路径或方法不符都拒绝）',
          goSig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId)) &&
            !goSig(signOriginRequest('other', 'GET', '/goods?id=1', keyId)) &&
            !goSig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId, Math.floor(Date.now() / 1000) - 400)) &&
            !goSig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId), 'GET', '/goods?id=2') &&
            !goSig(signOriginRequest(originSecret, 'GET', '/goods?id=1', keyId), 'POST') &&
            !goSig('v1=key_other:1:' + '0'.repeat(64)),
          '',
        );
      } catch (err) {
        const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '').trim().split('\n').slice(-4).join(' | ').slice(0, 500);
        check('示例 Go', false, stderr || (err as Error).message.slice(0, 300));
      }
    } else check('示例 Go', false, '本机没有 go，这份示例没有验证过');
  } finally {
    await ctx.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n示例代码检查：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
