import { signJwt, verifyJwt } from './crypto';

export type ClearanceLevel = 'silent' | 'light' | 'interactive';
export type TokenType = 'clearance' | 'captcha';

/**
 * 我们签发给浏览器的令牌，是一个标准的 HS256 JWT，密钥是站点的 secret。
 * 两种用途：
 *   clearance：防护盾的通行令牌。嵌在 Cookie 里，之后的请求带着它就不再挑战。
 *   captcha：人机验证组件验证通过后的凭证。放在表单里，网站后端用 secret 校验。
 *
 * 客户的网站后端可以不调我们的接口，用任何 JWT 库、拿 secret 离线校验（HS256）。
 */
export interface TokenClaims {
  iss: 'mshield';
  typ: TokenType;
  /** 站点的 siteKey。 */
  sub: string;
  /** 通过的是哪一级验证。 */
  lvl: ClearanceLevel;
  /** 验证时的 IP 网段。换网段后令牌不再有效。 */
  ipf: string | null;
  /** 验证时的 UA 哈希。换浏览器后令牌不再有效。 */
  uah: string;
  iat: number;
  exp: number;
  jti: string;
  /** 用了哪种交互题型，只做记录。 */
  kind?: string;
  /**
   * 这次验证是为哪个动作做的（登录、下单、发帖……），由取题时的 action 带下来。
   * 网站后端校验时要求传同一个值，这样「在 A 表单上解的题」不能拿去当 B 表单的凭证——
   * 打码平台提前批量攒的凭证也没法跨动作转卖。
   */
  act?: string;
  /**
   * 这一轮通行的起点：第一次通过验证的时间。滑动续期时 iat 会前移，orig 不变，
   * 配合策略里的「最长有效小时数」限制一次验证最多能用多久。
   */
  orig?: number;
}

export function issueToken(input: { secret: string; type: TokenType; siteKey: string; level: ClearanceLevel; ipPrefix: string | null; uaHash: string; ttlSec: number; now?: number; kind?: string; act?: string; jti?: string; orig?: number }): { token: string; expiresAt: number } {
  const iat = input.now ?? Math.floor(Date.now() / 1000);
  const exp = iat + input.ttlSec;
  const claims: TokenClaims = {
    iss: 'mshield',
    typ: input.type,
    sub: input.siteKey,
    lvl: input.level,
    ipf: input.ipPrefix,
    uah: input.uaHash,
    iat,
    exp,
    jti: input.jti ?? `${iat.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.act ? { act: input.act } : {}),
    ...(input.orig !== undefined ? { orig: input.orig } : {}),
  };
  return { token: signJwt(claims, input.secret, { now: iat }), expiresAt: exp };
}

export type TokenFailure = 'invalid' | 'expired' | 'type' | 'site' | 'binding';

export type TokenVerifyResult = { ok: true; claims: TokenClaims } | { ok: false; reason: TokenFailure };

/**
 * 校验令牌。
 * siteKey / uaHash：传了就一并核对，传 null 或 undefined 表示不核对。
 * ipPrefix：传 undefined 表示不核对；传具体值表示「令牌必须绑在这个网段上」；传 null 表示「令牌必须没有绑网段」。
 */
export function verifyToken(input: { token: string; secret: string; type: TokenType; siteKey: string | null; ipPrefix: string | null | undefined; uaHash: string | undefined; now?: number }): TokenVerifyResult {
  const verified = verifyJwt(input.token, input.secret, input.now !== undefined ? { now: input.now } : {});
  if (!verified) return { ok: false, reason: 'invalid' };
  const claims = verified.payload as Partial<TokenClaims>;
  if (verified.expired) return { ok: false, reason: 'expired' };
  if (claims.iss !== 'mshield' || claims.typ !== input.type) return { ok: false, reason: 'type' };
  if (typeof claims.sub !== 'string' || typeof claims.lvl === 'undefined' || typeof claims.uah !== 'string') return { ok: false, reason: 'invalid' };
  if (input.siteKey !== null && claims.sub !== input.siteKey) return { ok: false, reason: 'site' };
  // 令牌绑了网段，就必须和调用方给的相等（换了个网络就不认）。
  // 令牌没绑网段（签发时防护盾认不出访客 IP：本地联调、内网部署）则不核对——它无从「换网络」，
  // 拒掉只会把这些场景里的访客全部挡在门外，对已绑定的令牌也没有任何影响。
  if (input.ipPrefix !== undefined && claims.ipf != null && claims.ipf !== input.ipPrefix) return { ok: false, reason: 'binding' };
  if (input.uaHash !== undefined && claims.uah !== input.uaHash) return { ok: false, reason: 'binding' };
  return { ok: true, claims: claims as TokenClaims };
}

const LEVEL_ORDER: Record<ClearanceLevel, number> = { silent: 1, light: 2, interactive: 3 };

/** 已有的验证等级够不够要求的等级。 */
export function levelSatisfies(have: ClearanceLevel, need: ClearanceLevel): boolean {
  return LEVEL_ORDER[have] >= LEVEL_ORDER[need];
}
