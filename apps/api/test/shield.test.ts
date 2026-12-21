import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { CaptchaChallenge, ClickTextPuzzle, CreateSiteResult, PolicyDocument, ShieldStep, SiteverifyResult } from '@mshield/protocol';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { solvePow, verifyToken, type ClickGlyphBox, type ClickPoint, type EnvReport } from '@mshield/shield-core';
import { openPuzzle } from '../src/shield/puzzles';
import { BROWSER_HEADERS, visitorHeaders } from '../src/testkit';
import { verifyOriginSignature } from '../src/lib/crypto';
import { api, body, createSite, createTestContext, startFakeOrigin, type FakeOrigin, type TestContext } from './helpers';

/**
 * 防护盾的端到端测试：访客的浏览器怎么过验证、网站后端怎么校验凭证、整站代理怎么放行和拒绝。
 * 请求头用的是 2026-12-20 在托管平台探针上抓到的真实形态。
 */

const IP = '203.0.113.7';
const IP2 = '203.0.113.8';
const OTHER_PREFIX = '198.51.100.9';
const BACKEND = { 'user-agent': 'backend/1.0', 'x-forwarded-for': '203.0.113.200, 150.139.140.77, 10.97.94.208' };
const CURL = { 'user-agent': 'curl/8.5.0', accept: '*/*', 'x-forwarded-for': `${IP}, 150.139.140.77, 10.97.94.208`, 'x-bdssl-ja3': '00995777e42d4df1b4947e36ed59e03d' };

const CLEAN_ENV: EnvReport = {
  ua: BROWSER_HEADERS['user-agent'],
  platform: 'Win32',
  languages: ['zh-CN', 'zh', 'en'],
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

const BEHAVIOR = { mouse: 24, key: 2, touch: 0, scroll: 1, durationMs: 1400, visible: true, regular: false };
const NO_INPUT = { ...BEHAVIOR, mouse: 0, key: 0, scroll: 0 };

/** 一条像真人拖出来的滑块轨迹：变速、回拉、纵向抖动。 */
const HUMAN_TRAIL: [number, number, number][] = (() => {
  const xs = [0, 1, 3, 7, 13, 22, 34, 49, 67, 88, 112, 138, 160, 152, 149, 151, 150];
  const ts = [0, 18, 41, 59, 86, 104, 131, 160, 188, 214, 246, 273, 301, 335, 371, 420, 486];
  const ys = [0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 6, 6, 6, 6, 6];
  return xs.map((x, i) => [ts[i]!, x, ys[i]!]);
})();

/** 把轨迹整体缩放，让终点落在 x 上。 */
const trailTo = (x: number): [number, number, number][] => HUMAN_TRAIL.map(([t, px, py]) => [t, Math.round((px / 150) * x), py]);

/** 程序合成的轨迹：匀速直线，纵向不动。 */
const linearTrailTo = (x: number): [number, number, number][] => Array.from({ length: 30 }, (_, i) => [i * 16, Math.round((x * i) / 29), 0]);

type Events = Array<{ kind: string; action: string; wouldAction: string | null; reasons: string[]; score: number; ip: string; path: string | null; mode: string; status: number | null; challenge: { type: string; outcome: string } | null; trace: { stages: { stage: string; verdict: string; summary?: string }[] } }>;

describe('防护盾', () => {
  let ctx: TestContext;
  let origin: FakeOrigin;
  let site: CreateSiteResult;
  let secret: string;
  const siteKey = (): string => site.site.siteKey;
  const slug = (): string => site.site.slug;

  const inject = (opts: InjectOptions): Promise<LightMyRequestResponse> => ctx.app.inject(opts) as unknown as Promise<LightMyRequestResponse>;
  const post = (url: string, payload: unknown, headers: Record<string, string> = visitorHeaders(IP)) => inject({ method: 'POST', url, payload: payload as InjectOptions['payload'], headers });
  const get = (url: string, headers: Record<string, string> = visitorHeaders(IP)) => inject({ method: 'GET', url, headers });
  const step = async (res: { body: string }): Promise<ShieldStep> => JSON.parse(res.body) as ShieldStep;

  async function savePolicy(patch: Partial<PolicyDocument>, mode?: PolicyDocument['mode']): Promise<void> {
    const current = body<{ current: { document: PolicyDocument } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`));
    const doc: PolicyDocument = { ...current.current.document, ...patch, mode: mode ?? patch.mode ?? current.current.document.mode };
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: doc });
    assert.equal(res.statusCode, 200, res.body);
    ctx.app.shield.store.invalidate(site.site.id);
  }

  const DEFAULT_POLICY: Pick<PolicyDocument, 'mode' | 'rateLimits' | 'token' | 'pathRules'> = { mode: 'protect', rateLimits: { perIpPerMinute: 600, perTokenPerMinute: 600, challengePerIpPerMinute: 30 }, token: { ttlMinutes: 30, maxHours: 12 }, pathRules: [] };

  /** 像浏览器那样走完无感验证，返回最后一步。 */
  async function passSilent(ip = IP, extra: Record<string, string> = {}): Promise<ShieldStep> {
    const headers = { ...visitorHeaders(ip), ...extra };
    let s = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: CLEAN_ENV, page: '/' }, headers));
    for (let i = 0; i < 6 && s.status === 'pow'; i += 1) {
      const counter = solvePow(s.pow.token, s.pow.bits);
      assert.ok(counter, '工作量证明应该能解出来');
      s = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: s.pow.token, counter: counter! }, env: CLEAN_ENV, behavior: BEHAVIOR }, headers));
    }
    return s;
  }

  async function token(ip = IP): Promise<string> {
    const s = await passSilent(ip);
    if (s.status !== 'pass') throw new Error(`没拿到令牌：${JSON.stringify(s)}`);
    return s.token;
  }

  async function events(query = ''): Promise<Events> {
    await ctx.app.shield.recorder.flush();
    return body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events${query}`)).items;
  }

  function pageConfig(res: { body: string }): { sitekey: string; step: ShieldStep; mode: string; return?: string; returnMode?: string; appearance: { title: string; brandColor: string } } {
    const m = /id="mshield-config">([^<]*)</.exec(res.body);
    assert.ok(m, '页面里应有配置');
    return JSON.parse(m![1]!) as ReturnType<typeof pageConfig>;
  }

  const clearRates = async (pattern: string): Promise<void> => {
    await ctx.db.query('DELETE FROM rate_counters WHERE site_id = $1 AND key LIKE $2', [site.site.id, pattern]);
    // 「连错到上限」的拦截标记带着到期时间（默认 10 分钟），要单独清。
    await ctx.db.query("DELETE FROM used_challenges WHERE site_id = $1 AND id LIKE 'failblock:%'", [site.site.id]);
  };

  before(async () => {
    origin = await startFakeOrigin(true);
    ctx = await createTestContext();
    site = await createSite(ctx, ctx.a, { name: '盾测', slug: 'shield-test', hostnames: ['shop.example.com'], origin: { url: origin.url }, initialMode: 'protect' });
    secret = site.secret?.secret ?? '';
    origin.secret = site.originSecret?.secret ?? '';
    assert.ok(secret && origin.secret, '建站时应返回站点密钥和源站密钥');
    await savePolicy({ pow: { baseBits: 8, maxBitsMobile: 20, attackMultiplier: 4 } });
  });

  beforeEach(async () => {
    // 速率和失败计数是按分钟累计的，每个用例从干净的计数开始。
    await clearRates('%');
    ctx.app.shield.recorder.clearWindow();
  });

  after(async () => {
    await ctx.close();
    await origin.close();
  });

  // ---------- 基础 ----------

  it('建站时给出 siteKey、slug 和站点密钥；之后接口里不再出现密钥', async () => {
    assert.match(siteKey(), /^sk_[0-9a-f]{20}$/);
    assert.equal(site.site.slug, 'shield-test');
    const keys = body<{ siteKey: string; keyId: string; keyCreatedAt: string }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/keys`));
    assert.equal(keys.siteKey, siteKey());
    assert.match(keys.keyId, /^key_[0-9a-f]{12}$/);
    assert.equal(JSON.stringify(keys).includes(secret), false);
    assert.match((await createSite(ctx, ctx.a, { name: '自动短名', hostnames: ['auto.example.com'] })).site.slug, /^s[0-9a-f]{10}$/, '不填短名时自动生成');
  });

  it('路径短名全局唯一，格式不对返回 400', async () => {
    const dup = await api(ctx, ctx.b, 'POST', '/api/v1/sites', { name: '抢短名', hostnames: ['dup2.example.com'], slug: 'shield-test' });
    assert.equal(dup.statusCode, 409);
    assert.equal(body<{ error: { code: string } }>(dup).error.code, 'SLUG_TAKEN');
    assert.equal((await api(ctx, ctx.a, 'POST', '/api/v1/sites', { name: '坏短名', hostnames: ['bad.example.com'], slug: 'Bad Slug' })).statusCode, 400);
  });

  it('公网接口全开跨域、不缓存，预检直接通过；控制台接口仍按白名单走', async () => {
    const pre = await inject({ method: 'OPTIONS', url: '/shield/api/v1/shield/start', headers: { origin: 'https://shop.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.headers['access-control-allow-origin'], '*');
    assert.equal(pre.headers['access-control-allow-headers'], 'content-type');
    const ping = await get('/shield/api/v1/ping');
    assert.equal(ping.headers['access-control-allow-origin'], '*');
    assert.match(String(ping.headers['cache-control']), /no-store/);
    assert.equal(body<{ build: string }>(ping).build, 'testbuild');

    const evil = await inject({ method: 'OPTIONS', url: '/api/v1/sites', headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'GET' } });
    assert.equal(evil.statusCode, 403);
    const ok = await inject({ method: 'OPTIONS', url: '/api/v1/sites', headers: { origin: 'http://console.test', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.equal(ok.statusCode, 204);
    assert.equal(ok.headers['access-control-allow-origin'], 'http://console.test');
    assert.equal(ok.headers['access-control-allow-credentials'], 'true');
  });

  it('siteKey 不对返回 404；结构不对返回 400', async () => {
    assert.equal((await post('/shield/api/v1/shield/start', { sitekey: 'sk_00000000000000000000' })).statusCode, 404);
    assert.equal((await post('/shield/api/v1/shield/start', { sitekey: 'nope' })).statusCode, 400);
    assert.equal((await post('/shield/api/v1/shield/start', { sitekey: siteKey(), extra: 1 })).statusCode, 400, '多余的字段也拒');
  });

  // ---------- 嵌入式防护盾的验证流程 ----------

  it('开始验证 → 算工作量证明 → 拿到通行令牌；网站后端能离线校验', async () => {
    const start = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: CLEAN_ENV }));
    assert.equal(start.status, 'pow', JSON.stringify(start));
    assert.equal(start.pow.bits, 8);
    const res = await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter: solvePow(start.pow.token, 8)! }, env: CLEAN_ENV, behavior: BEHAVIOR });
    const s = await step(res);
    assert.equal(s.status, 'pass', res.body);
    if (s.status !== 'pass') return;
    assert.ok(s.token && s.expiresAt! > Date.now() / 1000);
    assert.equal(s.level, 'silent');
    assert.match(String(res.headers['set-cookie']), new RegExp(`__mshield_clearance=.*Path=/s/shield-test`), '验证通过的响应顺带写 Cookie（整站代理同源时用）');
    assert.match(String(res.headers['set-cookie']), /HttpOnly/);
    const v = verifyToken({ token: s.token, secret, type: 'clearance', siteKey: siteKey(), ipPrefix: '203.0.113.0/24', uaHash: undefined });
    assert.equal(v.ok, true, '拿站点密钥就能离线校验');
    if (v.ok) {
      assert.equal(v.claims.lvl, 'silent');
      assert.equal(v.claims.typ, 'clearance');
      assert.equal(v.claims.orig, v.claims.iat);
    }
  });

  it('带上还有效的旧令牌：直接换一个新的，不用再算；身份不变', async () => {
    const first = await token();
    const s = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: CLEAN_ENV, token: first }));
    assert.equal(s.status, 'pass');
    if (s.status !== 'pass') return;
    const a = verifyToken({ token: first, secret, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined });
    const b = verifyToken({ token: s.token, secret, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined });
    if (a.ok && b.ok) {
      assert.equal(b.claims.jti, a.claims.jti, '续期不换身份，令牌预算不会重置');
      assert.equal(b.claims.orig, a.claims.orig);
    }
  });

  it('工作量的解不能用两次；换网段不能复用；难度不够换一题接着做', async () => {
    const start = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: CLEAN_ENV }));
    if (start.status !== 'pow') throw new Error('应为 pow');
    const counter = solvePow(start.pow.token, start.pow.bits)!;
    const ok = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter }, env: CLEAN_ENV, behavior: BEHAVIOR }));
    assert.equal(ok.status, 'pass');
    const replay = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter }, env: CLEAN_ENV, behavior: BEHAVIOR }));
    assert.equal(replay.status, 'blocked');
    assert.match(replay.status === 'blocked' ? replay.message : '', /失效/);
    const other = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter }, env: CLEAN_ENV, behavior: BEHAVIOR }, visitorHeaders(OTHER_PREFIX)));
    assert.equal(other.status, 'pow', '换了网段，绑定值对不上，重新出题');
    const wrong = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter: '12345' }, env: CLEAN_ENV }));
    assert.equal(wrong.status, 'pow', '难度不够不算失败，换一题');
    assert.equal(wrong.pow.bits, start.pow.bits);
    assert.equal((await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter: '-1' } }))).status, 'pow', '格式不对同样换一题');
  });

  it('连续验证失败超过次数后暂时拒绝', async () => {
    const headers = visitorHeaders('203.0.113.99');
    let s = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: CLEAN_ENV }, headers));
    if (s.status !== 'pow') throw new Error('应为 pow');
    const pow = s.pow;
    for (let i = 0; i < 3; i += 1) s = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: pow.token, counter: '1' }, env: CLEAN_ENV }, headers));
    assert.equal(s.status, 'blocked');
    assert.match(s.status === 'blocked' ? s.message : '', /多次/);
    assert.ok(s.status === 'blocked' && s.retryAfterSec! >= 1 && s.retryAfterSec! <= 61);
    const list = await events('?' + new URLSearchParams({ ip: '203.0.113.99' }));
    assert.ok(list.some((e) => e.kind === 'challenge' && e.reasons.includes('R_CHALLENGE_EXHAUSTED')));
  });

  it('环境里有自动化工具痕迹的浏览器被拒绝', async () => {
    const headless: EnvReport = { ...CLEAN_ENV, ua: 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0 Safari/537.36', platform: 'Linux x86_64', plugins: 0, languages: [], webdriver: true, webglRenderer: 'ANGLE (Google, Vulkan SwiftShader)', uaData: { platform: 'Linux', mobile: false } };
    const s = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: headless }, visitorHeaders(IP, { 'user-agent': headless.ua })));
    assert.equal(s.status, 'blocked', JSON.stringify(s));
    assert.match(s.status === 'blocked' ? s.message : '', /自动化/);
  });

  it('人机验证组件：环境里有自动化工具痕迹的，不给题；提示语用笼统的说法，不透露原因，也不给倒计时', async () => {
    const headless: EnvReport = { ...CLEAN_ENV, ua: 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0 Safari/537.36', platform: 'Linux x86_64', plugins: 0, languages: [], webdriver: true, webglRenderer: 'ANGLE (Google, Vulkan SwiftShader)', uaData: { platform: 'Linux', mobile: false } };
    const res = await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: headless }, visitorHeaders('203.0.113.191', { 'user-agent': headless.ua }));
    assert.equal(res.statusCode, 403, res.body);
    const parsed = body<{ error: { code: string; message?: string }; retryAfterSec?: number }>(res);
    assert.equal(parsed.error.code, 'blocked');
    assert.equal(parsed.error.message, '当前访问无法使用验证服务。');
    assert.equal(parsed.retryAfterSec, undefined, '不是限时拦截');
  });

  it('验证期间桌面上没有任何鼠标、键盘、滚动：记 25 分；阈值调低时升级成轻量验证', async () => {
    const headers = visitorHeaders('203.0.113.120');
    const run = async () => {
      const start = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey(), env: CLEAN_ENV }, headers));
      if (start.status !== 'pow') throw new Error('应为 pow');
      return step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: start.pow.token, counter: solvePow(start.pow.token, start.pow.bits)! }, env: CLEAN_ENV, behavior: NO_INPUT }, headers));
    };
    const mild = await run();
    assert.equal(mild.status, 'pass', '25 分还在无感区间：刚打开页面没动鼠标很常见，不该因此难为访客');
    await savePolicy({ thresholds: { silent: 20, light: 25, interactive: 65, block: 90 } });
    const s = await run();
    assert.equal(s.status, 'pow', '阈值调低后进入轻量验证');
    if (s.status === 'pow') {
      assert.equal(s.pow.bits, 10, '轻量验证难度加 2');
      const final = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: s.pow.token, counter: solvePow(s.pow.token, 10)! }, env: CLEAN_ENV, behavior: BEHAVIOR }, headers));
      assert.equal(final.status, 'pass');
      if (final.status === 'pass') assert.equal(final.level, 'light');
    }
    await savePolicy({ thresholds: { silent: 20, light: 40, interactive: 65, block: 90 } });
  });

  it('每一步验证都记成了事件，控制台能看到原因', async () => {
    await passSilent('203.0.113.130');
    const list = await events('?ip=203.0.113.130');
    const request = list.find((e) => e.kind === 'request');
    const challenge = list.find((e) => e.kind === 'challenge');
    assert.ok(request, '有请求事件');
    assert.equal(request?.action, 'silent');
    assert.deepEqual(request?.reasons, ['R_NO_TOKEN']);
    assert.equal(request?.ip, '203.0.113.130');
    assert.ok(request?.trace.stages.some((s) => s.stage === 'token' && s.verdict === 'skip'));
    assert.ok(challenge, '有验证结果事件');
    assert.equal(challenge?.challenge?.outcome, 'passed');
    assert.equal(challenge?.challenge?.type, 'silent');
    assert.equal((await api(ctx, ctx.b, 'GET', `/api/v1/sites/${site.site.id}/events`)).statusCode, 404, '别的账号看不到');
  });

  // ---------- 整站代理 ----------

  it('没有令牌的浏览器打开页面：看到验证页（403、不缓存、禁止嵌入）', async () => {
    const res = await get(`/s/${slug()}/page?x=1`);
    assert.equal(res.statusCode, 403);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.match(String(res.headers['cache-control']), /no-store/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/);
    const config = pageConfig(res);
    assert.equal(config.sitekey, siteKey());
    assert.equal(config.step.status, 'pow');
    assert.equal(config.mode, 'proxy');
    assert.ok(res.body.includes(`/shield/cdn/v/testbuild/shield-page.js`));
    assert.equal(res.body.includes('</script><script'), false, '配置里的 < 已转义');
    assert.equal(origin.count, 0, '没有令牌的页面请求不回源');
  });

  it('页面引用的图片、脚本没有令牌也放行；接口请求没有令牌则拿到 JSON 的 403', async () => {
    const img = await get(`/s/${slug()}/logo.png`, visitorHeaders(IP, { accept: 'image/avif,image/webp,*/*', 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' }));
    assert.equal(img.statusCode, 200, img.body);
    assert.equal(img.body, 'ok');
    const apiRes = await get(`/s/${slug()}/api/cart`, visitorHeaders(IP, { accept: 'application/json', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }));
    assert.equal(apiRes.statusCode, 403);
    assert.equal(apiRes.headers['content-type'], 'application/json; charset=utf-8');
    const err = body<{ error: { code: string; sitekey: string; level: string; api: string } }>(apiRes);
    assert.equal(err.error.code, 'challenge_required');
    assert.equal(err.error.sitekey, siteKey());
    assert.equal(err.error.api, '/shield/api/v1/shield/start');
  });

  it('带着通行令牌：请求被转给源站，源站能看到访客 IP 和签名，看不到我们的 Cookie', async () => {
    const t = await token();
    const res = await inject({
      method: 'POST',
      url: `/s/${slug()}/api/cart?id=7`,
      headers: { ...visitorHeaders(IP), cookie: `__mshield_clearance=${t}; theme=dark`, 'content-type': 'application/json' },
      payload: { sku: 'a-1', note: '中文 & = ?' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.body, 'ok');
    assert.equal(origin.seen.at(-1), true, '源站验签通过');
    const req = origin.last!;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/cart?id=7');
    assert.equal(req.headers['x-real-ip'], IP);
    assert.equal(req.headers['x-forwarded-for'], IP, '只给源站干净的访客 IP，不转客户端伪造的那串');
    assert.equal(req.headers['x-forwarded-proto'], 'https');
    assert.equal(req.headers['x-mshield-site'], siteKey());
    assert.equal(req.headers['x-mshield-verification'], 'silent');
    assert.equal(req.headers.cookie, 'theme=dark', '通行令牌不带给源站');
    assert.deepEqual(JSON.parse(req.body), { sku: 'a-1', note: '中文 & = ?' }, '请求体原样转过去');
    assert.equal(verifyOriginSignature({ header: String(req.headers['x-mshield-signature']), secret: origin.secret, method: 'POST', pathWithQuery: '/api/cart?id=7' }).ok, true);
    const list = await events('?ip=' + IP);
    const passed = list.find((e) => e.kind === 'request' && e.path === '/api/cart' && e.status === 200);
    assert.ok(passed, '回源的请求记了事件，带状态码');
    assert.deepEqual(passed?.reasons, ['R_TOKEN_VALID']);
  });

  it('不带 content-type 的请求体也原样转过去；查询串里的编码不被动', async () => {
    const t = await token();
    const res = await inject({ method: 'POST', url: `/s/${slug()}/upload?q=a%20b%2Fc&sig=x%3D`, headers: { ...visitorHeaders(IP), cookie: `__mshield_clearance=${t}` }, payload: 'raw=1&x=2\r\n' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(origin.last!.url, '/upload?q=a%20b%2Fc&sig=x%3D');
    assert.equal(origin.last!.body, 'raw=1&x=2\r\n');
  });

  it('令牌绑定了网段和浏览器：换一个就不再有效；伪造的令牌按没有令牌处理', async () => {
    const t = await token();
    const cookie = `__mshield_clearance=${t}`;
    assert.equal((await get(`/s/${slug()}/`, { ...visitorHeaders(OTHER_PREFIX), cookie })).statusCode, 403, '换网段');
    assert.equal((await get(`/s/${slug()}/`, { ...visitorHeaders(IP, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Version/17.5 Mobile/15E148 Safari/604.1' }), cookie })).statusCode, 403, '换浏览器');
    const forged = await get(`/s/${slug()}/`, { ...visitorHeaders(IP), cookie: `__mshield_clearance=${t.slice(0, -2)}xx` });
    assert.equal(forged.statusCode, 403);
    assert.ok(forged.body.includes('id="mshield-config"'), '伪造的令牌不直接拒绝，按没有令牌处理');
    const list = await events();
    const f = list.find((e) => e.kind === 'request' && e.trace.stages.some((s) => s.summary === '令牌签名不对'));
    assert.ok(f, '事件里记了「令牌签名不对」');
    assert.equal(f!.score, 40, '伪造令牌加 25 分，再加上没有令牌 15 分');
  });

  it('快到期的令牌在放行时顺手续期', async () => {
    await savePolicy({ token: { ttlMinutes: 1, maxHours: 12 } });
    const t = await token('203.0.113.140');
    const before = origin.count;
    const res = await get(`/s/${slug()}/`, { ...visitorHeaders('203.0.113.140'), cookie: `__mshield_clearance=${t}` });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(origin.count, before + 1);
    const set = res.cookies.find((c) => c.name === '__mshield_clearance');
    assert.ok(set, '应下发新令牌');
    const renewed = verifyToken({ token: set!.value, secret, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined });
    const old = verifyToken({ token: t, secret, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined });
    assert.equal(renewed.ok && old.ok, true);
    if (renewed.ok && old.ok) assert.equal(renewed.claims.jti, old.claims.jti, '续期不换身份');
    assert.equal(set!.path, `/s/${slug()}`);
    assert.equal(set!.httpOnly, true);
    assert.equal(set!.sameSite, 'Lax');
    await savePolicy({ token: DEFAULT_POLICY.token });
  });

  it('脚本直连（curl 的样子）被拒绝，连题都不给', async () => {
    const page = await get(`/s/${slug()}/`, CURL);
    assert.equal(page.statusCode, 403);
    assert.match(page.body, /自动化访问|安全策略/);
    const s = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, CURL));
    assert.equal(s.status, 'blocked', JSON.stringify(s));
    const list = await events('?q=curl');
    const hit = list.find((e) => e.kind === 'request' && e.action === 'block');
    assert.ok(hit);
    assert.ok(hit!.score >= 90);
    for (const code of ['R_SCORE_BLOCK', 'R_JA3_TOOL', 'R_UA_KNOWN_LIB']) assert.ok(hit!.reasons.includes(code), code);
  });

  it('蜜罐路径和扫描器特征直接拒绝', async () => {
    for (const path of ['/.env', '/wp-config.php.bak', '/etc/passwd', '/search?q=1%27%20union%20select%20*%20from%20users']) {
      const res = await get(`/s/${slug()}${path}`);
      assert.equal(res.statusCode, 403, path);
      assert.equal(pageConfig(res).step.status, 'blocked', `${path} 给的是拒绝页，不是验证页`);
    }
    const list = await events();
    assert.ok(list.some((e) => e.reasons.includes('R_HONEYPOT')));
    assert.ok(list.some((e) => e.reasons.includes('R_SCANNER')));
  });

  it('路径穿越的地址不转给源站', async () => {
    const before = origin.count;
    assert.equal((await get(`/s/${slug()}/..%2f..%2fetc/passwd`)).statusCode, 400);
    // %2e%2e 会被客户端（浏览器、测试工具）当成 .. 先化简掉，到服务端时已经变成别的路径：同样是到不了源站。
    assert.equal((await get(`/s/${slug()}/a/%2e%2e/%2e%2e/etc/passwd`)).statusCode, 404);
    assert.ok([400, 404].includes((await get(`/s/${slug()}/a%00b`)).statusCode), '控制字符也不转');
    assert.equal(origin.count, before);
  });

  it('封禁名单立刻生效；加白名单的不用验证；撤销后也立刻生效', async () => {
    const blockedIp = '203.0.113.150';
    const res = await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/lists`, { action: 'block', selectorType: 'cidr', selectorValue: '203.0.113.150/32', note: '测试封禁' });
    assert.equal(res.statusCode, 201, res.body);
    const entry = body<{ id: string }>(res);
    const hit = await get(`/s/${slug()}/`, visitorHeaders(blockedIp));
    assert.equal(hit.statusCode, 403);
    assert.match(hit.body, /管理员/);
    const s = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, visitorHeaders(blockedIp)));
    assert.equal(s.status, 'blocked');
    assert.match(s.status === 'blocked' ? s.message : '', /管理员/);

    const allow = await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/lists`, { action: 'allow', selectorType: 'ip', selectorValue: IP2 });
    assert.equal(allow.statusCode, 201, allow.body);
    const allowed = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, visitorHeaders(IP2)));
    assert.equal(allowed.status, 'pass', '白名单直接发令牌，不用算');
    if (allowed.status === 'pass') assert.equal(allowed.level, 'interactive', '白名单的令牌满足任何路径规则');
    assert.equal((await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${body<{ id: string }>(allow).id}`)).statusCode, 200);
    assert.notEqual((await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, visitorHeaders(IP2)))).status, 'pass', '撤销后缓存立刻失效');

    await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${entry.id}`);
    const afterRevoke = await get(`/s/${slug()}/`, visitorHeaders(blockedIp));
    assert.equal(afterRevoke.statusCode, 403, '撤销封禁后仍要验证');
    assert.ok(afterRevoke.body.includes('id="mshield-config"'), '但现在是验证页而不是拒绝页');
  });

  it('路径规则：放行、拒绝、跳过检查、至少交互验证、至少轻量验证', async () => {
    await savePolicy({
      pathRules: [
        { id: 'r1', match: { type: 'prefix', value: '/public' }, action: 'allow' },
        { id: 'r2', match: { type: 'prefix', value: '/private' }, action: 'block' },
        { id: 'r3', match: { type: 'prefix', value: '/health' }, action: 'bypass' },
        { id: 'r4', match: { type: 'prefix', value: '/admin' }, action: 'interactive' },
        { id: 'r5', match: { type: 'regex', value: '^/orders/[0-9]+$' }, action: 'light' },
      ],
    });
    assert.equal((await get(`/s/${slug()}/public/a`)).statusCode, 200, '放行规则：没有令牌也放行');
    assert.equal((await get(`/s/${slug()}/%70ublic/a`)).statusCode, 200, '解码后的路径也匹配');
    const priv = await get(`/s/${slug()}/private/x`);
    assert.equal(priv.statusCode, 403);
    assert.equal(pageConfig(priv).step.status, 'blocked');
    assert.equal((await get(`/s/${slug()}/health`, CURL)).statusCode, 200, '跳过检查的路径连 curl 都放行');
    const admin = await get(`/s/${slug()}/admin/`);
    assert.equal(admin.statusCode, 403);
    assert.equal(pageConfig(admin).step.status, 'interactive', '管理员路径至少要交互验证');
    const order = await get(`/s/${slug()}/orders/123`);
    const orderStep = pageConfig(order).step;
    assert.equal(orderStep.status, 'pow');
    if (orderStep.status === 'pow') assert.equal(orderStep.pow.bits, 10, '轻量验证难度');
    assert.equal(pageConfig(await get(`/s/${slug()}/orders/abc`)).step.status, 'pow', '不匹配规则的路径按普通处理');

    const t = await token();
    const adminWithToken = await get(`/s/${slug()}/admin/`, { ...visitorHeaders(IP), cookie: `__mshield_clearance=${t}` });
    assert.equal(adminWithToken.statusCode, 403, '只过了无感验证的令牌进不了管理员路径');
    assert.equal(pageConfig(adminWithToken).step.status, 'interactive');
    assert.equal((await get(`/s/${slug()}/public/x`, CURL)).statusCode, 200, '规则说放行就放行，哪怕 UA 是 curl');
    const list = await events();
    assert.ok(list.some((e) => e.reasons.includes('R_PATH_RULE_BLOCK')));
    assert.ok(list.some((e) => e.reasons.includes('R_PATH_RULE_ALLOW')));
    assert.ok(list.some((e) => e.reasons.includes('R_SENSITIVE_PATH')));
    assert.equal(list.some((e) => e.path === '/health'), false, '跳过检查的路径不记事件');
    await savePolicy({ pathRules: [] });
  });

  it('观察模式：谁都不拦，但记下本来会怎么处置', async () => {
    await savePolicy({ mode: 'observe' });
    const res = await get(`/s/${slug()}/observed`, CURL);
    assert.equal(res.statusCode, 200, res.body);
    const hit = (await events('?q=observed')).find((e) => e.path === '/observed');
    assert.ok(hit);
    assert.equal(hit!.mode, 'observe');
    assert.equal(hit!.action, 'pass');
    assert.equal(hit!.wouldAction, 'block');
    await savePolicy({ mode: 'protect' });
  });

  it('关闭模式：只转发，什么都不记', async () => {
    await savePolicy({ mode: 'off' });
    const before = (await events()).length;
    assert.equal((await get(`/s/${slug()}/`, CURL)).statusCode, 200);
    assert.equal((await events()).length, before, '关闭模式不记事件');
    const free = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }));
    assert.equal(free.status, 'pass', '关了防护的站点，脚本直接拿令牌');
    await savePolicy({ mode: 'protect' });
  });

  it('紧急模式：所有没有令牌的访客都要交互验证', async () => {
    await savePolicy({ mode: 'emergency' });
    const res = await get(`/s/${slug()}/`);
    assert.equal(res.statusCode, 403);
    assert.equal(pageConfig(res).step.status, 'interactive');
    await savePolicy({ mode: 'protect' });
  });

  it('同一个 IP 请求过快会被限速', async () => {
    await savePolicy({ rateLimits: { perIpPerMinute: 5, perTokenPerMinute: 600, challengePerIpPerMinute: 30 } });
    const ip = '203.0.113.160';
    const codes: number[] = [];
    let lastBody = '';
    for (let i = 0; i < 7; i += 1) {
      const r = await get(`/s/${slug()}/`, visitorHeaders(ip));
      codes.push(r.statusCode);
      lastBody = r.body;
    }
    assert.deepEqual(codes, [403, 403, 403, 403, 403, 403, 403]);
    assert.equal(pageConfig({ body: lastBody }).step.status, 'pow', '超过限速的访客拿到的是难度更高的验证，而不是直接拒绝');
    assert.ok((await events('?ip=' + ip)).some((e) => e.reasons.includes('R_RATE_IP') && e.action === 'light'));
    assert.notEqual((await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, visitorHeaders('198.51.100.5')))).status, 'blocked', '别的网段不受影响');
    await clearRates('ip:203.0.113.16%');
    await clearRates('prefix:%');
    await clearRates('api:%');
    assert.equal(pageConfig(await get(`/s/${slug()}/`, visitorHeaders(ip))).step.status, 'pow', '计数清掉后回到普通的无感验证');
    const list = await events('?ip=' + ip);
    const first = list.filter((e) => e.kind === 'request').at(-1);
    assert.ok(first && !first.reasons.includes('R_RATE_IP'));
    await savePolicy({ rateLimits: DEFAULT_POLICY.rateLimits });
  });

  it('一个令牌单位时间内请求太多，要重新验证', async () => {
    await savePolicy({ rateLimits: { perIpPerMinute: 600, perTokenPerMinute: 3, challengePerIpPerMinute: 30 } });
    const ip = '203.0.113.170';
    const cookie = `__mshield_clearance=${await token(ip)}`;
    const codes: number[] = [];
    for (let i = 0; i < 5; i += 1) codes.push((await get(`/s/${slug()}/`, { ...visitorHeaders(ip), cookie })).statusCode);
    assert.deepEqual(codes, [200, 200, 200, 403, 403], '第 4 次超过令牌预算');
    const over = (await events('?ip=' + ip)).find((e) => e.reasons.includes('R_TOKEN_BUDGET'));
    assert.ok(over, '事件里记了令牌预算耗尽');
    assert.equal(over!.action, 'light', '令牌预算 45 分：轻量验证');
    await clearRates('token:%');
    await savePolicy({ rateLimits: DEFAULT_POLICY.rateLimits });
  });

  it('源站连不上时给 502，不下缓存', async () => {
    const dead = await createSite(ctx, ctx.a, { name: '源站不通', slug: 'dead-origin-x', hostnames: ['dead.example.com'], origin: { url: 'http://127.0.0.1:9' }, initialMode: 'protect' });
    await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${dead.site.id}/policy`, { document: { ...body<{ current: { document: PolicyDocument } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${dead.site.id}/policy`)).current.document, pow: { baseBits: 8, maxBitsMobile: 20, attackMultiplier: 4 } } });
    const start = await step(await post('/shield/api/v1/shield/start', { sitekey: dead.site.siteKey, env: CLEAN_ENV }, visitorHeaders('203.0.113.180')));
    if (start.status !== 'pow') throw new Error('应为 pow');
    const s = await step(await post('/shield/api/v1/shield/verify', { sitekey: dead.site.siteKey, pow: { token: start.pow.token, counter: solvePow(start.pow.token, start.pow.bits)! }, env: CLEAN_ENV, behavior: BEHAVIOR }, visitorHeaders('203.0.113.180')));
    if (s.status !== 'pass') throw new Error('没拿到令牌');
    const res = await get('/s/dead-origin-x/', { ...visitorHeaders('203.0.113.180'), cookie: `__mshield_clearance=${s.token}` });
    assert.equal(res.statusCode, 502);
    assert.match(res.body, /源站/);
    assert.match(String(res.headers['cache-control']), /no-store/);
    await ctx.app.shield.recorder.flush();
    const list = body<{ items: Array<{ status: number | null }> }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${dead.site.id}/events`)).items;
    assert.ok(list.some((e) => e.status === 502), '源站出错也记事件');
  });

  it('源站返回的头和状态码原样透传，多个 Set-Cookie 都在', async () => {
    const cookie = `__mshield_clearance=${await token('203.0.113.181')}`;
    origin.handler = (req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/next', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'], 'cache-control': 'private, max-age=60' });
        res.end();
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json', 'x-custom': 'yes' });
      res.end(JSON.stringify({ hello: '世界' }));
    };
    const redir = await get(`/s/${slug()}/redirect`, { ...visitorHeaders('203.0.113.181'), cookie });
    assert.equal(redir.statusCode, 302);
    assert.equal(redir.headers.location, '/next');
    assert.deepEqual(redir.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);
    assert.equal(redir.headers['cache-control'], 'private, max-age=60');
    const json = await get(`/s/${slug()}/api/x`, { ...visitorHeaders('203.0.113.181', { accept: 'application/json', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }), cookie });
    assert.equal(json.statusCode, 201);
    assert.equal(json.headers['x-custom'], 'yes');
    assert.deepEqual(JSON.parse(json.body), { hello: '世界' });
    const head = await inject({ method: 'HEAD', url: `/s/${slug()}/`, headers: { ...visitorHeaders('203.0.113.181'), cookie } });
    assert.equal(head.statusCode, 201, 'HEAD 拿到和 GET 一样的状态码和头');
    assert.equal(head.headers['x-custom'], 'yes');
    assert.equal(head.body, '', '但没有响应体');
    const pre = await inject({ method: 'OPTIONS', url: `/s/${slug()}/api/x`, headers: { ...visitorHeaders('203.0.113.181'), origin: 'https://elsewhere.example', 'access-control-request-method': 'POST' } });
    assert.equal(pre.statusCode, 201, '预检请求原样转给源站');
    origin.handler = null;
  });

  it('站点不存在返回 404；没配源站返回 503；少了末尾斜杠会补上', async () => {
    assert.equal((await get('/s/no-such-slug/x')).statusCode, 404);
    const bare = await get(`/s/${slug()}?a=1`);
    assert.equal(bare.statusCode, 308);
    assert.equal(bare.headers.location, `/s/${slug()}/?a=1`);
    await createSite(ctx, ctx.a, { name: '没有源站', slug: 'no-origin-x', hostnames: ['none.example.com'] });
    assert.equal((await get('/s/no-origin-x/')).statusCode, 503);
  });

  it('访客可以查看防护盾眼里的自己', async () => {
    const res = await get('/cdn-cgi/trace', visitorHeaders(IP, { 'x-bdssl-ja3': 'a8260549cc611185a94a7d75540e904f' }));
    assert.equal(res.statusCode, 200);
    assert.match(res.body, new RegExp(`^ip=${IP}\\n`));
    assert.match(res.body, /ja3=a8260549cc611185a94a7d75540e904f/);
    assert.match(res.body, /prefix=203\.0\.113\.0\/24/);
  });

  it('脚本和素材是静态文件：带版本的缓存一年，不带版本的要确认，不能越界', async () => {
    const versioned = await get('/shield/cdn/v/testbuild/shield-page.js');
    assert.equal(versioned.statusCode, 200);
    assert.match(String(versioned.headers['cache-control']), /immutable/);
    assert.equal(versioned.headers['content-type'], 'application/javascript; charset=utf-8');
    assert.equal((await get('/shield/cdn/v/testbuild/shield-page.js', { 'if-none-match': String(versioned.headers.etag) })).statusCode, 304);
    assert.match(String((await get('/shield/cdn/shield-page.js')).headers['cache-control']), /no-cache/);
    assert.equal((await get('/shield/cdn/../build.json')).statusCode, 404);
    assert.equal((await get('/shield/cdn/%2e%2e/build.json')).statusCode, 404);
    assert.equal((await get('/shield/cdn/v/../../build.json')).statusCode, 404);
    assert.equal((await get('/shield/cdn/build.json')).statusCode, 200);
    // 题目素材只给图片。目录里的 index.json 记着每个字形是哪个字、每张背景的缺口在哪：
    // 2026-12-21 发现它对外可访问（线上也是），脚本不用看图、查表就能解滑块和点字。
    for (const path of ['/shield/assets/puzzles/index.json', '/shield/assets/glyphs/index.json', '/shield/assets/glyphs/INDEX.JSON', '/shield/assets/glyphs/index.json.', '/shield/assets/glyphs/index.json%20', '/shield/assets/index.json']) {
      const res = await get(path);
      assert.equal(res.statusCode, 404, `${path} 不应可访问`);
      assert.doesNotMatch(res.body, /char|pieces/, `${path} 不应泄露内容`);
    }
    const asset = await get('/shield/assets/puzzles/bg0.png');
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.headers['content-type'], 'image/png');
    assert.match(String(asset.headers['cache-control']), /max-age=2592000/);
    assert.equal((await get('/shield/assets/puzzles/bg0.png', { 'if-none-match': String(asset.headers.etag) })).statusCode, 304);
    assert.equal((await get('/shield/assets/../build.json')).statusCode, 404);
  });

  it('托管的挑战页：回跳地址必须是站点登记的主机名', async () => {
    const evil = await get(`/shield/challenge?sitekey=${siteKey()}&return=https://evil.example.net/x`);
    assert.equal(evil.statusCode, 200);
    assert.match(evil.body, /回跳地址无效/);
    assert.equal(evil.body.includes('mshield-config'), false, '没有后续动作的页面不带脚本');
    assert.equal((await get(`/shield/challenge?sitekey=${siteKey()}&return=javascript:alert(1)`)).statusCode, 200);
    const ok = await get(`/shield/challenge?sitekey=${siteKey()}&return=https://shop.example.com/cart&mode=hash`);
    const config = pageConfig(ok);
    assert.equal(config.mode, 'hosted');
    assert.equal(config.return, 'https://shop.example.com/cart');
    assert.equal(config.returnMode, 'hash');
    assert.doesNotMatch(ok.body, /回跳地址无效/);
    const unknown = await get('/shield/challenge?sitekey=sk_00000000000000000000&return=https://shop.example.com/');
    assert.match(unknown.body, /站点不存在/);
    assert.match((await get('/shield/info')).body, /为什么会出现验证页面/);
  });

  // ---------- 人机验证组件 ----------

  it('滑块题：落点准、轨迹像人 → 通过；落点不准 → 换题；轨迹是直线 → 不通过', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const take = async (kind: 'slider' | 'click-text' | 'auto', headers: Record<string, string> = visitorHeaders(IP)) => {
      const res = await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind, env: CLEAN_ENV }, headers);
      assert.equal(res.statusCode, 200, res.body);
      return JSON.parse(res.body) as { challengeId: string; kind: string; slider?: { bgUrl: string; pieceUrl: string }; clickText?: { prompt: string[]; cells: unknown[] } };
    };
    const sliderX = (challengeId: string): number => {
      const sealed = openPuzzle(challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'slider') throw new Error('应为滑块题');
      return sealed.x;
    };
    const c1 = await take('slider');
    assert.equal(c1.kind, 'slider');
    assert.ok(c1.slider?.bgUrl.startsWith('/shield/assets/puzzles/'));
    const ok = body<{ success: boolean; token?: string; error?: string }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c1.challengeId, answer: sliderX(c1.challengeId), trail: trailTo(sliderX(c1.challengeId)), env: CLEAN_ENV, behavior: { ...BEHAVIOR, mouse: 60 }, touch: false }));
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.ok(ok.token);

    const c2 = await take('slider');
    const miss = body<{ success: boolean; error?: string; retry?: { challengeId: string }; attemptsLeft?: number }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c2.challengeId, answer: sliderX(c2.challengeId) + 40, trail: trailTo(sliderX(c2.challengeId) + 40), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    assert.equal(miss.success, false);
    assert.equal(miss.error, 'wrong-answer');
    assert.ok(miss.retry?.challengeId, '给下一道题');
    assert.equal(miss.attemptsLeft, 2);

    const c3 = await take('slider');
    const bot = body<{ success: boolean; error?: string }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c3.challengeId, answer: sliderX(c3.challengeId), trail: linearTrailTo(sliderX(c3.challengeId)), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    assert.equal(bot.success, false);
    assert.equal(bot.error, 'unhuman', '落点准但轨迹像程序');
    const c4 = await take('slider');
    const replay = body<{ success: boolean; error?: string }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c1.challengeId, answer: sliderX(c1.challengeId), trail: trailTo(sliderX(c1.challengeId)), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    assert.equal(replay.success, false);
    assert.equal(replay.error, 'expired', '一道题只能交一次');
    await clearRates('fail:%');
    const tampered = body<{ success: boolean; error?: string; retry?: { challengeId: string } }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: `${c4.challengeId.slice(0, -3)}abc`, answer: 1, env: CLEAN_ENV, behavior: BEHAVIOR }));
    assert.equal(tampered.success, false);
    assert.equal(tampered.error, 'expired', '改过的题不要');
    assert.ok(tampered.retry, '还剩机会时换一道题');
    void c4;
  });

  it('点字题：每次点击都要落在要点的字上，顺序也要对', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const take = async (): Promise<{ challengeId: string; kind: string; clickText: ClickTextPuzzle }> =>
      body(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: CLEAN_ENV }));
    /** 封在题目里的答案：要点的字的范围，按顺序。测试拿它当标准答案。 */
    const targets = (challengeId: string): ClickGlyphBox[] => {
      const sealed = openPuzzle(challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click' || !Array.isArray(sealed.targets)) throw new Error('应为点字题');
      return sealed.targets;
    };
    /** 点在每个要点的字的正中。 */
    const centers = (challengeId: string): ClickPoint[] => targets(challengeId).map((t) => [t.x + t.w / 2, t.y + t.h / 2]);
    const verify = async (challengeId: string, answer: unknown, headers: Record<string, string> = visitorHeaders(IP)) =>
      body<{ success: boolean; error?: string; retry?: unknown; retryAfterSec?: number }>(
        await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId, answer, env: CLEAN_ENV, behavior: BEHAVIOR }, headers),
      );
    // 连出 25 道题（单 IP 每分钟最多取 30 道），检查题面本身。
    const colors = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const c = await take();
      const { glyphs, prompt, background, width, height } = c.clickText;
      assert.equal(c.kind, 'click-text');
      assert.equal(new Set(glyphs.map((g) => `${g.img}#${g.ox},${g.oy}`)).size, glyphs.length, '字不重复');
      for (const g of glyphs) assert.equal('id' in g, false, '不告诉客户端字形的编号（编号能查表知道是哪个字）');
      assert.equal(prompt.length, 3);
      assert.ok(glyphs.length >= 5, '目标字之外还有干扰字');
      assert.ok(background.url.includes('/shield/assets/puzzles/'), '背景是一张壁纸');
      for (const g of glyphs) {
        assert.ok(g.x >= 0 && g.y >= 0 && g.x + g.w <= width && g.y + g.h <= height, `字要在题面内：${JSON.stringify(g)}`);
        assert.match(g.color, /^#[0-9a-f]{6}$/i, '颜色是 #rrggbb');
        assert.ok(g.img.includes('/shield/assets/glyphs/'), JSON.stringify(g));
        colors.add(g.color);
      }
      // 要点的字的范围必须和题面上画的某个字完全一致，否则照着题面点对了也会被判错。
      for (const t of targets(c.challengeId)) assert.ok(glyphs.some((g) => g.x === t.x && g.y === t.y && g.w === t.w && g.h === t.h && g.r === t.r), '要点的字都在题面上');
    }
    assert.ok(colors.size >= 3, `字不止一种颜色：${[...colors].join(', ')}`);

    const c = await take();
    const wrong = await verify(c.challengeId, { points: [...centers(c.challengeId)].reverse() });
    assert.equal(wrong.success, false);
    assert.equal(wrong.error, 'wrong-answer', '顺序反了');
    assert.ok(wrong.retry, '还剩机会时给下一道题');
    assert.equal((wrong.retry as { kind: string }).kind, 'click-text', '没过之后换的题仍是点字（不变成滑块）');
    assert.equal((wrong.retry as { clickText?: ClickTextPuzzle }).clickText?.prompt.length, 3, '下一道题是完整的一道题');
    const c2 = await take();
    const second = centers(c2.challengeId);
    assert.equal((await verify(c2.challengeId, { points: [second[0]!, [0, 0], second[2]!] })).error, 'wrong-answer', '第二个点点到了空白处');
    const c3 = await take();
    assert.equal((await verify(c3.challengeId, { points: centers(c3.challengeId) })).success, true, '点在要点的字的正中');
    const c4 = await take();
    const edge = centers(c4.challengeId).map(([x, y], i): ClickPoint => (i === 2 ? [x + 200, y] : [x, y]));
    assert.equal((await verify(c4.challengeId, { points: edge })).success, false, '第三个点偏到了别的地方');
    assert.equal((await verify(c4.challengeId, { points: [[Number.NaN, 1], ...centers(c4.challengeId).slice(1)] })).success, false, '坐标不是数');
    // 旧版脚本上报的是格子的编号，照样认。
    const c5 = await take();
    const sealed = openPuzzle(c5.challengeId, rt.puzzleKey);
    if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
    assert.equal((await verify(c5.challengeId, sealed.order)).success, true, '旧格式的答案');
  });

  it('自动出题两种都有', async () => {
    const kinds = new Set<string>();
    for (let i = 0; i < 10; i += 1) kinds.add(body<{ kind: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'auto' })).kind);
    assert.deepEqual([...kinds].sort(), ['click-text', 'slider']);
  });

  it('连错三次后不再给题，这个访客被拦 10 分钟，别的访客不受影响', async () => {
    const headers = visitorHeaders('203.0.113.190');
    for (let i = 0; i < 3; i += 1) {
      const c = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text' }, headers));
      const r = body<{ success: boolean; error?: string; retryAfterSec?: number }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c.challengeId, answer: ['nope'], env: CLEAN_ENV, behavior: BEHAVIOR }, headers));
      assert.equal(r.success, false);
      if (i < 2) {
        assert.equal(r.error, 'wrong-answer', '还没到上限时只是这一题没过');
        assert.equal(r.retryAfterSec, undefined);
      } else {
        assert.equal(r.error, 'blocked', '第三次连错：验证失败');
        assert.ok(r.retryAfterSec !== undefined && r.retryAfterSec > 500 && r.retryAfterSec <= 600, `告诉客户端还要等多久（约 10 分钟）：${r.retryAfterSec}`);
      }
    }
    const denied = await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers);
    assert.equal(denied.statusCode, 403);
    const deniedBody = body<{ error: { code: string; message?: string }; retryAfterSec?: number }>(denied);
    assert.equal(deniedBody.error.code, 'blocked');
    assert.ok(deniedBody.retryAfterSec !== undefined && deniedBody.retryAfterSec > 500, '取题被拒时也带上还要等多久');
    assert.match(deniedBody.error.message ?? '', /请 10 分钟后再试。$/, `提示语里说清楚要等多久：${deniedBody.error.message}`);
    // 拦截按到期时间记，不是按分钟计数：过了几分钟（这里直接把计数清掉来模拟）也还是拦着。
    await ctx.db.query('DELETE FROM rate_counters WHERE site_id = $1 AND key LIKE $2', [site.site.id, 'fail:%']);
    assert.equal((await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers)).statusCode, 403, '计数清掉了，拦截还在');
    assert.equal((await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, visitorHeaders('203.0.113.199'))).statusCode, 200, '别的访客照常取题');
    await clearRates('fail:%');
    assert.equal((await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers)).statusCode, 200, '拦截解除后恢复');
  });

  it('验证通过一次，之前的失败就不再累计', async () => {
    const headers = visitorHeaders('203.0.113.193');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const take = async (): Promise<string> => body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text' }, headers)).challengeId;
    const verify = async (challengeId: string, answer: unknown): Promise<boolean> =>
      body<{ success: boolean }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId, answer, env: CLEAN_ENV, behavior: BEHAVIOR }, headers)).success;
    const centers = (challengeId: string): ClickPoint[] => {
      const sealed = openPuzzle(challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click' || !Array.isArray(sealed.targets)) throw new Error('应为点字题');
      return sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2]);
    };
    // 两轮「错两次、对一次」：一共错了 4 次，但从来没有连错到 3 次。
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < 2; i += 1) assert.equal(await verify(await take(), { points: [[1, 1], [2, 2], [3, 3]] }), false);
      const good = await take();
      assert.equal(await verify(good, { points: centers(good) }), true, '点对了');
    }
    assert.equal((await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers)).statusCode, 200, '没有被拦');
  });

  it('取题太频繁会暂时拒绝', async () => {
    await savePolicy({ rateLimits: { perIpPerMinute: 600, perTokenPerMinute: 600, challengePerIpPerMinute: 4 } });
    const headers = visitorHeaders('203.0.113.191');
    let last = 200;
    for (let i = 0; i < 6; i += 1) last = (await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers)).statusCode;
    assert.equal(last, 429);
    await savePolicy({ rateLimits: DEFAULT_POLICY.rateLimits });
  });

  it('网站后端校验凭证：对、重复、IP 不符、密钥不对、缺参数；也接受表单编码和通行令牌', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const c = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'slider' }));
    const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
    if (!sealed || sealed.k !== 'slider') throw new Error();
    const verified = body<{ token: string }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c.challengeId, answer: sealed.x, trail: trailTo(sealed.x), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    const tokenValue = verified.token;
    assert.equal(verifyToken({ token: tokenValue, secret, type: 'captcha', siteKey: siteKey(), ipPrefix: '203.0.113.0/24', uaHash: undefined }).ok, true, '也能离线校验');
    const check = async (payload: Record<string, unknown>) => body<SiteverifyResult>(await post('/shield/api/v1/captcha/siteverify', payload, BACKEND));

    const good = await check({ secret, response: tokenValue });
    assert.equal(good.success, true, JSON.stringify(good));
    assert.equal(good.sitekey, siteKey());
    assert.equal(good.level, 'interactive');
    assert.equal(good.kind, 'slider');
    assert.ok(good.challenge_ts && !Number.isNaN(Date.parse(good.challenge_ts)));
    const dup = await check({ secret, response: tokenValue });
    assert.deepEqual([dup.success, dup.error_codes], [false, ['timeout-or-duplicate']], '表单凭证只能用一次');
    assert.deepEqual((await check({ secret, response: tokenValue, remoteip: '198.51.100.9' })).error_codes, ['ip-mismatch']);
    assert.deepEqual((await check({ secret: 'not-the-secret-at-all-xxxxxxxx', response: tokenValue })).error_codes, ['invalid-input-secret']);
    assert.deepEqual((await check({ secret, response: 'abc.def.ghi' })).error_codes, ['invalid-input-secret'], '验不过签名又认不出站点：按密钥不对报');
    assert.deepEqual((await check({ secret, response: '' })).error_codes, ['missing-input-response']);
    assert.equal((await post('/shield/api/v1/captcha/siteverify', { secret, response: tokenValue, extra: 1 }, BACKEND)).statusCode, 400);

    const form = await inject({ method: 'POST', url: '/shield/api/v1/captcha/siteverify', headers: { ...BACKEND, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ secret, response: tokenValue }).toString() });
    assert.equal(form.statusCode, 200, '也接受表单编码');

    const t = await token();
    const clear1 = await check({ secret, response: t, remoteip: IP });
    const clear2 = await check({ secret, response: t, remoteip: IP });
    assert.equal(clear1.success && clear2.success, true, '通行令牌可以反复校验');
    assert.equal(clear1.level, 'silent');
  });

  it('轮换站点密钥后旧密钥立刻失效，旧令牌也验不过', async () => {
    const t = await token();
    const rotated = body<{ siteKey: string; keyId: string; secret: string }>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/keys/rotate`));
    assert.ok(rotated.secret && rotated.secret !== secret);
    assert.equal(rotated.siteKey, siteKey());
    const check = async (s: string, response = t) => body<SiteverifyResult>(await post('/shield/api/v1/captcha/siteverify', { secret: s, response }, BACKEND));
    assert.deepEqual((await check(secret)).error_codes, ['invalid-input-secret'], '旧密钥不再是这个站点的密钥');
    secret = rotated.secret;
    const fresh = await token();
    assert.ok(fresh);
    assert.equal((await check(secret, fresh)).success, true, '新密钥配新令牌');
    assert.equal(verifyToken({ token: t, secret, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined }).ok, false, '旧令牌用新密钥验不过');
    assert.ok(fresh);
    const keys = body<{ keyId: string }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/keys`));
    assert.equal(keys.keyId, rotated.keyId);
    assert.equal(JSON.stringify(keys).includes(secret), false);
  });
});
