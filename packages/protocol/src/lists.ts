import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';

/** 名单条目。block：封禁；allow：加白。封禁和加白都是即时的运营动作，不进策略版本。 */
export const ListAction = Type.Union([Type.Literal('block'), Type.Literal('allow')]);
export type ListAction = Static<typeof ListAction>;

/** ip：单个地址；cidr：网段；asn：自治域号；ja3：TLS 指纹（边缘透传的 JA3 哈希）。 */
export const SelectorType = Type.Union([Type.Literal('ip'), Type.Literal('cidr'), Type.Literal('asn'), Type.Literal('ja3')]);
export type SelectorType = Static<typeof SelectorType>;

export const ListEntryDto = Type.Object({
  id: Type.String(),
  siteId: Type.String(),
  action: ListAction,
  selectorType: SelectorType,
  selectorValue: Type.String(),
  note: Type.Union([Type.String(), Type.Null()]),
  createdAt: IsoDateTime,
  expiresAt: Type.Union([IsoDateTime, Type.Null()]),
  revokedAt: Type.Union([IsoDateTime, Type.Null()]),
  createdByEmail: Type.Union([Type.String(), Type.Null()]),
});
export type ListEntryDto = Static<typeof ListEntryDto>;

export const CreateListEntryBody = Type.Object({
  action: ListAction,
  selectorType: SelectorType,
  /** 单个 IP、CIDR 网段（如 203.0.113.0/24）、ASN（如 AS4134），或 JA3 哈希（32 位十六进制）。 */
  selectorValue: Type.String({ minLength: 1, maxLength: 64 }),
  /** 不填表示长期有效。 */
  ttlMinutes: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 525600 }), Type.Null()])),
  note: Type.Optional(Type.String({ maxLength: 200 })),
});
export type CreateListEntryBody = Static<typeof CreateListEntryBody>;

export const ListEntriesDto = Type.Object({
  /** 当前有效的条目，含尚未到期的。 */
  active: Type.Array(ListEntryDto),
  /** 已过期或已撤销的条目，最近的在前。 */
  history: Type.Array(ListEntryDto),
});
export type ListEntriesDto = Static<typeof ListEntriesDto>;
