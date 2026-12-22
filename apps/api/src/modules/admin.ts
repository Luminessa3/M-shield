import type {
  AdminCreateUserBody,
  AdminCreateUserDto,
  AdminSettingsDto,
  AdminSiteDto,
  AdminSitePageDto,
  AdminStatsDto,
  AdminUpdateSettingsBody,
  AdminUpdateUserBody,
  AdminUserDto,
  AdminUserPageDto,
} from '@mshield/protocol';
import { randomInt } from 'node:crypto';
import type { Db, Queryable } from '../db/db';
import { audit } from '../lib/audit';
import { hashPassword } from '../lib/crypto';
import { AppError, forbidden, notFound } from '../lib/errors';
import { deleteAccountCascade } from './account';
import { assertEmailLooksValid, createUserWithAccount, findUserById, revokeUserSessions, setPasswordHash, type SafeUser } from './auth';
import { effectivePolicy } from './policies';
import { getPlatformSettings, resolvePlatformSettings, writePlatformSettings, type PlatformSettings } from './platform';

/**
 * 系统管理：系统管理员对全平台的用户、站点、设置做的事。
 * 每个操作都写审计记录：account_id 记的是被操作的那个账号（数据属于谁），user_id 记的是动手的管理员。
 * 这张表没有外键，被删掉的账号的审计记录也留得住。
 */

/** 动手的人。只需要这几项，免得整个登录上下文传来传去。 */
export interface AdminActor {
  id: string;
  accountId: string;
  email: string;
}

export function adminActorOf(user: Pick<SafeUser, 'id' | 'account_id' | 'email'>): AdminActor {
  return { id: user.id, accountId: user.account_id, email: user.email };
}

export interface PageQuery {
  /** 模糊搜索的关键字。 */
  query?: string;
  page: number;
  pageSize: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/** 列表查询的范围。page 从 1 开始；pageSize 默认 20，最多 100。 */
export function normalizePage(raw: { query?: string; page?: number; pageSize?: number }): PageQuery {
  return {
    query: raw.query?.trim() || undefined,
    page: Math.max(1, Math.floor(raw.page ?? 1)),
    pageSize: Math.min(100, Math.max(1, Math.floor(raw.pageSize ?? 20))),
  };
}

// ---------- 用户 ----------

interface AdminUserRow {
  id: string;
  email: string;
  system_role: string | null;
  disabled_at: Date | null;
  created_at: Date;
  last_login_at: Date | null;
  site_limit: number | null;
  site_count: number | string;
}

const ADMIN_USER_SELECT = `
  SELECT u.id, u.email, u.system_role, u.disabled_at, u.created_at, u.last_login_at, u.site_limit,
         (SELECT COUNT(*) FROM sites s WHERE s.account_id = u.account_id AND s.deleted_at IS NULL) AS site_count
  FROM users u`;

export function toAdminUserDto(row: AdminUserRow, defaultSiteLimit: number): AdminUserDto {
  return {
    id: row.id,
    email: row.email,
    systemRole: row.system_role === 'admin' ? 'admin' : null,
    disabledAt: row.disabled_at ? row.disabled_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at ? row.last_login_at.toISOString() : null,
    siteCount: Number(row.site_count),
    // 对外一律给「实际生效的上限」：自己的设置优先，没设置就是平台默认。
    siteLimit: row.site_limit ?? defaultSiteLimit,
  };
}

async function loadAdminUser(db: Queryable, userId: string): Promise<AdminUserRow | null> {
  const { rows } = await db.query<AdminUserRow>(`${ADMIN_USER_SELECT} WHERE u.id = $1`, [userId]);
  return rows[0] ?? null;
}

export async function adminUserDto(db: Queryable, userId: string): Promise<AdminUserDto | null> {
  const row = await loadAdminUser(db, userId);
  return row ? toAdminUserDto(row, (await getPlatformSettings(db)).defaultSiteLimit) : null;
}

/** 按邮箱模糊搜索，新的在前。 */
export async function listUsersForAdmin(db: Queryable, q: PageQuery): Promise<AdminUserPageDto> {
  const params: unknown[] = [];
  let where = '';
  if (q.query) {
    params.push(`%${escapeLike(q.query)}%`);
    where = `WHERE u.email ILIKE $${params.length}`;
  }
  const [page, total] = await Promise.all([
    db.query<AdminUserRow>(`${ADMIN_USER_SELECT} ${where} ORDER BY u.created_at DESC, u.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, q.pageSize, (q.page - 1) * q.pageSize]),
    db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM users u ${where}`, params),
  ]);
  const { defaultSiteLimit } = await getPlatformSettings(db);
  return { items: page.rows.map((row) => toAdminUserDto(row, defaultSiteLimit)), total: Number(total.rows[0]?.n ?? 0), page: q.page, pageSize: q.pageSize };
}

/** 临时密码用的字符集：去掉了 0/O、1/l/I 这些抄的时候容易看错的。 */
const TEMP_PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const TEMP_PASSWORD_LENGTH = 12;

/** 生成一个临时密码。用 CSPRNG；只在接口的响应里出现一次，库里只存它的哈希。 */
export function generateTemporaryPassword(length = TEMP_PASSWORD_LENGTH): string {
  let out = '';
  for (let i = 0; i < length; i++) out += TEMP_PASSWORD_ALPHABET[randomInt(TEMP_PASSWORD_ALPHABET.length)];
  return out;
}

/** 系统管理员建用户。每个用户一个自己的账号（工作区），账号名先取邮箱 @ 前面的部分。 */
export async function adminCreateUser(db: Db, actor: AdminActor, body: AdminCreateUserBody): Promise<AdminCreateUserDto> {
  assertEmailLooksValid(body.email);
  const generated = body.password === undefined;
  const password = body.password ?? generateTemporaryPassword();
  const created = await createUserWithAccount(db, {
    email: body.email,
    password,
    systemRole: body.systemRole ?? null,
    siteLimit: body.siteLimit ?? null,
  });
  await audit(db, {
    accountId: created.account.id,
    userId: actor.id,
    action: 'admin.user.create',
    target: created.user.id,
    // 不记密码本身，只记是不是系统生成的。
    meta: { email: created.user.email, systemRole: created.user.system_role, siteLimit: created.user.site_limit, temporaryPasswordGenerated: generated, by: actor.email },
  });
  const user = await adminUserDto(db, created.user.id);
  if (!user) throw new AppError(500, 'USER_MISSING', '用户数据不完整');
  return { user, ...(generated ? { temporaryPassword: password } : {}) };
}

/**
 * 改一个用户：系统角色、停用与否、站点上限。只动传了的字段。
 * 管理员不能停用自己、不能取消自己的管理员权限：否则一个误操作就可能让平台再也没有人能管理。
 */
export async function adminUpdateUser(db: Db, actor: AdminActor, userId: string, body: AdminUpdateUserBody): Promise<AdminUserDto> {
  const target = await findUserById(db, userId);
  if (!target) throw notFound('用户');
  const self = target.id === actor.id;
  if (self && body.disabled === true) throw forbidden('不能停用自己');
  if (self && body.systemRole === null) throw forbidden('不能取消自己的系统管理员权限');

  const setSystemRole = body.systemRole !== undefined && body.systemRole !== target.system_role ? body.systemRole : undefined;
  const setDisabled = body.disabled !== undefined && body.disabled !== (target.disabled_at !== null) ? body.disabled : undefined;
  const setSiteLimit = body.siteLimit !== undefined && body.siteLimit !== target.site_limit ? body.siteLimit : undefined;

  await db.transaction(async (tx) => {
    // 锁住这一行：停用要删会话，不能和「用户正好在这时登录」交错执行。
    await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target.id]);
    if (setSystemRole !== undefined) await tx.query('UPDATE users SET system_role = $2 WHERE id = $1', [target.id, setSystemRole]);
    if (setDisabled !== undefined) await tx.query('UPDATE users SET disabled_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1', [target.id, setDisabled]);
    if (setSiteLimit !== undefined) await tx.query('UPDATE users SET site_limit = $2 WHERE id = $1', [target.id, setSiteLimit]);
    // 停用之后已有的登录全部作废。getSession 那边还会再挡一次，这里是立刻生效。
    if (setDisabled === true) await revokeUserSessions(tx, target.id);
    const base = { accountId: target.account_id, userId: actor.id, target: target.id, meta: { email: target.email, by: actor.email } };
    if (setDisabled !== undefined) await audit(tx, { ...base, action: setDisabled ? 'admin.user.disable' : 'admin.user.enable' });
    if (setSystemRole !== undefined) await audit(tx, { ...base, action: setSystemRole === 'admin' ? 'admin.user.set_admin' : 'admin.user.unset_admin' });
    if (setSiteLimit !== undefined) await audit(tx, { ...base, action: 'admin.user.update', meta: { ...base.meta, siteLimit: setSiteLimit } });
  });
  const user = await adminUserDto(db, target.id);
  if (!user) throw new AppError(500, 'USER_MISSING', '用户数据不完整');
  return user;
}

/** 系统管理员给用户重置密码。生成一个新的临时密码，这个用户的所有会话（包括他正开着的）全部作废。 */
export async function adminResetPassword(db: Db, actor: AdminActor, userId: string): Promise<{ user: AdminUserDto; temporaryPassword: string }> {
  const target = await findUserById(db, userId);
  if (!target) throw notFound('用户');
  const password = generateTemporaryPassword();
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    await setPasswordHash(tx, target.id, passwordHash);
    await revokeUserSessions(tx, target.id);
    await audit(tx, { accountId: target.account_id, userId: actor.id, action: 'admin.user.reset_password', target: target.id, meta: { email: target.email, by: actor.email } });
  });
  const user = await adminUserDto(db, target.id);
  if (!user) throw new AppError(500, 'USER_MISSING', '用户数据不完整');
  return { user, temporaryPassword: password };
}

/** 系统管理员删用户：连同他的账号、站点和全部数据。管理员不能删除自己。返回被删的站点 id。 */
export async function adminDeleteUser(db: Db, actor: AdminActor, userId: string): Promise<string[]> {
  const target = await findUserById(db, userId);
  if (!target) throw notFound('用户');
  if (target.id === actor.id) throw forbidden('不能删除自己');
  return db.transaction(async (tx) => {
    await audit(tx, { accountId: target.account_id, userId: actor.id, action: 'admin.user.delete', target: target.id, meta: { email: target.email, by: actor.email } });
    return deleteAccountCascade(tx, target.account_id);
  });
}

// ---------- 站点 ----------

interface AdminSiteRow {
  id: string;
  name: string;
  slug: string;
  paused_at: Date | null;
  created_at: Date;
  account_id: string;
  owner_email: string | null;
  hostnames: string[];
}

/** 站点 + 主人邮箱。一个账号目前只有一个用户；将来有了多个，取站长（owner），没有站长就取最早的那个。 */
const ADMIN_SITE_SELECT = `
  SELECT s.id, s.name, s.slug, s.paused_at, s.created_at, s.account_id,
         (SELECT u.email FROM users u WHERE u.account_id = s.account_id ORDER BY (u.role = 'owner') DESC, u.created_at, u.id LIMIT 1) AS owner_email,
         ARRAY(SELECT h.hostname FROM site_hostnames h WHERE h.site_id = s.id ORDER BY h.hostname)::text[] AS hostnames
  FROM sites s`;

const OWNER_EMAIL_EXISTS = `EXISTS (SELECT 1 FROM users u WHERE u.account_id = s.account_id AND u.email ILIKE $1)`;

export async function toAdminSiteDto(db: Queryable, row: AdminSiteRow): Promise<AdminSiteDto> {
  const policy = await effectivePolicy(db, row.id);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    hostnames: row.hostnames,
    mode: policy.document.mode,
    accountId: row.account_id,
    ownerEmail: row.owner_email ?? '',
    createdAt: row.created_at.toISOString(),
    paused: row.paused_at !== null,
  };
}

/** 按站点名、路径短名、主人邮箱模糊搜索，新的在前。 */
export async function listSitesForAdmin(db: Queryable, q: PageQuery): Promise<AdminSitePageDto> {
  const params: unknown[] = [];
  let where = 's.deleted_at IS NULL';
  if (q.query) {
    params.push(`%${escapeLike(q.query)}%`);
    where += ` AND (s.name ILIKE $1 OR s.slug ILIKE $1 OR ${OWNER_EMAIL_EXISTS})`;
  }
  const [page, total] = await Promise.all([
    db.query<AdminSiteRow>(`${ADMIN_SITE_SELECT} WHERE ${where} ORDER BY s.created_at DESC, s.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, q.pageSize, (q.page - 1) * q.pageSize]),
    db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM sites s WHERE ${where}`, params),
  ]);
  return {
    items: await Promise.all(page.rows.map((row) => toAdminSiteDto(db, row))),
    total: Number(total.rows[0]?.n ?? 0),
    page: q.page,
    pageSize: q.pageSize,
  };
}

/** 系统管理员暂停或恢复一个站点。重复暂停保留最初的暂停时间；状态没变时不写审计。 */
export async function adminSetSitePaused(db: Db, actor: AdminActor, siteId: string, paused: boolean): Promise<AdminSiteDto> {
  const { rows } = await db.query<AdminSiteRow>(`${ADMIN_SITE_SELECT} WHERE s.id = $1 AND s.deleted_at IS NULL`, [siteId]);
  const site = rows[0];
  if (!site) throw notFound('站点');
  await db.transaction(async (tx) => {
    // 只在状态真的会变时才写：重复暂停保留最初的暂停时间，重复恢复什么都不做。
    const changed = paused
      ? await tx.query('UPDATE sites SET paused_at = now() WHERE id = $1 AND deleted_at IS NULL AND paused_at IS NULL', [site.id])
      : await tx.query('UPDATE sites SET paused_at = NULL WHERE id = $1 AND deleted_at IS NULL AND paused_at IS NOT NULL', [site.id]);
    if ((changed.rowCount ?? 0) > 0) {
      await audit(tx, { accountId: site.account_id, userId: actor.id, siteId: site.id, action: paused ? 'admin.site.pause' : 'admin.site.resume', target: site.id, meta: { name: site.name, slug: site.slug, by: actor.email } });
    }
  });
  return toAdminSiteDto(db, { ...site, paused_at: paused ? (site.paused_at ?? new Date()) : null });
}

// ---------- 统计 ----------

/**
 * 全平台的概况。24 小时的几个数字读的是分钟聚合表（报表读的也是它）：原始事件高峰期会抽样，数字反而不全。
 */
export async function adminStats(db: Queryable): Promise<AdminStatsDto> {
  const { rows } = await db.query<Record<string, string>>(
    `SELECT
       (SELECT COUNT(*) FROM users)::bigint AS users,
       (SELECT COUNT(*) FROM users WHERE disabled_at IS NOT NULL)::bigint AS disabled_users,
       (SELECT COUNT(*) FROM users WHERE system_role = 'admin')::bigint AS admin_users,
       (SELECT COUNT(*) FROM sites WHERE deleted_at IS NULL)::bigint AS sites,
       (SELECT COUNT(*) FROM sites WHERE deleted_at IS NULL AND paused_at IS NOT NULL)::bigint AS paused_sites,
       (SELECT COALESCE(SUM(requests), 0) FROM rollups_1m WHERE bucket >= now() - interval '24 hours')::bigint AS events_24h,
       (SELECT COALESCE(SUM(blocked), 0) FROM rollups_1m WHERE bucket >= now() - interval '24 hours')::bigint AS blocked_24h,
       (SELECT COALESCE(SUM(silent + light + interactive), 0) FROM rollups_1m WHERE bucket >= now() - interval '24 hours')::bigint AS challenged_24h`,
  );
  const r = rows[0] ?? {};
  return {
    users: Number(r.users ?? 0),
    disabledUsers: Number(r.disabled_users ?? 0),
    adminUsers: Number(r.admin_users ?? 0),
    sites: Number(r.sites ?? 0),
    pausedSites: Number(r.paused_sites ?? 0),
    events24h: Number(r.events_24h ?? 0),
    blocked24h: Number(r.blocked_24h ?? 0),
    challenged24h: Number(r.challenged_24h ?? 0),
  };
}

// ---------- 平台设置 ----------

export function toAdminSettingsDto(settings: PlatformSettings): AdminSettingsDto {
  return {
    registrationOpen: settings.registrationOpen,
    inviteRequired: settings.inviteRequired,
    inviteCode: settings.inviteCode,
    defaultSiteLimit: settings.defaultSiteLimit,
  };
}

/** 改平台设置。和审计记录写在同一个事务里。审计里不记邀请码本身，只记有没有换过。 */
export async function adminUpdateSettings(db: Db, actor: AdminActor, body: AdminUpdateSettingsBody): Promise<AdminSettingsDto> {
  const rotate = body.rotateInviteCode === true;
  const values = await resolvePlatformSettings(db, { registrationOpen: body.registrationOpen, inviteRequired: body.inviteRequired, defaultSiteLimit: body.defaultSiteLimit, rotateInviteCode: rotate });
  await db.transaction(async (tx) => {
    await writePlatformSettings(tx, values);
    await audit(tx, {
      accountId: actor.accountId,
      userId: actor.id,
      action: 'admin.settings.update',
      target: 'platform',
      meta: { registrationOpen: values.registrationOpen, inviteRequired: values.inviteRequired, defaultSiteLimit: values.defaultSiteLimit, inviteCodeRotated: rotate, by: actor.email },
    });
  });
  return toAdminSettingsDto(await getPlatformSettings(db));
}
