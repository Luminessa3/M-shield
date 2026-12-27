import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { CLEARANCE_COOKIE, CaptchaChallengeBody, CaptchaTapBody, CaptchaVerifyBody, FlashRevealBody, SiteKey, SiteverifyBody, type SiteverifyResult, ShieldStartBody, ShieldVerifyBody } from '@mshield/protocol';
import { beginCaptcha, beginShield, revealFlash, siteverify, verifyCaptcha, verifyShield, verifyTap } from './engine';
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
    rawHeaders: raw.rawHeaders,
    method: req.method,
    url: raw.url ?? '/',
    socketAddress: raw.socket?.remoteAddress ?? null,
    trustedHops: svc.settings.trustedHops,
  }, svc.geo);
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

/** 站点被系统管理员暂停时给访客看的一句话。 */
export const SITE_PAUSED_MESSAGE = '站点已被暂停，请联系管理员。';

/** 没验签的凭证里声称的站点标识。读不到就当没有。只用来查「这个站点是不是被暂停了」。 */
export function claimedSiteKey(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub.length <= 64 ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * 被暂停的站点一律按「没有开启防护」处理：在接口入口处直接回 site-disabled，不取题、不判分、不发令牌。
 * 返回 true 表示响应已经发了，调用方直接 return。三种形态和各自原来的「被拒绝」保持一致：
 *   captcha  人机验证组件取题：和站点关闭防护时一样，429 + { error: { code } }
 *   result   人机验证组件交卷：回的是结果本身，429 + { success: false, error }
 *   step     嵌入式防护盾的开始和交卷：403 + { error: { code } }，脚本拿得到一句能显示的话
 */
export function rejectPausedSite(reply: FastifyReply, rt: SiteRuntime, shape: 'captcha' | 'result' | 'step'): boolean {
  if (!rt.paused) return false;
  if (shape === 'result') reply.code(429).send({ success: false, error: 'site-disabled', attemptsLeft: 0 });
  else reply.code(shape === 'captcha' ? 429 : 403).send({ error: { code: 'site-disabled', message: SITE_PAUSED_MESSAGE } });
  return true;
}

/** siteverify 那条路由用的站点缓存：被暂停的站点当作不存在。这样引擎不会去消费凭证，也不会发通过的结果。 */
function unpausedStore(svc: ShieldServices): { bySiteKey(siteKey: string): Promise<SiteRuntime | null> } {
  return {
    async bySiteKey(siteKey: string) {
      const rt = await svc.store.bySiteKey(siteKey);
      return rt?.paused ? null : rt;
    },
  };
}

/** 暂停的站点的 siteverify 结果。error 是约定给客户后端看的；error_codes 是这个接口原本就有的错误码数组，两个都给，读哪个都行。 */
type SiteverifyPaused = { success: false; error: 'site-disabled'; error_codes: string[] };

/** siteverify：暂停的站点一律回 site-disabled。 */
async function siteverifyRoute(svc: ShieldServices, secret: string, response: string, remoteip?: string, action?: string): Promise<SiteverifyResult | SiteverifyPaused> {
  const result = await siteverify({ db: svc.db, store: unpausedStore(svc) }, secret, response, remoteip, action);
  if (result.success || !result.error_codes?.includes('invalid-input-secret')) return result;
  // 引擎分不清「密钥错了」和「站点被暂停了」，两种都回 invalid-input-secret。按凭证里声称的站点再查一次。
  const claimed = claimedSiteKey(response);
  const rt = claimed ? await svc.store.bySiteKey(claimed) : null;
  if (rt?.paused) return { success: false, error: 'site-disabled', error_codes: ['site-disabled'] };
  return result;
}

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
    if (rejectPausedSite(reply, rt, 'step')) return reply;
    const visitor = visitorOf(svc, req);
    const out = await beginShield(svc.deps, rt, visitor, req.body);
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    if (out.step.status === 'pass') setClearanceCookie(reply, rt, out.step, svc, Math.floor(Date.now() / 1000));
    return out.step;
  });

  app.post('/shield/api/v1/shield/verify', { schema: { body: ShieldVerifyBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    if (rejectPausedSite(reply, rt, 'step')) return reply;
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
    if (rejectPausedSite(reply, rt, 'captcha')) return reply;
    const visitor = visitorOf(svc, req);
    const out = await beginCaptcha(svc.deps, rt, visitor, { kind: req.body.kind, env: req.body.env, action: req.body.action });
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    // 站点处于「关闭」：不出题，直接给一张 silent 凭证（组件据此显示验证成功，表单照常可用）。
    if (out.passed) return { pass: { token: out.passed.token, expiresAt: out.passed.expiresAt } };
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
    if (rejectPausedSite(reply, rt, 'result')) return reply;
    const visitor = visitorOf(svc, req);
    const out = await verifyCaptcha(svc.deps, rt, visitor, req.body);
    if (out.event) svc.recorder.record(rt.site.id, visitor, out.event);
    if (!out.result.success && (out.result.error === 'blocked' || out.result.error === 'rate-limited' || out.result.error === 'site-disabled')) return reply.code(out.result.error === 'blocked' ? 403 : 429).send(out.result);
    return out.result;
  });

  // 闪现题「再看一次」：不是交卷，只把「又看了一次提示」记在服务端。两种入口（组件、防护盾）共用这一个动作。
  app.post('/shield/api/v1/captcha/reveal', { schema: { body: FlashRevealBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    if (rejectPausedSite(reply, rt, 'captcha')) return reply;
    const visitor = visitorOf(svc, req);
    const out = await revealFlash(svc.deps, rt, visitor, req.body);
    return out.result;
  });

  // 逐击上报（可选）：每点一下报一次，服务端只记到达时刻。不是交卷，不算一次尝试，不给令牌。
  // 没上报的客户端完全不受影响（交卷时按「没有证据」处理）。
  app.post('/shield/api/v1/captcha/tap', { schema: { body: CaptchaTapBody } }, async (req, reply) => {
    const rt = await loadSite(svc, req.body.sitekey);
    if (!rt) return reply.code(404).send({ error: { code: 'SITE_NOT_FOUND', message: '站点不存在' } });
    if (rejectPausedSite(reply, rt, 'captcha')) return reply;
    const visitor = visitorOf(svc, req);
    const out = await verifyTap(svc.deps, rt, visitor, req.body);
    if (!out.ok) {
      const code = out.code ?? 'invalid';
      return reply
        .code(out.status)
        .send({ ok: false, error: { code, message: code === 'rate-limited' ? CAPTCHA_ERROR_MESSAGE['rate-limited'] : '这次点击上报无效。' }, ...(out.retryAfterSec !== undefined ? { retryAfterSec: out.retryAfterSec } : {}) });
    }
    return { ok: true, ...(out.duplicate ? { duplicate: true } : {}) };
  });

  // 网站后端校验凭证。调它的是客户的服务器，不按访客 IP 限速，只靠这条路由自己的限速兜底。
  app.post(
    '/shield/api/v1/captcha/siteverify',
    { schema: { body: SiteverifyBody }, config: { rateLimit: { max: 1200, timeWindow: '1 minute' } } },
    async (req) => siteverifyRoute(svc, req.body.secret, req.body.response, req.body.remoteip, req.body.action),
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
    // 暂停的站点不给验证页：只显示一句说明，不带脚本。
    if (rt.paused) return reply.code(403).send(renderMessagePage('站点已被暂停', SITE_PAUSED_MESSAGE));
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
