import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CaptchaChallenge, ClickTextPuzzle, CreateSiteResult, PolicyDocument, ShieldStep, SiteverifyResult } from '@mshield/protocol';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { PNG } from 'pngjs';
import { holdInZone, holdNextEntry, holdPointerAt, seal, solvePow, verifyToken, type ClickGlyphBox, type ClickPoint, type ClickSample, type EnvReport } from '@mshield/shield-core';import { CHAIN_STEP_AVOID_PX, CHAIN_STEP_MAX_MS, CHAIN_TTL_MS, FLASH_ANSWER_MS, FLASH_HINT_MS, FLASH_MAX_REVEALS } from '@mshield/shield-core';
import { openPuzzle, AssetPack, inkMaskBase64, issueChain, issueClickText, nextChainStep, type SealedPuzzle } from '../src/shield/puzzles';
import { decodeAlpha } from '../src/shield/glyphwarp';
import { beginCaptcha, issueInteractive, MIN_ANSWER_GAP_MS, revealFlash, verifyCaptcha } from '../src/shield/engine';
import { loadGeoIndex } from '../src/shield/geo';
import { visitorFromRequest, type HeaderMap } from '../src/shield/visitor';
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
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.5.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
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

/**
 * 像人地点完一道点字题的记录：看到题面停一会儿，每到一个字先快后慢地移过去、带一点上下抖动，到了停一下再按。
 * 指针每 16 毫秒左右留一个采样（和脚本一样），点击自己在轨迹里也留一个采样。测试拿它当「真人点的」。
 */
function humanClickTrail(targets: readonly ClickGlyphBox[]): { clicks: ClickSample[]; trail: [number, number, number][]; readyAt: number } {
  let seed = 7;
  const random = (): number => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const oneDecimal = (v: number): number => Math.round(v * 10) / 10;
  const readyAt = 300;
  const clicks: ClickSample[] = [];
  const trail: [number, number, number][] = [];
  let t = readyAt + 700 + random() * 600;
  let from = { x: 30, y: 170 };
  for (const box of targets) {
    const to = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    const steps = 12 + Math.floor(random() * 8);
    for (let i = 1; i <= steps; i += 1) {
      const s = i / steps;
      const e = 1 - (1 - s) ** 2.5;
      const off = Math.sin(s * 9) * 1.5 + (random() - 0.5) * 1.2;
      t += 16 + random() * 2;
      trail.push([Math.round(t), oneDecimal(from.x + dx * e - (dy / len) * off), oneDecimal(from.y + dy * e + (dx / len) * off)]);
    }
    t += 150 + random() * 300;
    const click = { t: Math.round(t), x: oneDecimal(to.x), y: oneDecimal(to.y) };
    clicks.push(click);
    trail.push([click.t, click.x, click.y]);
    from = to;
  }
  return { clicks, trail, readyAt };
}

/**
 * 程序瞬移点击的记录：指针直接出现在字框正中，点完等固定的一段时间再点下一个。测试拿它当「机器点的」。
 */
function teleportClickTrail(targets: readonly ClickGlyphBox[], opts: { reaction?: number; gap?: number } = {}): { clicks: ClickSample[]; trail: [number, number, number][]; readyAt: number } {
  const readyAt = 300;
  const clicks: ClickSample[] = [];
  const trail: [number, number, number][] = [];
  let t = readyAt + (opts.reaction ?? 300);
  for (const box of targets) {
    const click = { t: t, x: box.x + box.w / 2, y: box.y + box.h / 2 };
    trail.push([t - 1, click.x, click.y]);
    clicks.push(click);
    trail.push([click.t, click.x, click.y]);
    t += opts.gap ?? 800;
  }
  return { clicks, trail, readyAt };
}

type Events = Array<{ kind: string; action: string; wouldAction: string | null; reasons: string[]; score: number; ip: string; asn?: string | null; country?: string | null; path: string | null; mode: string; status: number | null; challenge: { type: string; outcome: string } | null; trace: { stages: { stage: string; verdict: string; summary?: string }[]; signals: Array<{ key: string; hit: boolean; weight: number; detail: string | null }> } }>;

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
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  /**
   * 真人拿到题会先看一眼再动手。服务端把「出题后不到下限就交卷」直接判不过（各题型的下限见
   * shield-core 的 answerTiming.ts：滑块 150 毫秒、点字 900、闪现 提示+400），
   * 所以下面每次交卷之前都像真人一样等一下；要测这条规则本身的用例直接用 post，不等。
   */
  const LOOK_MS = 200;
  const look = (): Promise<void> => sleep(LOOK_MS);
  /**
   * 把题目的「出题时刻」往前挪一段（等价于「真人已经看了一会儿」）。
   *
   * 为什么不用真的 sleep：整套用例要交几十次卷，每次都等 0.9–1.6 秒会让测试从 40 秒变成两分钟。
   * 往前挪出题时刻和真的等，对服务端来说完全等价（引擎只比「到达时刻 − 出题时刻」）。
   * 潜台词要说清楚：这个办法验证不了「真人够不够快」——那件事由 e2e（真浏览器、真实节奏）负责。
   *
   * 蓄力题不能挪：它的 iat 就是服务端记下的「按下时刻」，挪了会把按住时长算错。
   */
  const AGE_MS = 1800;
  const age = async (challengeId: string, ms = AGE_MS): Promise<string> => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    const sealed = rt ? openPuzzle(challengeId, rt.puzzleKey) : null;
    if (!sealed || !rt || sealed.k === 'hold') return challengeId;
    return seal({ ...sealed, iat: sealed.iat - ms }, rt.puzzleKey);
  };
  const postVerify = async (payload: unknown, headers: Record<string, string> = visitorHeaders(IP)): Promise<LightMyRequestResponse> => {
    await look();
    const p = payload as { challengeId?: unknown };
    const aged = typeof p.challengeId === 'string' ? { ...p, challengeId: await age(p.challengeId) } : payload;
    return post('/shield/api/v1/captcha/verify', aged, headers);
  };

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
    // 跨站信誉和逐击上报的到达时刻都在进程内存里（进程重启就丢，见 reputation.ts / taps.ts）。
    // 每个用例都要从空的开始，否则上一个用例的失败会变成这个用例的 +25 分。
    ctx.app.shield.reputation.reset();
    ctx.app.shield.taps.reset();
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
    for (let i = 0; i < 5; i += 1) s = await step(await post('/shield/api/v1/shield/verify', { sitekey: siteKey(), pow: { token: pow.token, counter: '1' }, env: CLEAN_ENV }, headers));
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

  it('ASN 名单：访客的 ASN 由离线 IP 库补上，按 ASN 封禁 / 加白都生效；没有库时 ASN 条目不命中', async () => {
    const geoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'geo');
    if (!existsSync(geoDir)) return; // 发布包可以不带库（见 apps/api/src/shield/geo.ts），这种环境下这条用例没有意义。
    const geo = loadGeoIndex(geoDir);
    assert.equal(geo.loaded, true, '素材目录里有 geo/ 但没加载成功');
    const previous = ctx.app.shield.geo;
    // 8.8.8.8 在 DB-IP Lite 里是 AS15169（Google），1.1.1.1 是 AS13335（Cloudflare）。
    const headers = visitorHeaders('8.8.8.8');
    const cloudflare = visitorHeaders('1.1.1.1');
    const startWith = async (h: Record<string, string>): Promise<ShieldStep> => step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, h));
    const blocked = async (h: Record<string, string>): Promise<boolean> => (await startWith(h)).status === 'blocked';
    let entryId = '';
    let allowId = '';
    try {
      const res = await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/lists`, { action: 'block', selectorType: 'asn', selectorValue: 'as15169', note: '测试 ASN 封禁' });
      assert.equal(res.statusCode, 201, res.body);
      entryId = body<{ id: string }>(res).id;
      assert.equal(await blocked(headers), false, '没有库、边缘也没给 ASN 头：认不出 ASN 就不命中（不误伤）');
      assert.equal((await events('?ip=8.8.8.8&limit=10')).some((e) => e.reasons.includes('R_ASN_BLOCKLIST')), false);

      ctx.app.shield.geo = geo.index;
      assert.equal(await blocked(headers), true, '有库之后同一个 ASN 条目命中');
      assert.equal(await blocked(cloudflare), false, '别的 ASN 不受影响');
      const blockedEvents = await events('?ip=8.8.8.8&limit=10');
      assert.ok(blockedEvents.some((e) => e.reasons.includes('R_ASN_BLOCKLIST')), `事件里应有 ASN 封禁：${JSON.stringify(blockedEvents).slice(0, 400)}`);
      const blockedEvent = blockedEvents.find((e) => e.reasons.includes('R_ASN_BLOCKLIST'));
      assert.equal(blockedEvent?.asn, 'AS15169', '事件里的 ASN 是库补上的');
      assert.equal(blockedEvent?.country, 'US', '事件里的国家是库补上的');

      await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${entryId}`);
      entryId = '';
      assert.equal(await blocked(headers), false, '撤销后立刻失效');

      const allow = await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/lists`, { action: 'allow', selectorType: 'asn', selectorValue: 'AS15169', note: '合作方出口' });
      assert.equal(allow.statusCode, 201, allow.body);
      allowId = body<{ id: string }>(allow).id;
      assert.equal((await startWith(headers)).status, 'pass', 'ASN 加白：直接发令牌');
      // 事件里带着库补上的国家和 ASN（控制台「地区 / ASN」排行靠这两个字段）。
      const listed = await events('?ip=8.8.8.8&limit=5');
      const allowEvent = listed.find((e) => e.ip === '8.8.8.8' && e.reasons.includes('R_ALLOW_LISTED'));
      assert.ok(allowEvent, `应有 8.8.8.8 的放行事件：${JSON.stringify(listed).slice(0, 400)}`);
      assert.equal(allowEvent.asn, 'AS15169');
      assert.equal(allowEvent.country, 'US');
    } finally {
      ctx.app.shield.geo = previous;
      if (entryId) await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${entryId}`);
      if (allowId) await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${allowId}`);
    }
  });

  it('白名单：组件直接给凭证；被连错拦住的 IP 加白之后立刻恢复', async () => {
    const blockedIp = '203.0.113.152';
    const headers = visitorHeaders(blockedIp);
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    // 先用五次错误把这个 IP 打进 10 分钟拦截。
    for (let i = 0; i < 5; i += 1) {
      const c = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text' }, headers));
      const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
      await postVerify({ sitekey: siteKey(), challengeId: c.challengeId, answer: { points: sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2]).reverse() }, ...humanClickTrail(sealed.targets), env: CLEAN_ENV, behavior: BEHAVIOR }, headers);
    }
    assert.equal((await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers)).statusCode, 403, '先被拦');

    const allow = await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/lists`, { action: 'allow', selectorType: 'ip', selectorValue: blockedIp });
    assert.equal(allow.statusCode, 201, allow.body);
    try {
      const res = await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers);
      assert.equal(res.statusCode, 200, res.body);
      const passed = body<{ pass?: { token: string } }>(res);
      assert.ok(passed.pass?.token, '白名单直接给凭证，不再出题');
      assert.equal(verifyToken({ token: passed.pass.token, secret, type: 'captcha', siteKey: siteKey(), ipPrefix: '203.0.113.0/24', uaHash: undefined }).ok, true);
      // 防护盾那边也是直接放行，不再被连错拦截。
      const started = await step(await post('/shield/api/v1/shield/start', { sitekey: siteKey() }, headers));
      assert.equal(started.status, 'pass');
    } finally {
      await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${body<{ id: string }>(allow).id}`);
    }
  });

  it('站点切到关闭：组件不再报错，直接给 silent 凭证（siteverify 通过）', async () => {
    const headers = visitorHeaders('203.0.113.153');
    await savePolicy({ mode: 'off' });
    try {
      const res = await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey() }, headers);
      assert.equal(res.statusCode, 200, res.body);
      const passed = body<{ pass?: { token: string } }>(res);
      assert.ok(passed.pass?.token, '关闭模式下直接给凭证');
      const out = body<SiteverifyResult>(await post('/shield/api/v1/captcha/siteverify', { secret, response: passed.pass.token }, BACKEND));
      assert.equal(out.success, true, JSON.stringify(out));
      assert.equal(out.level, 'silent');
    } finally {
      await savePolicy({ mode: 'protect' });
    }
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

  it('脚本的「稳定版」地址始终是最新版本、缓存 5 分钟；接入信息默认给这个地址；字形图集不对外提供', async () => {
    const stable = await get('/shield/cdn/stable/shield-page.js');
    assert.equal(stable.statusCode, 200);
    assert.equal(stable.headers['content-type'], 'application/javascript; charset=utf-8');
    assert.match(String(stable.headers['cache-control']), /max-age=300/, '缓存 5 分钟：脚本更新后自动生效');
    assert.doesNotMatch(String(stable.headers['cache-control']), /immutable/);
    // 和不带前缀的「最新」地址是同一份文件；也支持协商缓存。
    const latest = await get('/shield/cdn/shield-page.js');
    assert.equal(stable.body, latest.body);
    assert.equal((await get('/shield/cdn/stable/shield-page.js', { 'if-none-match': String(stable.headers.etag) })).statusCode, 304);
    for (const bad of ['/shield/cdn/stable/build.json', '/shield/cdn/stable/v/x/shield-page.js', '/shield/cdn/stable/', '/shield/cdn/stable/shield-page.js%00.txt', '/shield/cdn/stable/sub/shield-page.js']) {
      assert.equal((await get(bad)).statusCode, 404, `${bad} 不应可访问`);
    }
    // 接入信息给的是稳定版地址，不是带版本号的：带版本号的缓存一年，脚本更新后别人网页里的旧脚本不会换。
    const info = body<{ captchaScript: string; shieldScript: string; build: string }>(await api(ctx, ctx.a, 'GET', '/api/v1/integration'));
    assert.match(info.captchaScript, /\/shield\/cdn\/stable\/captcha\.js$/);
    assert.match(info.shieldScript, /\/shield\/cdn\/stable\/shield\.js$/);
    assert.equal(info.build, 'testbuild', '版本号仍然给出来，想固定版本的人可以自己拼');
    // 字形图集只剩服务端用（出题时逐题变形后放进题目里）；滑块的背景照常可取。
    assert.equal((await get('/shield/assets/glyphs/g0.png')).statusCode, 404);
    assert.equal((await get('/shield/assets/Glyphs/g0.png')).statusCode, 404);
    assert.equal((await get('/shield/assets/puzzles/bg0.png')).statusCode, 200);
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
    const ok = body<{ success: boolean; token?: string; error?: string }>(await postVerify({ sitekey: siteKey(), challengeId: c1.challengeId, answer: sliderX(c1.challengeId), trail: trailTo(sliderX(c1.challengeId)), env: CLEAN_ENV, behavior: { ...BEHAVIOR, mouse: 60 }, touch: false }));
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.ok(ok.token);

    const c2 = await take('slider');
    const miss = body<{ success: boolean; error?: string; retry?: { challengeId: string }; attemptsLeft?: number }>(await postVerify({ sitekey: siteKey(), challengeId: c2.challengeId, answer: sliderX(c2.challengeId) + 40, trail: trailTo(sliderX(c2.challengeId) + 40), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    assert.equal(miss.success, false);
    assert.equal(miss.error, 'wrong-answer');
    assert.ok(miss.retry?.challengeId, '给下一道题');
    assert.equal(miss.attemptsLeft, 4);

    const c3 = await take('slider');
    const bot = body<{ success: boolean; error?: string }>(await postVerify({ sitekey: siteKey(), challengeId: c3.challengeId, answer: sliderX(c3.challengeId), trail: linearTrailTo(sliderX(c3.challengeId)), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    assert.equal(bot.success, false);
    assert.equal(bot.error, 'unhuman', '落点准但轨迹像程序');
    const c4 = await take('slider');
    const replay = body<{ success: boolean; error?: string }>(await postVerify({ sitekey: siteKey(), challengeId: c1.challengeId, answer: sliderX(c1.challengeId), trail: trailTo(sliderX(c1.challengeId)), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
    assert.equal(replay.success, false);
    assert.equal(replay.error, 'expired', '一道题只能交一次');
    await clearRates('fail:%');
    const tampered = body<{ success: boolean; error?: string; retry?: { challengeId: string } }>(await postVerify({ sitekey: siteKey(), challengeId: `${c4.challengeId.slice(0, -3)}abc`, answer: 1, env: CLEAN_ENV, behavior: BEHAVIOR }));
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
    /** 像人地点完这道题要带上的记录。 */
    const human = (challengeId: string) => humanClickTrail(targets(challengeId));
    const verify = async (challengeId: string, answer: unknown, extra: Record<string, unknown> = {}, headers: Record<string, string> = visitorHeaders(IP)) =>
      body<{ success: boolean; error?: string; retry?: unknown; retryAfterSec?: number }>(
        await postVerify({ sitekey: siteKey(), challengeId, answer, env: CLEAN_ENV, behavior: BEHAVIOR, ...extra }, headers),
      );
    // 连出 25 道题（单 IP 每分钟最多取 30 道），检查题面本身。
    const colors = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const c = await take();
      const { glyphs, prompt, background, width, height } = c.clickText;
      assert.equal(c.kind, 'click-text');
      for (const g of glyphs) assert.equal('id' in g, false, '不告诉客户端字形的编号（编号能查表知道是哪个字）');
      assert.equal(prompt.length, 3);
      assert.ok(glyphs.length >= 5, '目标字之外还有干扰字');
      assert.ok(background.url.includes('/shield/assets/puzzles/'), '背景是一张壁纸');
      for (const g of glyphs) {
        assert.ok(g.x >= 0 && g.y >= 0 && g.x + g.w <= width && g.y + g.h <= height, `字要在题面内：${JSON.stringify(g)}`);
        assert.match(g.color, /^#[0-9a-f]{6}$/i, '颜色是 #rrggbb');
        // 字形是出题时变形后直接放进题目的图片，不再是图集地址加格子坐标。
        assert.match(g.img, /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/, JSON.stringify(g));
        assert.equal(g.ox, undefined, '不再发图集坐标');
        colors.add(g.color);
      }
      // 要点的字的范围必须和题面上画的某个字完全一致，否则照着题面点对了也会被判错。
      for (const t of targets(c.challengeId)) assert.ok(glyphs.some((g) => g.x === t.x && g.y === t.y && g.w === t.w && g.h === t.h && g.r === t.r), '要点的字都在题面上');
    }
    assert.ok(colors.size >= 3, `字不止一种颜色：${[...colors].join(', ')}`);

    const c = await take();
    const wrong = await verify(c.challengeId, { points: [...centers(c.challengeId)].reverse() }, human(c.challengeId));
    assert.equal(wrong.success, false);
    assert.equal(wrong.error, 'wrong-answer', '顺序反了');
    assert.ok(wrong.retry, '还剩机会时给下一道题');
    assert.equal((wrong.retry as { kind: string }).kind, 'click-text', '没过之后换的题仍是点字（不变成滑块）');
    assert.equal((wrong.retry as { clickText?: ClickTextPuzzle }).clickText?.prompt.length, 3, '下一道题是完整的一道题');
    const c2 = await take();
    const second = centers(c2.challengeId);
    assert.equal((await verify(c2.challengeId, { points: [second[0]!, [0, 0], second[2]!] }, human(c2.challengeId))).error, 'wrong-answer', '第二个点点到了空白处');
    const c3 = await take();
    assert.equal((await verify(c3.challengeId, { points: centers(c3.challengeId) }, human(c3.challengeId))).success, true, '点在要点的字的正中，点得像人');
    const c4 = await take();
    const edge = centers(c4.challengeId).map(([x, y], i): ClickPoint => (i === 2 ? [x + 200, y] : [x, y]));
    assert.equal((await verify(c4.challengeId, { points: edge }, human(c4.challengeId))).success, false, '第三个点偏到了别的地方');
    assert.equal((await verify(c4.challengeId, { points: [[Number.NaN, 1], ...centers(c4.challengeId).slice(1)] })).success, false, '坐标不是数');
    const c5 = await take();
    const sealed = openPuzzle(c5.challengeId, rt.puzzleKey);
    if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
    assert.equal((await verify(c5.challengeId, sealed.order, human(c5.challengeId))).success, true, '旧格式的答案，带着像人的点击记录照样认');
  });

  it('点字题：答案对但点得不像人的不通过，事件里记下原因', async () => {
    const headers = visitorHeaders('203.0.113.195');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const take = async (): Promise<{ challengeId: string; clickText: ClickTextPuzzle }> => body(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: CLEAN_ENV }, headers));
    const targets = (challengeId: string): ClickGlyphBox[] => {
      const sealed = openPuzzle(challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click' || !Array.isArray(sealed.targets)) throw new Error('应为点字题');
      return sealed.targets;
    };
    const centers = (challengeId: string): ClickPoint[] => targets(challengeId).map((t) => [t.x + t.w / 2, t.y + t.h / 2]);
    const verify = async (challengeId: string, extra: Record<string, unknown> = {}, behavior = BEHAVIOR) =>
      body<{ success: boolean; error?: string; retry?: unknown; attemptsLeft?: number }>(await postVerify({ sitekey: siteKey(), challengeId, answer: { points: centers(challengeId) }, env: CLEAN_ENV, behavior, ...extra }, headers));
    /** 最近一次验证结果事件里命中的信号。事件列表是新的在前。 */
    const hits = async (): Promise<Array<{ key: string; detail: string | null }>> => {
      await ctx.app.shield.recorder.flush();
      const list = await events('?ip=203.0.113.195');
      return list.find((e) => e.kind === 'challenge')?.trace.signals.filter((s) => s.hit).map((s) => ({ key: s.key, detail: s.detail })) ?? [];
    };

    // 没带点击记录（旧版脚本、或者故意不带）：按不像人处理。少发一个字段就能绕过的话，这项检查等于没有。
    const legacy = await take();
    const none = await verify(legacy.challengeId);
    assert.equal(none.success, false);
    assert.equal(none.error, 'unhuman');
    assert.equal(none.attemptsLeft, 4, '算一次失败');
    assert.deepEqual((await hits()).filter((s) => s.key === 'click.trail').map((s) => s.detail), ['没有上报点击记录']);

    // 指针瞬移到字框正中就点、间隔固定、题目一出来就点：答案全对，照样不过。
    const robot = await take();
    const teleport = await verify(robot.challengeId, teleportClickTrail(targets(robot.challengeId)));
    assert.equal(teleport.success, false);
    assert.equal(teleport.error, 'unhuman', '答案对但点得像程序');
    const robotHits = (await hits()).find((s) => s.key === 'click.trail')?.detail ?? '';
    assert.match(robotHits, /题目出来 300 毫秒就点了第一次/);
    assert.match(robotHits, /第 2 次点击之前指针几乎没有移动（1 个采样）/);
    assert.match(robotHits, /点击间隔几乎一样（800、800 毫秒）/);
    assert.equal((await hits()).some((s) => s.key === 'click.wrong'), false, '位置都点对了，不记「点错」');

    // 匀速直线挪过去、间隔固定、反应时间够长：靠「笔直」「匀速」拦下。（先把前面的失败计数清掉，免得这里正好连错到上限。）
    await clearRates('fail:%');
    const linear = await take();
    const boxes = targets(linear.challengeId);
    const linearTrail = teleportClickTrail(boxes, { reaction: 700, gap: 900 });
    const straight: [number, number, number][] = [];
    for (let i = 0; i < boxes.length; i += 1) {
      const from = i === 0 ? { x: 160, y: 100 } : { x: linearTrail.clicks[i - 1]!.x, y: linearTrail.clicks[i - 1]!.y };
      const to = linearTrail.clicks[i]!;
      for (let k = 1; k <= 16; k += 1) straight.push([to.t - 10 - (16 - k) * 20, Math.round((from.x + ((to.x - from.x) * k) / 16) * 10) / 10, Math.round((from.y + ((to.y - from.y) * k) / 16) * 10) / 10]);
    }
    const uniform = await verify(linear.challengeId, { ...linearTrail, trail: [...straight, ...linearTrail.clicks.map((c) => [c.t, c.x, c.y] as [number, number, number])] });
    assert.equal(uniform.success, false);
    assert.equal(uniform.error, 'unhuman');
    const uniformHits = (await hits()).find((s) => s.key === 'click.trail')?.detail ?? '';
    assert.match(uniformHits, /笔直的线/);
    assert.match(uniformHits, /匀速挪过去/);
    assert.match(uniformHits, /点击间隔几乎一样/);
    assert.doesNotMatch(uniformHits, /就点了第一次/, '反应时间够长，这一项不命中');

    // 点得像人：通过，事件里不记「点击方式不像人」。
    const person = await take();
    const ok = await verify(person.challengeId, humanClickTrail(targets(person.challengeId)));
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.equal((await hits()).some((s) => s.key === 'click.trail'), false);

    // 说自己是触屏就不查移动。这个说法要有佐证：桌面浏览器、上报的触摸点数是 0，不认。
    const fakeTouch = await take();
    const touchy = await verify(fakeTouch.challengeId, { ...teleportClickTrail(targets(fakeTouch.challengeId), { reaction: 700, gap: 500 + Math.random() * 400 }), touch: true });
    assert.equal(touchy.success, false, '桌面访客说自己是触屏，不认');
    assert.equal(touchy.error, 'unhuman');
    // 手机访客（UA 是手机）说自己是触屏：认。手指点按之间没有移动采样是正常的。
    const phoneHeaders = visitorHeaders('203.0.113.196', { 'user-agent': IPHONE_UA });
    const phoneEnv: EnvReport = { ...CLEAN_ENV, ua: IPHONE_UA, platform: 'iPhone', touch: 5, uaData: null };
    const phone = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: phoneEnv }, phoneHeaders));
    const phoneTaps = teleportClickTrail(targets(phone.challengeId), { reaction: 700, gap: 600 });
    const phoneOk = body<{ success: boolean; error: string }>(await postVerify({ sitekey: siteKey(), challengeId: phone.challengeId, answer: { points: centers(phone.challengeId) }, env: phoneEnv, behavior: BEHAVIOR, ...phoneTaps, touch: true }, phoneHeaders));
    assert.equal(phoneOk.success, true, JSON.stringify(phoneOk));
    // 但触屏照样查反应时间。
    const quick = await take();
    const quickTaps = await verify(quick.challengeId, { ...teleportClickTrail(targets(quick.challengeId), { reaction: 200, gap: 500 }), touch: true, env: { ...CLEAN_ENV, touch: 5 } });
    assert.equal(quickTaps.success, false, '手指也得有个反应时间');
    assert.match((await hits()).find((s) => s.key === 'click.trail')?.detail ?? '', /就点了第一次/);

    // 说自己是用键盘点的会跳过轨迹检查。同样要有佐证：验证期间一个按键都没有，不认。
    await clearRates('fail:%');
    const fakeKeyboard = await take();
    const keyboard = await verify(fakeKeyboard.challengeId, { keyboard: true }, { ...BEHAVIOR, key: 0 });
    assert.equal(keyboard.success, false, '没有按键记录，「用键盘点的」不成立');
    assert.equal((await hits()).find((s) => s.key === 'click.trail')?.detail, '没有上报点击记录');
    const realKeyboard = await take();
    assert.equal((await verify(realKeyboard.challengeId, { keyboard: true }, { ...BEHAVIOR, key: 6 })).success, true, '真用键盘点的：没有轨迹可查，照旧通过');
  });

  // ---------- S7：时间权威与防重放 ----------

  it('S7：题刚出就交卷（不到 150 毫秒）直接判不过，并记一条「题刚出就答」', async () => {
    const headers = visitorHeaders('203.0.113.221');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const c = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'slider', env: CLEAN_ENV }, headers));
    const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
    if (!sealed || sealed.k !== 'slider') throw new Error('应为滑块题');
    // 滑块、点字这类一眼能看完的题有效期 60 秒（原来是 180 秒）。
    const ttl = sealed.exp - Math.floor(Date.now() / 1000);
    assert.ok(ttl > 55 && ttl <= 60, `滑块题有效期应在 60 秒上下：${ttl}`);
    // 不等待、直接交：这是一张刚生成的题，人不可能看过。
    const gap = Date.now() - sealed.iat;
    assert.ok(gap < MIN_ANSWER_GAP_MS, `前提：这次交卷离出题只有 ${gap} 毫秒`);
    const early = body<{ success: boolean; error?: string; attemptsLeft?: number }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c.challengeId, answer: sealed.x, trail: trailTo(sealed.x), env: CLEAN_ENV, behavior: BEHAVIOR }, headers));
    assert.equal(early.success, false);
    assert.equal(early.error, 'unhuman', '落点对、轨迹对，但题还没被人看过');
    assert.equal(early.attemptsLeft, 4, '算一次失败');
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=203.0.113.221&limit=5`)).items;
    const hit = listed.find((e) => e.kind === 'challenge')?.trace.signals.find((s) => s.key === 'puzzle.early' && s.hit);
    assert.ok(hit, `事件里应有「题刚出就答」：${JSON.stringify(listed[0]?.trace.signals)}`);
    assert.match(hit!.detail ?? '', /出题后 \d+ 毫秒就交卷/);
    // 换一道题、正常看一眼再交：照样通过。这条规则只挡「不渲染直接答」。
    const c2 = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'slider', env: CLEAN_ENV }, headers));
    const sealed2 = openPuzzle(c2.challengeId, rt.puzzleKey);
    if (!sealed2 || sealed2.k !== 'slider') throw new Error('应为滑块题');
    await look();
    const fresh = body<{ success: boolean }>(await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: c2.challengeId, answer: sealed2.x, trail: trailTo(sealed2.x), env: CLEAN_ENV, behavior: { ...BEHAVIOR, mouse: 60 } }, headers));
    assert.equal(fresh.success, true);
  });

  // ---------- S3：蓄力题 ----------

  it('S3 蓄力题：按住、指针进入高亮区时松手，连过三轮拿到凭证（走接口、真人节奏）', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const headers = visitorHeaders('203.0.113.222');
    const sealedOf = (id: string): Extract<SealedPuzzle, { k: 'hold' }> => {
      const s = openPuzzle(id, rt.puzzleKey);
      if (!s || s.k !== 'hold') throw new Error('应为蓄力题');
      return s;
    };
    let challenge = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'hold', env: CLEAN_ENV }, headers));
    assert.equal(challenge.kind, 'hold');
    assert.equal(challenge.hold?.rounds, 3);
    // 蓄力题整条链只有 20 秒（限时题），按下、松开都得在链内发生。
    const chainTtl = sealedOf(challenge.challengeId).exp - Math.floor(Date.now() / 1000);
    assert.ok(chainTtl > 15 && chainTtl <= 20, `蓄力题整链有效期应在 20 秒上下：${chainTtl}`);
    // 题面要素：轨道长度、高亮区（48 像素宽）、指针的起点和速度范围都在里面（客户端照它画）。
    assert.ok(challenge.hold!.track.track >= 300);
    assert.ok(challenge.hold!.track.speed.base - challenge.hold!.track.speed.amp >= 119);
    assert.ok(challenge.hold!.track.speed.base + challenge.hold!.track.speed.amp <= 221);
    let downAt = 0;
    for (let round = 1; round <= 3; round += 1) {
      const ready = sealedOf(challenge.challengeId);
      assert.deepEqual([ready.step, ready.phase, ready.seq], [round, 'ready', 1], `第 ${round} 轮应从「等按下」开始`);
      await look();
      downAt = Date.now();
      const down = body<{ success: boolean; error?: string; next?: CaptchaChallenge }>(
        await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: challenge.challengeId, answer: { hold: { step: round, phase: 'down' } }, hold: { step: round, seq: 1, at: downAt }, env: CLEAN_ENV, behavior: BEHAVIOR }, headers),
      );
      assert.equal(down.success, false, '按下不是通过');
      assert.equal(down.error, undefined, '按下也不算没通过');
      assert.equal(down.next?.hold?.phase, 'armed', '按下之后服务端记下了时刻，等松开');
      assert.equal(down.next?.hold?.roundId, challenge.hold!.roundId, '还是同一轮，界面不该从头开始');
      const armed = sealedOf(down.next!.challengeId);
      assert.ok(armed.iat >= downAt, '服务端记下的按下时刻不早于客户端按下');
      assert.equal(armed.seq, 2);
      // 等指针下一次进入高亮区（至少在按下 350 毫秒之后，保证真的「按住」了），进区 120 毫秒后松手。
      const entry = holdNextEntry(armed.track, armed.iat + 350);
      assert.ok(entry, '十几秒内总该再进一次高亮区');
      const releaseAt = entry!.enter + 120;
      await sleep(Math.max(0, releaseAt - Date.now()));
      const sentAt = Date.now();
      const up = body<{ success: boolean; token?: string; next?: CaptchaChallenge; error?: string }>(
        await post('/shield/api/v1/captcha/verify', { sitekey: siteKey(), challengeId: down.next!.challengeId, answer: { hold: { step: round, phase: 'up' } }, hold: { step: round, seq: 2, at: sentAt, down: downAt }, env: CLEAN_ENV, behavior: BEHAVIOR }, headers),
      );
      if (round < 3) {
        assert.equal(up.error, undefined, `第 ${round} 轮过了，不该报错：${JSON.stringify(up)}`);
        assert.equal(up.next?.hold?.phase, 'ready');
        assert.equal(up.next?.hold?.step, round + 1, '接着出下一轮');
        challenge = up.next!;
      } else {
        assert.equal(up.success, true, JSON.stringify(up));
        assert.ok(up.token, '三轮都过才有凭证');
      }
    }
    // 三轮都过：失败计数清零，事件里是一条通过的验证。
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=203.0.113.222&limit=5`)).items;
    assert.equal(listed.filter((e) => e.kind === 'challenge' && e.challenge?.outcome === 'passed').length, 1, '只记一次通过（中间两轮不记）');
  });

  /**
   * 蓄力题的判定只用服务端的到达时刻。这里直接把引擎当成「服务端时间可控」来调，
   * 每一种伪造各造一次，检查它们各自被哪一条规则拦下（不真的等 20 秒）。
   */
  it('S3 蓄力题：伪造时间、乱序、重放、过期、题刚出就按、按住太短、晚 1 秒松手，都过不了', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const T = Date.now();
    const at = (ms: number): Date => new Date(T + ms);
    let seq = 0;
    /** 每个用例一个访客 IP：失败计数互不影响，也不必中途清理。 */
    const engine = (label: string) => {
      seq += 1;
      const ip = `203.0.113.${230 + seq}`;
      const visitor = visitorFromRequest({ headers: visitorHeaders(ip) as HeaderMap, method: 'POST', url: '/shield/api/v1/captcha/verify', socketAddress: '127.0.0.1', trustedHops: 0 });
      const issue = async (now: Date) => {
        const out = await beginCaptcha(ctx.app.shield.deps, rt, visitor, { kind: 'hold', env: CLEAN_ENV }, now);
        assert.ok(out.issued, `${label}：应出得来蓄力题`);
        const sealed = out.issued!.sealed;
        if (sealed.k !== 'hold') throw new Error('应为蓄力题');
        return { id: out.issued!.challenge.challengeId, sealed };
      };
      const verify = async (challengeId: string, step: number, phase: 'down' | 'up', extra: { at: number; down?: number; seq?: number; answer?: unknown }, now: Date) =>
        verifyCaptcha(ctx.app.shield.deps, rt, visitor, { challengeId, answer: extra.answer ?? { hold: { step, phase } }, hold: { step, seq: extra.seq ?? (phase === 'down' ? 1 : 2), at: extra.at, ...(extra.down !== undefined ? { down: extra.down } : {}) }, env: CLEAN_ENV, behavior: BEHAVIOR }, now);
      return { visitor, issue, verify };
    };
    const signalOf = (out: { event?: { trace?: { signals: Array<{ key: string; hit: boolean }> } } }): string[] => (out.event?.trace?.signals ?? []).filter((s) => s.hit).map((s) => s.key);
    /** 按下之后服务端回的 armed 题的编号。 */
    const armedIdOf = (out: { result: { next?: CaptchaChallenge } }): string => {
      const id = out.result.next?.challengeId;
      assert.ok(id, `按下之后应回 armed 题：${JSON.stringify(out.result)}`);
      return id;
    };

    // ① 题刚出 50 毫秒就按下：题目还没被看过。
    {
      const e = engine('太早');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.verify(id, sealed.step, 'down', { at: T + 50 }, at(50));
      assert.equal(out.result.success, false);
      assert.equal(out.result.error, 'unhuman');
      assert.ok(signalOf(out).includes('hold.early'), `应记「题刚出就按」：${signalOf(out)}`);
    }
    // ② 还没轮到松开就先报松开（拿 ready 的题报第 2 个事件）、序号跳着报：直接拒。
    {
      const e = engine('乱序');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.verify(id, sealed.step, 'up', { at: T + 400 }, at(400));
      assert.equal(out.result.error, 'wrong-answer');
      assert.ok(signalOf(out).includes('hold.seq'), `应记序号不对：${signalOf(out)}`);
      // 同一道题报一个跳号的序号（第 3 个事件）也不行。
      const skipped = await e.verify((await e.issue(at(0))).id, sealed.step, 'down', { at: T + 400, seq: 3 }, at(400));
      assert.ok(signalOf(skipped).includes('hold.seq'), `跳号应记序号不对：${signalOf(skipped)}`);
    }
    // ③ 同一个「按下」报两次：nonce 只能用一次。
    {
      const e = engine('重放');
      const { id, sealed } = await e.issue(at(0));
      const first = await e.verify(id, sealed.step, 'down', { at: T + 400 }, at(400));
      assert.ok(first.result.next, '第一次按下应回 armed 题');
      const replay = await e.verify(id, sealed.step, 'down', { at: T + 500 }, at(500));
      assert.equal(replay.result.success, false);
      assert.ok((replay.event?.reasons ?? []).includes('R_POW_REPLAY'), '重放按「这道题已经交过」处理');
    }
    // ④ 客户端时间伪造：早于出题、晚于到达、按下的时刻晚于松开，都不认。
    {
      const e = engine('伪造时间');
      const a = await e.issue(at(0));
      const early = await e.verify(a.id, a.sealed.step, 'down', { at: T - 5000 }, at(400));
      assert.equal(early.result.error, 'wrong-answer');
      assert.ok(signalOf(early).includes('hold.clock'), `早于出题应记对时不对：${signalOf(early)}`);
      const b = await e.issue(at(0));
      const future = await e.verify(b.id, b.sealed.step, 'down', { at: T + 60_000 }, at(400));
      assert.ok(signalOf(future).includes('hold.clock'), `晚于到达应记对时不对：${signalOf(future)}`);
      // 按下时刻晚于松开时刻：松开时带 down 字段，比 at 还晚。
      const c = await e.issue(at(0));
      const armed = await e.verify(c.id, c.sealed.step, 'down', { at: T + 400 }, at(400));
      const bad = await e.verify(armedIdOf(armed), c.sealed.step, 'up', { at: T + 1200, down: T + 1500 }, at(1200));
      assert.ok(signalOf(bad).includes('hold.clock'), `按下的时刻晚于松开应记对时不对：${signalOf(bad)}`);
    }
    // ⑤ 按住太短、而且松手时指针不在高亮区里（靠 600 毫秒窗口蹭）：一按一松不算「按住等时机」。
    {
      const e = engine('太短');
      const { id, sealed } = await e.issue(at(0));
      const track = sealed.track;
      // 挑一个「这两百毫秒里指针都不在区里」的时刻：已经过了 150 毫秒的「刚出题」线，但不到 300 毫秒。
      let start = 400;
      for (let t = 400; t < 4000; t += 50) {
        if ([0, 50, 100, 150, 200].every((d) => !holdInZone(track, holdPointerAt(track, T + t + d)))) {
          start = t;
          break;
        }
      }
      const armed = await e.verify(id, sealed.step, 'down', { at: T + start }, at(start));
      const out = await e.verify(armedIdOf(armed), sealed.step, 'up', { at: T + start + 200, down: T + start }, at(start + 200));
      assert.equal(out.result.error, 'wrong-answer');
      assert.ok(signalOf(out).includes('hold.short'), `应记按住太短：${signalOf(out)}`);
    }
    // ⑥ 整条链过期（20 秒）：不算失败，换一道题。
    {
      const e = engine('过期');
      const { id, sealed } = await e.issue(at(0));
      const armed = await e.verify(id, sealed.step, 'down', { at: T + 400 }, at(400));
      const out = await e.verify(armedIdOf(armed), sealed.step, 'up', { at: T + 20_500, down: T + 400 }, at(20_500));
      assert.equal(out.result.error, 'expired');
      const counters = await ctx.db.query<{ n: number }>('SELECT COALESCE(SUM(count), 0)::int AS n FROM rate_counters WHERE site_id = $1 AND key = $2', [site.site.id, `fail:${(e.visitor.ip ?? '')}`]);
      assert.equal(Number(counters.rows[0]?.n ?? 0), 0, '过期不算失败');
    }
    // ⑦ 看到的是 1 秒前的画面：按服务端的到达时刻算，松手时指针已经离开高亮区 1 秒。
    {
      const e = engine('晚一秒');
      const { id, sealed } = await e.issue(at(0));
      const armed = await e.verify(id, sealed.step, 'down', { at: T + 400 }, at(400));
      const armedId = armedIdOf(armed);
      const armedSealed = openPuzzle(armedId, rt.puzzleKey);
      if (!armedSealed || armedSealed.k !== 'hold') throw new Error('应为蓄力题');
      const entry = holdNextEntry(armedSealed.track, armedSealed.iat + 20);
      assert.ok(entry, '十几秒内总该再进一次高亮区');
      // 它「看到进区」后 1 秒才把松手送到：到达时刻 = 进区 + 1000。
      const out = await e.verify(armedId, sealed.step, 'up', { at: entry!.enter + 1000, down: T + 400 }, new Date(entry!.enter + 1000));
      assert.equal(out.result.success, false);
      assert.ok(signalOf(out).includes('hold.miss'), `应记「窗口里没进过高亮区」：${signalOf(out)}`);
      // 反过来，进区 120 毫秒后松手就过——同一套参数，差别只在到达时刻。
      const ok = engine('晚一秒-对照');
      const issue2 = await ok.issue(at(0));
      const armed2 = await ok.verify(issue2.id, issue2.sealed.step, 'down', { at: T + 400 }, at(400));
      const armedId2 = armedIdOf(armed2);
      const sealed2 = openPuzzle(armedId2, rt.puzzleKey);
      if (!sealed2 || sealed2.k !== 'hold') throw new Error('应为蓄力题');
      // 找进区的起点要比服务端按下时刻晚 200 毫秒：出题（这里指 armed 那一份）后不到 150 毫秒就松手，
      // 引擎会判「题刚出就松手」。而指针在按下那一刻已经在区里时，holdNextEntry 会直接返回起点本身，
      // 起点只晚 20 毫秒、再 +120 就落进 150 毫秒以内了——这是测试的时序余量问题，不是判定的问题。
      const entry2 = holdNextEntry(sealed2.track, sealed2.iat + 200);
      const good = await ok.verify(armedId2, issue2.sealed.step, 'up', { at: entry2!.enter + 120, down: T + 400 }, new Date(entry2!.enter + 120));
      assert.equal(good.result.success, false, `第一轮过了但不是整题通过：${JSON.stringify(good.result)}（进区 ${entry2!.enter - sealed2.iat} 毫秒后 + 120）`);
      assert.equal(good.result.next?.hold?.step, 2, `第一轮通过是「接着做」，不是失败：${JSON.stringify(good.result)}（进区 ${entry2!.enter - sealed2.iat} 毫秒后 + 120，服务端按下 ${sealed2.iat - T}）`);
      assert.equal(good.result.next?.hold?.phase, 'ready');
      assert.equal(good.result.error, undefined);
    }
  });

  // ---------- S6：接力题 ----------

  it('S6 接力题：三步都过才拿到凭证（走接口、真人节奏），每步都是服务端新下发的一套字', async () => {
    const headers = visitorHeaders('203.0.113.224');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const sealedOf = (id: string): Extract<SealedPuzzle, { k: 'chain' }> => {
      const s = openPuzzle(id, rt.puzzleKey);
      if (!s || s.k !== 'chain') throw new Error('应为接力题');
      return s;
    };
    let challenge = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'chain', env: CLEAN_ENV }, headers));
    assert.equal(challenge.kind, 'chain');
    assert.deepEqual([challenge.chain?.step, challenge.chain?.steps], [1, 3], '从第 1 步开始，一共三步');
    assert.equal(challenge.chain?.glyphs.length, 4, '每步四个字');
    assert.equal(challenge.chain?.prompt.length, 1, '每步点一个字');
    assert.ok(challenge.chain!.background.url.includes('/shield/assets/puzzles/'), '背景和点字题一样是干净壁纸');
    const first = sealedOf(challenge.challengeId);
    assert.equal(first.deadline - first.cstart, CHAIN_TTL_MS, '整链 15 秒');
    // 封印的有效期在整链截止之后一点：截止那一刻的交卷要能说清是「过期」，而不是笼统的题目过期。
    const chainExp = first.exp - Math.floor(Date.now() / 1000);
    assert.ok(chainExp >= 15 && chainExp <= 20, `整链有效期应在 15–20 秒：${chainExp}`);
    const seenTargets: ClickGlyphBox[] = [];
    for (let step = 1; step <= 3; step += 1) {
      const sealed = sealedOf(challenge.challengeId);
      assert.equal(sealed.step, step, `第 ${step} 步`);
      assert.equal(sealed.targets.length, 1, '一步只有一个目标字');
      const target = sealed.targets[0]!;
      // 每一步的字都重新摆、重新变形：目标字的位置和上一步不同，所以「按上一屏的坐标点」在这一步会点空。
      for (const prev of seenTargets) assert.ok(!(prev.x === target.x && prev.y === target.y && prev.w === target.w && prev.h === target.h), `第 ${step} 步的目标字换了位置：${JSON.stringify(target)}`);
      seenTargets.push(target);
      const res = body<{ success: boolean; token?: string; next?: CaptchaChallenge; error?: string; attemptsLeft?: number }>(
        await postVerify(
          { sitekey: siteKey(), challengeId: challenge.challengeId, answer: { points: [[target.x + target.w / 2, target.y + target.h / 2]] }, ...humanClickTrail(sealed.targets), step, env: CLEAN_ENV, behavior: BEHAVIOR },
          headers,
        ),
      );
      if (step < 3) {
        assert.equal(res.error, undefined, `第 ${step} 步过了不该报错：${JSON.stringify(res)}`);
        assert.equal(res.success, false, '还没走完三步，不是通过');
        assert.equal(res.next?.kind, 'chain');
        assert.equal(res.next?.chain?.step, step + 1, '接着出下一步');
        assert.equal(res.next?.chain?.roundId, challenge.chain?.roundId, '还是同一条链');
        assert.notEqual(res.next!.challengeId, challenge.challengeId, '每一步一个新的一次性编号');
        assert.equal(res.next!.chain!.glyphs.length, 4, '下一步也是四个字');
        challenge = res.next!;
      } else {
        assert.equal(res.success, true, JSON.stringify(res));
        assert.ok(res.token, '三步都过才有凭证');
      }
    }
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=203.0.113.224&limit=5`)).items;
    assert.equal(listed.filter((e) => e.kind === 'challenge' && e.challenge?.outcome === 'passed').length, 1, '只记一次通过（中间两步不记）');
    // 连出 40 条链：每一步的目标字都离上一步的目标字至少 CHAIN_STEP_AVOID_PX。
    // 摆得太近的话，「按 1 秒前的画面点」的代理会白捡一次，这一步就不需要重新看题了。
    for (let round = 0; round < 40; round += 1) {
      let made = issueChain(ctx.app.shield.deps.pack, rt.puzzleKey, `bind-${round}`, new Date());
      assert.ok(made, '应出得来接力题');
      let previous = made!.sealed.targets[0]!;
      for (let step = 2; step <= 3; step += 1) {
        made = nextChainStep(made!.sealed, ctx.app.shield.deps.pack, rt.puzzleKey, new Date());
        assert.ok(made, '应出得来下一步');
        const current = made!.sealed.targets[0]!;
        const gap = Math.hypot(current.x + current.w / 2 - (previous.x + previous.w / 2), current.y + current.h / 2 - (previous.y + previous.h / 2));
        assert.ok(gap >= CHAIN_STEP_AVOID_PX, `第 ${step} 步的目标字离上一步太近（${gap.toFixed(1)} 像素）：${JSON.stringify({ previous, current })}`);
        previous = current;
      }
    }
  });

  /**
   * 接力的判定只看服务端时刻和序号。这里把引擎当成「服务端时间可控」来调，每种伪造各造一次，
   * 检查它们各自被哪一条规则拦下（不真的等 15 秒）。
   */
  it('S6 接力题：提前答下一步、步骤乱序、重放、太早、太慢、过期、点错、没有点击记录都过不了', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const T = Date.now();
    const at = (ms: number): Date => new Date(T + ms);
    let seq = 0;
    /** 每个用例一个访客 IP：失败计数互不影响，也不必中途清理。 */
    const engine = (label: string) => {
      seq += 1;
      const visitor = visitorFromRequest({ headers: visitorHeaders(`203.0.113.${170 + seq}`) as HeaderMap, method: 'POST', url: '/shield/api/v1/captcha/verify', socketAddress: '127.0.0.1', trustedHops: 0 });
      const issue = async (now: Date) => {
        const out = await beginCaptcha(ctx.app.shield.deps, rt, visitor, { kind: 'chain', env: CLEAN_ENV }, now);
        const sealed = out.issued?.sealed;
        assert.ok(sealed && sealed.k === 'chain', `${label}：应出得来接力题`);
        return { id: out.issued!.challenge.challengeId, sealed: sealed as Extract<SealedPuzzle, { k: 'chain' }> };
      };
      /** 交这一步。point 不给就点在目标字正中；clicks 传 [] 表示「没有点击记录」（旧版脚本）。 */
      const submit = (id: string, sealed: Extract<SealedPuzzle, { k: 'chain' }>, step: number, opts: { now: Date; point?: ClickPoint; clicks?: unknown; extra?: Record<string, unknown> }) => {
        const target = sealed.targets[0]!;
        const point = opts.point ?? ([target.x + target.w / 2, target.y + target.h / 2] as ClickPoint);
        const human = humanClickTrail(sealed.targets);
        return verifyCaptcha(
          ctx.app.shield.deps,
          rt,
          visitor,
          { challengeId: id, answer: { points: [point] }, ...(opts.clicks === undefined ? human : { clicks: opts.clicks, readyAt: 300 }), step, env: CLEAN_ENV, behavior: BEHAVIOR, ...opts.extra },
          opts.now,
        );
      };
      return { visitor, issue, submit };
    };
    const signalOf = (out: { event?: { trace?: { signals: Array<{ key: string; hit: boolean }> } } }): string[] => (out.event?.trace?.signals ?? []).filter((s) => s.hit).map((s) => s.key);
    const failCount = async (ip: string): Promise<number> =>
      ((await ctx.db.query('SELECT COALESCE(SUM(count), 0)::int AS n FROM rate_counters WHERE site_id = $1 AND key = $2', [site.site.id, `fail:${ip}`])).rows[0] as { n: number } | undefined)?.n ?? 0;

    // ① 第 1 步的题，报「第 2 步」：还没轮到的步骤提前到达。
    {
      const e = engine('提前');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, 2, { now: at(400) });
      assert.equal(out.result.success, false);
      assert.equal(out.result.error, 'wrong-answer');
      assert.ok(signalOf(out).includes('chain.step'), `应记步骤不对：${signalOf(out)}`);
      // 报第 3 步（乱序）也一样。要换一道新题：上一次提交已经把那一份的一次性编号花掉了。
      const another = await e.issue(at(0));
      const shuffled = await e.submit(another.id, another.sealed, 3, { now: at(500) });
      assert.ok(signalOf(shuffled).includes('chain.step'), `乱序应记步骤不对：${signalOf(shuffled)}`);
    }
    // ② 题刚出 50 毫秒就交：这一步没被人看过。
    {
      const e = engine('太早');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, 1, { now: at(50) });
      assert.equal(out.result.error, 'unhuman');
      assert.ok(signalOf(out).includes('puzzle.early'), `应记题刚出就答：${signalOf(out)}`);
    }
    // ③ 一步拖过 5 秒：单独判「这一步太慢」，原因码 too-slow。
    {
      const e = engine('太慢');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, 1, { now: at(CHAIN_STEP_MAX_MS + 100) });
      assert.equal(out.result.error, 'too-slow');
      assert.ok(signalOf(out).includes('chain.slow'), `应记这一步太慢：${signalOf(out)}`);
    }
    // ④ 整条链过了 15 秒：不算失败，换一条新链。
    {
      const e = engine('过期');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, 1, { now: at(CHAIN_TTL_MS + 100) });
      assert.equal(out.result.error, 'expired');
      assert.ok(out.result.retry && (out.result.retry as CaptchaChallenge).kind === 'chain', '换一条新链');
      assert.equal(await failCount(e.visitor.ip ?? ''), 0, '整链过期不算失败');
    }
    // ⑤ 同一步交两次：nonce 只能用一次。
    {
      const e = engine('重放');
      const { id, sealed } = await e.issue(at(0));
      // 第 1 步的下限是 900 毫秒，所以第一次交卷至少要在 1 秒之后（真人节奏）。
      const first = await e.submit(id, sealed, 1, { now: at(1000) });
      assert.ok(first.result.next, '第一次应回下一步');
      const replay = await e.submit(id, sealed, 1, { now: at(1200) });
      assert.equal(replay.result.success, false);
      assert.ok((replay.event?.reasons ?? []).includes('R_POW_REPLAY'), '重放按「这道题已经交过」处理');
    }
    // ⑥ 点错了：整条链作废，换一条新链（还是从第 1 步开始，不是接着第 2 步）。
    {
      const e = engine('点错');
      const first = await e.issue(at(0));
      const out = await e.submit(first.id, first.sealed, 1, { now: at(1000), point: [4, 4] });
      assert.equal(out.result.error, 'wrong-answer');
      const retry = out.result.retry as CaptchaChallenge;
      assert.equal(retry.kind, 'chain');
      assert.equal(retry.chain?.step, 1, '换的新链从第 1 步开始');
      assert.notEqual(retry.chain?.roundId, first.sealed.rid, '是另一条链');
      // 走完第 1 步、第 2 步点错：同样整条作废（换一道新题：上一份的一次性编号已经花掉了）。
      const second = await e.issue(at(0));
      const good = await e.submit(second.id, second.sealed, 1, { now: at(1000) });
      assert.ok(good.result.next, `第 1 步应过：${JSON.stringify(good.result)}`);
      const secondId = good.result.next!.challengeId;
      const secondSealed = openPuzzle(secondId, rt.puzzleKey);
      if (!secondSealed || secondSealed.k !== 'chain') throw new Error('应为接力题');
      // 第 2 步的题是在 at(1000) 下发的，这一步的下限是 350 毫秒。
      const bad = await e.submit(secondId, secondSealed, 2, { now: at(1500), point: [4, 4] });
      assert.equal(bad.result.error, 'wrong-answer');
      assert.equal((bad.result.retry as CaptchaChallenge).chain?.step, 1, '第 2 步点错也是换一条从第 1 步开始的新链');
    }
    // ⑦ 没有点击记录（旧版脚本、或者故意不带）：按不像人处理，和点字题一致。
    {
      const e = engine('没有记录');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, 1, { now: at(400), clicks: [] });
      assert.equal(out.result.error, 'unhuman');
      assert.deepEqual(signalOf(out).filter((k) => k === 'click.trail'), ['click.trail']);
    }
    // ⑧ 不报步骤（更旧的客户端）：也过不去。
    {
      const e = engine('没报步骤');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, 1, { now: at(400), extra: { step: undefined } });
      assert.equal(out.result.success, false);
      assert.ok(signalOf(out).includes('chain.step'), `没报步骤应记步骤不对：${signalOf(out)}`);
    }
  });

  // ---------- S4：闪现题 ----------

  it('S4 闪现题：提示显示一小会儿（策略默认 1200 毫秒）、消失后 6 秒内交卷能过；题面六个字点三个', async () => {
    const headers = visitorHeaders('203.0.113.225');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const challenge = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'flash', env: CLEAN_ENV }, headers));
    assert.equal(challenge.kind, 'flash');
    const flash = challenge.flash!;
    assert.equal(flash.glyphs.length, 6, '题面六个字');
    assert.equal(flash.prompt.length, 3, '按顺序点三个字');
    assert.equal(flash.hintMs, FLASH_HINT_MS, '提示按策略给默认值');
    assert.equal(flash.revealsMax, FLASH_MAX_REVEALS, '最多再看两次');
    assert.ok(flash.deadline - flash.serverNow > FLASH_ANSWER_MS - 1000, '提示消失之后还有充足时间');
    const sealed = openPuzzle(challenge.challengeId, rt.puzzleKey);
    if (!sealed || sealed.k !== 'flash') throw new Error('应为闪现题');
    assert.equal(sealed.deadline - sealed.iat, FLASH_HINT_MS + FLASH_ANSWER_MS, '截止 = 出题 + 提示时长 + 6 秒');
    // 每个要点的字都在题面上（和点字题同一个判分）。
    for (const t of sealed.targets) assert.ok(flash.glyphs.some((g) => g.x === t.x && g.y === t.y && g.w === t.w && g.h === t.h && g.r === t.r), '要点的字都在题面上');
    const points = sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2] as ClickPoint);
    const ok = body<{ success: boolean; token?: string; error?: string }>(
      await postVerify({ sitekey: siteKey(), challengeId: challenge.challengeId, answer: { points }, ...humanClickTrail(sealed.targets), env: CLEAN_ENV, behavior: BEHAVIOR }, headers),
    );
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.ok(ok.token);
  });

  it('S4 闪现题：提示时长按站点策略走（默认 1200 毫秒，可调到 2000）', async () => {
    const headers = visitorHeaders('203.0.113.226');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const take = async (): Promise<{ challenge: CaptchaChallenge; sealed: Extract<SealedPuzzle, { k: 'flash' }> }> => {
      const challenge = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'flash', env: CLEAN_ENV }, headers));
      const sealed = openPuzzle(challenge.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'flash') throw new Error('应为闪现题');
      return { challenge, sealed };
    };
    const before = await take();
    assert.equal(before.challenge.flash!.hintMs, FLASH_HINT_MS, '没配策略时用默认值');
    assert.equal(before.sealed.deadline - before.sealed.iat, FLASH_HINT_MS + FLASH_ANSWER_MS, '默认：提示 + 6 秒');

    await savePolicy({ challenge: { ...(await ctx.app.shield.store.bySiteKey(siteKey()))!.policy.challenge, flashHintMs: 2_000 } });
    try {
      const after = await take();
      assert.equal(after.challenge.flash!.hintMs, 2_000, '题面按策略给 2 秒');
      assert.equal(after.sealed.deadline - after.sealed.iat, 2_000 + FLASH_ANSWER_MS, '截止 = 提示隐藏 + 6 秒，不是固定总时长');
      // 提示调长了，但「提示隐藏之后再 6 秒」没变：晚于截止照样拒。
      const visitor = visitorFromRequest({ headers: visitorHeaders('203.0.113.226') as HeaderMap, method: 'POST', url: '/shield/api/v1/captcha/verify', socketAddress: '127.0.0.1', trustedHops: 0 });
      const late = await verifyCaptcha(ctx.app.shield.deps, rt, visitor, { challengeId: after.challenge.challengeId, answer: { points: [] }, env: CLEAN_ENV }, new Date(after.sealed.deadline + 1));
      assert.equal(late.result.error, 'too-slow', JSON.stringify(late.result));
    } finally {
      await savePolicy({ challenge: { ...(await ctx.app.shield.store.bySiteKey(siteKey()))!.policy.challenge, flashHintMs: FLASH_HINT_MS } });
    }
  });

  it('S4 闪现题：晚于截止直接拒（too-slow）、重放被拒、不看提示瞎点不过、没有点击记录按不像人', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const T = Date.now();
    const at = (ms: number): Date => new Date(T + ms);
    let seq = 0;
    const engine = (label: string) => {
      seq += 1;
      const visitor = visitorFromRequest({ headers: visitorHeaders(`203.0.113.${190 + seq}`) as HeaderMap, method: 'POST', url: '/shield/api/v1/captcha/verify', socketAddress: '127.0.0.1', trustedHops: 0 });
      const issue = async (now: Date) => {
        const out = await beginCaptcha(ctx.app.shield.deps, rt, visitor, { kind: 'flash', env: CLEAN_ENV }, now);
        const sealed = out.issued?.sealed;
        assert.ok(sealed && sealed.k === 'flash', `${label}：应出得来闪现题`);
        return { id: out.issued!.challenge.challengeId, sealed: sealed as Extract<SealedPuzzle, { k: 'flash' }> };
      };
      const submit = (id: string, sealed: Extract<SealedPuzzle, { k: 'flash' }>, opts: { now: Date; points?: ClickPoint[]; clicks?: unknown }) => {
        const points = opts.points ?? sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2] as ClickPoint);
        const human = humanClickTrail(sealed.targets);
        return verifyCaptcha(ctx.app.shield.deps, rt, visitor, { challengeId: id, answer: { points }, ...(opts.clicks === undefined ? human : { clicks: opts.clicks, readyAt: 300 }), env: CLEAN_ENV, behavior: BEHAVIOR }, opts.now);
      };
      return { visitor, issue, submit };
    };
    const signalOf = (out: { event?: { trace?: { signals: Array<{ key: string; hit: boolean }> } } }): string[] => (out.event?.trace?.signals ?? []).filter((s) => s.hit).map((s) => s.key);

    // ① 提示消失 6 秒之后才到：直接拒，原因码是 too-slow（不是「答错」也不是「不像人」）。
    {
      const e = engine('太晚');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, { now: at(FLASH_HINT_MS + FLASH_ANSWER_MS + 1) });
      assert.equal(out.result.success, false);
      assert.equal(out.result.error, 'too-slow');
      assert.ok(signalOf(out).includes('flash.late'), `应记「提示消失后磨蹭太久」：${signalOf(out)}`);
      assert.equal(out.result.attemptsLeft, 4, '算一次失败');
    }
    // ② 压线（正好 6 秒）算过：边界不能把人挡在外面。
    {
      const e = engine('压线');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, { now: at(FLASH_HINT_MS + FLASH_ANSWER_MS) });
      assert.equal(out.result.success, true, JSON.stringify(out.result));
    }
    // ③ 不看提示、乱点三个位置：题面上有四个字都不是要点的，瞎点必错。
    {
      const e = engine('瞎点');
      const { id, sealed } = await e.issue(at(0));
      const far: ClickPoint[] = [[5, 5], [315, 5], [5, 195]];
      assert.ok(far.every((p) => sealed.targets.every((t) => Math.hypot(p[0] - (t.x + t.w / 2), p[1] - (t.y + t.h / 2)) > 40)), '瞎点的位置离目标字足够远');
      const out = await e.submit(id, sealed, { now: at(3000), points: far });
      assert.equal(out.result.error, 'wrong-answer');
    }
    // ④ 交过的题再交一次：重放。
    {
      const e = engine('重放');
      const { id, sealed } = await e.issue(at(0));
      assert.equal((await e.submit(id, sealed, { now: at(3000) })).result.success, true);
      const replay = await e.submit(id, sealed, { now: at(3200) });
      assert.equal(replay.result.success, false);
      assert.ok((replay.event?.reasons ?? []).includes('R_POW_REPLAY'));
    }
    // ⑤ 题目本身的封印过期（超过截止之后再放一会儿）：按过期处理，不算失败。
    {
      const e = engine('封印过期');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, { now: at((sealed.exp - Math.floor(T / 1000) + 1) * 1000) });
      assert.equal(out.result.error, 'expired');
    }
    // ⑥ 没有点击记录：和点字题一样按不像人处理。
    {
      const e = engine('没有记录');
      const { id, sealed } = await e.issue(at(0));
      const out = await e.submit(id, sealed, { now: at(3000), clicks: [] });
      assert.equal(out.result.error, 'unhuman');
    }
  });

  it('S4 闪现「再看一次」：每题最多两次，跳号/重复序号/过期/别的题型都不给；重看不延长截止', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const headers = visitorHeaders('203.0.113.226');
    const visitor = visitorFromRequest({ headers: headers as HeaderMap, method: 'POST', url: '/shield/api/v1/captcha/reveal', socketAddress: '127.0.0.1', trustedHops: 0 });
    const T = Date.now();
    const at = (ms: number): Date => new Date(T + ms);
    const issue = async (kind: 'flash' | 'click-text', now: Date) => {
      const out = await beginCaptcha(ctx.app.shield.deps, rt, visitor, { kind, env: CLEAN_ENV }, now);
      assert.ok(out.issued, '应出得来题');
      return out.issued!.challenge.challengeId;
    };
    const reveal = (id: string, seq: number, now: Date) => revealFlash(ctx.app.shield.deps, rt, visitor, { challengeId: id, seq }, now);

    const id = await issue('flash', at(0));
    const sealed = openPuzzle(id, rt.puzzleKey);
    if (!sealed || sealed.k !== 'flash') throw new Error('应为闪现题');
    // 第一次：还剩 1 次。
    const one = await reveal(id, 1, at(1500));
    assert.deepEqual([one.result.revealsLeft, one.result.revealsMax], [1, FLASH_MAX_REVEALS]);
    assert.equal(one.result.deadline, sealed.deadline, '重看不延长截止时刻');
    // 同一个序号再发一次（网络重试）：不消耗名额。
    const again = await reveal(id, 1, at(1600));
    assert.equal(again.result.revealsLeft, 1, '重复同一个序号不再扣名额');
    // 第二次：用完了。
    const two = await reveal(id, 2, at(1700));
    assert.equal(two.result.revealsLeft, 0);
    // 没有第三次。
    const three = await reveal(id, 3, at(1800));
    assert.equal(three.result.error, 'invalid');
    assert.equal(three.result.revealsLeft, 0);
    // 用完之后照样能交卷（重看不消耗答案的一次性编号）。
    const sub = await verifyCaptcha(
      ctx.app.shield.deps,
      rt,
      visitor,
      { challengeId: id, answer: { points: sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2]) }, ...humanClickTrail(sealed.targets), env: CLEAN_ENV, behavior: BEHAVIOR },
      at(3000),
    );
    assert.equal(sub.result.success, true, JSON.stringify(sub.result));
    // 事件里写明提示看了几次（不是命中项，只记录）。
    const noted = (sub.event?.trace?.signals ?? []).find((s) => s.key === 'flash.reveal');
    assert.ok(noted, '交卷事件里应记下看了几次提示');
    assert.match(noted!.detail ?? '', /提示看了 2 次/);

    // 跳号：第 1 次就报 2，直接拒，名额不动。
    const jump = await issue('flash', at(0));
    const skipped = await reveal(jump, 2, at(1500));
    assert.equal(skipped.result.error, 'invalid');
    assert.equal(skipped.result.revealsLeft, FLASH_MAX_REVEALS);

    // 别的题型不能「再看一次」。
    const click = await issue('click-text', at(0));
    assert.equal((await reveal(click, 1, at(500))).result.error, 'invalid');

    // 截止之后不给看：和交卷一样是 too-slow。
    const late = await issue('flash', at(0));
    const lateOut = await reveal(late, 1, at(FLASH_HINT_MS + FLASH_ANSWER_MS + 50));
    assert.equal(lateOut.result.error, 'too-slow');

    // 走一遍接口（路由和 schema 也对得上）。
    const fresh = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'flash', env: CLEAN_ENV }, headers));
    await look();
    const http = body<{ revealsLeft?: number; error?: string }>(await post('/shield/api/v1/captcha/reveal', { sitekey: siteKey(), challengeId: fresh.challengeId, seq: 1, env: CLEAN_ENV, behavior: BEHAVIOR }, headers));
    assert.equal(http.error, undefined);
    assert.equal(http.revealsLeft, 1);
  });

  it('自动出题五种都有，比例接近 30/30/20/10/10；站点关掉某一类就不再出它', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const visitor = visitorFromRequest({ headers: visitorHeaders(IP) as HeaderMap, method: 'POST', url: '/shield/api/v1/captcha/challenge', socketAddress: '127.0.0.1', trustedHops: 0 });
    // 直接取出题函数，绕开「每分钟取题数」的限速；HTTP 那头另有用例覆盖。
    const draw = (times: number): Record<string, number> => {
      const counts: Record<string, number> = { slider: 0, 'click-text': 0, hold: 0, chain: 0, flash: 0 };
      for (let i = 0; i < times; i += 1) {
        const made = issueInteractive(rt, ctx.app.shield.deps, visitor, new Date());
        assert.ok(made, '应该总出得来一道题');
        counts[made!.challenge.kind] = (counts[made!.challenge.kind] ?? 0) + 1;
      }
      return counts;
    };
    const N = 600;
    const counts = draw(N);
    const share = (kind: string): number => (counts[kind] ?? 0) / N;
    console.log(`      auto 出 ${N} 道：滑块 ${counts.slider}、点字 ${counts['click-text']}、蓄力 ${counts.hold}、接力 ${counts.chain}、闪现 ${counts.flash}`);
    // 600 次抽样、一成的那两类标准差约 7 个（1.2 个百分点），区间按 ±3 个标准差给。
    assert.ok(share('hold') > 0.14 && share('hold') < 0.26, `蓄力题应占两成左右，实际 ${(share('hold') * 100).toFixed(1)}%`);
    assert.ok(share('slider') > 0.22 && share('slider') < 0.38, `滑块应占三成左右，实际 ${(share('slider') * 100).toFixed(1)}%`);
    assert.ok(share('click-text') > 0.22 && share('click-text') < 0.38, `点字应占三成左右，实际 ${(share('click-text') * 100).toFixed(1)}%`);
    assert.ok(share('chain') > 0.04 && share('chain') < 0.17, `接力应占一成左右，实际 ${(share('chain') * 100).toFixed(1)}%`);
    assert.ok(share('flash') > 0.04 && share('flash') < 0.17, `闪现应占一成左右，实际 ${(share('flash') * 100).toFixed(1)}%`);
    // 显式要蓄力题：给的就是蓄力题，题面带着这一轮的参数。
    const hold = body<{ kind: string; hold?: { step: number; rounds: number; phase: string; track: { track: number; zoneWidth: number } } }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'hold' }));
    assert.equal(hold.kind, 'hold');
    assert.deepEqual([hold.hold?.step, hold.hold?.rounds, hold.hold?.phase], [1, 3, 'ready']);
    assert.equal(hold.hold?.track.zoneWidth, 48, '高亮区 48 像素宽');
    // 站长把某几类关掉之后：auto 和显式要它都回落到别的题型。
    // 只改内存里的 rt 不够：站点缓存的 TTL 是 2 秒，前面 draw(600) 就要好几秒，
    // 这里的 HTTP 请求很可能重新从库里读策略（又变回开着），测试就会偶发地拿到被关掉的题。
    // 所以走接口存一版真正关掉的策略，结束时再存回来。
    rt.policy.challenge.allowHold = false;
    await savePolicy({ challenge: { ...rt.policy.challenge, allowHold: false } });
    try {
      assert.equal(draw(40).hold, 0, '关掉之后 auto 不再出蓄力题');
      assert.notEqual(body<{ kind: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'hold' })).kind, 'hold', '显式要它也不给（回落到别的题型）');
    } finally {
      rt.policy.challenge.allowHold = true;
      await savePolicy({ challenge: { ...rt.policy.challenge, allowHold: true } });
    }
    rt.policy.challenge.allowChain = false;
    rt.policy.challenge.allowFlash = false;
    await savePolicy({ challenge: { ...rt.policy.challenge, allowChain: false, allowFlash: false } });
    try {
      const rest = draw(80);
      assert.deepEqual([rest.chain, rest.flash], [0, 0], '关掉之后 auto 不再出接力和闪现');
      assert.equal(body<{ kind: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'chain' })).kind === 'chain', false, '显式要接力也不给');
      assert.equal(body<{ kind: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'flash' })).kind === 'flash', false, '显式要闪现也不给');
    } finally {
      rt.policy.challenge.allowChain = true;
      rt.policy.challenge.allowFlash = true;
      await savePolicy({ challenge: { ...rt.policy.challenge, allowChain: true, allowFlash: true } });
    }
  });

  it('连错五次后不再给题，这个访客被拦 10 分钟，别的访客不受影响', async () => {
    const headers = visitorHeaders('203.0.113.190');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    for (let i = 0; i < 5; i += 1) {
      const c = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text' }, headers));
      const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
      // 真人手滑点错了：顺序反了，但点法是像人的。五次都错才拦。
      const r = body<{ success: boolean; error?: string; retryAfterSec?: number }>(
        await postVerify({ sitekey: siteKey(), challengeId: c.challengeId, answer: { points: sealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2]).reverse() }, env: CLEAN_ENV, behavior: BEHAVIOR, ...humanClickTrail(sealed.targets) }, headers),
      );
      assert.equal(r.success, false);
      if (i < 4) {
        assert.equal(r.error, 'wrong-answer', '还没到上限时只是这一题没过');
        assert.equal(r.retryAfterSec, undefined);
      } else {
        assert.equal(r.error, 'blocked', '第五次连错：验证失败');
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
    const verify = async (challengeId: string, answer: unknown, extra: Record<string, unknown> = {}): Promise<boolean> =>
      body<{ success: boolean }>(await postVerify({ sitekey: siteKey(), challengeId, answer, env: CLEAN_ENV, behavior: BEHAVIOR, ...extra }, headers)).success;
    const targets = (challengeId: string): ClickGlyphBox[] => {
      const sealed = openPuzzle(challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click' || !Array.isArray(sealed.targets)) throw new Error('应为点字题');
      return sealed.targets;
    };
    const centers = (challengeId: string): ClickPoint[] => targets(challengeId).map((t) => [t.x + t.w / 2, t.y + t.h / 2]);
    // 两轮「错两次、对一次」：一共错了 4 次，但从来没有连错到 3 次。
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < 2; i += 1) assert.equal(await verify(await take(), { points: [[1, 1], [2, 2], [3, 3]] }), false);
      const good = await take();
      assert.equal(await verify(good, { points: centers(good) }, humanClickTrail(targets(good))), true, '点对了');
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
    const verified = body<{ token: string }>(await postVerify({ sitekey: siteKey(), challengeId: c.challengeId, answer: sealed.x, trail: trailTo(sealed.x), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }));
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

  it('动作绑定：取题时带的 action 只能用在同一个动作上；对不上不消耗凭证', async () => {
    const headers = visitorHeaders('203.0.113.77');
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    const solve = async (action?: string): Promise<string> => {
      const c = body<{ challengeId: string }>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'slider', ...(action ? { action } : {}) }, headers));
      const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'slider') throw new Error('应为滑块题');
      const v = body<{ token: string; success: boolean }>(await postVerify({ sitekey: siteKey(), challengeId: c.challengeId, answer: sealed.x, trail: trailTo(sealed.x), env: CLEAN_ENV, behavior: BEHAVIOR, touch: false }, headers));
      assert.equal(v.success, true);
      return v.token;
    };
    const check = async (payload: Record<string, unknown>) => body<SiteverifyResult>(await post('/shield/api/v1/captcha/siteverify', { secret, ...payload }, BACKEND));

    const loginToken = await solve('login');
    assert.deepEqual((await check({ response: loginToken, action: 'order' })).error_codes, ['action-mismatch'], '换一个动作要拒');
    assert.deepEqual((await check({ response: loginToken })).error_codes, ['action-mismatch'], '绑了动作的凭证，后端不传 action 也要拒');
    const good = await check({ response: loginToken, action: 'login' });
    assert.equal(good.success, true, '对上了就让过；上面两次被拒没有把凭证消耗掉');

    // 老客户端（取题时不带 action）的凭证里没有 act：后端传什么 action 都不影响，保持兼容。
    const plain = await solve();
    assert.equal((await check({ response: plain, action: 'whatever' })).success, true, '没绑动作的凭证不看 action');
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

  // ---------- 抗「会写轨迹生成器」的定制 bot：按题型的到达下限 ----------

  it('S7b：按题型的到达下限（点字/接力第 1 步 900 毫秒、接力之后每步 350、闪现 提示+400）都记「题刚出就答」', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    /** 直接交卷（不等），返回结果 + 命中的信号。要测下限本身就不能「像真人那样等一下」。 */
    const submitNow = async (kind: 'click-text' | 'chain' | 'flash' | 'slider', ip: string) => {
      const headers = visitorHeaders(ip);
      const c = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind, env: CLEAN_ENV }, headers));
      const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
      if (!sealed) throw new Error('解不开题目');
      const targets = sealed.k === 'click' || sealed.k === 'chain' || sealed.k === 'flash' ? sealed.targets : [];
      const human = humanClickTrail(targets);
      const payload: Record<string, unknown> = { sitekey: siteKey(), challengeId: c.challengeId, env: CLEAN_ENV, behavior: BEHAVIOR };
      if (sealed.k === 'slider') Object.assign(payload, { answer: sealed.x, trail: trailTo(sealed.x) });
      else Object.assign(payload, { answer: { points: targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2]) }, ...human });
      if (sealed.k === 'chain') payload.step = 1;
      const out = body<{ success: boolean; error?: string; attemptsLeft?: number }>(await post('/shield/api/v1/captcha/verify', payload, headers));
      await ctx.app.shield.recorder.flush();
      const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=3`)).items;
      const hit = listed.find((e) => e.kind === 'challenge')?.trace.signals.find((s) => s.key === 'puzzle.early' && s.hit);
      return { out, detail: hit?.detail ?? '' };
    };

    // 点字题：900 毫秒。刚出题就交，落点全对也不算。
    const click = await submitNow('click-text', '203.0.113.231');
    assert.equal(click.out.success, false);
    assert.equal(click.out.error, 'unhuman');
    assert.match(click.detail, /这种题至少要 900 毫秒/, `应说明下限：${click.detail}`);
    assert.equal(click.out.attemptsLeft, 4, '算一次失败');

    // 接力题第 1 步：也是 900 毫秒。
    const chain = await submitNow('chain', '203.0.113.232');
    assert.equal(chain.out.error, 'unhuman');
    assert.match(chain.detail, /第 1 步至少要 900 毫秒/);

    // 闪现题：提示显示 1200 毫秒 + 反应 400 毫秒 = 1600 毫秒。
    const flash = await submitNow('flash', '203.0.113.233');
    assert.equal(flash.out.error, 'unhuman');
    assert.match(flash.detail, /至少要 1600 毫秒/);

    // 滑块题还是 150 毫秒（一眼能看完）：刚出题就交只被通用的「太早」拦住，不会说要 900。
    const slider = await submitNow('slider', '203.0.113.234');
    assert.equal(slider.out.error, 'unhuman');
    assert.match(slider.detail, /至少要 150 毫秒/);

    // 真人节奏（出题后 1.8 秒）照样过：下限只挡「没看过题就答」。
    const headers = visitorHeaders('203.0.113.235');
    const again = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: CLEAN_ENV }, headers));
    const againSealed = openPuzzle(again.challengeId, rt.puzzleKey);
    if (!againSealed || againSealed.k !== 'click') throw new Error('应为点字题');
    const ok = body<{ success: boolean }>(
      await postVerify({ sitekey: siteKey(), challengeId: again.challengeId, answer: { points: againSealed.targets.map((t) => [t.x + t.w / 2, t.y + t.h / 2]) }, ...humanClickTrail(againSealed.targets), env: CLEAN_ENV, behavior: BEHAVIOR }, headers),
    );
    assert.equal(ok.success, true, '真人看 1.8 秒再点，不受下限影响');
  });

  // ---------- 逐击上报：服务端自己观测到的点击节奏 ----------

  it('逐击上报：到达时刻和客户端报的节奏一致时判通过；时间轴是编的（服务端 5 毫秒一下、报 900 毫秒一下）判不过', async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    /** 出一道点字题，返回题面坐标里三个目标字的位置。 */
    const issue = async (ip: string) => {
      const headers = visitorHeaders(ip);
      const c = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: CLEAN_ENV }, headers));
      const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
      return { headers, challengeId: c.challengeId, targets: sealed.targets };
    };
    const tap = (headers: Record<string, string>, challengeId: string, seq: number, x: number, y: number) =>
      inject({ method: 'POST', url: '/shield/api/v1/captcha/tap', payload: { sitekey: siteKey(), challengeId, seq, x, y }, headers });
    const signalsOf = async (ip: string): Promise<string[]> => {
      await ctx.app.shield.recorder.flush();
      const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=3`)).items;
      return (listed.find((e) => e.kind === 'challenge')?.trace.signals ?? []).filter((s) => s.hit).map((s) => s.key);
    };

    // ① 真人：点击之间真的隔了 700 多毫秒，上报的间隔和真实间隔一致 → 不用额外信号。
    const human = await issue('203.0.113.241');
    const humanPlan = humanClickTrail(human.targets);
    for (const [i, click] of humanPlan.clicks.entries()) {
      assert.equal((await tap(human.headers, human.challengeId, i + 1, click.x, click.y)).statusCode, 200);
      const next = humanPlan.clicks[i + 1];
      if (next) await sleep(next.t - click.t);
    }
    const humanOk = body<{ success: boolean }>(
      await postVerify({ sitekey: siteKey(), challengeId: human.challengeId, answer: { points: human.targets.map((b) => [b.x + b.w / 2, b.y + b.h / 2]) }, ...humanPlan, env: CLEAN_ENV, behavior: BEHAVIOR }, human.headers),
    );
    assert.equal(humanOk.success, true, '节奏一致时照常通过');
    assert.equal((await signalsOf('203.0.113.241')).includes('click.serverGap'), false, '不该记「时间对不上」');

    // ② 伪造：三点连着上报（服务端看着是 5 毫秒一下），客户端却报「每一下隔 1.2 秒」。
    //    轨迹本身还是像人的（坐标和采样都对），只有时间轴是编的——这正是轨迹生成器会干的事。
    const fake = await issue('203.0.113.242');
    const fakePlan = humanClickTrail(fake.targets);
    for (const [i, click] of fakePlan.clicks.entries()) {
      assert.equal((await tap(fake.headers, fake.challengeId, i + 1, click.x, click.y)).statusCode, 200);
    }
    // 把客户端报的时刻整体拉长一倍：间隔从 ~600 毫秒变成 ~1200 毫秒，和服务端记录的 5 毫秒对不上。
    const stretched = {
      clicks: fakePlan.clicks.map((c) => ({ ...c, t: c.t * 2 })),
      trail: fakePlan.trail.map(([t, x, y]) => [t * 2, x, y] as [number, number, number]),
      readyAt: 600,
    };
    const fakeOut = body<{ success: boolean; error?: string }>(
      await postVerify({ sitekey: siteKey(), challengeId: fake.challengeId, answer: { points: fake.targets.map((b) => [b.x + b.w / 2, b.y + b.h / 2]) }, ...stretched, env: CLEAN_ENV, behavior: BEHAVIOR }, fake.headers),
    );
    assert.equal(fakeOut.success, false);
    assert.equal(fakeOut.error, 'unhuman', '偏差超过两倍容忍值 → 按不像人处理');
    const hits = await signalsOf('203.0.113.242');
    assert.ok(hits.includes('click.serverGap'), `应记「点击时间对不上」：${hits}`);

    // ③ 没上报点击（老版本 SDK）：这条路完全不影响别的判定。
    const legacy = await issue('203.0.113.243');
    const legacyOk = body<{ success: boolean }>(
      await postVerify({ sitekey: siteKey(), challengeId: legacy.challengeId, answer: { points: legacy.targets.map((b) => [b.x + b.w / 2, b.y + b.h / 2]) }, ...humanClickTrail(legacy.targets), env: CLEAN_ENV, behavior: BEHAVIOR }, legacy.headers),
    );
    assert.equal(legacyOk.success, true);
    assert.equal((await signalsOf('203.0.113.243')).includes('click.serverGap'), false);

    // ④ 防滥用：同一个 seq 重复上报不改变记录；解不开的题、别的题型、乱序号都拒。
      assert.equal((await tap(human.headers, human.challengeId, 1, 10, 10)).statusCode, 200, '重复上报同一 seq 不报错');
    // 同一题同一个 seq 再报一次：第一次的到达时刻保留，只回一个 duplicate 标记。
    assert.equal((await tap(legacy.headers, legacy.challengeId, 1, human.targets[0]!.x, human.targets[0]!.y)).statusCode, 200);
    const dup = body<{ ok: boolean; duplicate?: boolean }>(await tap(legacy.headers, legacy.challengeId, 1, 10, 10));
    assert.deepEqual([dup.ok, dup.duplicate], [true, true], 'duplicate 标出来');
    assert.equal((await tap(legacy.headers, 'x'.repeat(20), 1, 10, 10)).statusCode, 400, '解不开的题不记');
    assert.equal((await tap(human.headers, human.challengeId, 0, 10, 10)).statusCode, 400, '序号必须 ≥1');
    const hold = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'hold', env: CLEAN_ENV }, visitorHeaders('203.0.113.244')));
    assert.equal((await tap(visitorHeaders('203.0.113.244'), hold.challengeId, 1, 1, 1)).statusCode, 400, '蓄力题没有逐击上报');
    // 别的访客（换了网段）拿这道题上报：绑定不符，不记。
    assert.equal((await tap(visitorHeaders('198.51.100.77'), human.challengeId, 2, 10, 10)).statusCode, 400, '网段不符的上报不收');
  });

  // ---------- 跨站点信誉 / 取题速率 / 请求头顺序 ----------

  it('跨站信誉：同一个访客在 A 站连错三次，换到 B 站也带 +25 分（rep.farm）', async () => {
    const ip = '203.0.113.251';
    const headers = visitorHeaders(ip);
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');

    // 在 A 站连错三次（每次都点错位置）。
    for (let i = 0; i < 3; i += 1) {
      const c = body<CaptchaChallenge>(await post('/shield/api/v1/captcha/challenge', { sitekey: siteKey(), kind: 'click-text', env: CLEAN_ENV }, headers));
      const sealed = openPuzzle(c.challengeId, rt.puzzleKey);
      if (!sealed || sealed.k !== 'click') throw new Error('应为点字题');
      const wrong = sealed.targets.map((t): ClickPoint => [4, 4]);
      body(await postVerify({ sitekey: siteKey(), challengeId: c.challengeId, answer: { points: wrong }, ...humanClickTrail(sealed.targets), env: CLEAN_ENV, behavior: BEHAVIOR }, headers));
      await clearRates(`fail:${ip}`);
      await ctx.db.query("DELETE FROM used_challenges WHERE site_id = $1 AND id LIKE 'failblock:%'", [site.site.id]);
    }
    // B 站：另一个站点，同一个访客。
    const other = await createSite(ctx, ctx.a, { name: '乙站', slug: `shield-b-${Date.now() % 100000}`, hostnames: ['b.example.com'], initialMode: 'protect' });
    const bHeaders = visitorHeaders(ip);
    await inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: other.site.siteKey, env: CLEAN_ENV, page: '/' }, headers: bHeaders });
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${other.site.id}/events?ip=${ip}&limit=3`)).items;
    const farm = listed[0]?.trace.signals.find((s) => s.key === 'rep.farm');
    assert.ok(farm, `B 站的事件里应能看到跨站信誉：${JSON.stringify(listed[0]?.trace.signals.map((s) => s.key))}`);
    assert.equal(farm!.hit, true);
    assert.match(farm!.detail ?? '', /10 分钟内在各站点一共验证失败 3 次/);
    // 信誉只记在内存里：进程重启就丢，所以这里不需要清理数据库；测试之间由 beforeEach 重置。
  });

  it('取题速率（10 分钟窗口）：超过阈值加难度（rate.take 30 分），超过两倍直接拒绝', async () => {
    const ip = '203.0.113.252';
    const headers = visitorHeaders(ip);
    await savePolicy({ challenge: { ...(body<{ current: { document: PolicyDocument } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).current.document.challenge), takePer10Min: 3 } });
    const start = () => inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: siteKey(), env: CLEAN_ENV, page: '/' }, headers });
    // 第 1–3 次：正常（计数 3 不超过阈值 3）。
    for (let i = 0; i < 3; i += 1) assert.notEqual((await start()).statusCode, 429, `第 ${i + 1} 次不该被限`);
    // 第 4 次：超过阈值 → 记 rate.take（30 分，够把干净访客抬到轻量挑战）。
    const escalated = await start();
    assert.equal(escalated.statusCode, 200, '第 4 次仍然给题（先加难度，不是直接拒）');
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=3`)).items;
    const take = listed[0]?.trace.signals.find((s) => s.key === 'rate.take');
    assert.ok(take?.hit, `应记「取题过快」：${JSON.stringify(listed[0]?.trace.signals.map((s) => s.key))}`);
    assert.equal(take!.weight, 30);
    assert.match(take!.detail ?? '', /10 分钟内已经取了 4 道题（上限 3）/);
    // 第 7 次（> 2×3）：直接拒（防护盾的 start 接口用 200 + status: 'blocked' 表达拒绝）。
    let blocked = false;
    for (let i = 0; i < 3; i += 1) {
      const s = await step(await start());
      if (s.status === 'blocked') blocked = true;
    }
    assert.equal(blocked, true, '超过两倍阈值之后直接拒绝');
    // 换一个访客不受影响（换一个网段：信誉键是 UA 哈希 + /24 网段）。
    assert.equal((await step(await inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: siteKey(), env: CLEAN_ENV, page: '/' }, headers: visitorHeaders('198.51.100.99') }))).status === 'blocked', false);
  });

  it('请求头顺序：UA 报桌面版 Chrome、头却按 curl 的顺序发 → 事件里记「请求头顺序可疑」（env.hdr）', async () => {
    const ip = '203.0.113.254';
    // host → user-agent → accept：这是 curl 的默认顺序；真正的 Chrome 会先发 Sec-CH-UA / Sec-Fetch-*。
    const faked: Record<string, string> = {
      host: 'shop.example.com',
      'user-agent': BROWSER_HEADERS['user-agent'],
      accept: '*/*',
      'x-forwarded-for': `${ip}, 150.139.140.77, 10.97.94.208`,
    };
    const res = await inject({ method: 'GET', url: `/s/${slug()}/`, headers: faked });
    assert.ok([200, 403].includes(res.statusCode), `应有响应：${res.statusCode}`);
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=3`)).items;
    const hdr = listed[0]?.trace.signals.find((s) => s.key === 'env.hdr');
    assert.ok(hdr, `事件里应有请求头指纹：${JSON.stringify(listed[0]?.trace.signals.map((s) => s.key))}`);
    assert.equal(hdr!.hit, true);
    assert.match(hdr!.detail ?? '', /和 curl 的默认行为一致/);
    // 正常浏览器（带 Sec-CH-UA / Sec-Fetch-*、顺序正常）不命中这一项。
    const normal = await inject({ method: 'GET', url: `/s/${slug()}/`, headers: visitorHeaders('203.0.113.255') });
    assert.ok([200, 403].includes(normal.statusCode));
    await ctx.app.shield.recorder.flush();
    const normalListed = body<{ items: Events }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=203.0.113.255&limit=3`)).items;
    assert.equal(normalListed[0]?.trace.signals.find((s) => s.key === 'env.hdr')?.hit, false);
  });
});

/**
 * 字形的逐题变形。上面的用例用的是测试夹具里的占位图片（1×1 像素，只够走通流程），
 * 这里直接用仓库里带着的真实素材（apps/api/assets，pnpm assets 生成的），不起服务，看出题本身。
 */
const REAL_ASSETS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'assets');

describe('点字题的字形变形（真实素材）', { skip: !existsSync(resolve(REAL_ASSETS, 'glyphs', 'index.json')) }, () => {
  const KEY = Buffer.alloc(32, 9);
  let pack: AssetPack;

  before(async () => {
    pack = await AssetPack.load(REAL_ASSETS);
  });

  /** 出一道题，把每个目标和它在题面上的图片对上：封存的字框（x、y、w、h、r）和题面上一致。 */
  const issue = (): { images: Map<string, string>; glyphs: ClickTextPuzzle['glyphs']; bodyBytes: number; ms: number } => {
    const t0 = process.hrtime.bigint();
    const made = issueClickText(pack, KEY, 'bind', new Date());
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (!made || made.sealed.k !== 'click') throw new Error('应能出点字题');
    const images = new Map<string, string>();
    made.sealed.targets.forEach((box, i) => {
      const g = made.challenge.clickText!.glyphs.find((x) => x.x === box.x && x.y === box.y && x.w === box.w && x.h === box.h && x.r === box.r);
      images.set(made.sealed.order[i]!, g?.img ?? '');
    });
    return { images, glyphs: made.challenge.clickText!.glyphs, bodyBytes: Buffer.byteLength(JSON.stringify(made.challenge)), ms };
  };
  const decode = (img: string): { png: PNG; bytes: number } => {
    const bytes = Buffer.from(img.slice(img.indexOf(',') + 1), 'base64');
    return { png: PNG.sync.read(bytes), bytes: bytes.length };
  };

  it('每个字都是能解码的 PNG data URL，尺寸合理、字迹没有丢；不再发图集地址和格子坐标', () => {
    assert.ok(pack.glyphs.length >= 100, `素材包里应有上百个字形，实际 ${pack.glyphs.length}`);
    const seen = new Set<string>();
    /** 一张图里不透明（alpha 大于 0）的像素数。 */
    const inkOf = (data: Uint8Array, stride: number, offset: number): number => {
      let n = 0;
      for (let p = offset; p < data.length; p += stride) if (data[p]! > 0) n += 1;
      return n;
    };
    let compared = 0;
    for (let i = 0; i < 10; i += 1) {
      const made = issue();
      for (const g of made.glyphs) {
        assert.match(g.img, /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/);
        assert.equal(g.ox, undefined);
        assert.equal(g.sw, undefined);
        const { png } = decode(g.img);
        // 原图 112×112，四周各留 8 像素的透明边。
        assert.ok(png.width >= 112 && png.width <= 160 && png.height >= 112 && png.height <= 160, `尺寸 ${png.width}×${png.height}`);
        assert.ok(inkOf(png.data, 4, 3) > 0, '字迹全没了');
        seen.add(g.img);
      }
      // 目标字的原图是知道的（封存的答案里有字形编号）：变形后字迹的面积不能和原来差太多，差太多就是认不出来了。
      for (const [id, img] of made.images) {
        const source = pack.glyphPixels(pack.glyphs.find((g) => g.id === id)!);
        assert.ok(source, `字形 ${id} 应该切得出来`);
        const ratio = inkOf(decode(img).png.data, 4, 3) / inkOf(source!.data, 1, 0);
        assert.ok(ratio > 0.5 && ratio < 2, `字形 ${id} 变形后的字迹面积是原来的 ${ratio.toFixed(2)} 倍`);
        compared += 1;
      }
    }
    assert.equal(seen.size, 60, '60 个字的图片没有一张相同');
    assert.equal(compared, 30);
  });

  it('同一个字在两道题里的字节不同：按图查表查不出是哪个字', () => {
    // 出 60 道题，按封存答案里的字形编号归档每个目标的图片。60×3 = 180 次抽取落在 192 个字上，同一个字一定会出现多次。
    const byGlyph = new Map<string, Set<string>>();
    const times = new Map<string, number>();
    for (let i = 0; i < 60; i += 1) {
      for (const [id, img] of issue().images) {
        const set = byGlyph.get(id) ?? new Set<string>();
        set.add(img);
        byGlyph.set(id, set);
        times.set(id, (times.get(id) ?? 0) + 1);
      }
    }
    const repeated = [...times].filter(([, n]) => n >= 2);
    console.log(`      出了 60 道题：${byGlyph.size} 个不同的字被抽中，其中 ${repeated.length} 个出现了两次以上`);
    assert.ok(repeated.length >= 5, `重复出现的字太少（${repeated.length}），这道检查等于没查`);
    for (const [id] of repeated) assert.equal(byGlyph.get(id)!.size, times.get(id), `字形 ${id} 每次出的图应该都不一样`);
  });

  /**
   * 用户反馈（2026-12-25）：「`，。、；：` 这类小标点在题面上只有一个点大，真人根本点不准」。
   * 修法是换符号 + 构建期断言，这条用例在**出题后的真实图片**上再验一遍：
   * 题面上每个字的可点区域（笔画遮罩外扩判分容差 INK_SLACK 格）在它自己的字框里
   * 最长边必须 ≥ 10 逻辑像素——和构建期那条断言同一个标准，但量的是变形之后的东西。
   */
  it('出题后每个字的可点区域都够大：54px 左右的字框里最长边 ≥ 10 逻辑像素', () => {
    const GRID = 32;
    const SLACK = 3; // 和 shield-core/src/puzzle.ts 的 INK_SLACK 一致
    const MIN_PX = 10;
    /** 一张字形图在给定字框尺寸下的可点区域（逻辑像素）。和判分用同一份遮罩实现。 */
    const clickable = (img: string, box: number): { w: number; h: number } => {
      const cell = decodeAlpha(Buffer.from(img.slice(img.indexOf(',') + 1), 'base64'));
      const bits = Buffer.from(inkMaskBase64(cell), 'base64');
      let minX = GRID;
      let minY = GRID;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < GRID; y += 1) {
        for (let x = 0; x < GRID; x += 1) {
          const i = y * GRID + x;
          if ((bits[i >> 3]! & (1 << (i & 7))) === 0) continue;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      if (maxX < 0) return { w: 0, h: 0 };
      return { w: ((maxX - minX + 1 + SLACK * 2) / GRID) * box, h: ((maxY - minY + 1 + SLACK * 2) / GRID) * box };
    };
    let worst = { w: Number.POSITIVE_INFINITY, h: Number.POSITIVE_INFINITY };
    let worstBox = 0;
    let count = 0;
    for (let i = 0; i < 25; i += 1) {
      for (const g of issue().glyphs) {
        const size = clickable(g.img, g.w);
        assert.ok(Math.max(size.w, size.h) >= MIN_PX, `这个字的可点区域只有 ${size.w.toFixed(1)}×${size.h.toFixed(1)} 逻辑像素（字框 ${g.w}），真人点不准`);
        if (Math.max(size.w, size.h) < Math.max(worst.w, worst.h)) {
          worst = size;
          worstBox = g.w;
        }
        count += 1;
      }
    }
    console.log(`      量了 ${count} 个出题后的字形：最紧的可点区域 ${worst.w.toFixed(1)}×${worst.h.toFixed(1)} 逻辑像素（字框 ${worstBox}）`);
    // 另外：这几个符号就是用户反馈点不准的那一批，现在不许再出现在素材里。
    const removed = '，。、；：°－';
    const back = pack.glyphs.filter((g) => removed.includes(g.char)).map((g) => `${g.char}(U+${g.char.codePointAt(0)!.toString(16).toUpperCase()})`);
    assert.deepEqual(back, [], `这些「点状/极窄」的符号不该再出现在字表里：${back.join('、')}`);
  });

  it('连出 200 道题：单题出题耗时的 p95 在 40 毫秒以内；响应体的大小', () => {
    for (let i = 0; i < 20; i += 1) issue(); // 先热身， JIT 和内存分配稳定下来再计时。
    const times: number[] = [];
    const sizes: number[] = [];
    const glyphBytes: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const made = issue();
      times.push(made.ms);
      sizes.push(made.bodyBytes);
      for (const g of made.glyphs) glyphBytes.push(decode(g.img).bytes);
    }
    const q = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
    const mean = (xs: number[]): number => Math.round(xs.reduce((s, v) => s + v, 0) / xs.length);
    console.log(`      出题耗时（毫秒）：p50 ${q(times, 0.5).toFixed(1)}，p95 ${q(times, 0.95).toFixed(1)}，最大 ${q(times, 1).toFixed(1)}，平均 ${mean(times)}；响应体（字节）：最小 ${q(sizes, 0)}，平均 ${mean(sizes)}，最大 ${q(sizes, 1)}；单个字形的 PNG 平均 ${mean(glyphBytes)} 字节`);
    assert.ok(q(times, 0.95) < 40, `p95 出题耗时 ${q(times, 0.95).toFixed(1)} 毫秒，超过 40 毫秒`);
  });
});
