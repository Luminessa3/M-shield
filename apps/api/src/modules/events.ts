import type { EventDto, EventListQuery, EventMode, EventPageDto, IngestEvent } from '@mshield/protocol';
import type { Db, Queryable } from '../db/db';
import { badRequest, invalid, notFound } from '../lib/errors';
import { ipPrefix, normalizeIp } from '../lib/ip';
import { resolveRange } from '../lib/time';

export interface EventRow {
  id: string;
  site_id: string;
  ts: Date;
  kind: 'request' | 'challenge';
  mode: EventMode;
  action: string;
  would_action: string | null;
  reasons: string[];
  score: number;
  ip: string;
  ip_prefix: string | null;
  asn: string | null;
  country: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  ua: string | null;
  has_token: boolean;
  device: string | null;
  challenge_type: string | null;
  challenge_outcome: string | null;
  challenge_ms: number | null;
  attempts: number | null;
  bytes: number;
  trace: unknown;
}

export interface NormalizedEvent {
  ts: Date;
  kind: 'request' | 'challenge';
  mode: EventMode;
  action: string;
  wouldAction: string | null;
  reasons: string[];
  score: number;
  ip: string;
  ipPrefix: string | null;
  asn: string | null;
  country: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  ua: string | null;
  hasToken: boolean;
  device: string | null;
  challengeType: string | null;
  challengeOutcome: string | null;
  challengeMs: number | null;
  attempts: number | null;
  bytes: number;
  trace: unknown;
}

const REQUEST_ACTIONS: readonly string[] = ['pass', 'silent', 'light', 'interactive', 'block'];
const CHALLENGE_ACTIONS: readonly string[] = ['silent', 'light', 'interactive'];

const EVENT_COLUMNS = [
  'site_id', 'ts', 'kind', 'mode', 'action', 'would_action', 'reasons', 'score',
  'ip', 'ip_prefix', 'asn', 'country', 'method', 'path', 'status', 'ua',
  'has_token', 'device', 'challenge_type', 'challenge_outcome', 'challenge_ms', 'attempts', 'bytes', 'trace',
] as const;

// ---------- 验证耗时的直方图 ----------

/** 每个桶的上界（毫秒）。超过最后一个上界的进溢出桶。 */
export const CHALLENGE_HIST_BOUNDS_MS: readonly number[] = [100, 250, 500, 1000, 2000, 3000, 5000, 8000, 12_000, 20_000];
export const CHALLENGE_HIST_SIZE = CHALLENGE_HIST_BOUNDS_MS.length + 1;

export function emptyHist(): number[] {
  return new Array<number>(CHALLENGE_HIST_SIZE).fill(0);
}

export function histIndex(ms: number): number {
  for (let i = 0; i < CHALLENGE_HIST_BOUNDS_MS.length; i++) {
    if (ms <= (CHALLENGE_HIST_BOUNDS_MS[i] ?? Number.POSITIVE_INFINITY)) return i;
  }
  return CHALLENGE_HIST_BOUNDS_MS.length;
}

/** 从直方图估算分位数。返回所在桶的上界，结果是偏保守的近似值。没有样本时返回 null。 */
export function percentileFromHist(counts: readonly number[], p: number): number | null {
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const target = Math.max(1, Math.ceil((p / 100) * total));
  let cumulative = 0;
  for (let i = 0; i < counts.length; i++) {
    cumulative += counts[i] ?? 0;
    if (cumulative >= target) {
      const bound = CHALLENGE_HIST_BOUNDS_MS[i];
      return bound ?? (CHALLENGE_HIST_BOUNDS_MS[CHALLENGE_HIST_BOUNDS_MS.length - 1] ?? 0) * 2;
    }
  }
  return null;
}

// ---------- 事件规范化与入库 ----------

function parseEventTs(value: string, index: number): Date {
  if (/^\d{1,15}$/.test(value)) {
    const n = Number(value);
    const ms = n < 1_000_000_000_000 ? n * 1000 : n;
    const fromEpoch = new Date(ms);
    if (!Number.isNaN(fromEpoch.getTime())) return fromEpoch;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw invalid(`第 ${index} 条事件的时间无法识别`, { index, ts: value });
  return parsed;
}

export function normalizeIngestEvent(event: IngestEvent, index: number): NormalizedEvent {
  const ts = parseEventTs(event.ts, index);
  if (event.kind === 'request') {
    if (!REQUEST_ACTIONS.includes(event.action)) throw invalid(`第 ${index} 条请求事件的处置动作不合法`, { index, action: event.action });
  } else {
    if (event.action !== 'challenge' || !event.challenge) {
      throw invalid(`第 ${index} 条验证事件必须带 action = challenge 和 challenge 字段`, { index });
    }
  }
  const ip = normalizeIp(event.ip ?? '');
  if ((event.ip ?? '') !== '' && !ip) throw invalid(`第 ${index} 条事件的 IP 不合法`, { index, ip: event.ip });
  const challenge = event.kind === 'challenge' ? event.challenge : undefined;
  return {
    ts,
    kind: event.kind,
    mode: event.mode,
    action: event.action,
    wouldAction: event.wouldAction ?? null,
    reasons: event.reasons ?? [],
    score: event.score ?? 0,
    ip: ip ?? '',
    ipPrefix: ip ? ipPrefix(ip) : null,
    asn: event.asn ?? null,
    country: event.country ?? null,
    method: event.method ?? null,
    path: event.path ?? null,
    status: event.status ?? null,
    ua: event.ua ?? null,
    hasToken: event.hasToken ?? false,
    device: event.device ?? null,
    challengeType: challenge?.type ?? null,
    challengeOutcome: challenge?.outcome ?? null,
    challengeMs: challenge?.ms ?? null,
    attempts: challenge?.attempts ?? null,
    bytes: event.bytes ?? 0,
    trace: event.trace ?? null,
  };
}

function eventRowValues(siteId: string, e: NormalizedEvent): unknown[] {
  return [
    siteId, e.ts, e.kind, e.mode, e.action, e.wouldAction, e.reasons, e.score,
    e.ip, e.ipPrefix, e.asn, e.country, e.method, e.path, e.status, e.ua,
    e.hasToken, e.device, e.challengeType, e.challengeOutcome, e.challengeMs, e.attempts, e.bytes,
    e.trace === null || e.trace === undefined ? null : JSON.stringify(e.trace),
  ];
}

async function insertEventChunk(tx: Queryable, siteId: string, rows: NormalizedEvent[]): Promise<void> {
  const cols = EVENT_COLUMNS.length;
  const traceIdx = EVENT_COLUMNS.indexOf('trace');
  const placeholders = rows
    .map((_, i) => `(${Array.from({ length: cols }, (_, k) => `$${i * cols + k + 1}${k === traceIdx ? '::jsonb' : ''}`).join(', ')})`)
    .join(', ');
  const params = rows.flatMap((r) => eventRowValues(siteId, r));
  await tx.query(`INSERT INTO events (${EVENT_COLUMNS.join(', ')}) VALUES ${placeholders}`, params);
}

interface RollupAgg {
  bucket: Date;
  requests: number;
  passed: number;
  silent: number;
  light: number;
  interactive: number;
  blocked: number;
  wouldChallenge: number;
  wouldBlock: number;
  chPassed: number;
  chFailed: number;
  chTimeout: number;
  hist: number[];
  bytes: number;
}

function emptyAgg(bucket: Date): RollupAgg {
  return { bucket, requests: 0, passed: 0, silent: 0, light: 0, interactive: 0, blocked: 0, wouldChallenge: 0, wouldBlock: 0, chPassed: 0, chFailed: 0, chTimeout: 0, hist: emptyHist(), bytes: 0 };
}

/** 把一批事件按「站点 × 分钟」汇总，供一次性写聚合表。 */
export function aggregateRollups(rows: readonly NormalizedEvent[]): RollupAgg[] {
  const map = new Map<number, RollupAgg>();
  const aggFor = (ts: Date): RollupAgg => {
    const key = Math.floor(ts.getTime() / 60_000) * 60_000;
    let agg = map.get(key);
    if (!agg) {
      agg = emptyAgg(new Date(key));
      map.set(key, agg);
    }
    return agg;
  };
  for (const e of rows) {
    const agg = aggFor(e.ts);
    if (e.kind === 'request') {
      agg.requests += 1;
      agg.bytes += e.bytes;
      if (e.action === 'pass') agg.passed += 1;
      else if (e.action === 'silent') agg.silent += 1;
      else if (e.action === 'light') agg.light += 1;
      else if (e.action === 'interactive') agg.interactive += 1;
      else if (e.action === 'block') agg.blocked += 1;
      if (e.wouldAction === 'block') agg.wouldBlock += 1;
      else if (e.wouldAction && CHALLENGE_ACTIONS.includes(e.wouldAction)) agg.wouldChallenge += 1;
    } else if (e.challengeOutcome === 'passed') {
      agg.chPassed += 1;
    } else if (e.challengeOutcome === 'timeout') {
      agg.chTimeout += 1;
    } else if (e.challengeOutcome === 'failed') {
      agg.chFailed += 1;
    }
    if (e.challengeMs !== null && e.challengeMs !== undefined) {
      const i = histIndex(e.challengeMs);
      agg.hist[i] = (agg.hist[i] ?? 0) + 1;
    }
  }
  return [...map.values()].sort((a, b) => a.bucket.getTime() - b.bucket.getTime());
}

/** 聚合表列名到内存累计字段的对应。 */
const SCALAR_FIELDS = [
  ['requests', 'requests'],
  ['passed', 'passed'],
  ['silent', 'silent'],
  ['light', 'light'],
  ['interactive', 'interactive'],
  ['blocked', 'blocked'],
  ['would_challenge', 'wouldChallenge'],
  ['would_block', 'wouldBlock'],
  ['ch_passed', 'chPassed'],
  ['ch_failed', 'chFailed'],
  ['ch_timeout', 'chTimeout'],
  ['bytes', 'bytes'],
] as const;
const SCALAR_COLUMNS = SCALAR_FIELDS.map(([column]) => column);
const HIST_SET = CHALLENGE_HIST_SIZE;
const ROLLUP_UPSERT_SQL = `
  INSERT INTO rollups_1m (site_id, bucket, ${SCALAR_COLUMNS.join(', ')}, challenge_hist)
  VALUES ($1, $2, ${SCALAR_COLUMNS.map((_, i) => `$${i + 3}`).join(', ')}, $${SCALAR_COLUMNS.length + 3})
  ON CONFLICT (site_id, bucket) DO UPDATE SET
    ${SCALAR_COLUMNS.map((c) => `${c} = rollups_1m.${c} + EXCLUDED.${c}`).join(',\n    ')},
    challenge_hist = ARRAY[${Array.from({ length: HIST_SET }, (_, i) => `rollups_1m.challenge_hist[${i + 1}] + EXCLUDED.challenge_hist[${i + 1}]`).join(', ')}]::int[]`;

async function upsertRollup(tx: Queryable, siteId: string, agg: RollupAgg): Promise<void> {
  await tx.query(ROLLUP_UPSERT_SQL, [siteId, agg.bucket, ...SCALAR_FIELDS.map(([, field]) => agg[field]), agg.hist]);
}

interface ReputationDelta {
  key: string;
  failed: number;
  passed: number;
  blocked: number;
}

function repKeys(e: NormalizedEvent): string[] {
  const keys: string[] = [];
  if (e.ip) keys.push(`ip:${e.ip}`);
  if (e.ipPrefix) keys.push(`prefix:${e.ipPrefix}`);
  if (e.asn) keys.push(`asn:${e.asn}`);
  return keys;
}

/** 从事件里累计信誉变化。发起了挑战算一次失败，被拒绝另算一次封禁，通过验证算一次成功。 */
export function aggregateReputation(rows: readonly NormalizedEvent[]): ReputationDelta[] {
  const map = new Map<string, ReputationDelta>();
  const bump = (e: NormalizedEvent, field: 'failed' | 'passed' | 'blocked', n = 1) => {
    for (const key of repKeys(e)) {
      let d = map.get(key);
      if (!d) {
        d = { key, failed: 0, passed: 0, blocked: 0 };
        map.set(key, d);
      }
      d[field] += n;
    }
  };
  for (const e of rows) {
    if (e.kind === 'request') {
      if (e.action === 'block') {
        bump(e, 'blocked');
      } else if (CHALLENGE_ACTIONS.includes(e.action)) {
        bump(e, 'failed');
      }
    } else if (e.challengeOutcome === 'passed') {
      bump(e, 'passed');
    } else if (e.challengeOutcome) {
      bump(e, 'failed');
    }
  }
  return [...map.values()];
}

const REPUTATION_UPSERT_SQL = `
  INSERT INTO ip_reputation (key, score, failed, passed, blocked, updated_at)
  VALUES ($1, GREATEST(0, LEAST(100, 50 + 2 * $3 - 3 * $2 - 10 * $4)), $2, $3, $4, now())
  ON CONFLICT (key) DO UPDATE SET
    failed = ip_reputation.failed + EXCLUDED.failed,
    passed = ip_reputation.passed + EXCLUDED.passed,
    blocked = ip_reputation.blocked + EXCLUDED.blocked,
    score = GREATEST(0, LEAST(100, 50 + 2 * (ip_reputation.passed + EXCLUDED.passed) - 3 * (ip_reputation.failed + EXCLUDED.failed) - 10 * (ip_reputation.blocked + EXCLUDED.blocked))),
    updated_at = now()`;

export interface IngestOptions {
  /**
   * 和 events 一一对应：这一条原始事件要不要存下来。false 表示只计入聚合和信誉，不存原始记录；不传就全部存。
   * 高峰期靠它抽样，让原始事件表不至于撑爆存储额度。报表读的是聚合，数字始终是准的。
   */
  store?: boolean[];
}

/** 网关批量上报。事件、分钟聚合、信誉三处写入在同一个事务里。返回存下来的原始事件条数。 */
export async function ingestEvents(db: Db, siteId: string, events: IngestEvent[], opts: IngestOptions = {}): Promise<number> {
  const rows = events.map(normalizeIngestEvent);
  const stored = opts.store ? rows.filter((_, i) => opts.store?.[i] === true) : rows;
  return db.transaction(async (tx) => {
    for (let i = 0; i < stored.length; i += 200) {
      await insertEventChunk(tx, siteId, stored.slice(i, i + 200));
    }
    // 聚合和信誉按全部事件算，不管原始记录存没存。
    for (const agg of aggregateRollups(rows)) await upsertRollup(tx, siteId, agg);
    for (const delta of aggregateReputation(rows)) {
      await tx.query(REPUTATION_UPSERT_SQL, [delta.key, delta.failed, delta.passed, delta.blocked]);
    }
    return stored.length;
  });
}

// ---------- 清理 ----------

export interface EventRetention {
  /** 原始事件保留多少天。0 表示不按时间删。 */
  retentionDays: number;
  /** 每个站点最多留多少条原始事件，超了从最旧的删起。0 表示不限制。 */
  maxPerSite: number;
}

/**
 * 清理原始事件：过了保留期的删掉；哪个站点超过上限，就从最旧的删到上限为止。返回删除的条数。
 * 只动原始事件：报表读的是分钟聚合，不受影响；排行榜、事件列表和 IP 查询只在保留期内是完整的。
 */
export async function cleanupEvents(db: Db, opts: EventRetention, now = new Date()): Promise<number> {
  let removed = 0;
  if (opts.retentionDays > 0) {
    const r = await db.query('DELETE FROM events WHERE ts < $1', [new Date(now.getTime() - opts.retentionDays * 86_400_000)]);
    removed += r.rowCount;
  }
  if (opts.maxPerSite > 0) {
    const { rows } = await db.query<{ site_id: string }>('SELECT site_id FROM events GROUP BY site_id HAVING COUNT(*) > $1', [opts.maxPerSite]);
    for (const { site_id: siteId } of rows) {
      const r = await db.query('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE site_id = $1 ORDER BY ts DESC, id DESC OFFSET $2)', [siteId, opts.maxPerSite]);
      removed += r.rowCount;
    }
  }
  return removed;
}

/**
 * 分钟聚合的清理。报表最长回看 24 小时，策略的影响预览回看 7 天；再早的聚合只剩归档价值。
 * 每个站点有流量的每一分钟占一行（约 700 字节），不设保留期的话它比原始事件更早把存储额度用完。
 */
export async function cleanupRollups(db: Db, retentionDays: number, now = new Date()): Promise<number> {
  if (retentionDays <= 0) return 0;
  const r = await db.query('DELETE FROM rollups_1m WHERE bucket < $1', [new Date(now.getTime() - retentionDays * 86_400_000)]);
  return r.rowCount;
}

// ---------- 查询 ----------

export function toEventDto(row: EventRow & { id: string | bigint }): EventDto {
  const challenge = row.challenge_type && row.challenge_outcome
    ? {
        type: row.challenge_type as 'silent' | 'light' | 'interactive',
        outcome: row.challenge_outcome as 'passed' | 'failed' | 'timeout',
        ms: row.challenge_ms,
        attempts: row.attempts,
      }
    : null;
  return {
    id: String(row.id),
    siteId: row.site_id,
    ts: row.ts.toISOString(),
    kind: row.kind,
    mode: row.mode,
    action: row.action as EventDto['action'],
    wouldAction: row.would_action as EventDto['wouldAction'],
    reasons: row.reasons ?? [],
    score: row.score,
    ip: row.ip,
    asn: row.asn,
    country: row.country,
    method: row.method,
    path: row.path,
    status: row.status,
    ua: row.ua,
    hasToken: row.has_token,
    device: row.device,
    challenge,
    bytes: row.bytes,
    trace: row.trace ?? null,
  };
}

const EVENT_SELECT = `SELECT id::text AS id, ${EVENT_COLUMNS.join(', ')} FROM events`;

export async function getEvent(db: Queryable, siteId: string, id: string): Promise<EventDto> {
  if (!/^\d{1,20}$/.test(id)) throw notFound('事件');
  const { rows } = await db.query<EventRow & { id: string }>(`${EVENT_SELECT} WHERE site_id = $1 AND id = $2::bigint`, [siteId, id]);
  const row = rows[0];
  if (!row) throw notFound('事件');
  return toEventDto(row);
}

function encodeCursor(ts: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: ts.getTime(), i: id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { ts: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { t?: unknown; i?: unknown };
    if (typeof parsed.t !== 'number' || typeof parsed.i !== 'string' || !/^\d{1,20}$/.test(parsed.i)) throw new Error('shape');
    return { ts: new Date(parsed.t), id: parsed.i };
  } catch {
    throw badRequest('INVALID_CURSOR', '分页游标无效');
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** 拼 SQL 时用：每加一个参数就返回它的占位符，避免手数序号出错。 */
class SqlBuilder {
  readonly params: unknown[] = [];
  readonly conditions: string[] = [];

  add(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }
}

export async function listEvents(db: Queryable, siteId: string, query: EventListQuery): Promise<EventPageDto> {
  const range = resolveRange(query.from, query.to, 24);
  const limit = query.limit ?? 50;
  const b = new SqlBuilder();
  b.conditions.push(`site_id = ${b.add(siteId)}`, `ts >= ${b.add(range.from)}`, `ts < ${b.add(range.to)}`);
  if (query.actions?.length) b.conditions.push(`action = ANY(${b.add(query.actions)}::text[])`);
  if (query.reasons?.length) b.conditions.push(`reasons && ${b.add(query.reasons)}::text[]`);
  if (query.ip) b.conditions.push(`ip = ${b.add(query.ip.trim())}`);
  if (query.q?.trim()) {
    const like = `%${escapeLike(query.q.trim())}%`;
    const parts = ['ip', 'path', 'ua', 'asn', 'country'].map((column) => `${column} ILIKE ${b.add(like)}`);
    b.conditions.push(`(${parts.join(' OR ')})`);
  }
  if (query.wouldAct) b.conditions.push("would_action IN ('silent', 'light', 'interactive', 'block')");
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    b.conditions.push(`(ts, id) < (${b.add(c.ts)}, ${b.add(c.id)}::bigint)`);
  }
  const sql = `${EVENT_SELECT} WHERE ${b.conditions.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ${b.add(limit + 1)}`;
  const { rows } = await db.query<EventRow & { id: string }>(sql, b.params);
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).map(toEventDto);
  const last = hasMore ? rows[limit - 1] : undefined;
  return { items, nextCursor: hasMore && last ? encodeCursor(last.ts, last.id) : null };
}

export interface IpLookupResult {
  ip: string;
  prefix: string | null;
  reputation: { score: number; failed: number; passed: number; blocked: number; updatedAt: string } | null;
  events24h: number;
  blocked24h: number;
}

export async function lookupIp(db: Queryable, scope: { siteIds: string[] }, rawIp: string): Promise<IpLookupResult> {
  const ip = normalizeIp(rawIp);
  if (!ip) throw invalid('IP 地址格式不对', { ip: rawIp });
  const prefix = ipPrefix(ip);
  const keys = prefix ? [`ip:${ip}`, `prefix:${prefix}`] : [`ip:${ip}`];
  const rep = await db.query<{ key: string; score: number; failed: number; passed: number; blocked: number; updated_at: Date }>(
    'SELECT key, score, failed, passed, blocked, updated_at FROM ip_reputation WHERE key = ANY($1::text[]) ORDER BY array_position($1::text[], key)',
    [keys],
  );
  const r = rep.rows[0];
  const stats = await db.query<{ n: string; blocked: string }>(
    `SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE action = 'block') AS blocked
     FROM events WHERE site_id = ANY($1::text[]) AND ip = $2 AND ts >= now() - interval '24 hours'`,
    [scope.siteIds, ip],
  );
  return {
    ip,
    prefix,
    reputation: r ? { score: r.score, failed: r.failed, passed: r.passed, blocked: r.blocked, updatedAt: r.updated_at.toISOString() } : null,
    events24h: Number(stats.rows[0]?.n ?? 0),
    blocked24h: Number(stats.rows[0]?.blocked ?? 0),
  };
}
