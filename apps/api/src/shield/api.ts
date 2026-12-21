import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { CLEARANCE_COOKIE, CaptchaChallengeBody, CaptchaVerifyBody, SiteKey, SiteverifyBody, ShieldStartBody, ShieldVerifyBody } from '@mshield/protocol';
import { beginCaptcha, beginShield, siteverify, verifyCaptcha, verifyShield } from './engine';
import { pageHeaders, renderChallengePage, renderInfoPage, type PageConfig } from './page';
import type { ShieldServices } from './services';
import type { SiteRuntime } from './store';
import { visitorFromRequest, type HeaderMap } from './visitor';

/**
 * 访客的浏览器直接调用的公开接口，以及托管的挑战页。
 *
 * 这些接口不带 Cookie、跨域调用，靠 siteKey 识别站点。所以：
 *   - CORS 全开（*），但没有 Cookie 参与，不构成跨站请求伪造的面；
 *   - 一律 no-store；
 *   - 认不出访客 IP 时按「未知」处理，限速退化为按 UA 哈希计。
 */

export function visitorOf(svc: ShieldServices, req: FastifyRequest) {
  const raw = req.raw;
  return visitorFromRequest({
    headers: req.headers as HeaderMap,
    method: req.method,
    url: raw.url ?? '/',
    socketAddress: raw.socket?.remoteAddress ?? null,
    trustedHops: svc.settings.trustedHops,
  });
}

/** 验证通过后把通行令牌写进 Cookie。只对整站代理的路径生效（同源），嵌入式场景用响应体里的 token。 */
export function setClearanceCookie(reply: FastifyReply, rt: SiteRuntime, step: { token: string; expiresAt: number }, svc: ShieldServices, nowSec: number): void {
  reply.setCookie(CLEARANCE_COOKIE, step.token, {
    path: `/s/${rt.site.slug}`,
    httpOnly: true,
    sameSite: 'lax',
    secure: svc.settings.cookieSecure,
    maxAge: Math.max(1, step.expiresAt - nowSec),
  });
}

async function loadSite(svc: ShieldServices, siteKey: string): Promise<SiteRuntime | null> {
  return svc.store.bySiteKey(siteKey);
}

export const CHALLENGE_REQUIRED = 'challenge_required';

/** 给接口类请求（fetch、XHR、脚本）的 403 响应体：告诉客户端要做什么级别的验证、去哪个接口做。 */
export function challengeRequiredBody(rt: SiteRuntime, level: string | null, message = '需要先通过人机验证。'): Record<string, unknown> {
  return { error: { code: CHALLENGE_REQUIRED, message, sitekey: rt.site.site_key, level, api: '/shield/api/v1/shield/start' } };
}

export function blockedBody(message: string, retryAfterSec?: number): Record<string, unknown> {
  return { error: { code: 'blocked', message, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) } };
}

export const publicApiRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const svc = app.shield;

  app.addHook('onRequest', async (req, reply) => {
    reply
      .header('access-control-allow-origin', '*')
      .header('access-control-allow-methods', 'GET, POST, OPTIONS')
      .header('access-control-allow-headers', 'content-type')
      .header('access-control-max-age', '86400')
      .header('cache-control', 'no-store');
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });

  // 预检请求也要有对应的路由，不然进不了上面这个钩子，直接 404。
  app.route({ url: '/shield/api/v1/*', method: 'OPTIONS', handler: async (req, reply) => reply.code(204).send() });

  // 网站后端常用表单编码调 siteverify（和接别家验证码的写法一样）。字段都是字符串。
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  app.get('/shield/api/v1/ping', async () => ({ ok: true, t: Date.now(), build: svc.settings.build }));

  // ---------- 嵌入式防护盾 ----------

  app.post('/shield/api/v1/shield/start', { schema: { body: ShieldStartBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    const visitor = visitorOf(svc, req);
    const out = await beginShield(svc.deps, rt, visitor, req.body);
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    if (out.step.status === 'pass') setClearanceCookie(reply, rt, out.step, svc, Math.floor(Date.now() / 1000));
    return out.step;
  });

  app.post('/shield/api/v1/shield/verify', { schema: { body: ShieldVerifyBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    const visitor = visitorOf(svc, req);
    const out = await verifyShield(svc.deps, rt, visitor, req.body);
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    if (out.step.status === 'pass') setClearanceCookie(reply, rt, out.step, svc, Math.floor(Date.now() / 1000));
    return out.step;
  });

  // ---------- 人机验证组件 ----------

  app.post('/shield/api/v1/captcha/challenge', { schema: { body: CaptchaChallengeBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    const visitor = visitorOf(svc, req);
    const out = await beginCaptcha(svc.deps, rt, visitor, { kind: req.body.kind, env: req.body.env });
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    if (!out.issued) {
      const error = out.error ?? 'invalid';
      return reply
        .code(error === 'blocked' ? 403 : 429)
        .send({ error: { code: error, message: out.message ?? CAPTCHA_ERROR_MESSAGE[error] }, ...(out.retryAfterSec !== undefined ? { retryAfterSec: out.retryAfterSec } : {}) });
    }
    return out.issued.challenge;
  });

  app.post('/shield/api/v1/captcha/verify', { schema: { body: CaptchaVerifyBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    const visitor = visitorOf(svc, req);
    const out = await verifyCaptcha(svc.deps, rt, visitor, req.body);
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    if (!out.result.success && (out.result.error === 'blocked' || out.result.error === 'rate-limited' || out.result.error === 'site-disabled')) return reply.code(out.result.error === 'blocked' ? 403 : 429).send(out.result);
    return out.result;
  });

  // 网站后端校验凭证。调它的是客户的服务器，不按访客 IP 限速，只靠这条路由自己的限速兜底。
  app.post(
    '/shield/api/v1/captcha/siteverify',
    { schema: { body: SiteverifyBody }, config: { rateLimit: { max: 1200, timeWindow: '1 minute' } } },
    async (req) => siteverify({ db: svc.db, store: svc.store }, req.body.secret, req.body.response, req.body.remoteip),
  );
};

const CAPTCHA_ERROR_MESSAGE: Record<string, string> = {
  invalid: '验证服务暂时不可用，请稍后重试。',
  expired: '题目已过期。',
  'wrong-answer': '没有通过。',
  unhuman: '没有通过。',
  'rate-limited': '请求过于频繁，请稍后再试。',
  blocked: '当前访问无法使用验证服务。',
  'site-disabled': '站点没有开启防护。',
};

// ---------- 托管的挑战页 ----------

const HostedQuery = Type.Object({
  sitekey: SiteKey,
  return: Type.Optional(Type.String({ maxLength: 2048 })),
  mode: Type.Optional(Type.Union([Type.Literal('query'), Type.Literal('hash')])),
});

/** 回跳地址必须是站点登记过的主机名之一，否则挑战页会变成任意跳转的跳板。 */
export function safeReturnUrl(raw: string | undefined, hostnames: readonly string[]): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  return hostnames.includes(url.hostname.toLowerCase()) ? url.toString() : null;
}

export const hostedRoutes: FastifyPluginAsyncTypebox = async (app) => {
  const svc = app.shield;

  app.get('/shield/info', async (req, reply) => {
    reply.headers(pageHeaders()).header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'").type('text/html; charset=utf-8');
    return renderInfoPage();
  });

  app.get('/shield/challenge', { schema: { querystring: HostedQuery } }, async (req, reply) => {
    const rt = await loadSite(svc, req.query.sitekey);
    reply.headers(pageHeaders()).type('text/html; charset=utf-8');
    if (!rt) return renderMessagePage('站点不存在', '这个验证链接对应的站点不存在或已经下线。');
    const hostnames = rt.site.hostnames;
    const back = safeReturnUrl(req.query.return, hostnames);
    if (!back) return renderMessagePage('回跳地址无效', `验证完成后的跳转地址必须是这个站点登记的主机名之一（${hostnames.slice(0, 3).join('、')}${hostnames.length > 3 ? ' 等' : ''}）。`);
    const visitor = visitorOf(svc, req);
    const out = await beginShield(svc.deps, rt, visitor, { page: back });
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    const config: PageConfig = {
      sitekey: rt.site.site_key,
      step: out.step,
      appearance: rt.policy.challenge.appearance,
      mode: 'hosted',
      api: '/shield/api/v1',
      return: back,
      returnMode: req.query.mode === 'hash' ? 'hash' : 'query',
      build: svc.settings.build,
    };
    return reply.code(out.step.status === 'blocked' ? 403 : 200).send(renderChallengePage(config));
  });
};

function renderMessagePage(title: string, message: string): string {
  return renderChallengePage({
    sitekey: 'sk_invalid',
    step: { status: 'blocked', message },
    appearance: { title, description: '', brandColor: '#3b6cf6' },
    mode: 'hosted',
    api: '/shield/api/v1',
    returnMode: 'query',
    build: 'invalid',
    plain: true,
    heading: title,
  });
}
