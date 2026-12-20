import type { HTTPMethods, InjectOptions, LightMyRequestResponse } from 'fastify';
import assert from 'node:assert/strict';
import type { CreateSiteResult, IngestEvent } from '@mshield/protocol';
import http from 'node:http';
import { verifyOriginSignature } from '../src/lib/crypto';
import { createTestContext, BROWSER_HEADERS, visitorHeaders, type TestAccount, type TestContext } from '../src/testkit';

export { createTestContext, visitorHeaders, BROWSER_HEADERS };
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
