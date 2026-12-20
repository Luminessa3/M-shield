import type { Db, Queryable } from '../db/db';
import { hashPassword, randomToken, sha256Hex, verifyPassword } from '../lib/crypto';
import { newId } from '../lib/ids';

export type UserRole = 'owner' | 'admin' | 'member';

export interface UserRow {
  id: string;
  account_id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  created_at: Date;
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

interface SessionRow {
  session_id: string;
  id: string;
  account_id: string;
  email: string;
  role: UserRole;
  created_at: Date;
  account_name: string;
  account_created_at: Date;
  last_seen_at: Date | null;
}

export async function countUsers(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM users');
  return Number(rows[0]?.n ?? 0);
}

export async function findUserByEmail(db: Queryable, email: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
  return rows[0] ?? null;
}

export interface NewUserInput {
  email: string;
  password: string;
  role?: UserRole;
  /** 只在同时创建账号时使用。 */
  accountName?: string;
}

export async function createUserWithAccount(db: Db, input: NewUserInput): Promise<{ user: UserRow; account: AccountRow }> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);
  return db.transaction(async (tx) => {
    const accountId = newId('acct');
    const userId = newId('usr');
    const name = input.accountName ?? email.split('@')[0] ?? email;
    await tx.query('INSERT INTO accounts (id, name, created_at) VALUES ($1, $2, now())', [accountId, name]);
    await tx.query(
      'INSERT INTO users (id, account_id, email, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5, now())',
      [userId, accountId, email, passwordHash, input.role ?? 'owner'],
    );
    return {
      user: { id: userId, account_id: accountId, email, password_hash: passwordHash, role: input.role ?? 'owner', created_at: new Date() },
      account: { id: accountId, name, created_at: new Date() },
    };
  });
}

export async function addUserToAccount(db: Db, accountId: string, input: Omit<NewUserInput, 'accountName'>): Promise<UserRow> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);
  const userId = newId('usr');
  const role = input.role ?? 'member';
  await db.query(
    'INSERT INTO users (id, account_id, email, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5, now())',
    [userId, accountId, email, passwordHash, role],
  );
  return { id: userId, account_id: accountId, email, password_hash: passwordHash, role, created_at: new Date() };
}

/**
 * 数据库里一个用户都没有时，创建第一个站长。多个实例同时启动时，靠 email 的唯一约束保证只建一次。
 */
export async function bootstrapOwner(db: Db, email: string, password: string): Promise<'created' | 'skipped'> {
  if ((await countUsers(db)) > 0) return 'skipped';
  if (await findUserByEmail(db, email)) return 'skipped';
  try {
    await createUserWithAccount(db, { email, password, role: 'owner' });
    return 'created';
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505') return 'skipped';
    throw err;
  }
}

/** 创建登录会话，返回原始令牌。数据库里只存令牌的哈希。 */
export async function createSession(db: Queryable, userId: string, ttlHours: number): Promise<string> {
  const token = randomToken(32);
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  await db.query(
    `INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at)
     VALUES ($1, $2, now(), now() + make_interval(hours => $3), now())`,
    [sha256Hex(token), userId, Math.floor(ttlHours)],
  );
  return token;
}

const LAST_SEEN_REFRESH_MS = 5 * 60_000;

export async function getSession(db: Queryable, token: string): Promise<AuthContext | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT s.id AS session_id, s.last_seen_at, u.id, u.account_id, u.email, u.role, u.created_at,
            a.name AS account_name, a.created_at AS account_created_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN accounts a ON a.id = u.account_id
     WHERE s.id = $1 AND s.expires_at > now()`,
    [sha256Hex(token)],
  );
  const row = rows[0];
  if (!row) return null;
  const now = Date.now();
  if (!row.last_seen_at || now - row.last_seen_at.getTime() > LAST_SEEN_REFRESH_MS) {
    await db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]);
  }
  return {
    sessionId: row.session_id,
    user: { id: row.id, account_id: row.account_id, email: row.email, role: row.role, created_at: row.created_at },
    account: { id: row.account_id, name: row.account_name, created_at: row.account_created_at },
  };
}

export async function revokeSession(db: Queryable, token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE id = $1', [sha256Hex(token)]);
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
