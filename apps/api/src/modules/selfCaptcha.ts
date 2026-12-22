import { verifyToken } from '@mshield/shield-core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { visitorOf } from '../shield/api';

/**
 * 控制台自己保护自己：同一个「访客 + 邮箱」连续登录失败若干次之后，登录必须再过一次人机验证。
 *
 * 只在配置了 MESHIELD_SELF_CAPTCHA_SITEKEY 时启用（值是控制台域名的那个站点的 siteKey，在控制台里建站即可）。
 * 为什么要「失败几次才要」而不是每次都要：验证服务和控制台是同一个进程，每次都要的话，验证服务自己出毛病就把人锁在门外了；
 * 失败几次之后才要，正常登录不受影响，暴力猜测的代价却被抬高。
 *
 * 计数器放在内存里：单实例部署（现在的平台）够用；多实例时每个实例各算各的，只会让门槛更宽，不会误伤。
 * 状态全部带过期时间，进程长期运行也不会越积越多。
 */

const FAIL_WINDOW_MS = 15 * 60_000;
const TOKEN_KEEP_MS = 10 * 60_000;

interface FailState {
  count: number;
  firstAt: number;
}

const failures = new Map<string, FailState>();
const usedTokens = new Map<string, number>();

/** 配置了 siteKey 才算启用。 */
export function selfCaptchaEnabled(): boolean {
  return (process.env.MESHIELD_SELF_CAPTCHA_SITEKEY ?? '').trim().length > 0;
}

export function selfCaptchaSiteKey(): string {
  return (process.env.MESHIELD_SELF_CAPTCHA_SITEKEY ?? '').trim();
}

/** 失败几次之后要验证。默认 3。 */
export function selfCaptchaThreshold(): number {
  const n = Number(process.env.MESHIELD_SELF_CAPTCHA_THRESHOLD ?? 3);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}

/** 组件脚本和接口都在控制台自己的域名下，用相对地址，换域名不用改配置。 */
export function selfCaptchaScript(): string {
  return '/shield/cdn/stable/captcha.js';
}

function prune(now: number): void {
  for (const [key, state] of failures) if (now - state.firstAt > FAIL_WINDOW_MS) failures.delete(key);
  for (const [jti, exp] of usedTokens) if (exp < now) usedTokens.delete(jti);
}

/** 这次登录是不是要过人机验证了。 */
export function loginNeedsCaptcha(email: string, ip: string | null, now = Date.now()): boolean {
  if (!selfCaptchaEnabled()) return false;
  prune(now);
  const state = failures.get(`${ip ?? 'unknown'}|${email.trim().toLowerCase()}`);
  return Boolean(state && state.count >= selfCaptchaThreshold());
}

/** 记一次登录失败。返回记完之后是不是就到了要验证的程度。 */
export function noteLoginFailure(email: string, ip: string | null, now = Date.now()): boolean {
  if (!selfCaptchaEnabled()) return false;
  prune(now);
  const key = `${ip ?? 'unknown'}|${email.trim().toLowerCase()}`;
  const state = failures.get(key);
  if (!state || now - state.firstAt > FAIL_WINDOW_MS) failures.set(key, { count: 1, firstAt: now });
  else state.count += 1;
  const count = failures.get(key)?.count ?? 1;
  return count >= selfCaptchaThreshold();
}

/** 登录成功：之前的失败清零。 */
export function clearLoginFailures(email: string, ip: string | null): void {
  failures.delete(`${ip ?? 'unknown'}|${email.trim().toLowerCase()}`);
}

export type SelfCaptchaResult = { ok: true } | { ok: false; reason: 'not-configured' | 'missing' | 'invalid' | 'expired' | 'replay' | 'site-missing' };

/**
 * 校验组件交上来的凭证。用站点密钥离线验签（不发请求），并核对绑定：网段和浏览器要和访客一致，
 * 也就是「这个凭证是这个浏览器在这个网络下拿到的」。同一个凭证只能用一次。
 */
export async function verifySelfCaptcha(app: FastifyInstance, req: FastifyRequest, token: string | undefined): Promise<SelfCaptchaResult> {
  if (!selfCaptchaEnabled()) return { ok: false, reason: 'not-configured' };
  if (!token || token.length < 20) return { ok: false, reason: 'missing' };
  const rt = await app.shield.store.bySiteKey(selfCaptchaSiteKey());
  if (!rt) return { ok: false, reason: 'site-missing' };
  const visitor = visitorOf(app.shield, req);
  const verified = verifyToken({ token, secret: rt.secret, type: 'captcha', siteKey: rt.site.site_key, ipPrefix: visitor.prefix, uaHash: visitor.uaHash });
  if (!verified.ok) return { ok: false, reason: verified.reason === 'expired' ? 'expired' : 'invalid' };
  const now = Date.now();
  prune(now);
  const jti = verified.claims.jti;
  if (usedTokens.has(jti)) return { ok: false, reason: 'replay' };
  usedTokens.set(jti, Math.min(verified.claims.exp * 1000, now + TOKEN_KEEP_MS));
  return { ok: true };
}
