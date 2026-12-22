import type { AccountDto, SessionItemDto } from '@mshield/protocol';
import type { Db, Queryable } from '../db/db';
import { audit } from '../lib/audit';
import { hashPassword, verifyPassword } from '../lib/crypto';
import { AppError, badRequest, forbidden, invalid } from '../lib/errors';
import { findUserById, listSessions, normalizeEmail, revokeUserSessions, setPasswordHash, type AccountRow, type AuthContext } from './auth';

/**
 * 用户自己管理自己的账号：改名、改密码、看和踢登录设备、注销。
 * 系统管理员删用户也走这里的 deleteAccountCascade。
 */

export function toAccountDto(account: AccountRow): AccountDto {
  return { id: account.id, name: account.name, createdAt: account.created_at.toISOString() };
}

export async function renameAccount(db: Db, auth: AuthContext, rawName: string): Promise<AccountDto> {
  const name = rawName.trim();
  if (!name) throw invalid('账号名称不能是空的');
  await db.transaction(async (tx) => {
    await tx.query('UPDATE accounts SET name = $2 WHERE id = $1', [auth.account.id, name]);
    await audit(tx, { accountId: auth.account.id, userId: auth.user.id, action: 'account.update', target: auth.account.id, meta: { name } });
  });
  return toAccountDto({ ...auth.account, name });
}

/**
 * 改密码。当前密码不对是 401（和「没登录」用同一个状态码，但错误码不同，前端据此只清掉密码框而不是跳登录页）。
 * 改完之后别的设备上的会话全部作废，只留下现在正在用的这一个：密码泄露了才改密码的话，要把小偷踢出去。
 */
export async function changePassword(db: Db, auth: AuthContext, currentPassword: string, newPassword: string): Promise<void> {
  const user = await findUserById(db, auth.user.id);
  if (!user) throw new AppError(401, 'UNAUTHORIZED', '请先登录');
  if (!(await verifyPassword(currentPassword, user.password_hash))) throw new AppError(401, 'WRONG_PASSWORD', '当前密码不对');
  const passwordHash = await hashPassword(newPassword);
  await db.transaction(async (tx) => {
    await setPasswordHash(tx, user.id, passwordHash);
    await revokeUserSessions(tx, user.id, auth.sessionId);
    await audit(tx, { accountId: auth.account.id, userId: user.id, action: 'account.change_password', target: user.id });
  });
}

export function toSessionItemDto(row: { id: string; created_at: Date; last_seen_at: Date | null; ip: string | null; user_agent: string | null }, currentSessionId: string): SessionItemDto {
  return {
    id: row.id,
    createdAt: row.created_at.toISOString(),
    lastSeenAt: row.last_seen_at ? row.last_seen_at.toISOString() : null,
    current: row.id === currentSessionId,
    ip: row.ip,
    userAgent: row.user_agent,
  };
}

export async function listSessionItems(db: Queryable, userId: string, currentSessionId: string): Promise<SessionItemDto[]> {
  return (await listSessions(db, userId)).map((row) => toSessionItemDto(row, currentSessionId));
}

/**
 * 删掉一个账号和它的全部数据：用户、会话、站点，以及站点下面那些没有外键级联的数据（事件、聚合、限速计数、挑战编号、验证码）。
 * 必须在事务里调用。返回被删的站点 id，调用方拿去清防护盾的内存缓存。
 * audit_log 没有外键，审计记录留着。
 */
export async function deleteAccountCascade(tx: Queryable, accountId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>('SELECT id FROM sites WHERE account_id = $1', [accountId]);
  const siteIds = rows.map((r) => r.id);
  if (siteIds.length > 0) {
    await tx.query('DELETE FROM events WHERE site_id = ANY($1::text[])', [siteIds]);
    await tx.query('DELETE FROM rollups_1m WHERE site_id = ANY($1::text[])', [siteIds]);
    await tx.query('DELETE FROM rate_counters WHERE site_id = ANY($1::text[])', [siteIds]);
    await tx.query('DELETE FROM used_challenges WHERE site_id = ANY($1::text[])', [siteIds]);
  }
  await tx.query('DELETE FROM email_codes WHERE email IN (SELECT email FROM users WHERE account_id = $1)', [accountId]);
  // accounts 上的 ON DELETE CASCADE 带走 users（再到 sessions）和 sites（再到主机名、源站、密钥、策略版本、名单）。
  await tx.query('DELETE FROM accounts WHERE id = $1', [accountId]);
  return siteIds;
}

/**
 * 注销自己的账号。要输入邮箱确认，防误点。
 * 系统管理员不能注销自己：注销了就没有人能进管理后台了。
 */
export async function deleteOwnAccount(db: Db, auth: AuthContext, confirmEmail: string): Promise<string[]> {
  if (normalizeEmail(confirmEmail) !== auth.user.email) throw badRequest('CONFIRM_MISMATCH', '输入的邮箱和当前登录的账号不一致');
  if (auth.user.system_role === 'admin') throw forbidden('系统管理员不能注销自己。要删除这个账号，请先用另一个系统管理员来操作。');
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{ n: string }>('SELECT COUNT(*) AS n FROM sites WHERE account_id = $1 AND deleted_at IS NULL', [auth.account.id]);
    await audit(tx, { accountId: auth.account.id, userId: auth.user.id, action: 'account.delete', target: auth.account.id, meta: { email: auth.user.email, siteCount: Number(rows[0]?.n ?? 0) } });
    return deleteAccountCascade(tx, auth.account.id);
  });
}

/**
 * 头像的校验与规整：
 *   null / 空串 —— 清除；
 *   preset:<emoji> —— 用内置的预设头像（不存图片，省空间）；
 *   data:image/(png|jpeg|webp);base64,… —— 小图片，解码后不超过 150KB。
 * 别的写法一律拒绝：头像会写进每个会话响应里，不能让它成为存放任意内容的地方。
 */
export function normalizeAvatar(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (/^preset:\p{Extended_Pictographic}{1,8}$/u.test(value)) return value;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(value);
  if (!match) throw invalid('头像格式不对：只支持预设头像或 PNG/JPEG/WebP 图片');
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length > 150 * 1024) throw invalid('头像太大了，最大 150KB');
  if (bytes.length < 32) throw invalid('头像图片是坏的（内容太短）');
  return value;
}

/** 改头像。审计里只记类型（预设还是图片），不记内容。 */
export async function setAvatar(db: Db, auth: AuthContext, raw: string | null): Promise<string | null> {
  const avatar = normalizeAvatar(raw);
  await db.transaction(async (tx) => {
    await tx.query('UPDATE users SET avatar = $2 WHERE id = $1', [auth.user.id, avatar]);
    await audit(tx, {
      accountId: auth.account.id,
      userId: auth.user.id,
      action: 'account.avatar',
      target: auth.user.id,
      meta: { kind: avatar === null ? 'none' : avatar.startsWith('preset:') ? 'preset' : 'image' },
    });
  });
  return avatar;
}