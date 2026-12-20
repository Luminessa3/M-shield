import { Type, type Static } from '@sinclair/typebox';

/** 所有错误响应的统一结构。 */
export const ApiErrorSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.Unknown()),
  }),
});
export type ApiError = Static<typeof ApiErrorSchema>;

/** ISO 8601 时间字符串，例如 2026-12-20T08:00:00.000Z。 */
export const IsoDateTime = Type.String({ format: 'date-time' });

/** 分页游标：不透明字符串，由服务端签发，客户端原样回传。 */
export const Cursor = Type.String({ minLength: 1, maxLength: 512 });
