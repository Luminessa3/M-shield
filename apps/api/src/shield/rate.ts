import type { Db, Queryable } from '../db/db';

/**
 * 速率计数，放在数据库里。实例会休眠、会重启、还可能不止一个，内存里的计数靠不住。
 *
 * 每个键按分钟分桶。一次请求只发一条 SQL：把这次请求涉及的几个键一起加一并读回当前计数。
 * 在这个平台上，一次判定多一次数据库往返是值得的：换来的限速是准的。
 */

const MINUTE_MS = 60_000;

export function bucketStart(now = new Date()): Date {
  return new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);
}

/**
 * 给一组键各加一，返回它们在本分钟的计数。
 * 键的格式建议是「类别:标识」，例如 ip:1.2.3.4、pf:1.2.3.0/24、tk:<令牌编号>、api:<ip>。
 */
export async function bumpRates(db: Queryable, siteId: string, keys: string[], now = new Date()): Promise<Record<string, number>> {
  const unique = [...new Set(keys.filter((k) => k.length > 0 && k.length <= 200))];
  const out: Record<string, number> = {};
  if (unique.length === 0) return out;
  const bucket = bucketStart(now);
  const values: string[] = [];
  const params: unknown[] = [siteId, bucket];
  unique.forEach((key, i) => {
    const k = `$${params.push(key)}`;
    const w = `$${params.push(1)}`;
    values.push(`($1, ${k}, $2, ${w})`);
  });
  const sql = `
    INSERT INTO rate_counters (site_id, key, bucket, count) VALUES ${values.join(', ')}
    ON CONFLICT (site_id, key, bucket) DO UPDATE SET count = rate_counters.count + EXCLUDED.count
    RETURNING key, count`;
  const { rows } = await db.query<{ key: string; count: number }>(sql, params);
  for (const row of rows) out[row.key] = Number(row.count);
  return out;
}

/** 只读不加。给「看看这个键现在多少」用。 */
export async function readRates(db: Queryable, siteId: string, keys: string[], now = new Date()): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (keys.length === 0) return out;
  const { rows } = await db.query<{ key: string; count: number }>('SELECT key, count FROM rate_counters WHERE site_id = $1 AND bucket = $2 AND key = ANY($3::text[])', [siteId, bucketStart(now), keys]);
  for (const row of rows) out[row.key] = Number(row.count);
  return out;
}

/** 清掉旧分钟桶。定时调用。
 *  失败计数按「连错后的限流时长」那样长的窗口累计（最长一天），所以桶要多留一会儿，别把它提前删了。 */
export async function cleanupRates(db: Db, now = new Date()): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM rate_counters WHERE bucket < $1', [new Date(bucketStart(now).getTime() - 26 * 60 * MINUTE_MS)]);
  return rowCount ?? 0;
}

/** 把一组键在某个时间窗里的计数清零。验证通过之后调用：之前的失败不再累计。 */
export async function clearRates(db: Queryable, siteId: string, keys: string[], at: Date): Promise<void> {
  if (keys.length === 0) return;
  await db.query('DELETE FROM rate_counters WHERE site_id = $1 AND key = ANY($2::text[]) AND bucket = $3', [siteId, keys, bucketStart(at)]);
}

/**
 * 记下「这个访客到某个时间点之前不能再验证」。已经有了一条就更长的那条说了算。
 * 放在 used_challenges 表里：它本来就是「带过期时间的标记」，过期的会被定时清理掉。
 */
export async function blockUntil(db: Queryable, id: string, siteId: string, until: Date): Promise<void> {
  await db.query(
    `INSERT INTO used_challenges (id, site_id, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET expires_at = GREATEST(used_challenges.expires_at, EXCLUDED.expires_at)`,
    [id.slice(0, 200), siteId, until],
  );
}

/** 这个访客还要被拦多少秒。没被拦，或者已经到期，返回 0。 */
export async function blockedFor(db: Queryable, id: string, now = new Date()): Promise<number> {
  const { rows } = await db.query<{ left: number }>('SELECT EXTRACT(EPOCH FROM (expires_at - $2))::float AS left FROM used_challenges WHERE id = $1', [id.slice(0, 200), now]);
  const left = Number(rows[0]?.left ?? 0);
  return Number.isFinite(left) && left > 0 ? Math.ceil(left) : 0;
}

/** 解除拦截。 */
export async function unblock(db: Queryable, id: string): Promise<void> {
  await db.query('DELETE FROM used_challenges WHERE id = $1', [id.slice(0, 200)]);
}

/** 清掉过期的挑战编号。定时调用。 */
export async function cleanupChallenges(db: Db, now = new Date()): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM used_challenges WHERE expires_at < $1', [now]);
  return rowCount ?? 0;
}

/**
 * 这些一次性标记里，哪些已经用过了。
 * 给「再看一次」数名额用：名额就是若干个一次性标记，占用时走 consumeChallenge（并发安全），数的时候一次查回来。
 */
export async function usedChallenges(db: Queryable, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await db.query<{ id: string }>('SELECT id FROM used_challenges WHERE id = ANY($1::text[])', [ids.map((id) => id.slice(0, 200))]);
  return new Set(rows.map((row) => row.id));
}

/**
 * 把一个挑战编号记为「已用」。返回 false 表示它之前已经用过，也就是重放。
 * 工作量证明的解、交互题的答案都只能提交一次，靠它来保证。
 */
export async function consumeChallenge(db: Queryable, id: string, siteId: string, expiresAt: Date): Promise<boolean> {
  try {
    await db.query('INSERT INTO used_challenges (id, site_id, expires_at) VALUES ($1, $2, $3)', [id.slice(0, 200), siteId, expiresAt]);
    return true;
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505') return false;
    throw err;
  }
}
