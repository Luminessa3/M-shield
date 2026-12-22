import type { HTTPMethods, InjectOptions, LightMyRequestResponse } from 'fastify';
import assert from 'node:assert/strict';
import type { CreateSiteResult, IngestEvent } from '@mshield/protocol';
import http from 'node:http';
import { verifyOriginSignature } from '../src/lib/crypto';
import type { PlatformSettings } from '../src/modules/platform';
import { getPlatformSettings } from '../src/modules/platform';
import { createTestContext, BROWSER_HEADERS, visitorHeaders, ipHeaders, freshIp, codeFromMail, TEST_EMAIL, TEST_SITE_LIMIT, type TestAccount, type TestContext } from '../src/testkit';

export { createTestContext, visitorHeaders, BROWSER_HEADERS, ipHeaders, freshIp, codeFromMail, TEST_EMAIL, TEST_SITE_LIMIT };
export type { TestAccount, TestContext };

/** 发一个模拟请求。Fastify 的类型里 inject() 的返回值是个花哨的交叉类型，这里统一成普通的 Promise。 */
function send(ctx: TestContext, opts: InjectOptions): Promise<LightMyRequestResponse> {
  return ctx.app.inject(opts) as unknown as Promise<LightMyRequestResponse>;
}

function withPayload(opts: InjectOptions, payload: unknown): InjectOptions {
  return payload === undefined ? opts : { ...opts, payload: payload as InjectOptions['payload'] };
}

/** 以登录账号的身份调控制台接口。 */
export async function api(ctx: TestContext, account: TestAccount, method: HTTPMethods, url: string, payload?: unknown): Promise<LightMyRequestResponse> {
  return send(ctx, withPayload({ method, url, headers: { cookie: account.cookie } }, payload));
}

/**
 * 不带登录，调公开接口（登录、注册、验证码这些）。默认每次换一个新的访客 IP：
 * 这些接口按 IP 限速，不换 IP 的话一个用例里的几次请求就会把后面的用例挡住。要测限速时自己传 ip。
 */
export async function anon(ctx: TestContext, method: HTTPMethods, url: string, payload?: unknown, ip?: string): Promise<LightMyRequestResponse> {
  return send(ctx, withPayload({ method, url, headers: ipHeaders(ip) }, payload));
}

/** 从错误响应里取出错误码。 */
export function errorCode(res: LightMyRequestResponse): string {
  return (res.json<{ error?: { code?: string } }>().error?.code) ?? '';
}

/** 现在的平台设置。 */
export function platformSettings(ctx: TestContext): Promise<PlatformSettings> {
  return getPlatformSettings(ctx.db);
}

/**
 * 直接改平台设置（不走管理接口）。给只关心「设置现在是什么」的用例用；
 * 改设置的接口本身在 admin.test.ts 里测。
 */
export async function setPlatformSettings(ctx: TestContext, patch: Partial<PlatformSettings>): Promise<void> {
  const columns = { registrationOpen: 'registration_open', inviteRequired: 'invite_required', inviteCode: 'invite_code', defaultSiteLimit: 'default_site_limit' } as const;
  for (const [field, column] of Object.entries(columns) as [keyof typeof columns, string][]) {
    const value = patch[field];
    if (value !== undefined) await ctx.db.query('INSERT INTO platform_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [column, JSON.stringify(value)]);
  }
}

export interface AuditRow {
  account_id: string;
  user_id: string | null;
  site_id: string | null;
  action: string;
  target: string | null;
  meta: unknown;
}

/** 某一类动作的审计记录，按写入顺序。actionPrefix 例如 'admin.user.'。 */
export async function auditRows(ctx: TestContext, actionPrefix: string): Promise<AuditRow[]> {
  const { rows } = await ctx.db.query<AuditRow>('SELECT account_id, user_id, site_id, action, target, meta FROM audit_log WHERE action LIKE $1 ORDER BY id', [`${actionPrefix}%`]);
  return rows;
}

/** 不带登录，调内部接口。 */
export async function internal(ctx: TestContext, method: HTTPMethods, url: string, payload?: unknown, token: string | null = ctx.config.ingestToken): Promise<LightMyRequestResponse> {
  return send(ctx, withPayload({ method, url, headers: token === null ? {} : { authorization: `Bearer ${token}` } }, payload));
}

export function body<T>(res: LightMyRequestResponse): T {
  return res.json<T>();
}

export async function createSite(ctx: TestContext, account: TestAccount, payload: Record<string, unknown> = {}): Promise<CreateSiteResult> {
  const res = await api(ctx, account, 'POST', '/api/v1/sites', {
    name: `站点-${Math.random().toString(36).slice(2, 8)}`,
    hostnames: [`${Math.random().toString(36).slice(2, 10)}.example.com`],
    ...payload,
  });
  assert.equal(res.statusCode, 201, res.body);
  return body<CreateSiteResult>(res);
}

export async function ingest(ctx: TestContext, siteId: string, events: IngestEvent[]): Promise<number> {
  const res = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId, events });
  assert.equal(res.statusCode, 200, res.body);
  return body<{ accepted: number }>(res).accepted;
}

let eventSeq = 0;

/** 一条看起来正常、已持令牌的请求事件。字段都可以覆盖。 */
export function ev(partial: Partial<IngestEvent> = {}): IngestEvent {
  eventSeq += 1;
  return {
    ts: new Date().toISOString(),
    kind: 'request',
    mode: 'protect',
    action: 'pass',
    reasons: ['R_TOKEN_VALID'],
    score: 5,
    ip: `203.0.113.${(eventSeq % 200) + 1}`,
    asn: 'AS64500',
    country: 'CN',
    method: 'GET',
    path: '/',
    status: 200,
    ua: 'Mozilla/5.0 (test) Chrome/120',
    hasToken: true,
    bytes: 1000,
    ...partial,
  };
}

export interface OriginRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeOrigin {
  url: string;
  keyId: string;
  /** 当前用来验签的密钥。建站后要用接口返回的密钥覆盖。 */
  secret: string;
  /** 收到的请求里，哪些带了有效签名。 */
  seen: boolean[];
  /** 最后一次收到的请求。 */
  last: OriginRequest | null;
  /** 收到的请求总数。 */
  count: number;
  /** 自定义处理。设了之后由它接管响应；为 null 时按 verify 的规则回应。 */
  handler: ((req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) | null;
  close: () => Promise<void>;
}

/**
 * 起一个本机的假源站。verify 为 true 时校验网关签名：签名有效返回 200，否则 403。
 * 为 false 时对谁都返回 200，模拟没装校验中间件的源站。
 */
export async function startFakeOrigin(verify: boolean): Promise<FakeOrigin> {
  const origin: FakeOrigin = {
    url: '',
    keyId: 'key_test01',
    secret: '',
    seen: [],
    last: null,
    count: 0,
    handler: null,
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const header = req.headers['x-mshield-signature'];
      const signed = typeof header === 'string' && verifyOriginSignature({ header, secret: origin.secret, method: req.method ?? 'GET', pathWithQuery: req.url ?? '/' }).ok;
      origin.seen.push(signed);
      origin.count += 1;
      origin.last = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body };
      if (origin.handler) {
        origin.handler(req, res, body);
        return;
      }
      res.writeHead(verify && !signed ? 403 : 200, { 'content-type': 'text/plain' });
      res.end(verify && !signed ? 'forbidden' : 'ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('假源站没有拿到端口');
  origin.url = `http://127.0.0.1:${address.port}`;
  origin.close = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return origin;
}

/** 轮询等待条件成立，最多等 timeoutMs。 */
export async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('等待超时');
}
