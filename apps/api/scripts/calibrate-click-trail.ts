/**
 * 用真人数据校准点字题的轨迹判定阈值。
 *
 *   pnpm --filter @mshield/api exec node --import tsx scripts/calibrate-click-trail.ts [--days=30] [--site=<站点id>]
 *
 * 数据来源：线上每次交卷都会往 click_trail_samples 记一行脱敏的特征（见 src/modules/clickTrailStats.ts）。
 * 这个脚本把「真人（判为像人并通过）」和「被判不像人的」两组的分布摆在一起，并对照当前阈值，
 * 告诉你阈值离真人的实际行为有多远。**阈值不是看这个数字自动改的**：先看真人的低分位有没有碰到阈值，
 * 再改 shield-core 里的常量并重跑测试。
 *
 * 连接串：环境变量 MESHIELD_DATABASE_URL，没设就读 apps/api/.env.prod（也就是线上在用的库，只读）。
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  MIN_REACTION_MS,
  MIN_SEGMENT_MS,
  MIN_SEGMENT_SAMPLES,
  STRAIGHT_DEV_PX,
  STRAIGHT_MIN_SAMPLES,
  UNIFORM_CV,
  UNIFORM_MIN_SAMPLES,
} from '@mshield/shield-core';
import { prepareDatabaseUrl } from '../src/db/db';
import { clickTrailDistribution, clickTrailReasonCounts } from '../src/modules/clickTrailStats';

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, '..');

function databaseUrl(): string {
  if (process.env.MESHIELD_DATABASE_URL) return process.env.MESHIELD_DATABASE_URL;
  for (const raw of readFileSync(join(apiRoot, '.env.prod'), 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('MESHIELD_DATABASE_URL=')) return line.slice('MESHIELD_DATABASE_URL='.length).replace(/^["']|["']$/g, '');
  }
  throw new Error('没有找到数据库连接串（环境变量 MESHIELD_DATABASE_URL 或 apps/api/.env.prod）');
}

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const fmt = (v: number | null | undefined): string => (v === null || v === undefined ? '—' : Math.round(Number(v) * 10) / 10 + '');
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

async function main(): Promise<void> {
  const days = Number(arg('days') ?? 30);
  const siteId = arg('site');
  const pool = new pg.Pool({ connectionString: prepareDatabaseUrl(databaseUrl()), max: 1 });
  try {
    // 表可能还没建（还没部署过带 0004 迁移的版本）。
    const exists = await pool.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_name = 'click_trail_samples'");
    if ((exists.rows[0]?.n ?? 0) === 0) {
      console.log('click_trail_samples 表还不存在：先部署带 0004 迁移的版本，跑一段时间再来。');
      return;
    }
    const rows = await clickTrailDistribution(pool, { days, ...(siteId ? { siteId } : {}) });
    if (rows.length === 0) {
      console.log(`最近 ${days} 天没有采样。线上有真实访客交卷之后再来跑。`);
      return;
    }
    console.log(`最近 ${days} 天${siteId ? `、站点 ${siteId}` : ''}的点字轨迹特征分布：\n`);
    console.log('分组'.padEnd(18) + '样本'.padStart(6) + '  反应时间 p50/p90/p99'.padEnd(28) + '采样数 p10/p50'.padEnd(20) + '最直偏差 p50/p99'.padEnd(22) + '匀速 CV p10/p50'.padEnd(22) + '节奏差 p10/p50');
    for (const r of rows) {
      const label = `${r.human ? '像人' : '不像人'}·${r.outcome}`;
      console.log(
        label.padEnd(18) +
          String(r.count).padStart(6) +
          `  ${fmt(num((r.reactionMs ?? {}).p50))}/${fmt(num((r.reactionMs ?? {}).p90))}/${fmt(num((r.reactionMs ?? {}).p99))}`.padEnd(28) +
          ` ${fmt(num((r.samples ?? {}).p10))}/${fmt(num((r.samples ?? {}).p50))}`.padEnd(20) +
          ` ${fmt(num((r.maxDevPx ?? {}).p50))}/${fmt(num((r.maxDevPx ?? {}).p99))}`.padEnd(22) +
          ` ${fmt(num((r.uniformCv ?? {}).p10))}/${fmt(num((r.uniformCv ?? {}).p50))}`.padEnd(22) +
          ` ${fmt(num((r.rhythmDeltaMs ?? {}).p10))}/${fmt(num((r.rhythmDeltaMs ?? {}).p50))}`,
      );
    }
    console.log('\n当前阈值（shield-core）：');
    console.log(`  反应时间 >= ${MIN_REACTION_MS} 毫秒；每段采样 >= ${MIN_SEGMENT_SAMPLES} 个且移动 >= ${MIN_SEGMENT_MS} 毫秒`);
    console.log(`  笔直：>= ${STRAIGHT_MIN_SAMPLES} 个采样时最大垂直偏差 < ${STRAIGHT_DEV_PX} 像素算机器`);
    console.log(`  匀速：>= ${UNIFORM_MIN_SAMPLES} 个采样时步长变异系数 < ${UNIFORM_CV} 算机器`);
    const human = rows.filter((r) => r.human).reduce((s, r) => s + r.count, 0);
    const robot = rows.filter((r) => !r.human).reduce((s, r) => s + r.count, 0);
    console.log(`\n样本合计：像人 ${human} 条，不像人 ${robot} 条。`);
    if (human < 100) console.log('像人的样本还不到 100 条，分布还说明不了问题——先攒数据，别急着改阈值。');
    const reasons = await clickTrailReasonCounts(pool, { days, ...(siteId ? { siteId } : {}) });
    if (reasons.length > 0) {
      console.log('\n判定原因命中次数（像人的样本里出现某条原因 = 可能的误伤，优先看）：');
      for (const r of reasons) console.log(`  ${r.human ? '像人' : '不像人'}  ${r.reason}  ×${r.count}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('校准报表没有跑完：', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
