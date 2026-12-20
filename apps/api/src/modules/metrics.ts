import type {
  MetricsTotals,
  OverviewDto,
  SeriesBucket,
  SeriesDto,
  SeriesPointDto,
  SiteMetricsDto,
  SiteMode,
  TopDto,
  TopItemDto,
  TopKind,
} from '@mshield/protocol';
import type { Queryable } from '../db/db';
import { invalid } from '../lib/errors';
import { HOUR_MS, MINUTE_MS, type DateRange } from '../lib/time';
import { CHALLENGE_HIST_SIZE, emptyHist, percentileFromHist } from './events';

export interface RollupRow {
  site_id: string;
  bucket: Date;
  requests: number;
  passed: number;
  silent: number;
  light: number;
  interactive: number;
  blocked: number;
  would_challenge: number;
  would_block: number;
  ch_passed: number;
  ch_failed: number;
  ch_timeout: number;
  challenge_hist: number[];
  /** bigint 在不同驱动下可能是 number、string 或 BigInt。 */
  bytes: number | string | bigint;
}

export function emptyTotals(): MetricsTotals {
  return {
    requests: 0,
    passed: 0,
    challenged: 0,
    silent: 0,
    light: 0,
    interactive: 0,
    blocked: 0,
    observeWouldChallenge: 0,
    observeWouldBlock: 0,
    challengePassed: 0,
    challengeFailed: 0,
    challengeTimeout: 0,
    challengeMsP50: null,
    challengeMsP99: null,
    bytes: 0,
    humanPassRate: null,
  };
}

/** 累加聚合行，最后转成接口上的汇总数字。 */
export class TotalsAccumulator {
  requests = 0;
  passed = 0;
  silent = 0;
  light = 0;
  interactive = 0;
  blocked = 0;
  wouldChallenge = 0;
  wouldBlock = 0;
  chPassed = 0;
  chFailed = 0;
  chTimeout = 0;
  hist = emptyHist();
  bytes = 0;

  addRow(row: RollupRow): void {
    this.requests += Number(row.requests);
    this.passed += Number(row.passed);
    this.silent += Number(row.silent);
    this.light += Number(row.light);
    this.interactive += Number(row.interactive);
    this.blocked += Number(row.blocked);
    this.wouldChallenge += Number(row.would_challenge);
    this.wouldBlock += Number(row.would_block);
    this.chPassed += Number(row.ch_passed);
    this.chFailed += Number(row.ch_failed);
    this.chTimeout += Number(row.ch_timeout);
    this.bytes += Number(row.bytes);
    for (let i = 0; i < CHALLENGE_HIST_SIZE; i++) {
      this.hist[i] = (this.hist[i] ?? 0) + Number(row.challenge_hist?.[i] ?? 0);
    }
  }

  merge(other: TotalsAccumulator): void {
    this.requests += other.requests;
    this.passed += other.passed;
    this.silent += other.silent;
    this.light += other.light;
    this.interactive += other.interactive;
    this.blocked += other.blocked;
    this.wouldChallenge += other.wouldChallenge;
    this.wouldBlock += other.wouldBlock;
    this.chPassed += other.chPassed;
    this.chFailed += other.chFailed;
    this.chTimeout += other.chTimeout;
    this.bytes += other.bytes;
    for (let i = 0; i < CHALLENGE_HIST_SIZE; i++) {
      this.hist[i] = (this.hist[i] ?? 0) + (other.hist[i] ?? 0);
    }
  }

  toDto(): MetricsTotals {
    const attempts = this.chPassed + this.chFailed + this.chTimeout;
    return {
      requests: this.requests,
      passed: this.passed,
      challenged: this.silent + this.light + this.interactive,
      silent: this.silent,
      light: this.light,
      interactive: this.interactive,
      blocked: this.blocked,
      observeWouldChallenge: this.wouldChallenge,
      observeWouldBlock: this.wouldBlock,
      challengePassed: this.chPassed,
      challengeFailed: this.chFailed,
      challengeTimeout: this.chTimeout,
      challengeMsP50: percentileFromHist(this.hist, 50),
      challengeMsP99: percentileFromHist(this.hist, 99),
      bytes: this.bytes,
      humanPassRate: attempts === 0 ? null : Math.round((this.chPassed / attempts) * 10_000) / 10_000,
    };
  }
}

/** 判定「正在被攻击」的门槛：最近 5 分钟里，被挑战加被拒绝的请求数不少于这个值…… */
const ATTACK_MIN_FLAGGED = 20;
/** ……并且占全部请求的比例不低于这个值。 */
const ATTACK_MIN_RATIO = 0.5;

const ATTACK_WINDOW_MS = 5 * MINUTE_MS;

export interface OverviewSite {
  id: string;
  name: string;
  hostnames: string[];
  mode: SiteMode;
  siteKey: string;
}

export async function getOverview(db: Queryable, sites: readonly OverviewSite[], range: DateRange, egressDailyLimitBytes: number, now = new Date()): Promise<OverviewDto> {
  const accumulators = new Map<string, TotalsAccumulator>();
  for (const site of sites) accumulators.set(site.id, new TotalsAccumulator());
  const recent = new Map<string, { flagged: number; requests: number }>();
  const recentCut = now.getTime() - ATTACK_WINDOW_MS;

  if (sites.length > 0) {
    const { rows } = await db.query<RollupRow>(
      'SELECT * FROM rollups_1m WHERE site_id = ANY($1::text[]) AND bucket >= $2 AND bucket < $3',
      [sites.map((s) => s.id), range.from, range.to],
    );
    for (const row of rows) {
      accumulators.get(row.site_id)?.addRow(row);
      if (row.bucket.getTime() >= recentCut) {
        let r = recent.get(row.site_id);
        if (!r) {
          r = { flagged: 0, requests: 0 };
          recent.set(row.site_id, r);
        }
        r.requests += Number(row.requests);
        r.flagged += Number(row.silent) + Number(row.light) + Number(row.interactive) + Number(row.blocked);
      }
    }
  }

  const all = new TotalsAccumulator();
  const siteDtos: SiteMetricsDto[] = sites.map((site) => {
    const acc = accumulators.get(site.id) ?? new TotalsAccumulator();
    all.merge(acc);
    const r = recent.get(site.id) ?? { flagged: 0, requests: 0 };
    const underAttack = r.flagged >= ATTACK_MIN_FLAGGED && r.flagged / Math.max(r.requests, 1) >= ATTACK_MIN_RATIO;
    return {
      site: { id: site.id, name: site.name, hostnames: site.hostnames, mode: site.mode, siteKey: site.siteKey },
      totals: acc.toDto(),
      quota: { egressBytes: acc.bytes, dailyEgressLimitBytes: egressDailyLimitBytes },
      underAttack,
    };
  });

  return { from: range.from.toISOString(), to: range.to.toISOString(), totals: all.toDto(), sites: siteDtos };
}

const BUCKET_STEP_MS: Record<SeriesBucket, number> = { '1m': MINUTE_MS, '1h': HOUR_MS, '1d': 24 * HOUR_MS };
const MAX_SERIES_POINTS = 2000;

interface SeriesRow {
  bucket: Date;
  requests: number | string;
  passed: number | string;
  silent: number | string;
  light: number | string;
  interactive: number | string;
  blocked: number | string;
  ch_passed: number | string;
  ch_failed: number | string;
  bytes: number | string | bigint;
}

/** 时间序列。缺失的桶补零，方便前端直接画图。 */
export async function getSeries(db: Queryable, siteId: string, range: DateRange, bucket: SeriesBucket): Promise<SeriesDto> {
  const stepMs = BUCKET_STEP_MS[bucket];
  const span = range.to.getTime() - range.from.getTime();
  if (span / stepMs > MAX_SERIES_POINTS) throw invalid('时间范围太大，请换一个更大的粒度');
  // PostgreSQL 的 date_trunc 只认完整单位名。
  const truncUnit = bucket === '1h' ? 'hour' : 'day';

  const sql = bucket === '1m'
    ? `SELECT bucket, requests, passed, silent, light, interactive, blocked, ch_passed, ch_failed, bytes FROM rollups_1m WHERE site_id = $1 AND bucket >= $2 AND bucket < $3 ORDER BY bucket`
    : `SELECT date_trunc($4, bucket) AS bucket, SUM(requests) AS requests, SUM(passed) AS passed, SUM(silent) AS silent, SUM(light) AS light,
              SUM(interactive) AS interactive, SUM(blocked) AS blocked, SUM(ch_passed) AS ch_passed, SUM(ch_failed) AS ch_failed, SUM(bytes) AS bytes
       FROM rollups_1m WHERE site_id = $1 AND bucket >= $2 AND bucket < $3 GROUP BY 1 ORDER BY 1`;
  const params = bucket === '1m' ? [siteId, range.from, range.to] : [siteId, range.from, range.to, truncUnit];
  const { rows } = await db.query<SeriesRow>(sql, params);
  const byBucket = new Map<number, SeriesRow>();
  for (const row of rows) byBucket.set(new Date(row.bucket).getTime(), row);

  const points: SeriesPointDto[] = [];
  const start = Math.floor(range.from.getTime() / stepMs) * stepMs;
  const end = range.to.getTime();
  for (let t = start; t < end; t += stepMs) {
    const row = byBucket.get(t);
    points.push({
      bucket: new Date(t).toISOString(),
      requests: Number(row?.requests ?? 0),
      passed: Number(row?.passed ?? 0),
      silent: Number(row?.silent ?? 0),
      light: Number(row?.light ?? 0),
      interactive: Number(row?.interactive ?? 0),
      blocked: Number(row?.blocked ?? 0),
      challengePassed: Number(row?.ch_passed ?? 0),
      challengeFailed: Number(row?.ch_failed ?? 0),
      bytes: Number(row?.bytes ?? 0),
    });
  }
  return { bucket, from: new Date(start).toISOString(), to: range.to.toISOString(), points };
}

const TOP_COLUMNS: Record<TopKind, string> = { ip: 'ip', asn: 'asn', path: 'path', country: 'country' };

/** 排行榜。直接从事件表算，所以只覆盖事件还在保留期内的范围。 */
export async function getTop(db: Queryable, siteId: string, kind: TopKind, range: DateRange, flaggedOnly: boolean, limit: number): Promise<TopDto> {
  const column = TOP_COLUMNS[kind];
  const { rows } = await db.query<TopItemDto>(
    `SELECT ${column} AS key,
            COUNT(*)::int AS requests,
            COUNT(*) FILTER (WHERE action = 'block')::int AS blocked,
            COUNT(*) FILTER (WHERE action IN ('silent', 'light', 'interactive'))::int AS challenged
     FROM events
     WHERE site_id = $1 AND kind = 'request' AND ts >= $2 AND ts < $3
       AND ($4::boolean = false OR action <> 'pass')
       AND ${column} IS NOT NULL AND ${column} <> ''
     GROUP BY 1 ORDER BY requests DESC, key ASC LIMIT $5`,
    [siteId, range.from, range.to, flaggedOnly, limit],
  );
  return { kind, items: rows };
}
