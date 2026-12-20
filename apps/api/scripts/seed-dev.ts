/**
 * 本地开发用的灌数脚本。往一个正在运行的控制面写入：
 *   - 两个站点（官网、商城 API），外加一个没有流量的「刚上线的活动页」；
 *   - 过去 12 小时的仿真流量，其中商城 API 在最近 40 分钟有一段攻击。
 *
 * 只用于本地开发，不要对着生产环境跑。重复执行会追加事件（站点不会重复建）。
 *
 * 用法：先启动 API（见 README），然后在仓库根目录执行
 *   pnpm seed
 * 可用环境变量覆盖：
 *   MSHIELD_API_URL        默认 http://127.0.0.1:4787
 *   SEED_EMAIL / SEED_PASSWORD   登录用的站长账号，默认 dev@mshield.local / mshield-dev-password
 *   MSHIELD_INGEST_TOKEN   网关上报用的内部令牌，默认 dev-ingest-token
 */

const API = (process.env.MSHIELD_API_URL ?? 'http://127.0.0.1:4787').replace(/\/$/, '');
const EMAIL = process.env.SEED_EMAIL ?? 'dev@mshield.local';
const PASSWORD = process.env.SEED_PASSWORD ?? 'mshield-dev-password';
const TOKEN = process.env.MSHIELD_INGEST_TOKEN ?? 'dev-ingest-token';
const HOURS = 12;
const BATCH = 900;

let cookie = '';
/** 固定种子的伪随机数，每次灌出来的数据形态一致，方便前后对比界面。 */
let seed = 20261220;
const rand = (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
};
const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] ?? items[0]!;

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie()[0];
  if (setCookie) cookie = setCookie.split(';')[0] ?? '';
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function ensureSite(spec: { name: string; hostnames: string[]; origin?: { url: string }; initialMode: string }): Promise<string> {
  const list = await api('GET', '/api/v1/sites');
  const existing = (list.json ?? []).find((s: { name: string }) => s.name === spec.name);
  if (existing) return existing.id as string;
  const created = await api('POST', '/api/v1/sites', spec);
  if (created.status !== 201) throw new Error(`建站失败 ${spec.name}：${created.status} ${JSON.stringify(created.json)}`);
  return created.json.site.id as string;
}

async function ingest(siteId: string, events: unknown[]): Promise<void> {
  for (let i = 0; i < events.length; i += BATCH) {
    const res = await api('POST', '/internal/v1/events/batch', { siteId, events: events.slice(i, i + BATCH) }, { authorization: `Bearer ${TOKEN}` });
    if (res.status !== 200) throw new Error(`上报失败：${res.status} ${JSON.stringify(res.json)}`);
  }
}

// ---------- 仿真数据 ----------

const NORMAL_PATHS = ['/', '/goods/42', '/goods/108', '/api/cart', '/api/order/preview', '/login', '/search?q=shoes', '/static/app.js', '/assets/logo.png', '/about'];
const ATTACK_PATHS = ['/login', '/api/cart', '/api/order/preview', `/search?q=${'a'.repeat(48)}`, '/admin.php', '/.env', '/wp-login.php', '/phpmyadmin/'];
const ASNS = ['AS4134', 'AS9808', 'AS4837', 'AS14061', 'AS16509'];
const COUNTRIES = ['CN', 'CN', 'CN', 'CN', 'US', 'SG', 'JP'];
const HUMAN_UA = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50',
];
const BOT_UA = [
  'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0',
  'python-requests/2.32.3',
  'curl/8.5.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
];

const humanIp = (): string => (rand() < 0.08 ? `2001:db8:${int(1, 0xffff).toString(16)}::${int(1, 0xffff).toString(16)}` : pick(['198.51.100', '203.0.113', '192.0.2']) + `.${int(1, 254)}`);
const attackIp = (): string => `${pick(['45.83', '185.220', '91.219', '193.106'])}.${int(1, 254)}.${int(1, 254)}`;
const device = (): string => Math.floor(rand() * 0xffffffff).toString(16).padStart(8, '0') + Math.floor(rand() * 0xffffffff).toString(16).padStart(8, '0');

function base(ts: Date, ip: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { ts: ts.toISOString(), kind: 'request', mode: 'protect', ip, asn: pick(ASNS), country: pick(COUNTRIES), method: 'GET', status: 200, ua: pick(HUMAN_UA), hasToken: true, device: device(), bytes: int(800, 4200), ...extra };
}

function normalProtect(ts: Date): Record<string, unknown> {
  const token = rand() < 0.75;
  return base(ts, humanIp(), {
    action: token ? 'pass' : 'silent',
    reasons: token ? ['R_TOKEN_VALID', 'R_LOW_RISK'] : ['R_NO_TOKEN', 'R_NEW_DEVICE'],
    score: int(0, 22),
    hasToken: token,
    path: pick(NORMAL_PATHS),
    status: token ? 200 : 200,
    bytes: token ? int(1500, 9000) : 1400,
  });
}

function normalObserve(ts: Date): Record<string, unknown> {
  const roll = rand();
  const would = roll < 0.8 ? null : roll < 0.92 ? 'silent' : roll < 0.985 ? 'light' : 'block';
  return base(ts, humanIp(), {
    mode: 'observe',
    action: 'pass',
    wouldAction: would,
    reasons: would === null ? ['R_LOW_RISK', 'R_OBSERVE'] : would === 'block' ? ['R_RATE_IP', 'R_HEADERS_IMPLAUSIBLE', 'R_OBSERVE'] : ['R_NO_TOKEN', 'R_OBSERVE'],
    score: would === 'block' ? int(85, 96) : would === null ? int(0, 19) : int(20, 64),
    hasToken: would === null,
    path: pick(NORMAL_PATHS),
  });
}

const ATTACK_TRACES = [
  {
    stages: [
      { stage: 'lists', verdict: 'block', summary: 'IP 在封禁名单里' },
      { stage: 'rate', verdict: 'fail', summary: '最近 1 分钟 214 次，上限 120' },
    ],
    signals: [
      { key: 'ip_blocklist', label: 'IP 在黑名单', weight: 80, hit: true },
      { key: 'rate_ip', label: 'IP 请求过快', weight: 25, hit: true },
      { key: 'token_valid', label: '持有有效令牌', weight: -40, hit: false },
    ],
  },
  {
    stages: [
      { stage: 'token', verdict: 'fail', summary: '没有令牌' },
      { stage: 'scoring', verdict: 'challenge', summary: '风险分 78，需要交互验证' },
    ],
    signals: [
      { key: 'headless', label: '无头浏览器特征', weight: 45, hit: true },
      { key: 'automation', label: '自动化工具痕迹', weight: 40, hit: true },
      { key: 'no_behavior', label: '没有任何操作行为', weight: 20, hit: true },
      { key: 'pow_valid', label: '工作量证明有效', weight: -10, hit: false },
    ],
  },
  {
    stages: [{ stage: 'rules', verdict: 'block', summary: '命中蜜罐路径 /.env' }],
    signals: [{ key: 'honeypot', label: '访问了蜜罐路径', weight: 100, hit: true }],
  },
];

function attack(ts: Date): Record<string, unknown> {
  const path = pick(ATTACK_PATHS);
  const honeypot = path === '/.env' || path === '/wp-login.php' || path === '/phpmyadmin/' || path === '/admin.php';
  const roll = honeypot ? 0 : rand();
  const ip = attackIp();
  if (roll < 0.55) {
    const trace = honeypot ? ATTACK_TRACES[2] : ATTACK_TRACES[0];
    return base(ts, ip, {
      action: 'block',
      reasons: honeypot ? ['R_HONEYPOT'] : rand() < 0.6 ? ['R_IP_BLOCKLIST', 'R_RATE_IP'] : ['R_SCORE_BLOCK', 'R_HEADLESS', 'R_NO_BEHAVIOR'],
      score: int(88, 99),
      hasToken: false,
      ua: pick(BOT_UA),
      status: 403,
      path,
      bytes: 512,
      asn: pick(['AS14061', 'AS16509', 'AS4134']),
      trace,
    });
  }
  if (roll < 0.85) {
    return base(ts, ip, { action: 'silent', reasons: ['R_NO_TOKEN', 'R_RATE_IP', 'R_HEADERS_IMPLAUSIBLE'], score: int(28, 48), hasToken: false, ua: pick(BOT_UA), status: 200, path, bytes: 1800, trace: ATTACK_TRACES[1] });
  }
  return base(ts, ip, { action: 'interactive', reasons: ['R_NO_TOKEN', 'R_HEADLESS', 'R_NO_BEHAVIOR'], score: int(66, 86), hasToken: false, ua: pick(BOT_UA), status: 200, path, bytes: 2400, trace: ATTACK_TRACES[1] });
}

function challengeEvent(ts: Date, ip: string, ok: boolean): Record<string, unknown> {
  const type = ok ? pick(['silent', 'light', 'interactive']) : pick(['light', 'interactive']);
  return {
    ts: ts.toISOString(),
    kind: 'challenge',
    mode: 'protect',
    action: 'challenge',
    ip,
    asn: pick(ASNS),
    country: pick(COUNTRIES),
    ua: pick(ok ? HUMAN_UA : BOT_UA),
    reasons: ok ? [] : ['R_NO_BEHAVIOR', 'R_POW_INVALID'],
    score: ok ? int(10, 40) : int(70, 95),
    challenge: { type, outcome: ok ? 'passed' : rand() < 0.85 ? 'failed' : 'timeout', ms: ok ? int(380, 6200) : int(900, 15000), attempts: int(1, 3) },
    bytes: 0,
  };
}

function traffic(siteId: string, observe: boolean, attackFromMinute: number | null): unknown[] {
  const events: unknown[] = [];
  const now = Date.now();
  const totalMinutes = HOURS * 60;
  for (let m = totalMinutes; m >= 0; m -= 1) {
    const minuteStart = now - m * 60_000;
    const hourOfDay = new Date(minuteStart).getHours();
    // 白天多、夜里少，像真实流量。
    const load = 0.35 + 0.65 * Math.sin(((hourOfDay - 6 + 24) % 24) / 24 * Math.PI);
    const humans = int(Math.round(4 * load), Math.round(14 * load));
    for (let i = 0; i < humans; i += 1) {
      const ts = new Date(minuteStart - int(0, 59_000));
      events.push(observe ? normalObserve(ts) : normalProtect(ts));
      if (!observe && rand() < 0.08) events.push(challengeEvent(new Date(ts.getTime() + int(400, 5000)), humanIp(), true));
    }
    if (!observe && attackFromMinute !== null && m <= attackFromMinute && m >= 1) {
      const surging = m <= 6;
      const count = surging ? int(46, 64) : int(26, 42);
      for (let i = 0; i < count; i += 1) {
        const ts = new Date(minuteStart - int(0, 59_000));
        events.push(attack(ts));
        if (rand() < 0.14) events.push(challengeEvent(new Date(ts.getTime() + int(500, 4000)), attackIp(), false));
      }
    }
  }
  // 最近的 5 分钟：制造「疑似攻击中」。
  if (!observe && attackFromMinute !== null) {
    for (let i = 0; i < 24; i += 1) events.push(attack(new Date(now - int(5_000, 280_000))));
    for (let i = 0; i < 5; i += 1) events.push(normalProtect(new Date(now - int(5_000, 280_000))));
  }
  void siteId;
  return events.sort((a, b) => String((a as { ts: string }).ts).localeCompare(String((b as { ts: string }).ts)));
}

async function main(): Promise<void> {
  const started = Date.now();
  const login = await api('POST', '/api/v1/auth/login', { email: EMAIL, password: PASSWORD });
  if (login.status !== 200) throw new Error(`登录失败：${login.status} ${JSON.stringify(login.json)}。确认 API 已启动，且 bootstrap 账号密码一致。`);

  const siteWeb = await ensureSite({ name: '官网', hostnames: ['www.example.com', 'example.com'], origin: { url: 'https://demo-web.traesite.cn' }, initialMode: 'observe' });
  const siteShop = await ensureSite({ name: '商城 API', hostnames: ['api.shop.example.com', 'shop.example.com'], origin: { url: 'https://demo-shop.traesite.cn' }, initialMode: 'protect' });
  await ensureSite({ name: '刚上线的活动页', hostnames: ['promo.example.com'], initialMode: 'observe' });

  const web = traffic(siteWeb, true, null);
  const shop = traffic(siteShop, false, 40);
  console.log(`官网 ${web.length} 条事件，商城 API ${shop.length} 条事件`);
  await ingest(siteWeb, web);
  await ingest(siteShop, shop);
  console.log(`灌数完成，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
