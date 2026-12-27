import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_EMAIL_API_URL, type Config } from './config';
import { prepareDatabaseUrl, type Db } from './db/db';
import { createUserWithAccount } from './modules/auth';
import { MemoryMailer, type EmailMessage } from './modules/email';
import { DEFAULT_WALLPAPER_SOURCE } from './modules/assets/wallpaper';
import { buildServer } from './server';
import pg from 'pg';

/**
 * 测试夹具：内存数据库 + 两个互不相干的账号。
 * 账号 A 由启动时的 bootstrap 创建（所以它是系统管理员），账号 B 直接写库创建，是普通用户，用来验证数据隔离和权限。
 * 平台默认的站点上限在这里调得很大：别的用例只关心站点本身，不该被名额绊住。上限的逻辑在 admin.test.ts 里单独验证。
 */

export interface TestAccount {
  email: string;
  password: string;
  userId: string;
  accountId: string;
  /** 登录后的 Cookie 请求头，直接放进 headers.cookie。 */
  cookie: string;
}

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  config: Config;
  a: TestAccount;
  b: TestAccount;
  /** 用给定账号重新登录，返回新的 Cookie。 */
  login: (email: string, password: string) => Promise<string>;
  /** 网关调用内部接口时用的请求头。 */
  internalHeaders: () => Record<string, string>;
  /** 到目前为止发出去的邮件（测试环境的发信实现把它们留在内存里）。 */
  mails: () => EmailMessage[];
  close: () => Promise<void>;
}

export const TEST_PASSWORD_A = 'correct-horse-battery';
export const TEST_PASSWORD_B = 'battery-staple-horse';
export const TEST_BUILD = 'testbuild';

/** 让邮件服务「看起来配置好了」的一组配置。测试环境不会真的去发，邮件落在内存里。 */
export const TEST_EMAIL = { apiUrl: 'https://emailthing.test/api/v0/send', apiToken: 'et_test_token', from: 'M-Shield <noreply@mshield.test>' };

/** 浏览器打开页面时的请求头。认得出访客 IP、没有程序库痕迹的那种。 */
export const BROWSER_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'x-real-ip': '150.139.140.77',
  'x-envoy-external-address': '10.97.94.208',
};

/** 把访客 IP 包装成 trae-deploy 边缘会给的请求头形态。 */
export function visitorHeaders(ip: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const out: Record<string, string> = { ...BROWSER_HEADERS, 'x-forwarded-for': `${ip}, 150.139.140.77, 10.97.94.208`, ...Object.fromEntries(Object.entries(extra).filter((pair): pair is [string, string] => pair[1] !== undefined)) };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete out[k];
  return out;
}

let ipSeq = 0;

/** 一个还没用过的访客 IP（198.51.100.0/24 是文档专用的测试网段）。 */
export function freshIp(): string {
  ipSeq += 1;
  return `198.51.${Math.floor(ipSeq / 250) % 250}.${(ipSeq % 250) + 1}`;
}

/**
 * 让模拟请求看起来是从某个 IP 发来的：反向代理会在 X-Forwarded-For 右边固定追加两跳（见 shield-core 的 clientIpFromHeaders）。
 * 测试里发出去的请求本来认不出访客 IP，按 IP 的限速会把它们全算成同一个人，所以调公开接口时都带上这个头。
 */
export function ipHeaders(ip = freshIp()): Record<string, string> {
  return { 'x-forwarded-for': `${ip}, 150.139.140.77, 10.97.94.208` };
}

/** 从验证码邮件的正文里取出六位数字验证码。 */
export function codeFromMail(mail: EmailMessage): string {
  const m = /(\d{6})/.exec(mail.text);
  if (!m?.[1]) throw new Error('邮件里没有找到六位数字验证码');
  return m[1];
}

/**
 * 在临时目录里放一份最小的题目素材包和脚本目录。
 * 图片文件只是一个占位的 PNG：服务端出题只读索引，不解码图片。
 */
export function makeAssetDirs(): { assetsDir: string; clientDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'mshield-test-'));
  const assetsDir = join(root, 'assets');
  const clientDir = join(root, 'client');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  mkdirSync(join(assetsDir, 'puzzles'), { recursive: true });
  mkdirSync(join(assetsDir, 'glyphs'), { recursive: true });
  const backgrounds = Array.from({ length: 4 }, (_, b) => {
    writeFileSync(join(assetsDir, 'puzzles', `bg${b}.png`), png);
    return {
      id: `bg${b}`,
      file: `bg${b}.png`,
      w: 520,
      h: 260,
      pieces: [90, 210, 330].map((x, p) => {
        writeFileSync(join(assetsDir, 'puzzles', `bg${b}-p${p}.png`), png);
        return { id: `bg${b}-p${p}`, file: `bg${b}-p${p}.png`, x, y: 80 + p * 20, w: 64, h: 64 };
      }),
    };
  });
  const chars = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光';
  const glyphs = [...chars].map((char, i) => {
    writeFileSync(join(assetsDir, 'glyphs', `g${i}.png`), png);
    return { id: `g${i}`, file: `g${i}.png`, char };
  });
  writeFileSync(join(assetsDir, 'puzzles', 'index.json'), JSON.stringify({ version: 'test', backgrounds }));
  writeFileSync(join(assetsDir, 'glyphs', 'index.json'), JSON.stringify({ version: 'test', glyphs }));
  mkdirSync(join(clientDir, 'v', TEST_BUILD), { recursive: true });
  writeFileSync(join(clientDir, 'build.json'), JSON.stringify({ build: TEST_BUILD }));
  writeFileSync(join(clientDir, 'v', TEST_BUILD, 'shield-page.js'), '/* test build */');
  writeFileSync(join(clientDir, 'shield-page.js'), '/* latest */');
  return { assetsDir, clientDir };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  const dirs = makeAssetDirs();
  return {
    env: 'test',
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    // 设了 MESHIELD_TEST_DATABASE_URL 就对着一个外部 Postgres 跑（见 scripts/test-on-postgres.mjs），否则用进程内的库。
    database: process.env.MESHIELD_TEST_DATABASE_URL ? { mode: 'postgres', url: process.env.MESHIELD_TEST_DATABASE_URL, pgliteDir: ':memory:' } : { mode: 'pglite', pgliteDir: ':memory:' },
    masterKey: randomBytes(32),
    masterKeyIsDevFallback: false,
    ingestToken: 'test-ingest-token',
    corsOrigins: ['http://console.test'],
    cookieSecure: false,
    trustProxy: false,
    sessionTtlHours: 1,
    bootstrap: { email: 'a@example.com', password: TEST_PASSWORD_A },
    egressDailyLimitBytes: 10_737_418_240,
    // 测试里源站是本机起的假服务。
    allowPrivateOrigins: true,
    wallpaper: {
      apiUrl: DEFAULT_WALLPAPER_SOURCE.apiUrl,
      allowedImageHosts: [...DEFAULT_WALLPAPER_SOURCE.allowedImageHosts],
      maxImageBytes: DEFAULT_WALLPAPER_SOURCE.maxImageBytes,
    },
    shield: {
      trustedHops: 2,
      publicUrl: 'https://shield.test',
      clientDir: dirs.clientDir,
      assetsDir: dirs.assetsDir,
      geoDir: null,
      originHeadersTimeoutMs: 3_000,
      originBodyIdleMs: 3_000,
      originCaFile: null,
      maintenanceIntervalMs: 0,
    },
    events: { retentionDays: 30, maxPerSite: 200_000, rollupRetentionDays: 400 },
    consoleDir: join(dirs.clientDir, 'no-console'),
    email: { apiUrl: DEFAULT_EMAIL_API_URL, apiToken: '', from: '' },
    ...overrides,
  };
}

/** 测试里用的站点上限：足够大，别的用例不会撞上。 */
export const TEST_SITE_LIMIT = 1000;

/**
 * 外部 Postgres 上，同一个测试文件里的多个测试上下文共用同一个测试库（进程内库每次都是全新的）。
 * 给每个上下文一个自己的 schema，并让它的所有连接默认用这个 schema：业务 SQL 和迁移脚本都不带 schema 前缀，
 * 所以上下文之间互相看不见，效果等同「一个全新的库」，而且两个上下文可以同时活着。
 * 2026-12-22 在真库上跑测试时发现：共用一个库时，第二个上下文种测试账号撞唯一约束、第一个上下文的会话被冲掉。
 * 只对专门的测试库这么做：库名不是 mshield_test 就拒绝执行。
 */
async function isolateTestDatabase(url: string): Promise<string> {
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!/^mshield_test/.test(name)) throw new Error(`拒绝在数据库「${name}」里建测试用的 schema：只有专门的测试库（mshield_test）才行`);
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const client = new pg.Client({ connectionString: prepareDatabaseUrl(url) });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
  } finally {
    await client.end();
  }
  // options 是 PostgreSQL 客户端启动参数：每个连接一开始就把默认 schema 设成自己的。
  const isolated = new URL(prepareDatabaseUrl(url));
  isolated.searchParams.set('options', `-c search_path=${schema}`);
  return isolated.toString();
}

export async function createTestContext(overrides: Partial<Config> = {}): Promise<TestContext> {
  const config = testConfig(overrides);
  if (config.database.mode === 'postgres' && config.database.url) config.database.url = await isolateTestDatabase(config.database.url);
  const { app, db } = await buildServer(config, { logger: false });
  await db.query(`UPDATE platform_settings SET value = $1::jsonb WHERE key = 'default_site_limit'`, [JSON.stringify(TEST_SITE_LIMIT)]);

  const login = async (email: string, password: string): Promise<string> => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password }, headers: ipHeaders() });
    const cookie = res.cookies[0];
    if (res.statusCode !== 200 || !cookie) throw new Error(`测试账号登录失败：${res.statusCode} ${res.body}`);
    return `${cookie.name}=${cookie.value}`;
  };

  const userB = await createUserWithAccount(db, { email: 'b@example.com', password: TEST_PASSWORD_B });

  const a: TestAccount = {
    email: 'a@example.com',
    password: TEST_PASSWORD_A,
    userId: (await userIdOf(db, 'a@example.com')) ?? '',
    accountId: (await accountIdOf(db, 'a@example.com')) ?? '',
    cookie: await login('a@example.com', TEST_PASSWORD_A),
  };
  const b: TestAccount = {
    email: userB.user.email,
    password: TEST_PASSWORD_B,
    userId: userB.user.id,
    accountId: userB.account.id,
    cookie: await login('b@example.com', TEST_PASSWORD_B),
  };

  return {
    app,
    db,
    config,
    a,
    b,
    login,
    internalHeaders: () => ({ authorization: `Bearer ${config.ingestToken}` }),
    mails: () => (app.email instanceof MemoryMailer ? app.email.sent : []),
    close: async () => {
      await app.close();
      const root = config.shield.assetsDir;
      try {
        rmSync(join(root, '..'), { recursive: true, force: true });
      } catch {
        // 临时目录清不掉不影响测试结果。
      }
    },
  };
}

async function userIdOf(db: Db, email: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  return rows[0]?.id ?? null;
}

async function accountIdOf(db: Db, email: string): Promise<string | null> {
  const { rows } = await db.query<{ account_id: string }>('SELECT account_id FROM users WHERE email = $1', [email]);
  return rows[0]?.account_id ?? null;
}
