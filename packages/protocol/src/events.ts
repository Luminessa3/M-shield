import { Type, type Static } from '@sinclair/typebox';
import { Cursor, IsoDateTime } from './common';

export const EventKind = Type.Union([Type.Literal('request'), Type.Literal('challenge')]);
export type EventKind = Static<typeof EventKind>;

/** 网关对一个请求实际采取的处置。silent、light、interactive 都表示下发了挑战。 */
export const RequestAction = Type.Union([
  Type.Literal('pass'),
  Type.Literal('silent'),
  Type.Literal('light'),
  Type.Literal('interactive'),
  Type.Literal('block'),
]);
export type RequestAction = Static<typeof RequestAction>;

export const ChallengeOutcome = Type.Union([Type.Literal('passed'), Type.Literal('failed'), Type.Literal('timeout')]);
export type ChallengeOutcome = Static<typeof ChallengeOutcome>;

export const EVENT_MODES = ['off', 'observe', 'protect', 'emergency'] as const;
export const EventMode = Type.Union([
  Type.Literal('off'),
  Type.Literal('observe'),
  Type.Literal('protect'),
  Type.Literal('emergency'),
]);
export type EventMode = Static<typeof EventMode>;

/**
 * 网关上报的单条事件。两种：
 * - kind = request：一次请求的处置决定，action 是实际处置；
 *   观察模式下 action 恒为 pass，wouldAction 是「开启防护本来会怎么做」。
 * - kind = challenge：一次验证的结果，action 填 challenge，结果在 challenge.outcome 里。
 */
export const IngestEvent = Type.Object(
  {
    /** ISO 时间字符串，或毫秒时间戳的字符串形式。 */
    ts: Type.String({ minLength: 1, maxLength: 40 }),
    kind: EventKind,
    mode: EventMode,
    action: Type.Union([RequestAction, Type.Literal('challenge')]),
    wouldAction: Type.Optional(Type.Union([RequestAction, Type.Null()])),
    reasons: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 20, default: [] }),
    score: Type.Integer({ minimum: 0, maximum: 100, default: 0 }),
    ip: Type.String({ maxLength: 64, default: '' }),
    asn: Type.Optional(Type.Union([Type.String({ maxLength: 32 }), Type.Null()])),
    country: Type.Optional(Type.Union([Type.String({ maxLength: 8 }), Type.Null()])),
    method: Type.Optional(Type.String({ maxLength: 16 })),
    path: Type.Optional(Type.String({ maxLength: 2048 })),
    status: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    ua: Type.Optional(Type.String({ maxLength: 1024 })),
    hasToken: Type.Optional(Type.Boolean()),
    /** 设备指纹哈希。 */
    device: Type.Optional(Type.String({ maxLength: 128 })),
    challenge: Type.Optional(
      Type.Object(
        {
          type: Type.Union([Type.Literal('silent'), Type.Literal('light'), Type.Literal('interactive')]),
          outcome: ChallengeOutcome,
          ms: Type.Optional(Type.Integer({ minimum: 0 })),
          attempts: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
    /** 网关为这次请求发出的字节数。用来估算流量配额。 */
    bytes: Type.Integer({ minimum: 0, default: 0 }),
    /** 判定过程，结构由网关决定，控制台原样展示。 */
    trace: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
export type IngestEvent = Static<typeof IngestEvent>;

export const IngestBatchBody = Type.Object({
  siteId: Type.String(),
  events: Type.Array(IngestEvent, { minItems: 1, maxItems: 1000 }),
});
export type IngestBatchBody = Static<typeof IngestBatchBody>;

export const IngestResult = Type.Object({
  accepted: Type.Integer(),
});
export type IngestResult = Static<typeof IngestResult>;

export const EventDto = Type.Object({
  id: Type.String(),
  siteId: Type.String(),
  ts: IsoDateTime,
  kind: EventKind,
  mode: EventMode,
  action: Type.Union([RequestAction, Type.Literal('challenge')]),
  wouldAction: Type.Union([RequestAction, Type.Null()]),
  reasons: Type.Array(Type.String()),
  score: Type.Integer(),
  ip: Type.String(),
  asn: Type.Union([Type.String(), Type.Null()]),
  country: Type.Union([Type.String(), Type.Null()]),
  method: Type.Union([Type.String(), Type.Null()]),
  path: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([Type.Integer(), Type.Null()]),
  ua: Type.Union([Type.String(), Type.Null()]),
  hasToken: Type.Boolean(),
  device: Type.Union([Type.String(), Type.Null()]),
  challenge: Type.Union(
    [
      Type.Object(
        {
          type: Type.Union([Type.Literal('silent'), Type.Literal('light'), Type.Literal('interactive')]),
          outcome: ChallengeOutcome,
          ms: Type.Union([Type.Integer(), Type.Null()]),
          attempts: Type.Union([Type.Integer(), Type.Null()]),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ],
  ),
  bytes: Type.Integer(),
  trace: Type.Unknown(),
});
export type EventDto = Static<typeof EventDto>;

export const EventListQuery = Type.Object({
  from: Type.Optional(IsoDateTime),
  to: Type.Optional(IsoDateTime),
  actions: Type.Optional(Type.Array(Type.Union([RequestAction, Type.Literal('challenge')]), { maxItems: 10 })),
  reasons: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 10 })),
  ip: Type.Optional(Type.String({ maxLength: 64 })),
  /** 对 IP、路径、User-Agent 的模糊搜索。 */
  q: Type.Optional(Type.String({ maxLength: 200 })),
  /** true 时只看观察模式下「本来会被挑战或拒绝」的请求。 */
  wouldAct: Type.Optional(Type.Boolean()),
  cursor: Type.Optional(Cursor),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
export type EventListQuery = Static<typeof EventListQuery>;

export const EventPageDto = Type.Object({
  items: Type.Array(EventDto),
  nextCursor: Type.Union([Type.String(), Type.Null()]),
});
export type EventPageDto = Static<typeof EventPageDto>;
