import type { Db, Queryable } from '../db/db';

/**
 * 点字题轨迹判定的「真人数据」采样与报表。
 *
 * 为什么要有它：轨迹判定的阈值（反应时间、轨迹密度、笔直、匀速、节奏）是先按合成的「像人」轨迹定的；
 * 合成数据不等于真人。这里把每次交卷的特征数值脱敏记下来（不记 IP、UA、坐标、是哪个字），
 * 攒够真实流量之后用 `scripts/calibrate-click-trail.ts` 看真人的分布，再决定阈值要不要调。
 */
export interface ClickTrailSample {
  human: boolean;
  outcome: 'passed' | 'failed';
  /** 题目画好到第一次点击（毫秒）。旧脚本没报 readyAt 时为空。 */
  reactionMs?: number | null;
  /** 两段点击之间指针采样的最少数量。 */
  samples?: number | null;
  /** 最直的那段里，采样点到连线的最大垂直偏差（像素）。 */
  maxDevPx?: number | null;
  /** 最匀的那段的步长变异系数。 */
  uniformCv?: number | null;
  /** 两段点击间隔之差（毫秒，绝对值）。 */
  rhythmDeltaMs?: number | null;
  touch: boolean;
  keyboard: boolean;
  reasons: string[];
}

export async function recordClickTrailSample(db: Queryable, siteId: string, sample: ClickTrailSample): Promise<void> {
  // 采样是「锦上添花」的数据：写失败不能影响验证本身，所以调用方要 catch 掉错误。
  await db.query(
    `INSERT INTO click_trail_samples (site_id, human, outcome, reaction_ms, samples, max_dev_px, uniform_cv, rhythm_delta_ms, touch, keyboard, reasons)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      siteId,
      sample.human,
      sample.outcome,
      sample.reactionMs ?? null,
      sample.samples ?? null,
      sample.maxDevPx ?? null,
      sample.uniformCv ?? null,
      sample.rhythmDeltaMs ?? null,
      sample.touch,
      sample.keyboard,
      sample.reasons,
    ],
  );
}

export interface TrailDistribution {
  human: boolean;
  outcome: string;
  count: number;
  reactionMs: { p50: number | null; p90: number | null; p99: number | null };
  samples: { p50: number | null; p10: number | null };
  maxDevPx: { p50: number | null; p99: number | null };
  uniformCv: { p10: number | null; p50: number | null };
  rhythmDeltaMs: { p10: number | null; p50: number | null };
}

/** 按「像不像人 + 通过与否」分组，给出各特征的百分位。 */
export async function clickTrailDistribution(db: Queryable, opts: { siteId?: string; days?: number } = {}): Promise<TrailDistribution[]> {
  const days = Math.max(1, Math.min(365, opts.days ?? 30));
  const { rows } = await db.query<TrailDistribution>(
    `SELECT human,
            outcome,
            COUNT(*)::int AS count,
            json_build_object('p50', percentile_cont(0.5) WITHIN GROUP (ORDER BY reaction_ms), 'p90', percentile_cont(0.9) WITHIN GROUP (ORDER BY reaction_ms), 'p99', percentile_cont(0.99) WITHIN GROUP (ORDER BY reaction_ms)) AS "reactionMs",
            json_build_object('p50', percentile_cont(0.5) WITHIN GROUP (ORDER BY samples), 'p10', percentile_cont(0.1) WITHIN GROUP (ORDER BY samples)) AS "samples",
            json_build_object('p50', percentile_cont(0.5) WITHIN GROUP (ORDER BY max_dev_px), 'p99', percentile_cont(0.99) WITHIN GROUP (ORDER BY max_dev_px)) AS "maxDevPx",
            json_build_object('p10', percentile_cont(0.1) WITHIN GROUP (ORDER BY uniform_cv), 'p50', percentile_cont(0.5) WITHIN GROUP (ORDER BY uniform_cv)) AS "uniformCv",
            json_build_object('p10', percentile_cont(0.1) WITHIN GROUP (ORDER BY rhythm_delta_ms), 'p50', percentile_cont(0.5) WITHIN GROUP (ORDER BY rhythm_delta_ms)) AS "rhythmDeltaMs"
     FROM click_trail_samples
     WHERE at > now() - make_interval(days => $1)
       AND ($2::text IS NULL OR site_id = $2)
     GROUP BY human, outcome
     ORDER BY human DESC, count DESC`,
    [days, opts.siteId ?? null],
  );
  return rows;
}

/** 每种判定原因的命中次数（看哪一条最常拦人，误伤通常就出在它身上）。 */
export async function clickTrailReasonCounts(db: Queryable, opts: { siteId?: string; days?: number } = {}): Promise<Array<{ reason: string; human: boolean; count: number }>> {
  const days = Math.max(1, Math.min(365, opts.days ?? 30));
  const { rows } = await db.query<{ reason: string; human: boolean; count: number }>(
    `SELECT unnest(reasons) AS reason, human, COUNT(*)::int AS count
     FROM click_trail_samples
     WHERE at > now() - make_interval(days => $1) AND ($2::text IS NULL OR site_id = $2)
     GROUP BY 1, 2
     ORDER BY count DESC
     LIMIT 40`,
    [days, opts.siteId ?? null],
  );
  return rows;
}

/** 清理过期的采样（默认留 90 天）。跟着定时维护一起跑。 */
export async function cleanupClickTrailSamples(db: Db, days = 90): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM click_trail_samples WHERE at < now() - make_interval(days => $1)', [Math.max(1, days)]);
  return rowCount ?? 0;
}
