import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';

export const OriginProbeResult = Type.Object(
  {
    ok: Type.Boolean(),
    status: Type.Union([Type.Integer(), Type.Null()]),
    ms: Type.Union([Type.Integer(), Type.Null()]),
    error: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type OriginProbeResult = Static<typeof OriginProbeResult>;

export const OriginCheckResult = Type.Object({
  checkedAt: IsoDateTime,
  url: Type.String(),
  requireSignature: Type.Boolean(),
  /** 带网关签名访问源站的结果。正常应为 2xx 或 3xx。 */
  signed: OriginProbeResult,
  /** 不带签名访问源站的结果。 */
  unsigned: Type.Union([OriginProbeResult, Type.Null()]),
  /** true：直连源站会被拒绝，防绕过已生效；false：源站对谁 都放行；null：无法判断。 */
  bypassProtected: Type.Union([Type.Boolean(), Type.Null()]),
  summary: Type.String(),
});
export type OriginCheckResult = Static<typeof OriginCheckResult>;

export const RotateOriginKeyResult = Type.Object({
  keyId: Type.String(),
  /** 新密钥，只返回这一次。 */
  secret: Type.String(),
});
export type RotateOriginKeyResult = Static<typeof RotateOriginKeyResult>;

export const UpdateOriginBody = Type.Object({
  url: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  requireSignature: Type.Optional(Type.Boolean()),
});
export type UpdateOriginBody = Static<typeof UpdateOriginBody>;

// ---- 源站签名约定（网关签名、源站中间件校验，两边共用）----

/** 网关回源时带的签名头。 */
export const ORIGIN_SIGNATURE_HEADER = 'x-mshield-signature';

/** 签名时间戳允许的偏差（秒）。 */
export const ORIGIN_SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * 签名格式：v1=<keyId>:<unixSeconds>:<hex>
 * 其中 hex = HMAC-SHA256(secret, method + "\n" + path（含查询串） + "\n" + unixSeconds) 的十六进制小写。
 */
export const ORIGIN_SIGNATURE_PATTERN = /^v1=([A-Za-z0-9_-]{1,64}):(\d{1,12}):([0-9a-f]{64})$/;
