import { verifyToken } from '@mshield/shield-core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { visitorOf } from '../shield/api';

/**
 * 控制台自己保护自己：配置了 MESHIELD_SELF_CAPTCHA_SITEKEY 时，登录和注册都必须先过我们自己的人机验证组件。
 *
 * siteKey 是控制台域名的那个站点的 siteKey，在控制台里建站即可。没配置时完全不要求（本地开发和自家测试用）。
 *
 * 为什么必须 fail-open：验证服务和被保护的是同一个进程、同一个站点。配置写错（siteKey 抄错、站点被删掉）
 * 就把所有人——包括管理员——锁在门外，谁也没法进去把配置改回来。所以「没配置」和「站点记录不存在」一律放行
 * （后者记一条错误日志，运维要看得到）；只有真的验过而且不通过（假凭证、过期、重放）才拒绝。
 */

const TOKEN_KEEP_MS = 10 * 60_000;

/** 用过的凭证（防止同一个凭证被用第二次）。带过期时间，进程长期运行也不会越积越多。 */
const usedTokens = new Map<string, number>();

/** 配置了 siteKey 才算启用。 */
export function selfCaptchaEnabled(): boolean {
  return (process.env.MESHIELD_SELF_CAPTCHA_SITEKEY ?? '').trim().length > 0;
}

export function selfCaptchaSiteKey(): string {
  return (process.env.MESHIELD_SELF_CAPTCHA_SITEKEY ?? '').trim();
}

/** 组件脚本和接口都在控制台自己的域名下，用相对地址，换域名不用改配置。 */
export function selfCaptchaScript(): string {
  return '/shield/cdn/stable/captcha.js';
}

function prune(now: number): void {
  for (const [jti, exp] of usedTokens) if (exp < now) usedTokens.delete(jti);
}

export type SelfCaptchaResult = { ok: true } | { ok: false; reason: 'not-configured' | 'missing' | 'invalid' | 'expired' | 'replay' | 'site-missing' };

/**
 * 校验组件交上来的凭证。用站点密钥离线验签（不发请求），并核对绑定：网段和浏览器要和访客一致，
 * 也就是「这个凭证是这个浏览器在这个网络下拿到的」。同一个凭证只能用一次。
 */
export async function verifySelfCaptcha(app: FastifyInstance, req: FastifyRequest, token: string | undefined): Promise<SelfCaptchaResult> {
  if (!selfCaptchaEnabled()) return { ok: false, reason: 'not-configured' };
  // 先查站点再查有没有带凭证：站点不存在时，不管访客带没带凭证都要走 fail-open（见 selfCaptchaGate），
  // 顺序反了的话「没带凭证」会先被判成 CAPTCHA_REQUIRED，配置写错时照样把人锁在门外。
  const rt = await app.shield.store.bySiteKey(selfCaptchaSiteKey());
  if (!rt) return { ok: false, reason: 'site-missing' };
  if (!token || token.length < 20) return { ok: false, reason: 'missing' };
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

/** 门槛的结论：过了就继续，没过就是回给客户端的 403（错误码 + 中文说明）。 */
export type SelfCaptchaGate = { ok: true } | { ok: false; code: 'CAPTCHA_REQUIRED' | 'CAPTCHA_INVALID'; message: string };

/**
 * 登录和注册共用的门槛：配置了组件就必须带一个有效的凭证，fail-open 的两种情况见文件开头。
 * 调用方只要 `if (!gate.ok) throw new AppError(403, gate.code, gate.message)`。
 */
export async function selfCaptchaGate(app: FastifyInstance, req: FastifyRequest, token: string | undefined): Promise<SelfCaptchaGate> {
  const checked = await verifySelfCaptcha(app, req, token);
  if (checked.ok) return { ok: true };
  if (checked.reason === 'not-configured') return { ok: true };
  if (checked.reason === 'site-missing') {
    // 站点记录不存在通常是运维事故（siteKey 配错、站点被删）：记错误日志但放行，别把人锁在门外。
    req.log.error({ sitekey: selfCaptchaSiteKey() }, 'self captcha site not found, allowing login/register (fail-open)');
    return { ok: true };
  }
  if (checked.reason === 'missing') return { ok: false, code: 'CAPTCHA_REQUIRED', message: '请先完成人机验证' };
  return {
    ok: false,
    code: 'CAPTCHA_INVALID',
    message:
      checked.reason === 'expired'
        ? '人机验证过期了，请重新验证'
        : checked.reason === 'replay'
          ? '这个验证结果用过了，请重新验证'
          : '人机验证没有通过，请重试',
  };
}
