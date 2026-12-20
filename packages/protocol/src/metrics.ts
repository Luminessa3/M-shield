import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';
import { SiteSummaryDto } from './sites';

export const MetricsTotals = Type.Object({
  requests: Type.Integer(),
  /** 直接放行的请求数（不含观察模式下的放行）。 */
  passed: Type.Integer(),
  /** 被下发挑战的请求数，等于 silent + light + interactive。 */
  challenged: Type.Integer(),
  silent: Type.Integer(),
  light: Type.Integer(),
  interactive: Type.Integer(),
  blocked: Type.Integer(),
  /** 观察模式下，本来会被挑战的请求数。 */
  observeWouldChallenge: Type.Integer(),
  /** 观察模式下，本来会被拒绝的请求数。 */
  observeWouldBlock: Type.Integer(),
  challengePassed: Type.Integer(),
  challengeFailed: Type.Integer(),
  challengeTimeout: Type.Integer(),
  challengeMsP50: Type.Union([Type.Integer(), Type.Null()]),
  challengeMsP99: Type.Union([Type.Integer(), Type.Null()]),
  /** 网关为这些请求发出的字节数。 */
  bytes: Type.Integer(),
  /** 验证通过数 ÷（通过 + 失败 + 超时）。没有验证记录时为 null。 */
  humanPassRate: Type.Union([Type.Number(), Type.Null()]),
});
export type MetricsTotals = Static<typeof MetricsTotals>;

export const SiteQuotaDto = Type.Object({
  /** 查询时间范围内网关发出的流量。 */
  egressBytes: Type.Integer(),
  /** 每日流量上限。来自平台配额的配置值，不是从平台实时读到的。 */
  dailyEgressLimitBytes: Type.Integer(),
});
export type SiteQuotaDto = Static<typeof SiteQuotaDto>;

export const SiteMetricsDto = Type.Object({
  site: SiteSummaryDto,
  totals: MetricsTotals,
  quota: SiteQuotaDto,
  /** 最近 5 分钟有攻击迹象：挑战加拒绝的占比高，且数量不小。 */
  underAttack: Type.Boolean(),
});
export type SiteMetricsDto = Static<typeof SiteMetricsDto>;

export const OverviewDto = Type.Object({
  from: IsoDateTime,
  to: IsoDateTime,
  totals: MetricsTotals,
  sites: Type.Array(SiteMetricsDto),
});
export type OverviewDto = Static<typeof OverviewDto>;

export const RangeQuery = Type.Object({
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
});
export type RangeQuery = Static<typeof RangeQuery>;

export const SeriesBucket = Type.Union([Type.Literal('1m'), Type.Literal('1h'), Type.Literal('1d')]);
export type SeriesBucket = Static<typeof SeriesBucket>;

export const SeriesQuery = Type.Object({
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  bucket: Type.Optional(SeriesBucket),
});
export type SeriesQuery = Static<typeof SeriesQuery>;

export const SeriesPointDto = Type.Object({
  bucket: IsoDateTime,
  requests: Type.Integer(),
  passed: Type.Integer(),
  silent: Type.Integer(),
  light: Type.Integer(),
  interactive: Type.Integer(),
  blocked: Type.Integer(),
  challengePassed: Type.Integer(),
  challengeFailed: Type.Integer(),
  bytes: Type.Integer(),
});
export type SeriesPointDto = Static<typeof SeriesPointDto>;

export const SeriesDto = Type.Object({
  bucket: SeriesBucket,
  from: IsoDateTime,
  to: IsoDateTime,
  points: Type.Array(SeriesPointDto),
});
export type SeriesDto = Static<typeof SeriesDto>;

export const TopKind = Type.Union([
  Type.Literal('ip'),
  Type.Literal('asn'),
  Type.Literal('path'),
  Type.Literal('country'),
]);
export type TopKind = Static<typeof TopKind>;

export const TopQuery = Type.Object({
  kind: TopKind,
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  /** 只统计被挑战或被拒绝的请求。默认 true。 */
  flaggedOnly: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});
export type TopQuery = Static<typeof TopQuery>;

export const TopItemDto = Type.Object({
  key: Type.String(),
  requests: Type.Integer(),
  blocked: Type.Integer(),
  challenged: Type.Integer(),
});
export type TopItemDto = Static<typeof TopItemDto>;

export const TopDto = Type.Object({
  kind: TopKind,
  items: Type.Array(TopItemDto),
});
export type TopDto = Static<typeof TopDto>;
