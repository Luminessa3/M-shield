import type { Db, Queryable } from './db';
import { MIGRATIONS, type Migration } from './migrations';

export interface MigrationResult {
  /** 本次新应用的迁移 id，按顺序。 */
  applied: string[];
}

export async function runMigrations(db: Db): Promise<MigrationResult> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       id text PRIMARY KEY,
       name text NOT NULL,
       applied_at timestamptz NOT NULL
     )`,
  );
  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    const done = await applyOne(db, migration);
    if (done) applied.push(migration.id);
  }
  return { applied };
}

async function applyOne(db: Db, migration: Migration): Promise<boolean> {
  return db.transaction(async (tx) => {
    // 多个实例同时启动时，靠这把锁让迁移排队执行，避免重复建表。
    await tx.query('LOCK TABLE schema_migrations IN EXCLUSIVE MODE');
    const { rows } = await tx.query<{ id: string }>('SELECT id FROM schema_migrations WHERE id = $1', [migration.id]);
    if (rows.length > 0) return false;
    for (const sql of migration.statements) {
      await tx.query(sql);
    }
    await tx.query('INSERT INTO schema_migrations (id, name, applied_at) VALUES ($1, $2, now())', [migration.id, migration.name]);
    return true;
  });
}
