import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';

/** 站点模式。关闭：网关直接放行；观察：只记录不处置；防护：正常处置；紧急：所有访客都要验证。 */
export const SiteMode = Type.Union([
  Type.Literal('off'),
  Type.Literal('observe'),
  Type.Literal('protect'),
  Type.Literal('emergency'),
]);
export type SiteMode = Static<typeof SiteMode>;

export const SITE_MODES: readonly SiteMode[] = ['off', 'observe', 'protect', 'emergency'];

export const SITE_MODE_LABELS: Readonly<Record<SiteMode, string>> = {
  off: '关闭',
  observe: '观察',
  protect: '防护',
  emergency: '紧急',
};

export const SITE_MODE_HINTS: Readonly<Record<SiteMode, string>> = {
  off: '网关只做转发，不识别也不记录。',
  observe: '只记录「本来会怎么处置」，不拦截任何人。新站点建议先跑 3–7 天。',
  protect: '按策略分级处置：放行、轻量挑战、交互验证、拒绝。',
  emergency: '正在被攻击时使用。所有访客都要验证，响应压到最小。',
};

/** 主机名：不区分大小写的域名形式。服务端会统一转成小写。 */
export const Hostname = Type.String({
  minLength: 1,
  maxLength: 253,
  pattern:
    '^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?([.][a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$',
});
export type Hostname = Static<typeof Hostname>;

/**
 * 代理路径用的短名。整站防护的访问地址是 /s/<slug>/…，所以要求短、好认、只能用小写字母数字和连字符。
 * 它是全局唯一的，建站后可以改。
 */
export const Slug = Type.String({ minLength: 3, maxLength: 32, pattern: '^[a-z0-9](?:[a-z0-9-]{1,30})?[a-z0-9]$' });
export type Slug = Static<typeof Slug>;

/** 站点的公开标识。嵌到网页里，谁都能看见。 */
export const SiteKey = Type.String({ minLength: 8, maxLength: 64 });
export type SiteKey = Static<typeof SiteKey>;

export const OriginDto = Type.Object({
  /** custom：自己服务器上的源站；traesite：部署在 trae-deploy 上的应用。 */
  kind: Type.Union([Type.Literal('custom'), Type.Literal('traesite')]),
  url: Type.String(),
  /** 源站是否校验网关签名。为 true 时，绕过网关直连源站应被拒绝。 */
  requireSignature: Type.Boolean(),
  keyId: Type.String(),
  keyCreatedAt: IsoDateTime,
});
export type OriginDto = Static<typeof OriginDto>;

export const SiteSummaryDto = Type.Object({
  id: Type.String(),
  name: Type.String(),
  hostnames: Type.Array(Type.String()),
  mode: SiteMode,
  siteKey: SiteKey,
});
export type SiteSummaryDto = Static<typeof SiteSummaryDto>;

export const SiteDto = Type.Object({
  id: Type.String(),
  name: Type.String(),
  hostnames: Type.Array(Type.String()),
  mode: SiteMode,
  origin: Type.Union([OriginDto, Type.Null()]),
  /** 公开标识。接入网页时用。 */
  siteKey: SiteKey,
  /** 整站防护的访问地址是 /s/<slug>/… */
  slug: Slug,
  policyVersion: Type.Integer(),
  policyExpiresAt: Type.Union([IsoDateTime, Type.Null()]),
  /** 被系统管理员暂停了。暂停期间防护盾把这个站点当作「没有开启防护」处理；站长在控制台里能看到并知道原因。 */
  paused: Type.Boolean(),
  /** 攻击告警的接收邮箱。null 表示不发告警。 */
  alertEmail: Type.Union([Type.String(), Type.Null()]),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type SiteDto = Static<typeof SiteDto>;

export const OriginInput = Type.Object({
  url: Type.String({ minLength: 1, maxLength: 2048 }),
  requireSignature: Type.Optional(Type.Boolean()),
  /** traesite 表示源站是 trae-deploy 上的应用，其主机名以 .traesite.cn 结尾。 */
  kind: Type.Optional(Type.Union([Type.Literal('custom'), Type.Literal('traesite')])),
});
export type OriginInput = Static<typeof OriginInput>;

export const CreateSiteBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 64 }),
  hostnames: Type.Array(Hostname, { minItems: 1, maxItems: 50 }),
  origin: Type.Optional(Type.Union([OriginInput, Type.Null()])),
  initialMode: Type.Optional(SiteMode),
  slug: Type.Optional(Slug),
});
export type CreateSiteBody = Static<typeof CreateSiteBody>;

export const UpdateSiteBody = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  hostnames: Type.Optional(Type.Array(Hostname, { minItems: 1, maxItems: 50 })),
  slug: Type.Optional(Slug),
  /**
   * 攻击告警的接收邮箱。传 null 或空串表示关闭告警；不传表示不改。
   * 邮箱在这里只做形状校验，真正的发信失败只记日志（见 modules/alerts.ts）。
   */
  alertEmail: Type.Optional(Type.Union([Type.String({ maxLength: 254 }), Type.Null()])),
});
export type UpdateSiteBody = Static<typeof UpdateSiteBody>;

/**
 * 站点密钥。人机验证组件和嵌入式防护盾签发的令牌都用它签名，网站后端拿它离线校验。
 * 只在创建和轮换时返回一次，之后无法再查看。
 */
export const SiteSecretDto = Type.Object({
  keyId: Type.String(),
  secret: Type.String(),
});
export type SiteSecretDto = Static<typeof SiteSecretDto>;

/** 站点密钥的公开信息。 */
export const SiteKeysDto = Type.Object({
  siteKey: SiteKey,
  keyId: Type.String(),
  keyCreatedAt: IsoDateTime,
});
export type SiteKeysDto = Static<typeof SiteKeysDto>;

export const RotateSiteKeyResult = Type.Object({
  siteKey: SiteKey,
  keyId: Type.String(),
  /** 新的站点密钥，只返回这一次。旧密钥立即作废。 */
  secret: Type.String(),
});
export type RotateSiteKeyResult = Static<typeof RotateSiteKeyResult>;

/** 源站签名密钥。只在创建和轮换时返回一次，之后无法再查看。 */
export const OriginSecretDto = Type.Object({
  keyId: Type.String(),
  secret: Type.String(),
});
export type OriginSecretDto = Static<typeof OriginSecretDto>;

export const CreateSiteResult = Type.Object({
  site: SiteDto,
  /** 站点密钥，只出现这一次。 */
  secret: Type.Optional(SiteSecretDto),
  /** 仅在创建了源站时存在。secret 只出现这一次。 */
  originSecret: Type.Optional(OriginSecretDto),
});
export type CreateSiteResult = Static<typeof CreateSiteResult>;
