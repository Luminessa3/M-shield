import type { Db, Queryable } from '../db/db';
import { audit, isUniqueViolation } from '../lib/audit';
import { hashPassword, randomToken, sha256Hex, verifyPassword } from '../lib/crypto';
import { AppError, conflict, invalid } from '../lib/errors';
import { newId } from '../lib/ids';

export type UserRole = 'owner' | 'admin' | 'member';

/** 系统角色：admin 是系统管理员（能管理所有用户和站点），null 是普通用户。和账号内的角色不是一回事。 */
export type SystemRole = 'admin' | null;

export interface UserRow {
  id: string;
  account_id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  created_at: Date;
  system_role: SystemRole;
  /** 头像：预设 emoji（preset:🐱）或小的图片 data URL。没设为 null。 */
  avatar: string | null;
  /** 被系统管理员停用的时间。null 表示正常。 */
  disabled_at: Date | null;
  /** 最多能建几个站点。null 表示用平台默认值。 */
  site_limit: number | null;
  last_login_at: Date | null;
}

/** 不带口令哈希的用户信息。登录上下文里只放这一份。 */
export type SafeUser = Omit<UserRow, 'password_hash'>;

export interface AccountRow {
  id: string;
  name: string;
  created_at: Date;
}

/** 通过登录会话认证后的调用方。每个请求最多属于一个账号，数据隔离以它为准。 */
export interface AuthContext {
  user: SafeUser;
  account: AccountRow;
  sessionId: string;
}

export function isAdmin(user: Pick<SafeUser, 'system_role'>): boolean {
  return user.system_role === 'admin';
}

interface SessionRow {
  session_id: string;
  last_seen_at: Date | null;
  id: string;
  account_id: string;
  email: string;
  role: UserRole;
  created_at: Date;
  system_role: SystemRole;
  disabled_at: Date | null;
  site_limit: number | null;
  last_login_at: Date | null;
  avatar: string | null;
  account_name: string;
  account_created_at: Date;
}

/** 规整邮箱：去掉首尾空格、转小写。全平台邮箱不区分大小写，入库和查找前都过这一遍。 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * 最基本的邮箱形状检查（有个 @，两边都不空，域名里有个点）。不追求符合 RFC，只挡住明显填错的。
 * 只在「要往这个地址发信」或「要用它建账号」的时候用；登录不查（见协议里 LoginBody 的说明）。
 */
export function assertEmailLooksValid(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email))) throw invalid('邮箱格式不对', { email });
}

export async function countUsers(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM users');
  return Number(rows[0]?.n ?? 0);
}

export async function findUserByEmail(db: Queryable, email: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>('SELECT * FROM users WHERE email = $1', [normalizeEmail(email)]);
  return rows[0] ?? null;
}

export async function findUserById(db: Queryable, id: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export interface NewUserInput {
  email: string;
  password: string;
  role?: UserRole;
  /** 只在同时创建账号时使用。 */
  accountName?: string;
  systemRole?: SystemRole;
  /** null 表示用平台默认的站点上限。 */
  siteLimit?: number | null;
}

/** 建一个账号，并在里面建第一个用户。邮箱已被占用时抛 409 EMAIL_TAKEN（包括两个请求同时注册时由唯一约束拦下的那个）。 */
export async function createUserWithAccount(db: Db, input: NewUserInput): Promise<{ user: UserRow; account: AccountRow }> {
  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  const role = input.role ?? 'owner';
  try {
    return await db.transaction(async (tx) => {
      const accountId = newId('acct');
      const userId = newId('usr');
      const name = (input.accountName ?? email.split('@')[0] ?? email).trim() || email;
      const createdAt = new Date();
      await tx.query('INSERT INTO accounts (id, name, created_at) VALUES ($1, $2, $3)', [accountId, name, createdAt]);
      await tx.query(
        'INSERT INTO users (id, account_id, email, password_hash, role, created_at, system_role, site_limit) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [userId, accountId, email, passwordHash, role, createdAt, input.systemRole ?? null, input.siteLimit ?? null],
      );
      return {
        user: {
          id: userId,
          account_id: accountId,
          email,
          password_hash: passwordHash,
          role,
          created_at: createdAt,
          system_role: input.systemRole ?? null,
          disabled_at: null,
          site_limit: input.siteLimit ?? null,
          last_login_at: null,
          avatar: null,
        },
        account: { id: accountId, name, created_at: createdAt },
      };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('EMAIL_TAKEN', '这个邮箱已经注册过了');
    throw err;
  }
}

/** 往已有的账号里加一个用户。邮箱已被占用时同样抛 409 EMAIL_TAKEN。 */
export async function addUserToAccount(db: Db, accountId: string, input: Omit<NewUserInput, 'accountName'>): Promise<UserRow> {
  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  const userId = newId('usr');
  const role = input.role ?? 'member';
  const createdAt = new Date();
  try {
    await db.query('INSERT INTO users (id, account_id, email, password_hash, role, created_at, system_role, site_limit) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
      userId,
      accountId,
      email,
      passwordHash,
      role,
      createdAt,
      input.systemRole ?? null,
      input.siteLimit ?? null,
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('EMAIL_TAKEN', '这个邮箱已经注册过了');
    throw err;
  }
  return {
    id: userId,
    account_id: accountId,
    email,
    password_hash: passwordHash,
    role,
    created_at: createdAt,
    system_role: input.systemRole ?? null,
    disabled_at: null,
    site_limit: input.siteLimit ?? null,
    last_login_at: null,
    avatar: null,
  };
}

/**
 * 数据库里一个用户都没有时，创建第一个站长，并且他就是系统管理员。
 * 多个实例同时启动时，靠 email 的唯一约束保证只建一次。
 */
export async function bootstrapOwner(db: Db, email: string, password: string): Promise<'created' | 'skipped'> {
  if ((await countUsers(db)) > 0) return 'skipped';
  if (await findUserByEmail(db, email)) return 'skipped';
  try {
    await createUserWithAccount(db, { email, password, role: 'owner', systemRole: 'admin' });
    return 'created';
  } catch (err) {
    if ((err instanceof AppError && err.code === 'EMAIL_TAKEN') || isUniqueViolation(err)) return 'skipped';
    throw err;
  }
}

// ---------- 会话 ----------

/** 会话是在哪台机器、哪个浏览器上登录的。认不出访客 IP 时为 null。 */
export interface SessionMeta {
  ip: string | null;
  userAgent: string | null;
}

const NO_META: SessionMeta = { ip: null, userAgent: null };

/** User-Agent 最长留这么多字符：够认出浏览器和系统，又不至于把整段乱七八糟的头部都存下来。 */
const MAX_USER_AGENT = 512;

function clip(value: string | null | undefined, max: number): string | null {
  const v = value?.trim();
  return v ? v.slice(0, max) : null;
}

/**
 * 创建登录会话，返回原始令牌。数据库里只存令牌的哈希。
 * markLogin 为 true 时顺手记下这次登录的时间（登录接口用；注册后自动登录也算）。
 */
export async function createSession(db: Queryable, userId: string, ttlHours: number, meta: SessionMeta = NO_META, opts: { markLogin?: boolean } = {}): Promise<string> {
  const token = randomToken(32);
  // 顺手清掉过期的会话，省得这张表一直长。
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  await db.query(
    `INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, ip, user_agent)
     VALUES ($1, $2, now(), now() + make_interval(hours => $3), now(), $4, $5)`,
    [sha256Hex(token), userId, Math.floor(ttlHours), clip(meta.ip, 64), clip(meta.userAgent, MAX_USER_AGENT)],
  );
  if (opts.markLogin) await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
  return token;
}

const LAST_SEEN_REFRESH_MS = 5 * 60_000;

/** 按令牌找还有效的会话。过期、被删、或者用户已被停用的，一律当作没登录。 */
export async function getSession(db: Queryable, token: string): Promise<AuthContext | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT s.id AS session_id, s.last_seen_at, u.id, u.account_id, u.email, u.role, u.created_at,
            u.system_role, u.disabled_at, u.site_limit, u.last_login_at, u.avatar,
            a.name AS account_name, a.created_at AS account_created_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN accounts a ON a.id = u.account_id
     WHERE s.id = $1 AND s.expires_at > now()`,
    [sha256Hex(token)],
  );
  const row = rows[0];
  if (!row) return null;
  // 停用时已经删过会话，这里是第二道闸：比如停用和「用户正好在这时登录」撞在一起。
  if (row.disabled_at) return null;
  const now = Date.now();
  if (!row.last_seen_at || now - row.last_seen_at.getTime() > LAST_SEEN_REFRESH_MS) {
    await db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]);
  }
  return {
    sessionId: row.session_id,
    user: {
      id: row.id,
      account_id: row.account_id,
      email: row.email,
      role: row.role,
      created_at: row.created_at,
      system_role: row.system_role,
      disabled_at: row.disabled_at,
      site_limit: row.site_limit,
      last_login_at: row.last_login_at,
      avatar: row.avatar,
    },
    account: { id: row.account_id, name: row.account_name, created_at: row.account_created_at },
  };
}

export interface SessionItemRow {
  id: string;
  created_at: Date;
  last_seen_at: Date | null;
  ip: string | null;
  user_agent: string | null;
}

/** 某个用户全部还有效的会话，新的在前。 */
export async function listSessions(db: Queryable, userId: string): Promise<SessionItemRow[]> {
  const { rows } = await db.query<SessionItemRow>('SELECT id, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = $1 AND expires_at > now() ORDER BY created_at DESC, id', [userId]);
  return rows;
}

/** 删掉一个用户的部分或全部会话。keepSessionId 是要保留的那个（改密码时留着自己正在用的）。返回删了几条。 */
export async function revokeUserSessions(db: Queryable, userId: string, keepSessionId?: string): Promise<number> {
  const { rowCount } = await db.query('DELETE FROM sessions WHERE user_id = $1 AND ($2::text IS NULL OR id <> $2)', [userId, keepSessionId ?? null]);
  return rowCount ?? 0;
}

export async function revokeSession(db: Queryable, token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE id = $1', [sha256Hex(token)]);
}

/** 写入新的口令哈希。调用方负责作废会话和记审计（传事务里的 tx，让它们同生共死）。 */
export async function setPasswordHash(tx: Queryable, userId: string, passwordHash: string): Promise<void> {
  await tx.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
}

/** 这个会话属于这个用户吗？是就删掉并返回 true。不是这个用户的（或者已经没了）返回 false。 */
export async function revokeSessionById(db: Queryable, userId: string, sessionId: string): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [sessionId, userId]);
  return (rowCount ?? 0) > 0;
}

export async function verifyLogin(db: Queryable, email: string, password: string): Promise<UserRow | null> {
  const user = await findUserByEmail(db, email);
  if (!user) {
    // 即使账号不存在也做一次同样开销的哈希，避免从响应时间猜出邮箱是否注册过。
    await verifyPassword(password, 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAA==');
    return null;
  }
  return (await verifyPassword(password, user.password_hash)) ? user : null;
}
