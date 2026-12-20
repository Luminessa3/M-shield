import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';
import { ListEntryDto } from './lists';
import { PolicyDocument } from './policy';
import { SiteMode } from './sites';

/**
 * 网关从控制面拉取的站点配置。走内部接口，需要内部令牌。
 * 里面含有密钥明文，绝不能经控制台的对外接口返回。
 */
export const GatewaySiteConfig = Type.Object({
  siteId: Type.String(),
  hostnames: Type.Array(Type.String()),
  mode: SiteMode,
  policy: PolicyDocument,
  policyVersion: Type.Integer(),
  lists: Type.Array(ListEntryDto),
  origin: Type.Union([
    Type.Object(
      {
        url: Type.String(),
        requireSignature: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    Type.Null(),
  ]),
  secrets: Type.Object(
    {
      /** 签发访客令牌的 HMAC 密钥。 */
      token: Type.String(),
      /** 派生工作量证明秘密的密钥。 */
      pow: Type.String(),
      /** 回源签名的密钥。 */
      origin: Type.String(),
    },
    { additionalProperties: false },
  ),
});
export type GatewaySiteConfig = Static<typeof GatewaySiteConfig>;

export const GatewayConfig = Type.Object({
  /** 内容的哈希。内容不变则不变，网关据此判断是否需要重新加载。 */
  revision: Type.String(),
  generatedAt: IsoDateTime,
  sites: Type.Array(GatewaySiteConfig),
});
export type GatewayConfig = Static<typeof GatewayConfig>;

export const InternalHealthDto = Type.Object({
  ok: Type.Literal(true),
  database: Type.Union([Type.Literal('pglite'), Type.Literal('postgres')]),
});
export type InternalHealthDto = Static<typeof InternalHealthDto>;
