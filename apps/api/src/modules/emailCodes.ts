import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Queryable } from '../db/db';

/**
 * 邮箱验证码：签发、校验、限频。注册和找回密码共用这一套，用 purpose 区分。
 *
 * 几条规则和它们的理由：
 *   - 只存哈希，而且是用主密钥做的 HMAC：验证码只有六位，单纯 sha256 的话库一旦泄露，一秒钟就能把所有的码穷举出来。
 *   - 同一个邮箱同一种用途 60 秒内只能发一次：免得被人拿去刷别人的邮箱。
 *   - 填错 5 次这个码就作废：六位数一共一百万种，不限次数就能猜出来。
 *   - 「60 秒内发过没有」的判断和写入是同一条语句（带条件的 upsert），并发请求也只会有一个成功。
 *   - 所有时间都用调用方传进来的 now（应用服务器的时钟），不混用数据库的 now()，两边时钟有偏差时规则也不会乱。
 */

export type EmailCodePurpose = 'register' | 'reset-password';

export const EMAIL_CODE_TTL_SEC = 10 * 60;
export const EMAIL_CODE_RESEND_SEC = 60;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

export type IssueResult = { ok: true } | { ok: false; waitSec: number };

export type VerifyResult = { ok: true } | { ok: false; reason: 'missing' | 'expired' | 'invalid' | 'exhausted' };

/** 验证码的哈希。带上邮箱和用途：同一个码换个别的地方就不认。 */
export function emailCodeHash(key: Buffer, email: string, purpose: EmailCodePurpose, code: string): string {
  return createHmac('sha256', key).update(`${purpose}:${email}:${code}`).digest('hex');
}

/**
 * 给这个邮箱记下一个新的验证码（code 由调用方生成并负责发出去），旧的作废。
 * 60 秒内已经发过时返回 ok: false 和还要等的秒数。
 */
export async function issueEmailCode(db: Queryable, key: Buffer, input: { email: string; purpose: EmailCodePurpose; code: string; now: Date }): Promise<IssueResult> {
  const { email, purpose, now } = input;
  const { rows } = await db.query<{ created_at: Date }>(
    `INSERT INTO email_codes (email, purpose, code_hash, expires_at, created_at, attempts)
     VALUES ($1, $2, $3, $4, $5, 0)
     ON CONFLICT (email, purpose) DO UPDATE SET
       code_hash = EXCLUDED.code_hash,
       expires_at = EXCLUDED.expires_at,
       created_at = EXCLUDED.created_at,
       attempts = 0
     WHERE email_codes.created_at <= $5::timestamptz - make_interval(secs => $6)
     RETURNING created_at`,
    [email, purpose, emailCodeHash(key, email, purpose, input.code), new Date(now.getTime() + EMAIL_CODE_TTL_SEC * 1000), now, EMAIL_CODE_RESEND_SEC],
  );
  if (rows.length > 0) return { ok: true };
  return { ok: false, waitSec: await resendWaitSec(db, email, purpose, now) };
}

/** 距离可以再发一次还要等几秒（向上取整，至少 1）。 */
async function resendWaitSec(db: Queryable, email: string, purpose: EmailCodePurpose, now: Date): Promise<number> {
  const { rows } = await db.query<{ wait: number | string }>(
    `SELECT CEIL(EXTRACT(EPOCH FROM (created_at + make_interval(secs => $3) - $2::timestamptz))) AS wait
     FROM email_codes WHERE email = $1 AND purpose = $4`,
    [email, now, EMAIL_CODE_RESEND_SEC, purpose],
  );
  const wait = Number(rows[0]?.wait ?? 0);
  return Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 1;
}

/**
 * 签发之后邮件没发出去时调用：把这一次写的那条记录撤掉，用户不用白等 60 秒。
 * 按创建时间精确匹配，不会误删别人在这期间新签发的。
 */
export async function withdrawEmailCode(db: Queryable, input: { email: string; purpose: EmailCodePurpose; issuedAt: Date }): Promise<void> {
  await db.query('DELETE FROM email_codes WHERE email = $1 AND purpose = $2 AND created_at = $3', [input.email, input.purpose, input.issuedAt]);
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/**
 * 校验验证码。对了就把它作废（一次性的）；错了记一次，错满次数也作废。
 * 「没有记录」和「码不对」分开返回，调用方按需决定要不要对访客说成同一句话。
 */
export async function verifyEmailCode(db: Queryable, key: Buffer, input: { email: string; purpose: EmailCodePurpose; code: string; now: Date }): Promise<VerifyResult> {
  const { email, purpose, code, now } = input;
  const { rows } = await db.query<{ code_hash: string; expires_at: Date; attempts: number }>('SELECT code_hash, expires_at, attempts FROM email_codes WHERE email = $1 AND purpose = $2', [email, purpose]);
  const row = rows[0];
  if (!row) return { ok: false, reason: 'missing' };
  if (row.expires_at.getTime() <= now.getTime()) {
    await clearEmailCode(db, email, purpose);
    return { ok: false, reason: 'expired' };
  }
  if (!sameHash(row.code_hash, emailCodeHash(key, email, purpose, code))) {
    const attempts = Number(row.attempts) + 1;
    if (attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
      await clearEmailCode(db, email, purpose);
      return { ok: false, reason: 'exhausted' };
    }
    // 带上 code_hash 作条件：这期间如果重新签发过（哈希变了、次数已清零），这次填错不记到新的码上。
    await db.query('UPDATE email_codes SET attempts = $4 WHERE email = $1 AND purpose = $2 AND code_hash = $3', [email, purpose, row.code_hash, attempts]);
    return { ok: false, reason: 'invalid' };
  }
  // 用「删除并看影响了几行」来保证一次性：并发提交同一个码时只有一个能删到。
  const { rowCount } = await db.query('DELETE FROM email_codes WHERE email = $1 AND purpose = $2 AND code_hash = $3', [email, purpose, row.code_hash]);
  return rowCount > 0 ? { ok: true } : { ok: false, reason: 'invalid' };
}

export async function clearEmailCode(db: Queryable, email: string, purpose: EmailCodePurpose): Promise<void> {
  await db.query('DELETE FROM email_codes WHERE email = $1 AND purpose = $2', [email, purpose]);
}

/** 清掉过期的验证码。定时任务调用。过期即失效，留着没有用处。 */
export async function cleanupEmailCodes(db: Queryable, now = new Date()): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM email_codes WHERE expires_at < $1', [now]);
  return rowCount ?? 0;
}
