/**
 * 重置站长账号的密码。
 *
 *   MESHIELD_DATABASE_URL=<连接串> pnpm --filter @mshield/api exec tsx scripts/reset-password.ts <邮箱> <新密码>
 *
 * 按环境变量（或 apps/api/.env）连数据库，不启动服务。库里有用户时 MESHIELD_BOOTSTRAP_PASSWORD 会被忽略，
 * 忘记密码只能用这个办法。密码至少 10 位。重置后这个账号所有已登录的会话都会失效。
 */
import { resolve } from 'node:path';
import { hashPassword } from '../src/lib/crypto';
import { loadConfig } from '../src/config';
import { openDatabase } from '../src/db/db';

async function main(): Promise<void> {
  const [email, password] = process.argv.slice(2).map((s) => s?.trim());
  if (!email || !password) {
    console.error('用法：reset-password.ts <邮箱> <新密码>');
    process.exit(2);
  }
  if (password.length < 10) {
    console.error('新密码至少 10 位。');
    process.exit(2);
  }
  const config = loadConfig(process.env, resolve(import.meta.dirname, '..'));
  const db = await openDatabase(config.database);
  try {
    const hash = await hashPassword(password);
    const { rowCount } = await db.query('UPDATE users SET password_hash = $2 WHERE lower(email) = lower($1)', [email, hash]);
    if (rowCount === 0) {
      console.error(`没有找到邮箱为 ${email} 的账号。`);
      process.exit(1);
    }
    // 让这个账号所有已登录的会话失效。
    await db.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(email) = lower($1))', [email]);
    console.log(`已重置 ${email} 的密码，旧会话已全部失效。数据库：${config.database.mode}`);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
