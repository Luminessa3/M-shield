import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CLEARANCE_COOKIE, ORIGIN_SIGNATURE_HEADER } from '@mshield/protocol';
import { signOriginRequest } from '../lib/crypto';
import type { ShieldServices } from './services';
import type { Visitor } from './visitor';

/**
 * 回源：把访客的请求原样转给源站，再把源站的响应流回去。
 * 直接用 node:http / node:https，请求头和响应头都只做最小必要的改动，请求体和响应体一个字节都不碰。
 */

export type OriginFailure = 'connect' | 'timeout' | 'aborted' | 'protocol';

export class OriginError extends Error {
  constructor(
    message: string,
    readonly kind: OriginFailure,
  ) {
    super(message);
    this.name = 'OriginError';
  }
}

/** 把 Node 的网络错误变成一句能看懂的话：错误码、系统调用、主机名。 */
function describeErrno(err: NodeJS.ErrnoException & { hostname?: string }): string {
  return [err.code, err.syscall, err.hostname, err.message].filter(Boolean).join(' ');
}

/** 回源失败的原因，记进事件、也写进日志。没有它，线上只能看到「连不上源站」，查不出为什么。 */
export function describeOriginError(err: unknown): string {
  return err instanceof OriginError ? `${err.kind}: ${err.message}` : describeErrno(err as NodeJS.ErrnoException);
}

/** 逐跳的头：只管这一次连接，不能往下一跳传。 */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection']);

function makeHttpAgent(): http.Agent {
  // 空闲连接留着复用；60 秒没用上就关掉，不占源站的连接数。
  return new http.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 256, timeout: 60_000 });
}

/** 额外信任的 CA 证书（PEM 内容）。源站用的是私有 CA 签的证书时，由 MESHIELD_ORIGIN_CA_FILE 配进来；不配就只信任系统自带的根证书。 */
let extraCa: string | undefined;

function makeHttpsAgent(): https.Agent {
  // 必须是 https.Agent：它负责建 TLS 连接。传 http.Agent 进去的话连接不会握手，请求会一直挂到超时。
  // 2026-12-20 线上首次部署就是这样：所有本地测试用的源站都是 http，到了线上对着 https 的源站全部 502。
  return new https.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 256, timeout: 60_000, ...(extraCa ? { ca: [extraCa] } : {}) });
}

const agents = { http: makeHttpAgent(), https: makeHttpsAgent() };

/** 设定额外信任的 CA。服务启动时调一次；已有的空闲连接会被关掉，之后的回源用新的信任列表。 */
export function setOriginCa(pem: string | null | undefined): void {
  extraCa = pem ?? undefined;
  agents.https.destroy();
  agents.https = makeHttpsAgent();
}

export interface OriginRequestInit {
  method: string;
  headers: http.OutgoingHttpHeaders;
  body: Readable | null;
  headersTimeoutMs: number;
  bodyIdleMs: number;
}

/** 发出请求，等到源站的响应头回来。之后响应体还在 res 里，由调用方读。 */
export function requestOrigin(url: URL, init: OriginRequestInit): Promise<IncomingMessage> {
  const secure = url.protocol === 'https:';
  const client = secure ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown, kind: OriginFailure): void => {
      if (settled) return;
      settled = true;
      reject(err instanceof OriginError ? err : new OriginError(describeErrno(err as NodeJS.ErrnoException), kind));
    };
    const req = client.request(
      url,
      { method: init.method, headers: init.headers, agent: secure ? agents.https : agents.http, servername: url.hostname },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        res.setTimeout(init.bodyIdleMs, () => res.destroy(new OriginError('源站响应中途断开', 'timeout')));
        resolve(res);
      },
    );
    // 等响应头的超时。边缘 30 秒会断开，所以这个值必须比它短。
    req.setTimeout(init.headersTimeoutMs, () => {
      req.destroy(new OriginError(`源站 ${url.hostname} 在 ${Math.round(init.headersTimeoutMs / 1000)} 秒内没有响应`, 'timeout'));
      fail(new OriginError(`源站 ${url.hostname} 在 ${Math.round(init.headersTimeoutMs / 1000)} 秒内没有响应`, 'timeout'), 'timeout');
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      const kind: OriginFailure = err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT' ? 'timeout' : err.code === 'ECONNRESET' && settled ? 'aborted' : 'connect';
      fail(new OriginError(describeErrno(err), kind), kind);
    });
    if (init.body) {
      init.body.on('error', () => req.destroy(new OriginError('访客中断了上传', 'aborted')));
      // 访客端断开时，request 流会被关闭；这会让源站那边的请求也以错误结束，正是想要的。
      req.on('close', () => init.body?.destroy());
      init.body.pipe(req);
    } else {
      req.end();
    }
  });
}

/** 从 Cookie 头里把防护盾自己的通行令牌摘掉，别把它带给源站。 */
export function stripClearanceCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const rest = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(`${CLEARANCE_COOKIE}=`));
  return rest.length > 0 ? rest.join('; ') : undefined;
}

export interface ForwardContext {
  origin: URL;
  originKey: string;
  originKeyId: string;
  siteKey: string;
  /** 访客的真实 IP。认不出时为 null。 */
  clientIp: string | null;
  /** 通行令牌的验证等级，只做记录。没有令牌时为 null。 */
  level: string | null;
  /** 源站要求的签名：方法、路径、时间。 */
  pathWithQuery: string;
  now: number;
}

/** 给源站的请求头。去掉逐跳头和我们自己的头，补上访客 IP、来源和签名。 */
export function buildOriginHeaders(req: FastifyRequest, ctx: ForwardContext): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const key = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(key) || key === 'host' || key === 'expect' || key === 'cookie') continue;
    if (key.startsWith('x-mshield') || key === 'x-forwarded-for' || key === 'x-forwarded-host' || key === 'x-forwarded-proto' || key === 'x-real-ip') continue;
    out[key] = value;
  }
  out.host = ctx.origin.host;
  out['x-forwarded-for'] = ctx.clientIp ?? 'unknown';
  out['x-forwarded-host'] = req.headers.host ?? '';
  out['x-forwarded-proto'] = 'https';
  if (ctx.clientIp) out['x-real-ip'] = ctx.clientIp;
  out['x-mshield-site'] = ctx.siteKey;
  out['x-mshield-verification'] = ctx.level ?? 'none';
  out[ORIGIN_SIGNATURE_HEADER] = signOriginRequest(ctx.originKey, req.method, ctx.pathWithQuery, ctx.originKeyId, ctx.now);
  const cookie = stripClearanceCookie(req.headers.cookie);
  if (cookie) out.cookie = cookie;
  return out;
}

/** 给访客的响应头。去掉逐跳头，其余原样透传，Set-Cookie 有几个就传几个。 */
export function buildClientHeaders(res: IncomingMessage): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(res.headers)) {
    const key = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(key)) continue;
    out[key] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return out;
}

/** 源站出错了：给访客一个简短、不下缓存的说明。502 是源站连不上，504 是源站太慢。 */
export function sendOriginError(reply: FastifyReply, err: unknown): { status: 502 | 504; message: string } {
  const timeout = err instanceof OriginError && (err.kind === 'timeout' || err.kind === 'aborted');
  const status = timeout ? 504 : 502;
  const message = timeout ? '源站响应超时，请稍后重试。' : '暂时无法连接到源站，请稍后重试。';
  reply.header('cache-control', 'no-store').header('retry-after', '5');
  reply.code(status).type('text/plain; charset=utf-8').send(`M-Shield: ${message}\n`);
  return { status, message };
}

/** 整站代理的事件里记的访客信息。 */
export type { Visitor };
