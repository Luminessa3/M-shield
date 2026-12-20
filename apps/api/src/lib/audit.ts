import type { Queryable } from '../db/db';

export interface AuditInput {
  accountId: string;
  userId?: string | null;
  siteId?: string;
  /** 动作名，例如 policy.save、list.create、origin.rotate_key。 */
  action: string;
  target?: string;
  meta?: unknown;
}

/** 写一条审计记录。传事务里的 tx 时，它和业务写入同生共死。 */
export async function audit(db: Queryable, input: AuditInput): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (account_id, user_id, site_id, action, target, meta, ts)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
    [input.accountId, input.userId ?? null, input.siteId ?? null, input.action, input.target ?? null, input.meta === undefined ? null : JSON.stringify(input.meta)],
  );
}

/** 把数据库的唯一约束冲突翻译成「已被占用」。其它错误原样抛出。 */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505';
}
