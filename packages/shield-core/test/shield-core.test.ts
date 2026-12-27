import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { describe, it } from 'node:test';
import {
  analyzeClickTrail,
  analyzeSliderTrail,
  answerFloorMs,
  CHAIN_FIRST_STEP_MIN_MS,
  CHAIN_STEPS,
  CHAIN_STEP_MAX_MS,
  CHAIN_STEP_MIN_MS,
  CHAIN_TTL_MS,
  checkClickOrder,
  checkClickPoints,
  clickArrivalsSuspect,
  CLICK_ANSWER_MIN_MS,
  CLICK_SERVER_GAP_TOLERANCE_MS,
  compareClickArrivals,
  DATACENTER_CIDRS,
  describeClickArrivals,
  firstClickMiss,
  fixedRhythm,
  FLASH_AFTER_HINT_MIN_MS,
  FLASH_ANSWER_MS,
  FLASH_GLYPHS,
  FLASH_HINT_MS,
  FLASH_MAX_REVEALS,
  FLASH_TARGETS,
  flashDeadline,
  flashHintHiddenAt,
  headerFingerprint,
  buildGeoIndex,
  emptyGeoIndex,
  hostingOrgName,
  ipv4ToNumber,
  ipv6ToBigInt,
  headerOrderSignals,
  judgeAnswerFloor,
  judgeChainStepTiming,
  judgeFlashTiming,
  holdInZone,
  holdNextEntry,
  holdPointerAt,
  holdWindowMs,
  judgeHold,
  newHoldTrack,
  pointInGlyph,
  layoutClickGlyphs,
  type ClickGlyphBox,
  checkSlider,
  clientIpFromHeaders,
  createPowChallenge,
  DEFAULT_TOOL_JA3,
  decide,
  evaluateBehaviorSignals,
  evaluateEnvSignals,
  evaluateServerSignals,
  expandIpv6,
  compressIpv6,
  ipPrefix,
  issueToken,
  leadingZeroBits,
  levelSatisfies,
  normalizeClickTrail,
  normalizeClicks,
  normalizeEnvReport,
  normalizeIp,
  NO_CLICK_RECORD,
  networkIntelSignals,
  powBinding,
  reasonsFor,
  REP_FAIL_THRESHOLD,
  REP_WINDOW_MS,
  reputationKey,
  reputationSignals,
  SCANNER_UA_PATTERNS,
  seal,
  shortHash,
  sliderTolerance,
  solvePow,
  TOR_EXIT_CIDRS,
  unseal,
  VisitorReputation,
  verifyPowSolution,
  verifyToken,
  type ClickSample,
  type ClickTrailInput,
  type EnvReport,
  type Signal,
  type TrailPoint,
} from '../src';

const KEY = 'test-server-key';
const SECRET = 'site-secret-0123456789';

describe('工作量证明', () => {
  const binding = powBinding(KEY, '203.0.113.0/24', 'uah123');

  it('签发、求解、验证', () => {
    const token = createPowChallenge({ key: KEY, siteKey: 'sk_a', kind: 'silent', binding, bits: 8, ttlSec: 120 });
    const counter = solvePow(token, 8);
    assert.ok(counter !== null);
    const result = verifyPowSolution({ token, counter: counter!, key: KEY, binding });
    assert.equal(result.ok, true);
    if (result.ok) assert.ok(result.bits >= 8);
  });

  it('难度不够、过期、绑定不符、签名被改、格式不对，都会被拒', () => {
    const now = 1_800_000_000;
    const token = createPowChallenge({ key: KEY, siteKey: 'sk_a', kind: 'silent', binding, bits: 8, ttlSec: 120, now, nonce: 'n1' });
    assert.deepEqual(verifyPowSolution({ token, counter: '0', key: KEY, binding, now }), { ok: false, reason: 'difficulty' });
    const counter = solvePow(token, 8)!;
    assert.deepEqual(verifyPowSolution({ token, counter, key: KEY, binding, now: now + 121 }), { ok: false, reason: 'expired' });
    assert.deepEqual(verifyPowSolution({ token, counter, key: KEY, binding: 'other', now }), { ok: false, reason: 'binding' });
    assert.deepEqual(verifyPowSolution({ token, counter, key: 'wrong-key', binding, now }), { ok: false, reason: 'invalid' });
    const [body, sig] = token.split('.');
    const flipped = sig!.slice(0, -1) + (sig!.endsWith('0') ? '1' : '0');
    assert.deepEqual(verifyPowSolution({ token: `${body}.${flipped}`, counter, key: KEY, binding, now }), { ok: false, reason: 'invalid' });
    for (const bad of ['', 'abc', '-1', '1e9', '1.5', '99999999999999999999999999999999999999999', '0x10']) {
      assert.deepEqual(verifyPowSolution({ token, counter: bad, key: KEY, binding, now }), { ok: false, reason: 'format' }, `计数器 ${JSON.stringify(bad)}`);
    }
  });

  it('签发时间来自未来也拒绝；每次签发的编号不同', () => {
    const token = createPowChallenge({ key: KEY, siteKey: 'sk_a', kind: 'silent', binding, bits: 4, ttlSec: 120, now: 1_800_000_000 });
    const counter = solvePow(token, 4)!;
    assert.deepEqual(verifyPowSolution({ token, counter, key: KEY, binding, now: 1_800_000_000 - 60 }), { ok: false, reason: 'expired' });
    const a = createPowChallenge({ key: KEY, siteKey: 'sk_a', kind: 'silent', binding, bits: 4, ttlSec: 60 });
    const b = createPowChallenge({ key: KEY, siteKey: 'sk_a', kind: 'silent', binding, bits: 4, ttlSec: 60 });
    assert.notEqual(a, b);
  });

  it('前导零位数', () => {
    assert.equal(leadingZeroBits(Buffer.from([0, 0, 0, 0])), 32);
    assert.equal(leadingZeroBits(Buffer.from([0x0f, 0xff])), 4);
    assert.equal(leadingZeroBits(Buffer.from([0x01])), 7);
    assert.equal(leadingZeroBits(Buffer.from([0x80])), 0);
    assert.equal(leadingZeroBits(Buffer.from([0xff, 0x00])), 0);
  });
});

describe('令牌', () => {
  const base = { secret: SECRET, siteKey: 'sk_a', ipPrefix: '198.51.100.0/24', uaHash: 'uah' } as const;

  it('签出来的令牌能被同一个 secret 验证，等级和绑定都对得上', () => {
    const { token, expiresAt } = issueToken({ ...base, type: 'clearance', level: 'interactive', ttlSec: 600, now: 1000, kind: 'slider' });
    assert.equal(expiresAt, 1600);
    const ok = verifyToken({ token, secret: SECRET, type: 'clearance', siteKey: 'sk_a', ipPrefix: '198.51.100.0/24', uaHash: 'uah', now: 1100 });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.claims.lvl, 'interactive');
      assert.equal(ok.claims.kind, 'slider');
      assert.equal(ok.claims.iss, 'mshield');
    }
  });

  it('secret 不对、过期、用途不对、站点不对、网段或 UA 不对，都验不过', () => {
    const { token } = issueToken({ ...base, type: 'clearance', level: 'silent', ttlSec: 600, now: 1000 });
    const check = (over: Partial<Parameters<typeof verifyToken>[0]>) => verifyToken({ token, secret: SECRET, type: 'clearance', siteKey: 'sk_a', ipPrefix: '198.51.100.0/24', uaHash: 'uah', now: 1100, ...over });
    assert.deepEqual(check({ secret: 'other' }), { ok: false, reason: 'invalid' });
    assert.deepEqual(check({ now: 1700 }), { ok: false, reason: 'expired' });
    assert.deepEqual(check({ type: 'captcha' }), { ok: false, reason: 'type' });
    assert.deepEqual(check({ siteKey: 'sk_b' }), { ok: false, reason: 'site' });
    assert.deepEqual(check({ ipPrefix: '198.51.100.1/24' }), { ok: false, reason: 'binding' });
    assert.deepEqual(check({ uaHash: 'other' }), { ok: false, reason: 'binding' });
    assert.equal(check({ siteKey: null, ipPrefix: undefined, uaHash: undefined }).ok, true, '传 null 或 undefined 表示不核对');
    // 调用方说「这个访客没绑网段」，令牌却绑了：不认。
    assert.deepEqual(check({ ipPrefix: null }), { ok: false, reason: 'binding' });
    assert.deepEqual(verifyToken({ token: 'a.b.c', secret: SECRET, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined }), { ok: false, reason: 'invalid' });
    const [h, p, s] = token.split('.') as [string, string, string];
    assert.equal(verifyToken({ token: `${h}.${p}${s}`, secret: SECRET, type: 'clearance', siteKey: null, ipPrefix: undefined, uaHash: undefined }).ok, false, '多带一个字符也不行');
  });

  it('没绑网段的令牌（签发时防护盾认不出访客 IP，比如本地联调）：核对网段时放行', () => {
    const { token } = issueToken({ secret: SECRET, siteKey: 'sk_a', type: 'clearance', level: 'silent', ipPrefix: null, uaHash: 'uah', ttlSec: 600, now: 1000 });
    const check = (ipPrefix: string | null | undefined) => verifyToken({ token, secret: SECRET, type: 'clearance', siteKey: 'sk_a', ipPrefix, uaHash: 'uah', now: 1100 });
    assert.equal(check('198.51.100.0/24').ok, true, '令牌没绑网段，无从比较，放行');
    assert.equal(check(null).ok, true);
    assert.equal(check(undefined).ok, true);
    // 绑了网段的令牌照旧严格：换网段就不认。
    const bound = issueToken({ secret: SECRET, siteKey: 'sk_a', type: 'clearance', level: 'silent', ipPrefix: '198.51.100.0/24', uaHash: 'uah', ttlSec: 600, now: 1000 }).token;
    assert.deepEqual(verifyToken({ token: bound, secret: SECRET, type: 'clearance', siteKey: 'sk_a', ipPrefix: '203.0.113.0/24', uaHash: 'uah', now: 1100 }), { ok: false, reason: 'binding' });
  });

  it('令牌是标准的三段式，中间一段能直接解出来', () => {
    const { token } = issueToken({ ...base, type: 'captcha', level: 'interactive', ttlSec: 300, now: 1000 });
    const [h, p] = token.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg: 'HS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    assert.equal(claims.typ, 'captcha');
    assert.equal(claims.sub, 'sk_a');
    assert.equal(claims.exp, 1300);
  });

  it('等级比较', () => {
    assert.equal(levelSatisfies('interactive', 'silent'), true);
    assert.equal(levelSatisfies('silent', 'interactive'), false);
    assert.equal(levelSatisfies('light', 'light'), true);
  });

  it('封装与解封：改过一个字符或换钥匙都解不开', () => {
    const key = Buffer.alloc(32, 7);
    const boxed = seal({ x: 321, y: 44 }, key);
    assert.deepEqual(unseal(boxed, key), { x: 321, y: 44 });
    assert.equal(unseal(boxed, Buffer.alloc(32, 8)), null);
    assert.equal(unseal(boxed.slice(0, -2) + 'zz', key), null);
    assert.equal(unseal('2.abc.def.ghi', key), null);
    assert.equal(unseal('nope', key), null);
    assert.notEqual(seal({ a: 1 }, key), seal({ a: 1 }, key), '每次封装的结果都不一样');
  });
});

describe('访客 IP 解析', () => {
  // 下面这些样本是 2026-12-20 在托管平台的探针上抓到的真实形态。
  const hops = { 'x-real-ip': '150.139.140.77', 'x-envoy-external-address': '10.97.94.208' };

  it('正常请求：取到访客，而不是 CDN 节点', () => {
    const r = clientIpFromHeaders({ ...hops, 'x-forwarded-for': '144.52.13.196, 150.139.140.77,10.97.94.208' });
    assert.deepEqual(r, { ip: '144.52.13.196', prefix: '144.52.13.0/24' });
  });

  it('客户端在最前面伪造了一个值', () => {
    const r = clientIpFromHeaders({ ...hops, 'x-forwarded-for': '1.2.3.4, 144.52.13.196, 150.139.140.77,10.97.94.208' });
    assert.equal(r?.ip, '144.52.13.196');
  });

  it('客户端伪造好几个值，其中还有内网地址和平台节点地址', () => {
    const r = clientIpFromHeaders({ ...hops, 'x-forwarded-for': '8.8.8.8, 150.139.140.77, 10.0.0.1, 1.1.1.1, 144.52.13.196, 150.139.140.77,10.97.94.208' });
    assert.equal(r?.ip, '144.52.13.196');
  });

  it('x-real-ip 单独看是 CDN 节点，不能当访客', () => {
    assert.notEqual(clientIpFromHeaders({ ...hops, 'x-forwarded-for': '144.52.13.196, 150.139.140.77,10.97.94.208' })?.ip, hops['x-real-ip']);
  });

  it('IPv6 访客', () => {
    const r = clientIpFromHeaders({ 'x-real-ip': '150.139.140.69', 'x-envoy-external-address': '10.97.94.210', 'x-forwarded-for': '240e:346:e44:5a00:257e:c9e5:59d9:8ad5, 150.139.140.69,10.97.94.210' });
    assert.deepEqual(r, { ip: '240e:346:e44:5a00:257e:c9e5:59d9:8ad5', prefix: '240e:346:e44:5a00::/64' });
  });

  it('即使 x-real-ip 这个头缺失，也按「右边固定两跳」的结构跳过 CDN 节点', () => {
    const r = clientIpFromHeaders({ 'x-forwarded-for': '144.52.13.196, 150.139.140.77,10.97.94.208' });
    assert.equal(r?.ip, '144.52.13.196', '不能把 CDN 节点当成访客');
  });

  it('别的部署环境可以指定跳几跳；设为 0 表示最右边就是访客', () => {
    const r = clientIpFromHeaders({ 'x-forwarded-for': '203.0.113.5' }, undefined, { trustedHops: 0 });
    assert.equal(r?.ip, '203.0.113.5');
    // 只有一两个值却要求跳两跳：认不出访客，返回 null，而不是乱取一个。
    assert.equal(clientIpFromHeaders({ 'x-forwarded-for': '203.0.113.5' }), null);
    assert.equal(clientIpFromHeaders({ 'x-forwarded-for': '203.0.113.5, 150.139.140.77' }), null);
  });

  it('没有 X-Forwarded-For 时退回到连接地址；连接地址也是内网就返回 null', () => {
    assert.deepEqual(clientIpFromHeaders({ host: 'x' }, '203.0.113.9'), { ip: '203.0.113.9', prefix: '203.0.113.0/24' });
    assert.equal(clientIpFromHeaders({ host: 'x' }, '10.0.0.5'), null);
    assert.equal(clientIpFromHeaders({ host: 'x' }), null);
    assert.equal(clientIpFromHeaders({ ...hops, 'x-forwarded-for': '150.139.140.77, 10.97.94.208' }), null, '全是平台自己的地址');
    assert.equal(clientIpFromHeaders({ ...hops, 'x-forwarded-for': 'garbage, not-an-ip' }), null);
  });

  it('IPv4 映射的 IPv6 写法会被还原', () => {
    assert.equal(clientIpFromHeaders({ ...hops, 'x-forwarded-for': '::ffff:203.0.113.7, 150.139.140.77,10.97.94.208' })?.ip, '203.0.113.7');
  });

  it('各种 IPv6 写法的网段', () => {
    assert.equal(ipPrefix('240e:346:e44:5a00:257e:c9e5:59d9:8ad5'), '240e:346:e44:5a00::/64');
    assert.equal(ipPrefix('240e:346:0:0:0:0:0:1'), '240e:346::/64', '末尾的零并进 ::');
    assert.equal(ipPrefix('2001:0:0:1:0:0:0:1'), '2001:0:0:1::/64', '中间的零不压，只压最长的那一串');
    assert.equal(ipPrefix('::1'), '::/64');
    // NAT64 网络里的访客会是这种嵌入 IPv4 的写法。
    assert.equal(ipPrefix('64:ff9b::1.2.3.4'), '64:ff9b::/64');
    // IPv4 映射的写法就是 IPv4：Node 服务监听双栈时，IPv4 访客的 socket 地址是这种形式。
    assert.equal(ipPrefix('::ffff:203.0.113.7'), '203.0.113.0/24');
    assert.deepEqual(expandIpv6('::ffff:192.0.2.1'), ['0', '0', '0', '0', '0', 'ffff', 'c000', '201']);
  });
});

describe('服务端信号', () => {
  const facts = (over: Partial<Parameters<typeof evaluateServerSignals>[0]> = {}) => ({
    path: '/', query: '', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ja3: 'a8260549cc611185a94a7d75540e904f-browser-like', accept: 'text/html,application/xhtml+xml', acceptLanguage: 'zh-CN,zh;q=0.9', secChUa: '"Chromium";v="131"', secFetchMode: 'navigate', ...over,
  });
  const opts = (over: Partial<Parameters<typeof evaluateServerSignals>[1]> = {}) => ({ honeypotPaths: ['/.env', '/wp-login.php'], ja3Blocked: [...DEFAULT_TOOL_JA3], hasClearance: true, ...over });
  const hit = (signals: Signal[], key: string) => signals.find((s) => s.key === key);

  it('正常的浏览器请求不带令牌：只命中「没有令牌」', () => {
    const s = evaluateServerSignals(facts(), opts({ hasClearance: false }));
    assert.deepEqual(s.filter((x) => x.hit).map((x) => x.key), ['no_token']);
    assert.deepEqual(evaluateServerSignals(facts(), opts()).filter((x) => x.hit), []);
  });

  it('蜜罐路径', () => {
    for (const path of ['/.env', '/.ENV_BACKUP', '/wp-login.php?redirect_to=/']) assert.ok(hit(evaluateServerSignals(facts({ path }), opts()), 'honeypot')?.hit, path);
    assert.equal(hit(evaluateServerSignals(facts({ path: '/blog/env-tips' }), opts()), 'honeypot')?.hit, false);
  });

  it('扫描器特征', () => {
    for (const [path, query] of [['/a/../../etc/passwd', ''], ['/search', 'q=1%27%20union%20select%20*%20from%20users'], ['/x', 'cmd=;cat%20/etc/passwd'], ['/page', 't=%3Cscript%3Ealert(1)'], ['/read', 'f=php://input/']]) {
      assert.ok(hit(evaluateServerSignals(facts({ path: path!, query: query! }), opts()), 'scanner')?.hit, `${path}?${query}`);
    }
    assert.equal(hit(evaluateServerSignals(facts({ path: '/search', query: 'q=select+shoes' }), opts()), 'scanner')?.hit, false, '普通的搜索词不该中');
  });

  it('程序库的 UA；冒充搜索引擎更可疑', () => {
    for (const ua of ['curl/8.5.0', 'python-requests/2.32.3', 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0', 'Go-http-client/2.0']) {
      assert.ok(hit(evaluateServerSignals(facts({ ua }), opts()), 'ua.tool')?.hit, ua);
    }
    assert.equal(hit(evaluateServerSignals(facts({ ua: '' }), opts()), 'ua.tool')?.detail, 'UA 是 empty-ua');
    const baidu = 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)';
    assert.equal(hit(evaluateServerSignals(facts({ ua: baidu }), opts()), 'ua.tool')?.hit, false, '搜索引擎蜘蛛不按程序库算');
    assert.ok(hit(evaluateServerSignals(facts({ ua: baidu }), opts()), 'ua.fake_searchbot')?.hit, '没做反向 DNS 验证，按冒充处理');
    assert.ok(hit(evaluateServerSignals(facts({ ua: baidu }), opts({ searchBotVerified: false })), 'ua.fake_searchbot')?.hit);
    assert.equal(hit(evaluateServerSignals(facts({ ua: baidu }), opts({ searchBotVerified: true })), 'ua.fake_searchbot')?.hit, false);
    assert.equal(hit(evaluateServerSignals(facts(), opts({ searchBotVerified: false })), 'ua.fake_searchbot')?.hit, false, '普通浏览器不受影响');
  });

  it('已知的程序 TLS 指纹', () => {
    for (const ja3 of DEFAULT_TOOL_JA3) assert.ok(hit(evaluateServerSignals(facts({ ja3 }), opts()), 'ja3.tool')?.hit, ja3);
    assert.equal(hit(evaluateServerSignals(facts({ ja3: 'deadbeef'.repeat(4) }), opts()), 'ja3.tool')?.hit, false);
    assert.equal(hit(evaluateServerSignals(facts({ ja3: null }), opts()), 'ja3.tool')?.hit, false);
  });

  it('声称是浏览器，但请求头不像浏览器', () => {
    assert.equal(hit(evaluateServerSignals(facts({ acceptLanguage: undefined }), opts()), 'headers.implausible')?.weight, 30);
    assert.equal(hit(evaluateServerSignals(facts({ accept: undefined }), opts()), 'headers.implausible')?.weight, 35);
    assert.equal(hit(evaluateServerSignals(facts({ secChUa: undefined }), opts()), 'headers.implausible')?.weight, 25);
    assert.equal(hit(evaluateServerSignals(facts({ secFetchMode: undefined }), opts()), 'headers.implausible')?.weight, 30, '桌面 Chromium 一定带 Sec-Fetch 头');
    assert.equal(hit(evaluateServerSignals(facts({ accept: undefined, acceptLanguage: undefined, secChUa: undefined, secFetchMode: undefined }), opts()), 'headers.implausible')?.weight, 35, '只按最重的一项计，不叠加');
    // 浏览器里的 fetch() 默认就是 Accept: */*，调接口时都这样，不能因此扣分。
    assert.equal(hit(evaluateServerSignals(facts({ accept: '*/*', secFetchMode: 'cors' }), opts()), 'headers.implausible')?.hit, false);
    // 手机浏览器、微信里不一定有 Client Hints，也不能因此扣分。
    assert.equal(hit(evaluateServerSignals(facts({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', secChUa: undefined }), opts()), 'headers.implausible')?.hit, false);
    assert.equal(hit(evaluateServerSignals(facts({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', secChUa: undefined, secFetchMode: undefined }), opts()), 'headers.implausible')?.hit, false);
    assert.equal(hit(evaluateServerSignals(facts({ ua: 'curl/8.5.0', accept: '*/*', acceptLanguage: undefined, secChUa: undefined, secFetchMode: undefined }), opts()), 'headers.implausible')?.hit, false, '已经按程序库计分，不重复扣');
    // 填了个 Chrome 的 UA、但其它头还是 HTTP 库默认样子的脚本。
    assert.equal(hit(evaluateServerSignals(facts({ accept: '*/*', acceptLanguage: undefined, secChUa: undefined, secFetchMode: undefined }), opts()), 'headers.implausible')?.weight, 30);
  });

  it('速率', () => {
    const limits = { perIpPerMinute: 120, perTokenPerMinute: 240 };
    assert.equal(evaluateServerSignals(facts(), opts({ rate: { ip: 10, prefix: 30, token: 20 }, limits })).some((s) => s.hit), false);
    const over = evaluateServerSignals(facts(), opts({ rate: { ip: 121, prefix: 601, token: 241 }, limits }));
    assert.deepEqual(over.filter((s) => s.hit).map((s) => s.key), ['rate.ip', 'rate.prefix', 'rate.token']);
    const noToken = evaluateServerSignals(facts(), opts({ rate: { ip: 10, prefix: 10, token: null }, limits }));
    assert.equal(hit(noToken, 'rate.token')?.hit, false);
    assert.equal(evaluateServerSignals(facts(), opts()).some((s) => s.key.startsWith('rate.')), true, '没传速率时这几项也在列表里，只是不命中');
  });
});

describe('客户端环境信号', () => {
  const desktopChrome: EnvReport = {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', platform: 'Win32', languages: ['zh-CN', 'zh', 'en'],
    plugins: 5, chrome: true, webdriver: false, cdp: false, screen: [1920, 1080], inner: [1903, 955], dpr: 1, touch: 0, webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    uaData: { platform: 'Windows', mobile: false }, worker: true, cookieEnabled: true,
  };
  const hits = (env: EnvReport | null, ua = desktopChrome.ua) => evaluateEnvSignals(env, ua).signals.filter((s) => s.hit).map((s) => s.key);
  const with_ = (over: Partial<EnvReport>): EnvReport => ({ ...desktopChrome, ...over });

  it('正常的桌面 Chrome、手机 Safari、安卓微信都不命中', () => {
    assert.deepEqual(hits(desktopChrome), []);
    const iphoneSafari: EnvReport = { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', platform: 'iPhone', languages: ['zh-CN'], plugins: 0, chrome: false, webdriver: false, cdp: false, screen: [390, 844], inner: [390, 664], dpr: 3, touch: 5, webglRenderer: 'Apple GPU', uaData: null, worker: true, cookieEnabled: true };
    assert.deepEqual(hits(iphoneSafari, iphoneSafari.ua), []);
    const wechat: EnvReport = { ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.50', platform: 'Linux armv8l', languages: ['zh-CN'], plugins: 0, chrome: false, webdriver: false, cdp: false, screen: [412, 915], inner: [412, 832], dpr: 2.6, touch: 5, webglRenderer: 'Adreno (TM) 740', uaData: { platform: 'Android', mobile: true }, worker: true, cookieEnabled: true };
    assert.deepEqual(hits(wechat, wechat.ua), []);
  });

  it('自动化工具的痕迹', () => {
    assert.deepEqual(hits(with_({ webdriver: true })), ['env.webdriver']);
    assert.deepEqual(hits(with_({ cdp: true })), ['env.cdp']);
    const headless = with_({ ua: 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0', platform: 'Linux x86_64', plugins: 0, languages: [], webglRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', chrome: true, uaData: { platform: 'Linux', mobile: false } });
    assert.deepEqual(hits(headless, headless.ua), ['env.headless_ua', 'env.software_webgl', 'env.no_plugins_no_languages', 'env.no_languages']);
    assert.deepEqual(hits(with_({ webglRenderer: 'llvmpipe (LLVM 15.0.7, 256 bits)' })), ['env.software_webgl']);
  });

  it('环境信息自相矛盾', () => {
    assert.deepEqual(hits(with_({ platform: 'Linux x86_64' })), ['env.platform_mismatch']);
    assert.deepEqual(hits(with_({ uaData: { platform: 'macOS', mobile: false } })), ['env.platform_mismatch']);
    assert.deepEqual(hits(with_({ chrome: false })), ['env.chrome_missing']);
    assert.deepEqual(hits(with_({ plugins: 0 })), [], '只是没有插件，桌面上不够可疑');
    assert.deepEqual(hits(with_({ screen: [0, 0] })), ['env.zero_screen']);
    assert.deepEqual(hits(with_({ dpr: 9 })), ['env.weird_dpr']);
    const android = with_({ ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', platform: 'Linux armv8l', plugins: 0, touch: 5, uaData: { platform: 'Android', mobile: true } });
    assert.deepEqual(hits(android, android.ua), []);
    assert.deepEqual(hits({ ...android, touch: 0 }, android.ua), ['env.mobile_without_touch']);
    assert.deepEqual(hits(desktopChrome, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'), ['env.ua_mismatch']);
  });

  it('没有收到环境信息时给一个中等权重的信号', () => {
    const r = evaluateEnvSignals(null, '');
    assert.equal(r.allMissing, true);
    assert.deepEqual(r.signals.filter((s) => s.hit).map((s) => s.key), ['env.missing']);
  });

  it('上报内容不合法时按缺省处理，不抛错', () => {
    const env = normalizeEnvReport({ ua: 1, screen: 'big', plugins: 'many', languages: 'zh', touch: -5 });
    assert.deepEqual(hits(env, ''), ['env.no_languages', 'env.zero_screen'], 'UA 是空的、窗口尺寸是 0，按缺省值照样能判出可疑');
    assert.equal(env.plugins, -1);
    assert.deepEqual(normalizeEnvReport(undefined).languages, []);
    const noop = normalizeEnvReport(null);
    const r = evaluateEnvSignals(noop, noop.ua);
    assert.deepEqual(r.signals.filter((s) => s.hit).map((s) => s.key), ['env.no_languages', 'env.zero_screen'], '缺省报告（空 UA、零尺寸窗口）判为可疑');
  });
});

describe('行为信号', () => {
  const b = (over: Partial<Parameters<typeof evaluateBehaviorSignals>[0] & object>) => ({ mouse: 40, key: 2, touch: 0, scroll: 1, durationMs: 1200, visible: true, regular: false, ...over });
  const hits = (behavior: Parameters<typeof evaluateBehaviorSignals>[0], opts: { touchDevice: boolean; interactive: boolean }) => evaluateBehaviorSignals(behavior, opts).filter((s) => s.hit).map((s) => s.key);

  it('桌面设备上验证期间完全没有操作', () => {
    assert.deepEqual(hits(b({ mouse: 0, key: 0, scroll: 0 }), { touchDevice: false, interactive: false }), ['behavior.none']);
    assert.deepEqual(hits(b({ mouse: 0, key: 0, scroll: 0 }), { touchDevice: true, interactive: false }), [], '触屏设备上没有鼠标是正常的');
    assert.deepEqual(hits(b({ mouse: 0, key: 0, scroll: 0, visible: false }), { touchDevice: false, interactive: false }), [], '后台标签页不算');
    assert.deepEqual(hits(b({ mouse: 0, key: 0, scroll: 0 }), { touchDevice: false, interactive: true }), ['behavior.none'], '交互题里也记录，但权重是 0');
    assert.equal(evaluateBehaviorSignals(b({ mouse: 0, key: 0, scroll: 0 }), { touchDevice: false, interactive: true }).find((s) => s.key === 'behavior.none')?.weight, 0);
  });

  it('合成的事件', () => {
    assert.deepEqual(hits(b({ regular: true }), { touchDevice: false, interactive: false }), ['behavior.synthetic']);
    assert.deepEqual(hits(null, { touchDevice: false, interactive: false }), ['behavior.missing']);
  });
});

describe('滑块轨迹', () => {
  const linear: [number, number, number][] = Array.from({ length: 25 }, (_, i) => [i * 16, Math.round(i * 6.2), 0]);
  const human: [number, number, number][] = [];
  {
    const xs = [0, 1, 3, 7, 13, 22, 34, 49, 67, 88, 112, 138, 160, 152, 149, 151, 150];
    const ts = [0, 18, 41, 59, 86, 104, 131, 160, 188, 214, 246, 273, 301, 335, 371, 420, 486];
    const ys = [0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 6, 6, 6, 6, 6];
    for (let i = 0; i < xs.length; i += 1) human.push([ts[i]!, xs[i]!, ys[i]!]);
  }

  it('真人样的轨迹通过：变速、回拉、纵向抖动、间隔不均', () => {
    const r = analyzeSliderTrail(human, { touch: false, moved: 150 });
    assert.equal(r.human, true, r.reasons.join('；'));
    assert.equal(r.samples, human.length);
  });

  it('匀速直线不通过，并说明原因', () => {
    const r = analyzeSliderTrail(linear, { touch: false, moved: 148 });
    assert.equal(r.human, false);
    assert.ok(r.reasons.some((x) => x.includes('均匀')), r.reasons.join('；'));
    assert.ok(r.reasons.some((x) => x.includes('抖动')), r.reasons.join('；'));
  });

  it('点太少、太快、太慢、几乎没动', () => {
    assert.ok(analyzeSliderTrail(human.slice(0, 4), { touch: false, moved: 10 }).reasons.includes('轨迹点太少'));
    const fast: [number, number, number][] = human.map(([t, x, y]) => [Math.round(t / 10), x, y]);
    assert.ok(analyzeSliderTrail(fast, { touch: false, moved: 150 }).reasons.some((x) => x.includes('太快')));
    const slow: [number, number, number][] = human.map(([t, x, y]) => [t * 100, x, y]);
    assert.ok(analyzeSliderTrail(slow, { touch: false, moved: 150 }).reasons.some((x) => x.includes('太慢')));
    assert.ok(analyzeSliderTrail(human, { touch: false, moved: 1 }).reasons.includes('几乎没有移动'));
  });

  it('触屏设备不查纵向抖动', () => {
    const flat = human.map(([t, x]) => [t, x, 0] as [number, number, number]);
    assert.equal(analyzeSliderTrail(flat, { touch: true, moved: 150 }).human, true);
    assert.equal(analyzeSliderTrail(flat, { touch: false, moved: 150 }).human, false);
  });
});

describe('点字点击轨迹', () => {
  // ---------- 合成轨迹 ----------
  // 题面 320×200 上三个字框的中心，两两至少隔 65 像素（字框 54 像素、留两成空隙时中心的最小距离）。
  type Pt = { x: number; y: number };
  interface Trace {
    clicks: ClickSample[];
    trail: TrailPoint[];
    readyAt: number;
  }
  const oneDecimal = (v: number): number => Math.round(v * 10) / 10;
  const inside = (p: Pt): boolean => p.x >= 0 && p.y >= 0 && p.x <= 320 && p.y <= 200;

  /** 可重复的随机数。合成轨迹要可复现：出了问题能重跑同一批。 */
  const seeded = (seed: number): (() => number) => {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  const targets = (rand: () => number): Pt[] => {
    const out: Pt[] = [];
    while (out.length < 3) {
      const p = { x: 20 + rand() * 280, y: 20 + rand() * 160 };
      if (out.every((q) => Math.hypot(q.x - p.x, q.y - p.y) >= 65)) out.push(p);
    }
    return out;
  };

  interface MoveSpec {
    /** 这一段移动持续多久。 */
    duration: number;
    /** 先快后慢的程度：位置 = 进度 ^(1/exponent)。1 是匀速。 */
    exponent: number;
    /** 横向抖动的幅度（像素）。 */
    jitter: number;
    /** 路线弯多少：中点偏出连线多少像素（有正有负）。 */
    bow: number;
    /** 随机噪声的幅度。 */
    noise: number;
    /** 路上停一下的概率。 */
    hesitate: number;
  }

  /** 一次移动的采样。和客户端一样：每 16 毫秒左右一个，偶尔隔 32 毫秒，坐标留一位小数。 */
  const move = (from: Pt, to: Pt, t0: number, spec: MoveSpec, rand: () => number): TrailPoint[] => {
    const out: TrailPoint[] = [];
    const steps = Math.max(1, Math.round(spec.duration / 16.5));
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const phase = rand() * Math.PI * 2;
    const freq = 0.7 + rand() * 1.3;
    const phase2 = rand() * Math.PI * 2;
    const freq2 = 3 + rand() * 4;
    const pauseAt = rand() < spec.hesitate ? 0.3 + rand() * 0.4 : -1;
    const pauseMs = 100 + rand() * 150;
    let t = t0;
    let last: Pt = from;
    for (let i = 1; i <= steps; i += 1) {
      const s = i / steps;
      const e = s ** (1 / spec.exponent);
      // 抖动是两个频率的正弦叠加（慢的摆动加快的颤动）加噪声，都作用在前进方向的垂直方向上。
      const off = spec.bow * 4 * s * (1 - s) + spec.jitter * (Math.sin(2 * Math.PI * freq * s + phase) + 0.35 * Math.sin(2 * Math.PI * freq2 * s + phase2)) + (rand() - 0.5) * 2 * spec.noise;
      const p: Pt = { x: from.x + dx * e + nx * off, y: from.y + dy * e + ny * off };
      t += 16 + (rand() < 0.06 ? 16 : 0) + rand();
      out.push([Math.round(t), oneDecimal(p.x), oneDecimal(p.y)]);
      if (pauseAt > 0 && s >= pauseAt && s - 1 / steps < pauseAt) {
        t += pauseMs;
        out.push([Math.round(t), oneDecimal(last.x), oneDecimal(last.y)]);
      }
      last = p;
    }
    return out;
  };

  /** 机械的匀速：沿一条弧线按弧长等分取点，每一步的长度完全一样。弧线留在题面里（指针出了题面客户端就记不到采样）。 */
  const uniformCurve = (from: Pt, to: Pt, t0: number, rand: () => number): TrailPoint[] => {
    const ctrl: Pt = { x: Math.min(305, Math.max(15, (from.x + to.x) / 2 + (rand() * 2 - 1) * 60)), y: Math.min(185, Math.max(15, (from.y + to.y) / 2 + (rand() * 2 - 1) * 60)) };
    const at = (s: number): Pt => ({ x: (1 - s) ** 2 * from.x + 2 * (1 - s) * s * ctrl.x + s * s * to.x, y: (1 - s) ** 2 * from.y + 2 * (1 - s) * s * ctrl.y + s * s * to.y });
    // 先把弧线密采样一遍，记下每个点到起点的弧长，再按弧长等分取点。
    const dense: Pt[] = [];
    const cum: number[] = [0];
    for (let i = 0; i <= 400; i += 1) {
      const p = at(i / 400);
      if (i > 0) cum.push(cum[i - 1]! + Math.hypot(p.x - dense[i - 1]!.x, p.y - dense[i - 1]!.y));
      dense.push(p);
    }
    const total = cum[cum.length - 1]!;
    const steps = 9 + Math.floor(rand() * 15);
    const out: TrailPoint[] = [];
    let t = t0;
    let k = 0;
    for (let i = 1; i <= steps; i += 1) {
      const want = (total * i) / steps;
      while (k < 400 && cum[k + 1]! < want) k += 1;
      // 落在两个密采样点之间：按弧长线性插值，每一步的长度才是严格相等的。
      const f = (want - cum[k]!) / Math.max(1e-9, cum[k + 1]! - cum[k]!);
      const a = dense[k]!;
      const b = dense[Math.min(400, k + 1)]!;
      t += 16 + rand();
      out.push([Math.round(t), oneDecimal(a.x + (b.x - a.x) * f), oneDecimal(a.y + (b.y - a.y) * f)]);
    }
    return out;
  };

  /** 交卷时的样子：点击自己也在轨迹里留一个采样（时刻和点击记录相同）。 */
  const finish = (trail: TrailPoint[], clicks: ClickSample[], readyAt: number): Trace => {
    for (const c of clicks) trail.push([c.t, c.x, c.y]);
    return { clicks, trail: trail.sort((a, b) => a[0] - b[0]), readyAt };
  };

  interface HumanOpts {
    /** 题目画好到第一次点击：反应时间。 */
    reaction: [number, number];
    /** 每段移动持续多久。 */
    move: [number, number];
    /** 两次点击之间，移动和停留之外的时间：看提示、找下一个字。 */
    idle: [number, number];
    /** 到了字上停多久再按。 */
    dwell: [number, number];
    /** 抖动的幅度。 */
    jitter: [number, number];
    bow: number;
    /** 一开始指针在画布外面的概率（在外面时客户端记不到采样）。 */
    outside: number;
    /** 两次点击之间的间隔固定为这么多毫秒；null 表示按 move、idle、dwell 随机。 */
    fixedGap: number | null;
    /** 每段移动在半路停一下的概率。 */
    hesitate: number;
  }

  /**
   * 像人的一组：反应时间 600–2000 毫秒；每段移动 150–450 毫秒、先快后慢、带 ±1–4 像素的抖动和一点弧度、偶尔在半路停一下；
   * 到了字上随机停 150–600 毫秒再按，两次点击之间另有 50–250 毫秒看提示、找字；落点有 ±2 像素的误差。参数都在范围内随机取。
   */
  const humanTrace = (rand: () => number, over: Partial<HumanOpts> = {}): Trace => {
    const o: HumanOpts = { reaction: [600, 2000], move: [150, 450], idle: [50, 250], dwell: [150, 600], jitter: [1, 4], bow: 14, outside: 0.5, fixedGap: null, hesitate: 0.25, ...over };
    const pick = (range: [number, number]): number => range[0] + rand() * (range[1] - range[0]);
    const readyAt = 200 + rand() * 600;
    const pts = targets(rand);
    const trail: TrailPoint[] = [];
    const clicks: ClickSample[] = [];
    let at: Pt = rand() < o.outside ? { x: -150 + rand() * 620, y: -120 + rand() * 440 } : { x: rand() * 320, y: rand() * 200 };
    /**
     * 从 from 移到 to，在 clickAt 按下去。移动在 clickAt 之前 duration + dwell 毫秒开始。
     * 半路真的停了的话移动会更长，按下去的时刻顺延到移动结束后至少 40 毫秒。
     */
    const leg = (from: Pt, to: Pt, plannedClick: number, duration: number, dwell: number): number => {
      const spec: MoveSpec = { duration, exponent: 1.6 + rand() * 1.4, jitter: pick(o.jitter), bow: (rand() * 2 - 1) * o.bow, noise: 0.5, hesitate: o.hesitate };
      let last = plannedClick - dwell;
      for (const s of move(from, to, plannedClick - dwell - duration, spec, rand)) {
        if (inside({ x: s[1], y: s[2] })) trail.push(s);
        last = s[0];
      }
      const clickAt = Math.max(plannedClick, last + 40);
      const c = { t: Math.round(clickAt), x: oneDecimal(to.x + (rand() - 0.5) * 4), y: oneDecimal(to.y + (rand() - 0.5) * 4) };
      clicks.push(c);
      at = { x: c.x, y: c.y };
      return clickAt;
    };
    // 第一次点击：题目画好之后 reaction 毫秒。这段时间里找字、移过去、停一下再按，所以移动和停留合起来不能超过它。
    const budget = pick(o.reaction);
    const firstDuration = o.move[0] + rand() * Math.max(0, Math.min(o.move[1], budget - 250) - o.move[0]);
    const firstDwell = Math.max(100, (budget - firstDuration) * (0.6 + rand() * 0.4));
    let clickAt = leg(at, pts[0]!, readyAt + budget, firstDuration, firstDwell);
    for (let i = 1; i < pts.length; i += 1) {
      let duration = pick(o.move);
      let dwell = pick(o.dwell);
      let idle = pick(o.idle);
      if (o.fixedGap !== null) {
        // 间隔固定：上一次点击到这一次点击正好 fixedGap 毫秒。
        idle = 50 + rand() * 100;
        duration = o.move[0] + rand() * Math.max(0, Math.min(o.move[1], o.fixedGap - idle - 300) - o.move[0]);
        dwell = o.fixedGap - idle - duration;
      }
      clickAt = leg(at, pts[i]!, clickAt + idle + duration + dwell, duration, dwell);
    }
    return finish(trail, clicks, readyAt);
  };

  type RobotKind = 'teleport' | 'linear' | 'straight' | 'uniform';
  interface RobotOpts {
    /** 题目画好到第一次点击的毫秒数。 */
    reaction: number;
    /** 两次点击之间固定隔多久；null 表示每次点击之后随机再等 150–600 毫秒才开始挪。 */
    fixedGap: number | null;
  }

  /**
   * 机械的几组：
   *   teleport  指针瞬移到字框正中就点（轨迹里每个字只有一个采样）；
   *   linear    沿直线匀速挪过去（约 20 步）；
   *   straight  沿直线挪过去，但先快后慢；
   *   uniform   沿弧线匀速挪过去。
   */
  const robotTrace = (rand: () => number, kind: RobotKind, o: RobotOpts): Trace => {
    const readyAt = 300;
    const pts = targets(rand);
    const trail: TrailPoint[] = [];
    const clicks: ClickSample[] = [];
    let at: Pt = { x: 160, y: 100 };
    let prevClick: number | null = null;
    for (const p of pts) {
      // 先按从 0 开始生成移动，再整体平移到点击之前：最后一个采样在点击前 10 毫秒。
      const spec: MoveSpec | null =
        kind === 'linear' ? { duration: 320, exponent: 1, jitter: 0, bow: 0, noise: 0, hesitate: 0 } : kind === 'straight' ? { duration: 150 + rand() * 300, exponent: 1.6 + rand() * 1.4, jitter: 0, bow: 0, noise: 0, hesitate: 0 } : null;
      const raw = kind === 'teleport' ? [] : kind === 'uniform' ? uniformCurve(at, p, 0, rand) : move(at, p, 0, spec!, rand);
      const span = raw.length > 0 ? raw[raw.length - 1]![0] : 0;
      // 点击的时刻：题目画好之后至少要把移动走完；和上一次点击之间隔 gap（移动更长的话就等移动走完）。
      const gap = o.fixedGap ?? 150 + rand() * 450;
      const clickAt = Math.max(readyAt + o.reaction, readyAt + span + 20, prevClick === null ? 0 : prevClick + Math.max(gap, span + 20));
      if (kind === 'teleport') trail.push([clickAt - 1, oneDecimal(p.x), oneDecimal(p.y)]);
      else {
        const shift = clickAt - 10 - span;
        for (const s of raw) if (inside({ x: s[1], y: s[2] })) trail.push([s[0] + shift, s[1], s[2]]);
      }
      clicks.push({ t: clickAt, x: oneDecimal(p.x), y: oneDecimal(p.y) });
      at = { x: p.x, y: p.y };
      prevClick = clickAt;
    }
    return finish(trail, clicks, readyAt);
  };

  const analyze = (trace: ClickTrailInput | null, opts: { touch?: boolean; expected?: number } = {}) => analyzeClickTrail(trace, { touch: false, expected: 3, ...opts });
  /** 把 reasons 归到各项的编号上，方便统计是哪一项拦下的。 */
  const tags = (r: { reasons: string[] }): string[] => r.reasons.map((x) => (/就点了/.test(x) ? 'a' : /几乎没有移动|瞬移/.test(x) ? 'b' : /笔直/.test(x) ? 'd' : /匀速/.test(x) ? 'e' : x));

  it('像人的一组（1000 组，参数随机取）全部通过', () => {
    const rand = seeded(20261222);
    const total = 1000;
    let human = 0;
    let rhythm = 0;
    const hits: Record<string, number> = {};
    for (let i = 0; i < total; i += 1) {
      const r = analyze(humanTrace(rand));
      if (r.human) human += 1;
      for (const tag of tags(r)) hits[tag] = (hits[tag] ?? 0) + 1;
      if (r.notes.length > 0) rhythm += 1;
    }
    console.log(`      像人的一组：${total} 组，判为像人 ${human}/${total}（${((human / total) * 100).toFixed(1)}%）；各项命中 ${JSON.stringify(hits)}；另外「点击间隔几乎一样」这个观察出现了 ${rhythm} 组（${((rhythm / total) * 100).toFixed(1)}%），所以它不单独定罪`);
    assert.deepEqual(hits, {});
    assert.equal(human, total);
  });

  it('机械的四组（各 1000 组）全部拦下', () => {
    const groups: Array<[string, RobotKind, RobotOpts]> = [
      ['瞬移点击、间隔固定 800 毫秒、反应 300 毫秒', 'teleport', { reaction: 300, fixedGap: 800 }],
      ['瞬移点击、间隔随机、反应 700 毫秒', 'teleport', { reaction: 700, fixedGap: null }],
      ['匀速直线 + 固定间隔 700 毫秒、反应 700 毫秒', 'linear', { reaction: 700, fixedGap: 700 }],
      ['完全笔直（先快后慢）、间隔随机', 'straight', { reaction: 700, fixedGap: null }],
      ['匀速（走弧线）、间隔随机', 'uniform', { reaction: 700, fixedGap: null }],
    ];
    for (const [label, kind, opts] of groups) {
      const rand = seeded(777);
      const total = 1000;
      let blocked = 0;
      let rhythm = 0;
      const hits: Record<string, number> = {};
      for (let i = 0; i < total; i += 1) {
        const r = analyze(robotTrace(rand, kind, opts));
        if (!r.human) blocked += 1;
        for (const tag of tags(r)) hits[tag] = (hits[tag] ?? 0) + 1;
        if (r.notes.length > 0) rhythm += 1;
      }
      console.log(`      机械：${label}：${total} 组，拦下 ${blocked}/${total}（${((blocked / total) * 100).toFixed(1)}%）；各项命中 ${JSON.stringify(hits)}${rhythm > 0 ? `；节奏固定 ${rhythm} 组` : ''}`);
      assert.equal(blocked, total, label);
    }
  });

  it('a 反应时间：题目画好不到 450 毫秒就点的不像人；600 毫秒以上没事；没报 readyAt 时不查', () => {
    const rand = seeded(1);
    const quick = analyze(humanTrace(rand, { reaction: [200, 440], hesitate: 0 }));
    assert.equal(quick.human, false);
    assert.ok(quick.reasons.some((x) => /毫秒就点了第一次/.test(x)), quick.reasons.join('；'));
    const slow = analyze(humanTrace(rand, { reaction: [600, 2000] }));
    assert.equal(slow.human, true, slow.reasons.join('；'));
    // 题目画好的时刻没上报：按不查反应时间处理（比如第三方自己实现的上报，只带了点击记录）。
    assert.equal(analyze({ ...humanTrace(seeded(2), { reaction: [100, 200], hesitate: 0 }), readyAt: null }).human, true);
  });

  it('b 轨迹太稀：两次点击之间没有移动采样、或者移动不到 80 毫秒的不像人；像人的移动没事', () => {
    const rand = seeded(3);
    const teleported = analyze(robotTrace(rand, 'teleport', { reaction: 700, fixedGap: null }));
    assert.equal(teleported.human, false);
    assert.ok(teleported.reasons.length >= 2 && teleported.reasons.every((x) => /几乎没有移动/.test(x)), teleported.reasons.join('；'));
    // 有 4 个采样，但从头到尾只用了 50 毫秒左右：照样是瞬移。
    const fast = humanTrace(rand, { reaction: [600, 2000], move: [70, 70], outside: 0, hesitate: 0 });
    const fastR = analyze(fast);
    assert.equal(fastR.human, false);
    assert.ok(fastR.reasons.some((x) => /瞬移过去/.test(x)), fastR.reasons.join('；'));
    assert.equal(analyze(humanTrace(rand, { reaction: [600, 2000], outside: 0 })).human, true);
  });

  it('d 完全笔直：沿直线挪过去的（哪怕先快后慢）不像人；带抖动的没事', () => {
    const rand = seeded(4);
    const straight = analyze(robotTrace(rand, 'straight', { reaction: 700, fixedGap: null }));
    assert.equal(straight.human, false);
    assert.ok(straight.reasons.length >= 1 && straight.reasons.every((x) => /笔直的线/.test(x)), straight.reasons.join('；'));
    // 抖动只有 1 像素（范围的下限）也不能算笔直。
    assert.equal(analyze(humanTrace(rand, { jitter: [1, 1], bow: 0 })).human, true);
  });

  it('e 匀速：沿弧线匀速走的（路线不直、间隔随机）不像人；先快后慢的没事', () => {
    const rand = seeded(5);
    const uniform = analyze(robotTrace(rand, 'uniform', { reaction: 700, fixedGap: null }));
    assert.equal(uniform.human, false);
    assert.ok(uniform.reasons.some((x) => /匀速挪过去/.test(x)), uniform.reasons.join('；'));
    assert.equal(analyze(humanTrace(rand)).human, true);
  });

  it('c 固定节奏：间隔几乎相等的认得出来；但三个字只能比一对间隔，真人也常碰巧相差不大，所以只记下来、不单独定罪', () => {
    assert.equal(fixedRhythm([{ t: 0, x: 0, y: 0 }, { t: 803, x: 1, y: 1 }, { t: 1601, x: 2, y: 2 }]), true);
    assert.equal(fixedRhythm([{ t: 0, x: 0, y: 0 }, { t: 300, x: 1, y: 1 }, { t: 1500, x: 2, y: 2 }]), false, '差太多');
    assert.equal(fixedRhythm([{ t: 0, x: 0, y: 0 }, { t: 200, x: 1, y: 1 }, { t: 400, x: 2, y: 2 }]), false, '点得很快的不算');
    assert.equal(fixedRhythm([{ t: 0, x: 0, y: 0 }, { t: 800, x: 1, y: 1 }, { t: 1600, x: 2, y: 2 }, { t: 2400, x: 3, y: 3 }, { t: 3550, x: 4, y: 4 }]), false, '四次点击里有一对差得多');
    assert.equal(fixedRhythm([{ t: 0, x: 0, y: 0 }, { t: 800, x: 1, y: 1 }]), false, '只点两次无从比较');
    // 移动像人、但每次点击之间的间隔一模一样：记下这个观察，判定仍然通过。
    const steady = analyze(humanTrace(seeded(6), { fixedGap: 700, hesitate: 0 }));
    assert.equal(steady.human, true, steady.reasons.join('；'));
    assert.equal(steady.notes.length, 1, steady.notes.join('；'));
    assert.match(steady.notes[0]!, /点击间隔几乎一样（700、700 毫秒）/);
    // 和别的项一起出现时也照记，事件里能看到「连节奏都是定死的」。
    const linear = analyze(robotTrace(seeded(7), 'linear', { reaction: 700, fixedGap: 700 }));
    assert.equal(linear.human, false);
    assert.equal(linear.notes.length, 1);
  });

  it('触屏：不查移动，反应时间照样查', () => {
    const rand = seeded(8);
    const taps = robotTrace(rand, 'teleport', { reaction: 300, fixedGap: null });
    const touch = analyze(taps, { touch: true });
    assert.equal(touch.human, false);
    assert.deepEqual(touch.reasons, ['题目出来 300 毫秒就点了第一次']);
    assert.equal(analyze(robotTrace(rand, 'teleport', { reaction: 700, fixedGap: null }), { touch: true }).human, true, '手指点按之间没有移动采样是正常的');
    assert.equal(analyze(robotTrace(rand, 'linear', { reaction: 700, fixedGap: null }), { touch: true }).human, true, '说自己是触屏就不看指针怎么动的');
  });

  it('没有点击记录、记录和答案对不上、内容不合法', () => {
    assert.deepEqual(analyze(null), { human: false, reasons: [NO_CLICK_RECORD], notes: [], samples: 0 });
    assert.equal(normalizeClickTrail(undefined), null);
    assert.equal(normalizeClickTrail({}), null);
    assert.equal(normalizeClickTrail({ clicks: [], trail: [[0, 1, 2]] }), null, '一条有效的点击都没有');
    assert.equal(normalizeClickTrail({ clicks: [{ t: 'a', x: 1, y: 1 }], readyAt: 1 }), null);
    assert.deepEqual(analyzeClickTrail(null, { touch: true }), { human: false, reasons: [NO_CLICK_RECORD], notes: [], samples: 0 }, '触屏也要有点击记录');
    // 非法的条目丢掉，其余的照用；时刻不是非负有限数的 readyAt 当没报。
    const kept = normalizeClickTrail({ clicks: [{ t: 900, x: 5, y: 6 }, { t: 1, x: 'no', y: 2 }, 'x', { t: 300, x: 1, y: 2 }], trail: [[1, 1, 1], [1, 2], 'x', [2, 2, 2]], readyAt: -5 });
    assert.deepEqual(kept, { clicks: [{ t: 300, x: 1, y: 2 }, { t: 900, x: 5, y: 6 }], trail: [[1, 1, 1], [2, 2, 2]], readyAt: null });
    assert.equal(normalizeClicks([{ t: 1, x: 1, y: 1 }])?.length, 1);
    // 答案里有 3 个点，点击记录只有 2 条：等于有一次点击没有轨迹可查。
    const rand = seeded(9);
    const trace = humanTrace(rand, { reaction: [600, 2000] });
    const short = analyze({ ...trace, clicks: trace.clicks.slice(0, 2) });
    assert.equal(short.human, false);
    assert.ok(short.reasons.includes('点击记录有 2 条，答案里有 3 个点'), short.reasons.join('；'));
    // 轨迹里一条都没有：两次点击之间都没有移动采样。
    const noTrail = analyze({ ...trace, trail: [] });
    assert.equal(noTrail.human, false);
    assert.ok(noTrail.reasons.every((x) => /几乎没有移动（0 个采样）/.test(x)), noTrail.reasons.join('；'));
  });
});

describe('交互题目判分', () => {
  it('滑块容差', () => {
    assert.equal(sliderTolerance(300), 8);
    assert.equal(sliderTolerance(40), 6);
    assert.equal(checkSlider(151, 150, 520), true);
    assert.equal(checkSlider(163, 150, 520), true, '刚好在容差边上');
    assert.equal(checkSlider(164, 150, 520), false);
    assert.equal(checkSlider(NaN, 150, 520), false);
  });

  it('点字顺序必须完全一致', () => {
    assert.equal(checkClickOrder(['a', 'b', 'c'], ['a', 'b', 'c']), true);
    assert.equal(checkClickOrder(['b', 'a', 'c'], ['a', 'b', 'c']), false);
    assert.equal(checkClickOrder(['a', 'b'], ['a', 'b', 'c']), false);
  });

  /** 两个方框在两条轴上各自的边缘间距。两条都小于 0 就是重叠。 */
  const edgeGaps = (a: ClickGlyphBox, b: ClickGlyphBox): { x: number; y: number } => ({
    x: Math.abs(a.x + a.w / 2 - (b.x + b.w / 2)) - (a.w + b.w) / 2,
    y: Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) - (a.h + b.h) / 2,
  });
  /** 字迹占方框的八成；旋转之后外接框变大，伸到方框外面的量。 */
  const inkReach = (g: ClickGlyphBox): number => {
    const a = (g.r * Math.PI) / 180;
    return Math.max(0, (0.4 * (Math.abs(Math.cos(a)) + Math.abs(Math.sin(a))) - 0.5) * g.w);
  };
  /** 一道题里任意两个字：方框之间留有空隙，旋转后的字迹也不会贴在一起。 */
  const assertSpaced = (boxes: ClickGlyphBox[], label: string): void => {
    for (let i = 0; i < boxes.length; i += 1)
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const g = edgeGaps(a, b);
        assert.ok(g.x >= 9 || g.y >= 9, `${label} 方框之间的空隙不够：${JSON.stringify([a, b, g])}`);
        assert.ok(Math.max(g.x, g.y) - inkReach(a) - inkReach(b) >= 6, `${label} 字迹太近：${JSON.stringify([a, b, g])}`);
      }
  };

  it('点字摆法：都在题面内、互不重叠、字迹之间留有空隙、带一点旋转', () => {
    // 用很多个种子跑，保证不管随机数怎么来都不会重叠或出界。
    let fellBack = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      let s = seed;
      const random = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
      const boxes = layoutClickGlyphs(6, { width: 320, height: 200, size: 54, random });
      assert.equal(boxes.length, 6);
      for (const b of boxes) {
        assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 320 && b.y + b.h <= 200, `出界：${JSON.stringify(b)}`);
        assert.ok(b.w >= 48 && b.w <= 64, `大小：${JSON.stringify(b)}`);
        assert.ok(Math.abs(b.r) <= 25, `旋转：${JSON.stringify(b)}`);
      }
      assertSpaced(boxes, `种子 ${seed}`);
      // 大小都一样、排得整齐，说明退回了网格摆法。偶尔退回没关系，但不能经常。
      if (new Set(boxes.map((b) => b.w)).size === 1) fellBack += 1;
    }
    assert.ok(fellBack <= 60, `退回网格摆法的次数过多：${fellBack}/300`);
  });

  it('点字摆法：题面很挤时也能放下，照样不重叠、不出界', () => {
    let seed = 3;
    const random = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    for (let n = 7; n <= 12; n += 1) {
      const boxes = layoutClickGlyphs(n, { width: 320, height: 200, size: 54, random });
      assert.equal(boxes.length, n);
      for (const b of boxes) assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 320 && b.y + b.h <= 200, `n=${n} 出界：${JSON.stringify(b)}`);
      for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
        const g = edgeGaps(boxes[i]!, boxes[j]!);
        assert.ok(g.x >= 0 || g.y >= 0, `n=${n} 重叠：${JSON.stringify(g)}`);
      }
    }
  });

  it('点字判分：第 i 次点击要落在第 i 个字的范围里', () => {
    const targets: ClickGlyphBox[] = [
      { x: 20, y: 20, w: 50, h: 50, r: 0 },
      { x: 150, y: 100, w: 50, h: 50, r: 0 },
    ];
    assert.equal(checkClickPoints([[45, 45], [175, 125]], targets), true, '点在字的正中');
    assert.equal(checkClickPoints([[22, 22], [178, 128]], targets), true, '点在字的边缘，有容差');
    assert.equal(checkClickPoints([[175, 125], [45, 45]], targets), false, '顺序反了');
    assert.equal(checkClickPoints([[45, 45], [45, 45]], targets), false, '第二个点到了第一个字上');
    assert.equal(checkClickPoints([[45, 45]], targets), false, '少点了一次');
    assert.equal(checkClickPoints([[45, 45], [175, 125], [10, 10]], targets), false, '多点了一次');
    assert.equal(checkClickPoints([[NaN, 45], [175, 125]], targets), false, '坐标不是数');
    assert.equal(checkClickPoints([], []), false, '没有目标字不算通过');
    assert.deepEqual(firstClickMiss([[45, 45], [10, 180]], targets), { index: 1, why: 'outside' }, '记下是第几个点错了');
    assert.deepEqual(firstClickMiss([[45, 45]], targets), { index: -1, why: 'count' });
    assert.equal(firstClickMiss([[45, 45], [175, 125]], targets), null);
  });

  it('点字判分：字旋转过时，按字自己的坐标来比', () => {
    const rotated: ClickGlyphBox = { x: 100, y: 50, w: 60, h: 60, r: 90 };
    // 旋转 90 度的正方形，中心和四条边都不变：四个角上的点仍然落在范围里（容差之外）。
    assert.equal(pointInGlyph(130, 80, rotated), true);
    assert.equal(pointInGlyph(102, 52, rotated), true, '左上角附近');
    assert.equal(pointInGlyph(160, 110, rotated), true, '右下角附近');
    // 细长的字转了 90 度：横着的范围变成了竖着的。
    const bar: ClickGlyphBox = { x: 100, y: 60, w: 120, h: 30, r: 90 };
    assert.equal(pointInGlyph(160, 120, bar), true, '转了之后上下方向更长');
    assert.equal(pointInGlyph(215, 75, bar), false, '转了之后左右方向变短了');
  });
});

describe('蓄力题（S3）', () => {
  const T0 = 1_800_000_000_000;
  /** 固定的随机序列，保证每次跑出来的分布一样。 */
  const seeded = (seed: number): (() => number) => {
    let s = seed;
    return () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  };

  it('指针一直在轨道上，速度始终在 120–220 像素/秒之间（不含折返那一步）', () => {
    let minSpeed = Infinity;
    let maxSpeed = -Infinity;
    let turns = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const track = newHoldTrack(T0, seeded(seed));
      assert.ok(track.zoneFrom >= 0 && track.zoneFrom + track.zoneWidth <= track.track, `高亮区要在轨道里：${JSON.stringify(track)}`);
      assert.ok(track.speed.base - track.speed.amp >= 119 && track.speed.base + track.speed.amp <= 221);
      let back = holdPointerAt(track, T0);
      let prev = holdPointerAt(track, T0 + 2);
      for (let t = T0 + 4; t < T0 + 20_000; t += 2) {
        const pos = holdPointerAt(track, t);
        assert.ok(pos >= -1e-6 && pos <= track.track + 1e-6, `指针跑出轨道：${pos}`);
        // 折返的那一步方向会翻过来，量出来的不是真实速度，跳过。贴着两端的几步也一样：
        // 掉头那一刻正好落在两步之间时，|位移| 会小于 速度×时间，量出来的值偏小，那不是速度真的降了。
        const nearEnd = pos < 5 || pos > track.track - 5;
        if (nearEnd || Math.sign(pos - prev) !== Math.sign(prev - back)) turns += 1;
        else {
          const speed = Math.abs(pos - prev) / 0.002;
          minSpeed = Math.min(minSpeed, speed);
          maxSpeed = Math.max(maxSpeed, speed);
        }
        back = prev;
        prev = pos;
      }
    }
    console.log(`      量到的速度范围 ${minSpeed.toFixed(1)}–${maxSpeed.toFixed(1)} 像素/秒（60 条轨道各 20 秒，跳过了 ${turns} 次折返）`);
    assert.ok(minSpeed >= 118, `最慢 ${minSpeed.toFixed(1)} 像素/秒，低于设计下限 120`);
    assert.ok(maxSpeed <= 222, `最快 ${maxSpeed.toFixed(1)} 像素/秒，高于设计上限 220`);
  });

  it('窗口内的松手算过；太早（还没进区）、太晚（出区太久）、按得太短都不算', () => {
    // 找一条轨道、算出指针第一次进高亮区的时刻，围绕它造几种松手时刻。
    const track = newHoldTrack(T0, seeded(7));
    const entry = holdNextEntry(track, T0 + 500);
    assert.ok(entry, '12 秒内总该进一次高亮区');
    const down = entry!.enter - 600;
    const judge = (upAt: number, windowMs = 600) => judgeHold({ track, downAt: down, upAt, windowMs });
    assert.equal(judge(entry!.enter + 40).ok, true, '刚进区就松手');
    assert.equal(judge(entry!.enter + 400).ok, true, '进区 400 毫秒后松手，还在 600 毫秒窗口里');
    // 穿过高亮区要 218–400 毫秒（48 像素 ÷ 120–220 像素/秒），所以真正能过的松手时刻是
    // 「进区之后 600 + 穿越时间」以内；再往后就不会被判过了。
    assert.equal(judge(entry!.enter + 1100).why, 'missed', '进区 1.1 秒后才松手：窗口里已经没有指针在区里的时刻');
    assert.equal(judge(entry!.enter - 250).why, 'missed', '指针还没进区就松手，窗口里更早的时刻也不在区里');
    // 靠窗口放宽的那一类松手要求真的按住过：按住 200 毫秒、在进区之前就松手，不算。
    const short = judgeHold({ track, windowMs: 600, downAt: entry!.enter - 260, upAt: entry!.enter - 60 });
    assert.deepEqual([short.ok, short.why], [false, 'short'], '按住不到 300 毫秒又要靠窗口放宽：不算');
    // 但松手时指针正落在高亮区里，就是想要的那一下：真人按下和看到进区几乎同时发生时不该判错。
    assert.equal(judgeHold({ track, windowMs: 600, downAt: entry!.enter - 80, upAt: entry!.enter + 120 }).ok, true, '松手时在区里，按住时长不再要求');
    // 进区那一刻的偏差记在 offset 里（正数在区内），事件里要给运营看。
    assert.ok(judge(entry!.enter + 20).offset > 0, '在区内时 offset 为正');
    assert.ok(judge(entry!.enter + 900).offset <= 0, '出区之后 offset 为负');
  });

  it('窗口：默认 600 毫秒，触屏加 100，按会话观测最多放宽到 1 秒', () => {
    assert.equal(holdWindowMs(), 600);
    assert.equal(holdWindowMs({ touch: true }), 700);
    assert.equal(holdWindowMs({ mobile: true }), 700);
    assert.equal(holdWindowMs({ lagMs: 120 }), 720);
    assert.equal(holdWindowMs({ touch: true, lagMs: 200 }), 900);
    assert.equal(holdWindowMs({ touch: true, lagMs: 5000 }), 1000, '放宽有上限');
    assert.equal(holdWindowMs({ lagMs: -50 }), 600, '负的延迟不放宽');
  });

  /**
   * 合成真人、1 秒延迟的代理、300 毫秒延迟的代理，各做三轮，统计整道题的通过率。
   * 真人：看到指针进区后 120–380 毫秒松手（反应时间 + 手速），提前 400–800 毫秒按下。
   * 代理：看到的是 L 毫秒前的画面，所以它「看到进区」的时候真实进区已经过去 L 毫秒，松手就晚 L 毫秒。
   */
  it('通过率：合成真人 ≥ 97%；1 秒延迟的代理（三轮都过）≤ 5%；300 毫秒档如实记录', () => {
    let human = 0;
    let humanPass = 0;
    let slow = 0;
    let slowPass = 0;
    let mid = 0;
    let midPass = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed);
      const track = newHoldTrack(T0, random);
      const entry = holdNextEntry(track, T0 + 600);
      if (!entry) continue;
      const down = entry.enter - 400 - Math.round(random() * 400);
      const windowMs = holdWindowMs();
      const humanUp = entry.enter + 120 + Math.round(random() * 260);
      human += 1;
      if (judgeHold({ track, downAt: down, upAt: humanUp, windowMs }).ok) humanPass += 1;
      const slowUp = entry.enter + 1000 + Math.round((random() - 0.5) * 120);
      slow += 1;
      if (judgeHold({ track, downAt: down, upAt: slowUp, windowMs }).ok) slowPass += 1;
      const midUp = entry.enter + 300 + Math.round((random() - 0.5) * 120);
      mid += 1;
      if (judgeHold({ track, downAt: down, upAt: midUp, windowMs }).ok) midPass += 1;
    }
    const pct = (pass: number, all: number): string => `${((pass / all) * 100).toFixed(1)}%（${pass}/${all}）`;
    console.log(`      单轮通过率：真人 ${pct(humanPass, human)}，1 秒延迟代理 ${pct(slowPass, slow)}，300 毫秒延迟代理 ${pct(midPass, mid)}`);
    console.log(`      整道题（三轮都要过）：真人 ${((humanPass / human) ** 3 * 100).toFixed(1)}%，1 秒延迟代理 ${((slowPass / slow) ** 3 * 100).toFixed(2)}%，300 毫秒延迟代理 ${((midPass / mid) ** 3 * 100).toFixed(1)}%`);
    assert.ok(humanPass / human >= 0.97, `合成真人单轮通过率只有 ${pct(humanPass, human)}`);
    // 设计文档 6.5 的指标是「整道题」的通过率：S3 对 1 秒档不高于 5%。
    assert.ok((slowPass / slow) ** 3 <= 0.05, `1 秒延迟的代理不该过得去：整道题 ${((slowPass / slow) ** 3 * 100).toFixed(2)}%`);
    // 300 毫秒档不设拦截目标（设计文档 6.5 的附注）：窗口要吸收真人的反应时间和网络，就一定放得过这个档。
    // 这里只把它记下来，别让它悄悄变成「意外通过 100%」还没人知道。
    assert.ok(midPass / mid >= 0.5, `300 毫秒档本来就该大多过得去，量出来的却是 ${pct(midPass, mid)}`);
  });
});

describe('接力题（S6）', () => {
  /** 可重复的伪随机，和别的用例同一个写法。 */
  const seeded = (seed: number): (() => number) => {
    let s = seed;
    return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  };
  const T = 1_700_000_000_000;

  it('一步要落在下发后（第 1 步 900 毫秒 / 之后 350 毫秒）到 5 秒之间；整链 15 秒；太早、太慢、整链过期分开报', () => {
    const deadline = T + CHAIN_TTL_MS;
    const judge = (stepMs: number, chainDeadline = deadline, step = 1) => judgeChainStepTiming({ issuedAt: T, arrivedAt: T + stepMs, deadline: chainDeadline, step });
    // 第 1 步：一整屏新字要认，下限 900 毫秒（原来全程 150 毫秒，挡不住「按 200 毫秒一步连过三步」的脚本）。
    assert.deepEqual([judge(CHAIN_FIRST_STEP_MIN_MS).ok, judge(CHAIN_FIRST_STEP_MIN_MS).why], [true, null], '刚好 900 毫秒算过');
    assert.deepEqual([judge(CHAIN_FIRST_STEP_MIN_MS - 1).ok, judge(CHAIN_FIRST_STEP_MIN_MS - 1).why], [false, 'early']);
    assert.deepEqual([judge(899).ok, judge(899).why], [false, 'early'], '第 1 步 899 毫秒还是太早');
    // 之后每步：服务端刚下发的一屏新字，至少看一眼，下限 350 毫秒。
    assert.deepEqual([judge(CHAIN_STEP_MIN_MS, deadline, 2).ok, judge(CHAIN_STEP_MIN_MS, deadline, 2).why], [true, null], '第 2 步 350 毫秒算过');
    assert.deepEqual([judge(CHAIN_STEP_MIN_MS - 1, deadline, 3).ok, judge(CHAIN_STEP_MIN_MS - 1, deadline, 3).why], [false, 'early']);
    assert.deepEqual([judge(500, deadline, 2).ok], [true], '第 2 步 500 毫秒算过（下限只抬到 350）');
    assert.deepEqual([judge(CHAIN_STEP_MAX_MS).ok, judge(CHAIN_STEP_MAX_MS).why], [true, null], '刚好 5 秒算过');
    assert.deepEqual([judge(5001).ok, judge(5001).why], [false, 'too-slow']);
    // 整链过期优先于「这一步慢」：过期是换一道新题、不算访客失败，判定的次序要保证它能被单独认出来。
    const expired = judge(4000, T + 3000);
    assert.deepEqual([expired.ok, expired.why, expired.chainLeftMs], [false, 'expired', -1000]);
    assert.equal(judge(4000).chainLeftMs, CHAIN_TTL_MS - 4000);
  });

  /**
   * 合成分布：三步都过关才算整条链通过。
   *   真人：第 1 步要在一整屏新字里认出目标（对数正态，中位 1.1 秒）；之后每步已经知道要找哪个字了
   *         （中位 0.6 秒）。比改造前的模型（250 + 指数 900）慢，是因为原来那个分布建模的是
   *         「知道答案、只是手在动」，而不是「看题认字」——时间下限就是按后者的实测定的。
   *   只按旧画面答的代理（设计文档 6.3 的「只给它看这么久之前的题目状态」）：每一步都拿上一步的字框中心去点。
   *   这里用的是「随便摆」的几何，量的是「旧坐标蒙中一个字的概率」本身；真正出题时还会保证下一步的目标字
   *   不摆在上一步目标字附近（见 puzzles.ts 的 CHAIN_STEP_AVOID_PX，api 那边的测试连着 40 条链核对），
   *   所以线上的蒙中概率比这里的还低。
   */
  it('通过率：合成真人 ≥ 95%；拿旧画面坐标点的代理几乎全灭', () => {
    let humanPass = 0;
    let humanAll = 0;
    let stalePass = 0;
    let staleAll = 0;
    let staleStepHit = 0;
    let staleSteps = 0;
    /** 对数正态：中位数 median、对数标准差 sigma。 */
    const logNormal = (random: () => number, median: number, sigma: number): number => median * Math.exp(sigma * (Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())));
    for (let seed = 1; seed <= 500; seed += 1) {
      const random = seeded(seed);
      // 真人：三步的耗时。
      let at = T;
      let ok = true;
      for (let step = 1; step <= CHAIN_STEPS; step += 1) {
        const reaction = Math.round(step === 1 ? 350 + logNormal(random, 1100, 0.3) : 250 + logNormal(random, 600, 0.3));
        at += reaction;
        if (!judgeChainStepTiming({ issuedAt: at - reaction, arrivedAt: at, deadline: T + CHAIN_TTL_MS, step }).ok) ok = false;
      }
      humanAll += 1;
      if (ok) humanPass += 1;

      // 只按旧画面答的代理：每步都点「上一屏那个字的中心」。
      let previous: ClickGlyphBox | null = null;
      let allHit = true;
      for (let step = 1; step <= CHAIN_STEPS; step += 1) {
        const boxes = layoutClickGlyphs(4, { width: 320, height: 200, size: 54, random });
        const target = boxes[0]!;
        if (previous) {
          const hit = pointInGlyph(previous.x + previous.w / 2, previous.y + previous.h / 2, target);
          staleSteps += 1;
          if (hit) staleStepHit += 1;
          if (!hit) allHit = false;
        }
        previous = target;
      }
      staleAll += 1;
      if (allHit) stalePass += 1;
    }
    const pct = (pass: number, all: number): string => `${((pass / all) * 100).toFixed(1)}%（${pass}/${all}）`;
    console.log(`      整链通过率：合成真人 ${pct(humanPass, humanAll)}，只按旧画面坐标点的代理 ${pct(stalePass, staleAll)}（单步蒙中 ${pct(staleStepHit, staleSteps)}）`);
    console.log(`      同一代理连做三次尝试（失败换新链，每题最多三次）：${((1 - (1 - stalePass / staleAll) ** 3) * 100).toFixed(2)}%`);
    assert.ok(humanPass / humanAll >= 0.95, `合成真人整链通过率只有 ${pct(humanPass, humanAll)}`);
    // 单步蒙中就在一成上下（四选一里蒙中目标字框的概率），整链要三步全中，所以只有百分之一二。
    // 设计文档 6.5 给 1 秒档代理的上限是 25%，这里留一点余量按 3% 卡住；量出来更高就说明字摆得太挤或者步骤没换位置。
    assert.ok(stalePass / staleAll <= 0.03, `旧画面坐标不该蒙得中：${pct(stalePass, staleAll)}`);
  });

  it('步骤数量：三步；单步预算 × 三步 = 整链预算', () => {
    assert.equal(CHAIN_STEPS, 3);
    assert.equal(CHAIN_STEP_MAX_MS * CHAIN_STEPS, CHAIN_TTL_MS, '单步的最慢值刚好等于整链预算');
  });
});

describe('闪现题（S4）', () => {
  const seeded = (seed: number): (() => number) => {
    let s = seed;
    return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  };
  const T = 1_700_000_000_000;

  it('截止时刻 = 出题 + 提示时长（默认 1.2 秒）+ 6 秒；晚 1 毫秒就拒', () => {
    const deadline = flashDeadline(T);
    assert.equal(deadline, T + FLASH_HINT_MS + FLASH_ANSWER_MS);
    assert.equal(flashHintHiddenAt(T), T + FLASH_HINT_MS);
    // 站点把提示调长到 2 秒：截止跟着后移，但「提示隐藏之后再给 6 秒」不变。
    assert.equal(flashDeadline(T, 2_000), T + 2_000 + FLASH_ANSWER_MS);
    assert.equal(flashHintHiddenAt(T, 2_000), T + 2_000);
    assert.deepEqual(judgeFlashTiming({ deadline, arrivedAt: deadline }), { ok: true, why: null, lateMs: 0 }, '刚好压线算过');
    assert.deepEqual(judgeFlashTiming({ deadline, arrivedAt: deadline + 1 }), { ok: false, why: 'late', lateMs: 1 });
    assert.equal(judgeFlashTiming({ deadline, arrivedAt: deadline + 2500 }).lateMs, 2500);
  });

  /**
   * 合成分布：提示消失之后才允许交卷（客户端在提示显示期间不给交），
   * 真人从提示消失到点完三个字：对数正态，中位 1.8 秒、对数标准差 0.4（背三个字、找到它们、点完）。
   * 作答预算放宽到 6 秒之后，这个分布里几乎没有人被卡掉（真人一次通过 ≥ 99.9%），
   * 所以「阈值还在起作用」靠的是磨蹭组：提示消失 6.3–9 秒才交卷的一个都过不了。
   */
  it('通过率：合成真人 ≥ 99%（6 秒预算不误伤）；提示消失 6.3 秒以上才交卷的过不去', () => {
    const gauss = (random: () => number): number => {
      let sum = 0;
      for (let i = 0; i < 12; i += 1) sum += random();
      return sum - 6;
    };
    let humanPass = 0;
    const humanAll = 2000;
    let slowPass = 0;
    const slowAll = 500;
    for (let seed = 1; seed <= humanAll; seed += 1) {
      const random = seeded(seed);
      const deadline = flashDeadline(T);
      const human = Math.round(1800 * Math.exp(0.4 * gauss(random)));
      if (judgeFlashTiming({ deadline, arrivedAt: T + FLASH_HINT_MS + human }).ok) humanPass += 1;
      if (seed <= slowAll) {
        // 磨蹭：提示消失后 6.3–9 秒才交卷。
        const slow = 6300 + Math.round(random() * 2700);
        if (judgeFlashTiming({ deadline, arrivedAt: T + FLASH_HINT_MS + slow }).ok) slowPass += 1;
      }
    }
    const pct = (pass: number, all: number): string => `${((pass / all) * 100).toFixed(1)}%（${pass}/${all}）`;
    console.log(`      交卷通过率：合成真人 ${pct(humanPass, humanAll)}，磨蹭 6.3–9 秒的 ${pct(slowPass, slowAll)}`);
    assert.ok(humanPass / humanAll >= 0.99, `合成真人交卷通过率只有 ${pct(humanPass, humanAll)}`);
    assert.equal(slowPass, 0, '超过 6 秒一律不过');
  });

  it('每题最多两次「再看一次」；题面六个字、点三个', () => {
    assert.equal(FLASH_MAX_REVEALS, 2);
    assert.equal(FLASH_TARGETS, 3);
    assert.equal(FLASH_GLYPHS, 6);
  });
});

describe('处置决策', () => {
  const thresholds = { silent: 20, light: 40, interactive: 65, block: 90 };
  const sig = (key: string, weight: number, hit = true): Signal => ({ key, weight, hit });
  const none: Signal[] = [sig('env.webdriver', 70, false)];

  it('名单和路径规则的硬性结论优先', () => {
    assert.deepEqual(decide({ signals: none, thresholds, minLevel: null, clearance: null, hard: { action: 'block', reason: 'R_IP_BLOCKLIST' } }), { action: 'block', score: 0, reasons: ['R_IP_BLOCKLIST'], level: null });
    assert.deepEqual(decide({ signals: [sig('honeypot', 100)], thresholds, minLevel: null, clearance: null, hard: { action: 'allow', reason: 'R_ALLOW_LISTED' } }), { action: 'allow', score: 100, reasons: ['R_ALLOW_LISTED'], level: null });
  });

  it('没有令牌的访客至少要做无感验证；有令牌且干净则直接放行', () => {
    assert.equal(decide({ signals: none, thresholds, minLevel: null, clearance: null }).action, 'silent');
    assert.deepEqual(decide({ signals: none, thresholds, minLevel: null, clearance: { level: 'silent' } }), { action: 'pass', score: 0, reasons: [], level: null });
  });

  it('风险分落进哪个区间就做哪种处置', () => {
    const at = (weight: number, clearance: { level: 'silent' | 'light' | 'interactive' } | null = { level: 'silent' }) => decide({ signals: [sig('env.cdp', weight)], thresholds, minLevel: null, clearance });
    assert.equal(at(19).action, 'pass');
    assert.equal(at(20).action, 'silent');
    assert.equal(at(40).action, 'light');
    assert.equal(at(65).action, 'interactive');
    assert.equal(at(90).action, 'block');
    assert.deepEqual(at(95).reasons, ['R_AUTOMATION_ARTIFACT', 'R_SCORE_BLOCK']);
  });

  it('要求的验证等级不够时升级', () => {
    const d = decide({ signals: none, thresholds, minLevel: 'interactive', clearance: { level: 'silent' } });
    assert.equal(d.action, 'interactive');
    assert.deepEqual(d.reasons, ['R_SENSITIVE_PATH']);
    assert.equal(decide({ signals: none, thresholds, minLevel: 'interactive', clearance: { level: 'interactive' } }).action, 'pass', '已经做过交互验证，不用再做');
    assert.equal(decide({ signals: none, thresholds, minLevel: 'interactive', clearance: { level: 'light' } }).action, 'interactive');
    assert.equal(decide({ signals: none, thresholds, minLevel: 'light', clearance: null }).action, 'light');
    assert.equal(decide({ signals: [sig('env.cdp', 45)], thresholds, minLevel: 'silent', clearance: null }).action, 'light', '已有的处置更高时不降级');
  });

  it('风险分超过拒绝阈值时，即使名单放行以外的情况也拒绝', () => {
    assert.equal(decide({ signals: [sig('ja3.tool', 60), sig('ua.tool', 55)], thresholds, minLevel: null, clearance: { level: 'interactive' } }).action, 'block');
  });

  it('原因码：只取命中且权重大于 0 的，去重，保持顺序', () => {
    const signals = [sig('env.webdriver', 70), sig('env.cdp', 45), sig('env.missing', 30, false), sig('behavior.none', 0), sig('pow.invalid', 50), sig('unknown.key', 10)];
    assert.deepEqual(reasonsFor(signals, ['R_OBSERVE', 'R_AUTOMATION_ARTIFACT']), ['R_AUTOMATION_ARTIFACT', 'R_POW_INVALID', 'R_LOW_RISK', 'R_OBSERVE']);
    assert.deepEqual(reasonsFor([]), []);
    assert.equal(shortHash('abc'), shortHash('abc'));
    assert.notEqual(shortHash('abc'), shortHash('abd'));
  });
});

describe('交卷时间下限（按题型）', () => {
  const T = 1_700_000_000_000;

  it('下限：滑块/蓄力 150 毫秒；点字 900；接力第 1 步 900、之后 350；闪现 max(900, 提示 + 400)', () => {
    assert.equal(answerFloorMs('slider'), 150);
    assert.equal(answerFloorMs('hold'), 150);
    assert.equal(answerFloorMs('click'), CLICK_ANSWER_MIN_MS);
    assert.equal(answerFloorMs('chain', { step: 1 }), 900);
    assert.equal(answerFloorMs('chain', { step: 2 }), 350);
    assert.equal(answerFloorMs('chain', { step: 3 }), 350);
    assert.equal(answerFloorMs('flash', { hintMs: 1200 }), 1200 + FLASH_AFTER_HINT_MIN_MS);
    // 提示短到 400 毫秒时，900 毫秒的总下限仍然兜底（人还得反应）。
    assert.equal(answerFloorMs('flash', { hintMs: 400 }), 900);
    // 不传 step 时按第 1 步算（最严），不会因为少一个参数就放宽。
    assert.equal(answerFloorMs('chain'), 900);
  });

  it('边界：差 1 毫秒就判太早，刚好等于下限算过', () => {
    const judge = (kind: 'click' | 'slider' | 'flash', gap: number) => judgeAnswerFloor({ kind, issuedAt: T, arrivedAt: T + gap, hintMs: 1200 });
    assert.deepEqual([judge('click', 900).ok, judge('click', 900).floorMs], [true, 900]);
    assert.deepEqual([judge('click', 899).ok, judge('click', 899).gapMs], [false, 899]);
    assert.equal(judge('slider', 150).ok, true, '滑块 150 毫秒不算早');
    assert.equal(judge('slider', 149).ok, false);
    assert.equal(judge('flash', 1599).ok, false, '闪现：提示 1200 + 400 = 1600');
    assert.equal(judge('flash', 1600).ok, true);
  });

  /**
   * 分布：这一条是「阈值会不会误伤真人」的核心。
   * 点字题的实测（e2e 的 C2/H1/H3 场景 + test/shield.test.ts 里 humanClickTrail 的形态）：
   * 真人从出题到交卷 1.5–3 秒；合成分布取「0.9 秒 + 对数正态（中位 1.5 秒）」，通过率应当接近 100%。
   * 反过来，「知道答案、按固定 200 毫秒一步连点三下」的脚本必须全灭。
   */
  it('点字题：合成真人（中位 1.5 秒）100% 通过；200 毫秒连点的脚本 0% 通过', () => {
    const seeded = (seed: number): (() => number) => {
      let s = seed;
      return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    };
    const logNormal = (random: () => number, median: number, sigma: number): number => median * Math.exp(sigma * (Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())));
    let humanPass = 0;
    let botPass = 0;
    const human: number[] = [];
    for (let seed = 1; seed <= 1000; seed += 1) {
      const gap = Math.round(900 + logNormal(seeded(seed), 600, 0.35));
      human.push(gap);
      if (judgeAnswerFloor({ kind: 'click', issuedAt: T, arrivedAt: T + gap }).ok) humanPass += 1;
      if (judgeAnswerFloor({ kind: 'click', issuedAt: T, arrivedAt: T + 200 }).ok) botPass += 1;
    }
    const sorted = [...human].sort((a, b) => a - b);
    const p = (q: number): number => sorted[Math.floor(q * (sorted.length - 1))]!;
    console.log(`      合成真人点字题耗时：p1 ${p(0.01)}ms，p50 ${p(0.5)}ms，p99 ${p(0.99)}ms；通过 ${humanPass}/1000；200 毫秒脚本通过 ${botPass}/1000`);
    assert.equal(humanPass, 1000, '真人不该被 900 毫秒的下限挡住');
    assert.equal(botPass, 0, '200 毫秒连点的脚本必须全灭');
  });

  it('闪现题：提示显示 1200 毫秒期间交卷一律不算（提示还没看完）', () => {
    for (const gap of [0, 300, 700, 1199, 1599]) {
      assert.equal(judgeAnswerFloor({ kind: 'flash', issuedAt: T, arrivedAt: T + gap, hintMs: 1200 }).ok, false, `${gap} 毫秒时交卷不该算`);
    }
    assert.equal(judgeAnswerFloor({ kind: 'flash', issuedAt: T, arrivedAt: T + 1600, hintMs: 1200 }).ok, true);
  });
});

describe('逐击上报的到达时刻对照', () => {
  it('真人：客户端间隔和服务端到达间隔一致（只有网络抖动）→ 不判', () => {
    const clicks = [{ t: 1200 }, { t: 1800 }, { t: 2400 }];
    const taps = [
      { seq: 1, at: 1_000 },
      { seq: 2, at: 1_000 + 600 + 40 },
      { seq: 3, at: 1_000 + 1200 - 30 },
    ];
    const cmp = compareClickArrivals(clicks, taps);
    assert.equal(cmp.compared, 2);
    // 第一处差 40 毫秒（网络抖动），第二处差 70 毫秒，累计 110 毫秒。
    assert.equal(cmp.deviationMs, 110);
    assert.equal(cmp.worstMs, 70);
    assert.equal(clickArrivalsSuspect(cmp), false);
  });

  it('伪造时间轴：客户端报 600 毫秒一下，服务端记录是连着发出去的 → 判可疑', () => {
    const clicks = [{ t: 1200 }, { t: 1800 }, { t: 2400 }];
    const taps = [
      { seq: 1, at: 1_000 },
      { seq: 2, at: 1_030 },
      { seq: 3, at: 1_060 },
    ];
    const cmp = compareClickArrivals(clicks, taps);
    assert.equal(cmp.compared, 2);
    assert.equal(cmp.deviationMs, 1140);
    assert.equal(clickArrivalsSuspect(cmp), true);
    assert.match(describeClickArrivals(cmp), /累计偏差 1140 毫秒（比较了 2 处间隔）/);
  });

  it('没上报 / 只报了一半：不判（老版本 SDK 不受影响）', () => {
    const clicks = [{ t: 100 }, { t: 700 }, { t: 1300 }];
    assert.equal(clickArrivalsSuspect(compareClickArrivals(clicks, [])), false);
    // 只报了第 1、2 次：能比较的只有一处，偏差 600 毫秒 < 800 → 不判。
    assert.equal(clickArrivalsSuspect(compareClickArrivals(clicks, [{ seq: 1, at: 0 }, { seq: 2, at: 30 }])), false);
    // 序号对不上（比如漏报了第 2 次）：第 1→2 这一处比较不了，跳过。
    assert.equal(compareClickArrivals(clicks, [{ seq: 1, at: 0 }, { seq: 3, at: 40 }]).compared, 0);
  });

  it('容忍值：累计偏差刚好等于 800 毫秒不判，超过 1 毫秒就判', () => {
    const clicks = [{ t: 0 }, { t: 500 }];
    assert.equal(clickArrivalsSuspect(compareClickArrivals(clicks, [{ seq: 1, at: 0 }, { seq: 2, at: 500 - CLICK_SERVER_GAP_TOLERANCE_MS }])), false);
    assert.equal(clickArrivalsSuspect(compareClickArrivals(clicks, [{ seq: 1, at: 0 }, { seq: 2, at: 500 - CLICK_SERVER_GAP_TOLERANCE_MS - 1 }])), true);
  });
});

describe('网络层请求头指纹', () => {
  /** 把 [名字, 值] 列表摊平成 rawHeaders 的形状。 */
  const raw = (pairs: Array<[string, string]>): string[] => pairs.flat();

  const CHROME = raw([
    ['host', 'shop.example.com'],
    ['connection', 'keep-alive'],
    ['sec-ch-ua', '"Chromium";v="131", "Not_A Brand";v="24"'],
    ['sec-ch-ua-mobile', '?0'],
    ['sec-ch-ua-platform', '"Windows"'],
    ['user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
    ['accept', 'text/html,application/xhtml+xml'],
    ['sec-fetch-site', 'none'],
    ['sec-fetch-mode', 'navigate'],
    ['sec-fetch-user', '?1'],
    ['sec-fetch-dest', 'document'],
    ['accept-encoding', 'gzip, deflate, br'],
    ['accept-language', 'zh-CN,zh;q=0.9'],
  ]);
  const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  it('桌面版 Chrome 的真实顺序：不命中任何工具，也不缺头', () => {
    const fp = headerFingerprint(CHROME, CHROME_UA);
    assert.equal(fp.tool, null);
    assert.equal(fp.missingHints, false);
    assert.deepEqual(headerOrderSignals(fp).map((s) => s.hit), [false]);
    assert.equal(fp.order[0], 'host');
    assert.equal(fp.order.length, 13);
  });

  it('三种典型工具顺序：curl / python-requests / Go 都能认出来', () => {
    const curl = headerFingerprint(raw([['host', 'a'], ['user-agent', 'curl/8.5.0'], ['accept', '*/*']]), 'curl/8.5.0');
    assert.equal(curl.tool, 'curl', JSON.stringify(curl.order));
    const requests = headerFingerprint(
      raw([['user-agent', 'python-requests/2.32.3'], ['accept-encoding', 'gzip, deflate'], ['accept', '*/*'], ['connection', 'keep-alive'], ['host', 'a']]),
      'python-requests/2.32.3',
    );
    assert.equal(requests.tool, 'python-requests');
    const go = headerFingerprint(raw([['host', 'a'], ['user-agent', 'Go-http-client/1.1'], ['accept-encoding', 'gzip']]), 'Go-http-client/1.1');
    assert.equal(go.tool, 'Go net/http');
    const okhttp = headerFingerprint(raw([['host', 'a'], ['connection', 'Keep-Alive'], ['accept-encoding', 'gzip'], ['user-agent', 'okhttp/4.12.0']]), 'okhttp/4.12.0');
    assert.equal(okhttp.tool, 'OkHttp');
    assert.match(headerOrderSignals(curl)[0]!.detail ?? '', /和 curl 的默认行为一致/);
  });

  it('伪造：UA 报桌面版 Chrome，头却按 curl 的顺序发 → 命中工具栈', () => {
    const fp = headerFingerprint(raw([['host', 'a'], ['user-agent', CHROME_UA], ['accept', '*/*']]), CHROME_UA);
    assert.equal(fp.tool, 'curl');
    assert.equal(fp.missingHints, true, '同时还缺 Sec-CH-UA / Sec-Fetch');
    const sig = headerOrderSignals(fp)[0]!;
    assert.equal(sig.key, 'env.hdr');
    assert.equal(sig.hit, true);
    assert.equal(sig.weight, 45);
  });

  it('缺失：UA 说是桌面版 Chrome，但没有 Sec-CH-UA / Sec-Fetch-* → 可疑（30 分）', () => {
    const fp = headerFingerprint(raw([['host', 'a'], ['connection', 'keep-alive'], ['user-agent', CHROME_UA], ['accept', 'text/html'], ['accept-language', 'zh-CN']]), CHROME_UA);
    assert.equal(fp.tool, null, `不该认成工具栈：${JSON.stringify(fp.order)}`);
    assert.equal(fp.missingHints, true);
    assert.deepEqual(fp.missing, ['Sec-CH-UA', 'Sec-Fetch-Mode']);
    const sig = headerOrderSignals(fp)[0]!;
    assert.equal(sig.hit, true);
    assert.equal(sig.weight, 30);
    assert.match(sig.detail ?? '', /UA 声称是桌面版 Chrome/);
  });

  it('手机浏览器 / 别的内核不带 client hints 是正常的，不判', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
    const fp = headerFingerprint(raw([['host', 'a'], ['user-agent', iphone], ['accept', 'text/html']]), iphone);
    assert.equal(fp.missingHints, false);
    // 没有 rawHeaders（拿不到原始顺序）时按「没信息」处理：不判，但也算出了一个稳定的哈希。
    const empty = headerFingerprint(null, CHROME_UA);
    assert.equal(empty.order.length, 0);
    assert.equal(empty.tool, null);
    assert.equal(headerFingerprint(null, '').hash, empty.hash);
  });

  it('哈希稳定且区分顺序：同一组头换个顺序就是另一个指纹', () => {
    const a = headerFingerprint(raw([['user-agent', 'x'], ['accept', '*/*']]), '');
    const b = headerFingerprint(raw([['accept', '*/*'], ['user-agent', 'x']]), '');
    assert.notEqual(a.hash, b.hash);
    assert.equal(a.hash, headerFingerprint(raw([['user-agent', 'x'], ['accept', '*/*']]), '').hash);
  });
});

describe('公开名单（数据中心 / Tor / 扫描器 UA）', () => {
  it('清单是小的、格式对的、不含测试网段和私网（免得把测试和 e2e 全打成可疑）', () => {
    assert.ok(DATACENTER_CIDRS.length > 50 && DATACENTER_CIDRS.length <= 500, `数据中心网段 ${DATACENTER_CIDRS.length} 条`);
    assert.ok(TOR_EXIT_CIDRS.length >= 1 && TOR_EXIT_CIDRS.length <= 500);
    assert.ok(SCANNER_UA_PATTERNS.length >= 5 && SCANNER_UA_PATTERNS.length <= 500);
    const BAD = ['127.', '10.', '192.168.', '203.0.113.', '198.51.100.', '192.0.2.'];
    for (const cidr of [...DATACENTER_CIDRS, ...TOR_EXIT_CIDRS]) {
      assert.match(cidr, /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/, `CIDR 格式：${cidr}`);
      assert.equal(new Set([...DATACENTER_CIDRS, ...TOR_EXIT_CIDRS]).size, DATACENTER_CIDRS.length + TOR_EXIT_CIDRS.length, `不允许重复：${cidr}`);
      for (const bad of BAD) assert.ok(!cidr.startsWith(bad), `名单里不该有测试/私网网段：${cidr}`);
    }
  });

  const hit = (signals: Signal[], key: string) => signals.find((s) => s.key === key)!;
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  it('云厂商网段 +20，Tor 出口 +35，扫描器 UA +60；普通访客三项都不命中', () => {
    const cloud = networkIntelSignals('52.12.34.56', UA);
    assert.equal(hit(cloud, 'net.hosting').hit, true);
    assert.equal(hit(cloud, 'net.hosting').weight, 20);
    assert.equal(hit(cloud, 'net.tor').hit, false);
    const tor = networkIntelSignals('185.220.101.7', UA);
    assert.equal(hit(tor, 'net.tor').hit, true);
    assert.equal(hit(tor, 'net.tor').weight, 35);
    const scanner = networkIntelSignals('203.0.113.9', 'sqlmap/1.8.2#stable (https://sqlmap.org)');
    assert.equal(hit(scanner, 'ua.scan').hit, true);
    assert.equal(hit(scanner, 'ua.scan').weight, 60);
    const clean = networkIntelSignals('203.0.113.9', UA);
    assert.deepEqual(clean.map((s) => s.hit), [false, false, false]);
    // 认不出 IP 时按「没命中」处理（不知道就不加分）。
    assert.deepEqual(networkIntelSignals(null, UA).map((s) => s.hit), [false, false, false]);
  });
});

describe('跨站点信誉（单进程内存）', () => {
  const KEY = reputationKey('203.0.113.0/24', 'ua-hash-1');

  it('10 分钟内失败满 3 次 → rep.farm 命中（25 分）；2 次不命中', () => {
    const rep = new VisitorReputation({ now: () => 1_000_000 });
    rep.noteFailure(KEY);
    rep.noteFailure(KEY);
    assert.equal(reputationSignals(rep.count(KEY)).find((s) => s.key === 'rep.farm')!.hit, false, '两次失败不加分');
    rep.noteFailure(KEY);
    const signals = reputationSignals(rep.count(KEY));
    assert.equal(signals.find((s) => s.key === 'rep.farm')!.hit, true);
    assert.equal(signals.find((s) => s.key === 'rep.farm')!.weight, 25);
    assert.match(signals.find((s) => s.key === 'rep.farm')!.detail ?? '', /一共验证失败 3 次/);
    assert.equal(rep.count(KEY).fails, REP_FAIL_THRESHOLD);
  });

  it('窗口是 10 分钟：过了窗口的失败不算，窗口内的还算', () => {
    let now = 1_000_000;
    const rep = new VisitorReputation({ now: () => now });
    rep.noteFailure(KEY);
    rep.noteFailure(KEY);
    now += REP_WINDOW_MS - 1;
    rep.noteFailure(KEY);
    assert.equal(rep.count(KEY).fails, 3, '窗口内刚好还有效');
    now += 2;
    // 最早那两次已经滑出窗口，只剩第 3 次。
    assert.equal(rep.count(KEY).fails, 1, '最早那两次已经滑出窗口');
  });

  it('验证通过（forgive）之后失败不再累计', () => {
    const rep = new VisitorReputation({ now: () => 1_000_000 });
    rep.noteFailure(KEY);
    rep.noteFailure(KEY);
    rep.forgive(KEY);
    assert.equal(rep.count(KEY).fails, 0);
    rep.noteRequest(KEY);
    assert.equal(rep.count(KEY).requests, 1, '取题记录不受影响');
  });

  it('取题速率：10 分钟 20 次 → rep.rate 命中（15 分）', () => {
    const rep = new VisitorReputation({ now: () => 1_000_000 });
    for (let i = 0; i < 19; i += 1) rep.noteRequest(KEY);
    assert.equal(reputationSignals(rep.count(KEY)).find((s) => s.key === 'rep.rate')!.hit, false);
    rep.noteRequest(KEY);
    assert.equal(reputationSignals(rep.count(KEY)).find((s) => s.key === 'rep.rate')!.hit, true);
  });

  it('并发：同一个访客 200 次并发记录一条不丢（计数就是 200）', async () => {
    const rep = new VisitorReputation({ now: () => 1_000_000, maxEvents: 512 });
    await Promise.all(Array.from({ length: 200 }, async () => rep.noteFailure(KEY)));
    assert.equal(rep.count(KEY).fails, 200);
    assert.equal(rep.size, 1, '同一个键只占一条');
  });

  it('清理：过期条目被 sweep 清掉，读的时候也会顺手清；条目数有上限', () => {
    let now = 1_000_000;
    const rep = new VisitorReputation({ now: () => now, maxEntries: 100 });
    for (let i = 0; i < 50; i += 1) rep.noteFailure(`k${i}`);
    assert.equal(rep.size, 50);
    now += REP_WINDOW_MS + 1;
    assert.equal(rep.count('k0').fails, 0, '过期之后读出来是 0');
    assert.equal(rep.sweep(), 49, '其余 49 条被一次清掉（k0 在 count 时已经删了）');
    assert.equal(rep.size, 0);
    // 超过上限时淘汰最久没动过的，不会无限涨。
    now += REP_WINDOW_MS + 1;
    for (let i = 0; i < 120; i += 1) rep.noteFailure(`x${i}`);
    assert.ok(rep.size <= 100, `条目数应被限制在 100 以内，实际 ${rep.size}`);
    rep.reset();
    assert.equal(rep.size, 0);
  });
});

describe('离线 IP 库（DB-IP Lite）', () => {
  it('IPv4 / IPv6 转整数：合法写法都认，非法写法一律 null', () => {
    assert.equal(ipv4ToNumber('1.2.3.4'), 1 * 2 ** 24 + 2 * 2 ** 16 + 3 * 256 + 4);
    assert.equal(ipv4ToNumber('0.0.0.0'), 0);
    assert.equal(ipv4ToNumber('255.255.255.255'), 2 ** 32 - 1);
    assert.equal(ipv4ToNumber('1.2.3.04'), 1 * 2 ** 24 + 2 * 2 ** 16 + 3 * 256 + 4, '前导零');
    for (const bad of ['256.1.1.1', '1.2.3', '1.2.3.4.5', '1..2.3', '.1.2.3.4', '1.2.3.4.', '1.2.3.256', '1.2.3.1234', '1e2.3.4.5', '1.2.3.4 ', '::1', '', 'a.b.c.d']) {
      assert.equal(ipv4ToNumber(bad), null, bad);
    }

    assert.equal(ipv6ToBigInt('::'), 0n);
    assert.equal(ipv6ToBigInt('::1'), 1n);
    assert.equal(ipv6ToBigInt('2001:db8::1'), 0x20010db8000000000000000000000001n);
    assert.equal(ipv6ToBigInt('2001:DB8::1'), 0x20010db8000000000000000000000001n, '大写十六进制');
    assert.equal(ipv6ToBigInt('2001:db8:0:0:0:0:0:1'), 0x20010db8000000000000000000000001n, '不缩写');
    assert.equal(ipv6ToBigInt('2001:db8::'), 0x20010db8000000000000000000000000n, ':: 结尾');
    assert.equal(ipv6ToBigInt('1::'), 1n << 112n);
    assert.equal(ipv6ToBigInt('::ffff:1.2.3.4'), 0xffff01020304n, 'IPv4 尾巴');
    assert.equal(ipv6ToBigInt('64:ff9b::192.0.2.1'), 0x0064ff9b0000000000000000c0000201n, 'NAT64 里的 IPv4 尾巴');
    assert.equal(ipv6ToBigInt('::ffff:0102:0304'), 0xffff01020304n, '和 ::ffff:1.2.3.4 是同一个地址');
    assert.equal(ipv6ToBigInt('2001:db8:1:2:3:4:5:6'), 0x20010db8000100020003000400050006n);
    for (const bad of ['2001:db8:::1', '2001:db8:1', ':::', '1::2::3', '1:2', '12345::', 'fe80::1%eth0', ':1:2:3:4:5:6:7', '1:2:3:4:5:6:7:', '::ffff:1.2.3', '::ffff:1.2.3.256', '2001:db8::1x', '[::1]', '2001:db8:1:2:3:4:5:6:7', '1.2.3.4', '', '::ffff:1.2.3.4.5', 'CB::c:C:Ba88:FfF:f53:9E:8d0', '2001:db8:1:2:3:4:5:6::', '::1:2:3:4:5:6:7:8']) {
      assert.equal(ipv6ToBigInt(bad), null, bad);
    }
  });

  it('按区间二分查找，IPv4 和 IPv6 都能查到；带引号和逗号的机构名不被截断', () => {
    const asn = [
      '1.0.0.0,1.0.0.255,13335,"Cloudflare, Inc."',
      '8.8.8.0,8.8.8.255,15169,Google LLC',
      '2400:3200::,2400:3200:ffff:ffff:ffff:ffff:ffff:ffff,37963,"Alibaba (US) Technology Co., Ltd."',
      '9.9.9.0,9.9.9.255,,,',
      '10.0.0.0,10.0.0.255,4294967295,"Edge, ""Quoted"" Inc."',
      'garbage-line',
      '11.0.0.0,11.0.255.255,99999999999,"Too big ASN"',
    ];
    const country = ['1.0.0.0,1.0.0.255,au', '8.8.8.0,8.8.8.255,US', '2400:3200::,2400:3200:ffff:ffff:ffff:ffff:ffff:ffff,CN', '9.9.9.0,9.9.9.255,ZZ', 'bad'];
    const geo = buildGeoIndex(asn, country);
    // ASN 库：6 条合法区间（garbage 行丢弃）；国家库：3 条（ZZ 与 bad 丢弃）。
    assert.equal(geo.size, 9);
    assert.deepEqual(geo.lookup('1.1.1.1'), null, '不在任何区间');
    assert.deepEqual(geo.lookup('1.0.0.255'), { asn: 13335, org: 'Cloudflare, Inc.', country: 'AU' }, '区间右端点也算；小写国家码被规范成大写');
    assert.deepEqual(geo.lookup('1.0.0.0'), { asn: 13335, org: 'Cloudflare, Inc.', country: 'AU' }, '区间左端点也算');
    assert.deepEqual(geo.lookup('8.8.8.8'), { asn: 15169, org: 'Google LLC', country: 'US' }, '机构名不带引号也行');
    assert.deepEqual(geo.lookup('2400:3200::1'), { asn: 37963, org: 'Alibaba (US) Technology Co., Ltd.', country: 'CN' });
    assert.deepEqual(geo.lookup('2400:3200:ffff:ffff:ffff:ffff:ffff:ffff'), { asn: 37963, org: 'Alibaba (US) Technology Co., Ltd.', country: 'CN' }, 'IPv6 区间右端点');
    assert.equal(geo.lookup('2400:3200:0:0:0:0:0:0')?.asn, 37963, 'IPv6 不缩写也行');
    assert.equal(geo.lookup('9.9.9.9'), null, 'ZZ（DB-IP 的未知国家）的区间被丢掉，查不到任何东西');
    assert.deepEqual(geo.lookup('10.0.0.7'), { asn: 4294967295, org: 'Edge, "Quoted" Inc.', country: null }, 'ASN 用满 32 位、机构名里的 "" 转义；国家查不到时是 null');
    assert.deepEqual(geo.lookup('11.0.5.5'), { asn: null, org: 'Too big ASN', country: null }, 'ASN 超过 32 位当「没有」，但机构名保留');
    assert.equal(geo.lookup('not-an-ip'), null);
    assert.equal(geo.lookup(''), null);
    assert.equal(geo.lookup('2400:3201::1'), null, 'IPv6 区间外');
  });

  it('IPv4 映射的 IPv6（::ffff:a.b.c.d）按 IPv4 查', () => {
    const geo = buildGeoIndex(['8.8.8.0,8.8.8.255,15169,"Google LLC"'], ['8.8.8.0,8.8.8.255,US']);
    assert.deepEqual(geo.lookup('::ffff:8.8.8.8'), geo.lookup('8.8.8.8'));
    assert.equal(geo.lookup('::FFFF:8.8.8.8')?.asn, 15169, '大写');
    // IPv4 兼容地址（::a.b.c.d，已废弃）不是映射地址，库里的 IPv6 区间没有它，查不到。
    assert.equal(geo.lookup('::8.8.8.8'), null);
  });

  it('随机对照：几千个随机地址 + 乱码，和 Node 自带的 isIP / expandIpv6 结论一致', () => {
    // 固定种子的伪随机数，失败可以复现。
    let seed = 0x5eed_1234;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

    // 1) 随机 128 位地址，三种写法（全写 / 压缩 / 随机大小写）都要解析出同一个数。
    for (let n = 0; n < 2000; n += 1) {
      const groups = Array.from({ length: 8 }, () => Math.floor(rand() * 65536));
      const expected = groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
      const full = groups.map((g) => g.toString(16)).join(':');
      const compressed = compressIpv6(groups.map((g) => g.toString(16)));
      const mixed = full.replace(/[a-f]/g, (ch) => (rand() < 0.5 ? ch.toUpperCase() : ch));
      for (const form of [full, compressed, mixed]) {
        assert.equal(isIP(form), 6, `参照实现应认为是 IPv6：${form}`);
        assert.equal(ipv6ToBigInt(form), expected, form);
      }
      // 带前导零的分组（'0001'）也合法。
      if (n % 50 === 0) {
        const padded = groups.map((g) => g.toString(16).padStart(4, '0')).join(':');
        assert.equal(isIP(padded), 6);
        assert.equal(ipv6ToBigInt(padded), expected, padded);
      }
    }

    // 2) 随机 IPv4 尾巴写法：::ffff:a.b.c.d、::a.b.c.d、64:ff9b::a.b.c.d、六个分组 + 尾巴。
    const tails: Array<[string, number[]]> = [
      ['::ffff:', [0, 0, 0, 0, 0, 0xffff]],
      ['::', [0, 0, 0, 0, 0, 0]],
      ['64:ff9b::', [0x64, 0xff9b, 0, 0, 0, 0]],
      ['2001:db8:1:2:3:4:', [0x2001, 0xdb8, 1, 2, 3, 4]],
    ];
    for (let n = 0; n < 500; n += 1) {
      const octets = Array.from({ length: 4 }, () => Math.floor(rand() * 256));
      const dotted = octets.join('.');
      const v4 = octets.reduce((acc, o) => acc * 256 + o, 0);
      assert.equal(ipv4ToNumber(dotted), v4, dotted);
      for (const [prefix, prefixGroups] of tails) {
        const form = `${prefix}${dotted}`;
        const expected = [...prefixGroups, (octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!].reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
        assert.equal(isIP(form), 6, form);
        assert.equal(ipv6ToBigInt(form), expected, form);
        assert.equal(ipv6ToBigInt(form.toUpperCase()), expected, form);
      }
    }

    // 3) IPv4 形态的输入：4 段数字用点连起来，故意混进空段、超长段、超过 255 的段。
    let checkedV4 = 0;
    for (let n = 0; n < 4000; n += 1) {
      const parts = Array.from({ length: 4 }, () => {
        const kind = rand();
        if (kind < 0.1) return '';
        if (kind < 0.2) return String(Math.floor(rand() * 1000));
        if (kind < 0.3) return String(Math.floor(rand() * 256)).padStart(3, '0');
        return String(Math.floor(rand() * 256));
      });
      const s = parts.join('.');
      if (isIP(s) === 4) {
        const expected = parts.reduce((acc, o) => acc * 256 + Number(o), 0);
        assert.equal(ipv4ToNumber(s), expected, s);
        assert.equal(ipv6ToBigInt(s), null, s);
        checkedV4 += 1;
      } else if (parts.every((p) => /^\d{1,3}$/.test(p)) && parts.every((p) => Number(p) <= 255)) {
        // 前导零：Node 不认，解析器宽松接受（库里不会出现这种写法，访客 IP 也已经过 normalizeIp）。
        assert.equal(ipv4ToNumber(s), parts.reduce((acc, o) => acc * 256 + Number(o), 0), s);
      } else {
        assert.equal(ipv4ToNumber(s), null, `非 IPv4 输入必须返回 null：${JSON.stringify(s)}`);
        assert.equal(ipv6ToBigInt(s), null, s);
      }
    }
    assert.ok(checkedV4 > 100, `样本里应该有足量合法 IPv4（实际 ${checkedV4}）`);

    // 4) IPv6 形态的输入 + 纯乱码：参照实现不认的，解析器也必须返回 null（宁可漏认，不能把非法输入当成某个地址）。
    //    参照用 expandIpv6 而不是 Node 的 isIP：isIP 会把 '::639%:6c0aC2' 这种带 '%' 的怪写法当成 IPv6（Node 的怪癖），
    //    expandIpv6 和 normalizeIp 对它都返回 null，这才是我们的「合法」定义。
    const hex = '0123456789abcdefABCDEF'.split('');
    const alphabet = '0123456789abcdefABCDEF:.xyz%[] '.split('');
    let checkedV6 = 0;
    let checkedGarbage = 0;
    for (let n = 0; n < 8000; n += 1) {
      let s: string;
      if (n % 2 === 0) {
        // IPv6 形态：2–8 组十六进制，一半概率把某个 ':' 换成 '::'，偶尔接 IPv4 尾巴。
        const groups = Array.from({ length: 2 + Math.floor(rand() * 7) }, () => {
          let g = '';
          const len = rand() < 0.1 ? 0 : 1 + Math.floor(rand() * 4);
          for (let k = 0; k < len; k += 1) g += pick(hex);
          return g;
        });
        s = groups.join(':');
        if (rand() < 0.5 && s.includes(':')) {
          const at = s.indexOf(':');
          s = `${s.slice(0, at)}::${s.slice(at + 1)}`;
        }
        if (rand() < 0.15) s += `:${Array.from({ length: 4 }, () => Math.floor(rand() * 256)).join('.')}`;
        if (rand() < 0.2) s = s.toUpperCase();
      } else {
        // 纯乱码。
        const len = 1 + Math.floor(rand() * 40);
        s = '';
        for (let k = 0; k < len; k += 1) s += pick(alphabet);
        checkedGarbage += 1;
      }
      const version = isIP(s);
      const reference = version === 6 ? expandIpv6(s) : null;
      if (reference) {
        const expected = reference.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
        assert.equal(ipv6ToBigInt(s), expected, `合法 IPv6 解析错：${s}`);
        assert.equal(ipv4ToNumber(s), null, s);
        checkedV6 += 1;
      } else {
        assert.equal(ipv6ToBigInt(s), null, `非法输入必须返回 null：${JSON.stringify(s)} (isIP=${version})`);
      }
    }
    assert.ok(checkedV6 > 100, `样本里应该有足量合法 IPv6（实际 ${checkedV6}）`);
    assert.equal(checkedGarbage, 4000);
    // Node isIP 的怪癖：带 '%' 的写法会被它当成 IPv6；normalizeIp 必须返回 null 而不是空字符串。
    assert.equal(isIP('::639%:6c0aC2'), 6, '前提：Node 的 isIP 确实把它当成 IPv6（如果 Node 修了这个怪癖，这条断言可以删）');
    assert.equal(normalizeIp('::639%:6c0aC2'), null);
    assert.equal(ipv6ToBigInt('::639%:6c0aC2'), null);
  });

  it('没有库的时候返回空索引；机构名能认出云厂商', () => {
    assert.equal(emptyGeoIndex().size, 0);
    assert.equal(emptyGeoIndex().lookup('8.8.8.8'), null);
    // 品牌：按 RIR 登记名认，能说出是哪家。
    assert.deepEqual(hostingOrgName('Alibaba (US) Technology Co., Ltd.'), { label: '阿里云', by: 'brand' });
    assert.deepEqual(hostingOrgName('Hangzhou Alibaba Advertising Co.,Ltd.'), { label: '阿里云', by: 'brand' }, '真实 DB-IP 里的阿里云写法');
    assert.equal(hostingOrgName('Google LLC')?.label, 'Google Cloud');
    assert.equal(hostingOrgName('Tencent cloud computing (Beijing) Co., Ltd.')?.label, '腾讯云');
    assert.equal(hostingOrgName('Shenzhen Tencent Computer Systems Company Limited')?.label, '腾讯云');
    assert.equal(hostingOrgName('Huawei Cloud Service data center')?.label, '华为云');
    assert.equal(hostingOrgName('Beijing Volcano Engine Technology Co., Ltd.')?.label, '字节跳动云 / 火山引擎');
    assert.equal(hostingOrgName('Beijing Jingdong 360 Degree E-commerce Co., Ltd.')?.label, '京东云');
    assert.equal(hostingOrgName('The Constant Company, LLC')?.label, 'Vultr');
    assert.equal(hostingOrgName('Akamai International B.V.')?.label, 'Linode / Akamai');
    assert.equal(hostingOrgName('IDC Frontier Inc.')?.by, 'generic', 'IDF 没有品牌条目，走通用词');
    assert.equal(hostingOrgName('Rackspace Hosting')?.label, 'Rackspace');
    assert.equal(hostingOrgName('Hostinger International Limited')?.label, 'Hostinger');
    assert.equal(hostingOrgName('Yandex.Cloud LLC')?.label, 'Yandex Cloud');
    // 通用词：一千多家小机房列不完，靠名字里的 hosting / data center / cloud / server / vps / idc。
    for (const org of ['Servers.com, Inc.', 'IDC, China Telecommunications Corporation', 'CHINANET SiChuan Telecom Internet Data Center', 'IOMART CLOUD SERVICES LIMITED', 'Shanghai Blue Cloud Technology Co.,Ltd', 'UK Dedicated Servers Limited', 'Colocation America Corporation', 'INTERKVM HOST SRL', 'Host Europe GmbH', 'Ace Data Centers, Inc.']) {
      assert.deepEqual(hostingOrgName(org), { label: '数据中心 / 云厂商', by: 'generic' }, org);
    }
    // 不是机房：家宽 / 骨干网 / 企业 / 校园网，以及开了 iCloud 私密中继的真人用户（从 Apple 的段出去）。
    for (const org of ['CHINANET Jiangsu province network', 'China Telecom', 'CHINANET', 'CHINA UNICOM China169 Backbone', 'Apple Inc.', 'Comcast Cable Communications, LLC', 'Korea Telecom', 'Deutsche Telekom AG', 'United States Department of Defense (DoD)', 'Cogent Communications', 'University of California, San Diego', 'Telefonica Germany GmbH & Co.OHG', 'NTT Communications Corporation']) {
      assert.equal(hostingOrgName(org), null, org);
    }
    // 2026-12 拿全部 7.4 万个机构名核对出来的误伤，每条都收窄过写法。
    for (const org of ['AMAZONIA TELECOMUNICACOES LTDA', 'AMAZONET TELECOM LTDA', 'Banco da Amazonia S/A', 'AMAZONAS TRIBUNAL DE JUSTICA', 'FURRIX-MAWS-N-PAWS', 'Constantin Brancoveanu University', 'Constanta South Container Terminal SRL', 'Constantine Evans', 'Constant Contact, Inc', 'GTnet sp.j. Tomasz Gajewski Grzegorz Mazurek', 'JiuCloud Networks LLC', 'ORACLE CUSTOMER MANAGEMENT SOLUTIONS PTY. LTD.', 'Volcano Vision, Inc.', 'Hostel One', 'Ionion University']) {
      assert.equal(hostingOrgName(org), null, org);
    }
    // 同一家公司的其它登记名仍然要认得：Amazon 的几种写法、AWS 作为独立的词。
    for (const org of ['Amazon.com, Inc.', 'Amazon Data Services Ireland Ltd', 'Amazon Technologies Inc.', 'Amazon.com Services, LLC', 'Some Co AWS Region']) {
      assert.equal(hostingOrgName(org)?.label, 'Amazon AWS', org);
    }
    assert.equal(hostingOrgName(null), null);
    assert.equal(hostingOrgName(''), null);
    // 没有机构名时退回静态网段清单；有机构名时优先用机构名（哪怕 IP 不在清单里）。
    const noOrg = networkIntelSignals('203.0.113.5', 'Mozilla/5.0');
    assert.equal(noOrg.find((s) => s.key === 'net.hosting')?.hit, false);
    const withOrg = networkIntelSignals('203.0.113.5', 'Mozilla/5.0', 'Tencent cloud computing (Beijing) Co., Ltd.');
    const hosting = withOrg.find((s) => s.key === 'net.hosting');
    assert.equal(hosting?.hit, true);
    assert.equal(hosting?.weight, 20, '机构名命中和网段命中加一样的分');
    assert.match(hosting?.detail ?? '', /腾讯云/);
    assert.match(hosting?.detail ?? '', /Tencent cloud computing/, '说明里带上原始机构名，看事件的人知道依据是什么');
    // 家宽机构名 + IP 不在清单：不命中；清单里的网段 + 非机房机构名：按网段命中。
    assert.equal(networkIntelSignals('203.0.113.5', 'Mozilla/5.0', 'China Telecom').find((s) => s.key === 'net.hosting')?.hit, false);
    const byCidr = networkIntelSignals('52.1.2.3', 'Mozilla/5.0', 'China Telecom').find((s) => s.key === 'net.hosting');
    assert.equal(byCidr?.hit, true);
    assert.match(byCidr?.detail ?? '', /52\.1\.2\.3 落在/, '没有机构名依据时说明里写的是网段');
    // Apple 不是机房：iCloud 私密中继的用户从它的段出去，是真人。
    assert.equal(networkIntelSignals('17.0.0.1', 'Mozilla/5.0', 'Apple Inc.').find((s) => s.key === 'net.hosting')?.hit, false);
  });
});
