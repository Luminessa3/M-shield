import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { clientIpFromHeaders } from '@mshield/shield-core';
import { timingSafeEqual } from 'node:crypto';
import type { Config } from '../config';
import type { Db } from '../db/db';
import { AppError } from '../lib/errors';
import { getSession, isAdmin, type AuthContext, type SessionMeta } from '../modules/auth';
import type { Mailer } from '../modules/email';
import type { ShieldServices } from '../shield/services';

declare module 'fastify' {
  interface FastifyRequest {
    /** 当前请求的登录会话。没登录或不是 /api/ 下的路由时为 null。 */
    auth: AuthContext | null;
  }
  interface FastifyInstance {
    config: Config;
    db: Db;
    /** 防护盾的服务对象：站点缓存、事件记录器、验证引擎的依赖。 */
    shield: ShieldServices;
    /** 发信服务。注册验证码和找回密码的邮件从它发出去；configured 为 false 时这些功能按「邮件未配置」处理。 */
    email: Mailer;
  }
}

export const SESSION_COOKIE = 'mshield_sid';
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** http://localhost:xxxx、http://127.0.0.1:xxxx 这类本机回环地址。 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1';
  } catch {
    return false;
  }
}

/**
 * 这个来源是否被允许带 Cookie 发写请求。
 * 生产环境和测试环境只认配置里的白名单；开发模式额外放行本机回环地址，
 * 这样本地换端口调试不用每次改配置。开发模式下服务默认只监听 127.0.0.1。
 */
export function isAllowedOrigin(origin: string, config: Pick<Config, 'corsOrigins' | 'env'>): boolean {
  if (config.corsOrigins.includes(origin)) return true;
  return config.env === 'development' && isLoopbackOrigin(origin);
}

/** 这次请求自己所在的源：协议取 X-Forwarded-Proto（在反向代理后面时由代理写入），没有就看连接是否加密。 */
export function requestOrigin(req: FastifyRequest): string {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim();
  const proto = forwarded || ((req.raw.socket as { encrypted?: boolean } | undefined)?.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers.host ?? ''}`;
}

/**
 * 请求里带的 Origin 是不是就是请求自己的源。同源的写请求天然可信，不用进白名单：
 * 控制台和接口部署在同一个站点时，站长不用再把自己的域名填进 CORS 白名单。
 */
export function isSameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  return origin !== undefined && origin === requestOrigin(req);
}

/**
 * 控制台接口（/api/ 下）的跨域处理。访客的浏览器调用的防护盾接口在 shield/api.ts 里另有一套（全开，不带 Cookie）。
 * 为什么不用 @fastify/cors：它对预检请求的处理是全局的，会把防护盾接口的预检也按控制台的白名单拦下来。
 */
export function handleConsoleCors(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply): boolean {
  if (!req.url.startsWith('/api/')) return false;
  const origin = req.headers.origin;
  const allowed = origin !== undefined && (isSameOrigin(req) || isAllowedOrigin(origin, app.config));
  if (allowed) {
    reply.header('access-control-allow-origin', origin).header('vary', 'Origin').header('access-control-allow-credentials', 'true');
  }
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined) {
    if (origin !== undefined && !allowed) throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源不被允许');
    reply
      .header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      .header('access-control-allow-headers', String(req.headers['access-control-request-headers'] ?? 'content-type'))
      .header('access-control-max-age', '600');
    reply.code(204).send();
    return true;
  }
  return false;
}

/** 解析登录会话，并做来源检查。挂在所有请求上，但只处理 /api/ 开头的路由。 */
export async function registerAuthHooks(app: FastifyInstance): Promise<void> {
  app.decorateRequest('auth', null);
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (handleConsoleCors(app, req, reply)) return;
    if (MUTATING_METHODS.has(req.method)) {
      // Cookie 已经是 SameSite=Lax，这里再做一层：浏览器发来的写请求，来源必须是同一个源，或者在白名单里。
      const origin = req.headers.origin;
      if (origin && !isSameOrigin(req) && !isAllowedOrigin(origin, app.config)) {
        throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源不被允许');
      }
    }
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return;
    req.auth = await getSession(app.db, token);
  });
}

/** 给需要登录的路由用。 */
export const requireAuth: preHandlerHookHandler = async (req) => {
  if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', '请先登录');
};

/** 给系统管理（/api/v1/admin/…）的路由用。没登录是 401，登录了但不是系统管理员是 403。 */
export const requireAdmin: preHandlerHookHandler = async (req) => {
  if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', '请先登录');
  if (!isAdmin(req.auth.user)) throw new AppError(403, 'FORBIDDEN', '需要系统管理员权限');
};

/**
 * 这次请求的访客 IP。在反向代理后面时按配置的可信跳数从 X-Forwarded-For 里取（逻辑见 shield-core 的 clientIpFromHeaders）。
 * 认不出时返回 null：会话记录里就空着，限速那边由调用方自己兜底。
 */
export function clientIpOf(req: FastifyRequest): string | null {
  return clientIpFromHeaders(req.headers, req.raw.socket?.remoteAddress ?? null, { trustedHops: req.server.config.shield.trustedHops })?.ip ?? null;
}

/** 建会话时记下的「从哪登录的」。 */
export function sessionMetaOf(req: FastifyRequest): SessionMeta {
  const ua = req.headers['user-agent'];
  return { ip: clientIpOf(req), userAgent: typeof ua === 'string' ? ua : null };
}

/** 给网关调用的内部路由用：校验 Bearer 令牌。 */
export const requireInternal: preHandlerHookHandler = async (req) => {
  const presented = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${req.server.config.ingestToken}`);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    throw new AppError(401, 'UNAUTHORIZED', '内部令牌无效');
  }
};

export function setSessionCookie(reply: FastifyReply, token: string, config: Config): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: Math.floor(config.sessionTtlHours * 3600),
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function authOf(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', '请先登录');
  return req.auth;
}
