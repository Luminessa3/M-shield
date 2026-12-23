/**
 * 给运维和自动化开一个控制台会话（不经过网页登录）。
 *
 *   pnpm --filter @mshield/api exec tsx scripts/make-session.ts <邮箱> [有效小时数，默认 2]
 *
 * 为什么需要它：控制台启用自家的人机验证之后，脚本没法通过登录接口拿会话——这正是它该有的效果。
 * 线上检查（live-check）、排障脚本要访问控制台接口时，用这个脚本建一个会话，它把会话 Cookie 的**值**打到标准输出。
 *
 * 它要数据库凭据才能跑（和 reset-password 一个级别），不是网页后门：能拿到数据库的人本来就能改任何账号。
 * 只打印 token，别的什么都不打印，方便 `TOKEN=$(...)` 这样取用。
 */
import { resolve } from 'node:path';
import { loadConfig } from '../src/config';
import { openDatabase } from '../src/db/db';
import { createSession } from '../src/modules/auth';

async function main(): Promise<void> {
  const [email, hoursArg] = process.argv.slice(2).map((s) => s?.trim());
  if (!email) {
    console.error('用法：make-session.ts <邮箱> [有效小时数]');
    process.exit(2);
  }
  const hours = Number(hoursArg ?? '2');
  if (!Number.isFinite(hours) || hours <= 0 || hours > 72) {
    console.error('有效小时数要在 1 到 72 之间。');
    process.exit(2);
  }
  const config = loadConfig(process.env, resolve(import.meta.dirname, '..'));
  const db = await openDatabase(config.database);
  try {
    const found = await db.query<{ id: string }>('SELECT id FROM users WHERE lower(email) = lower($1) AND disabled_at IS NULL', [email]);
    const user = found.rows[0];
    if (!user) {
      console.error(`没有找到可用账号 ${email}（可能不存在，或者已停用）。`);
      process.exit(1);
    }
    // markLogin 不传：这是运维开的会话，不该把账号的「最后登录时间」改成现在。
    const token = await createSession(db, user.id, hours, { ip: null, userAgent: 'make-session script' });
    console.log(token);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
