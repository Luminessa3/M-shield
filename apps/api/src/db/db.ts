import type { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export type DbMode = 'pglite' | 'postgres';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

/** 能执行 SQL 的对象：连接池本身，或事务里的一路连接。 */
export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  readonly mode: DbMode;
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface OpenDatabaseOptions {
  /** 传了就用外部 Postgres，否则用进程内的 PGlite。 */
  url?: string;
  /** PGlite 的数据目录。':memory:' 表示只放在内存里。 */
  pgliteDir: string;
}

export async function openDatabase(opts: OpenDatabaseOptions): Promise<Db> {
  if (opts.url) return openPostgres(opts.url);
  return openPglite(opts.pgliteDir);
}

type MiniClient = {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; affectedRows?: number }>;
};

function wrapClient(client: MiniClient): Queryable {
  return {
    async query<T>(text: string, params?: unknown[]) {
      const r = await client.query(text, params);
      return { rows: r.rows as T[], rowCount: r.affectedRows ?? r.rows.length };
    },
  };
}

async function openPglite(dir: string): Promise<Db> {
  // 动态引入：生产环境的发布包用外部 Postgres，不带这个包（它带着十几兆的 WASM）。只在真的要用时才加载。
  const { PGlite } = (await import('@electric-sql/pglite')) as typeof import('@electric-sql/pglite');
  const client = dir === ':memory:' ? new PGlite() : new PGlite(dir);
  await client.waitReady;
  const main = wrapClient(client as unknown as MiniClient);
  return {
    mode: 'pglite',
    query: main.query,
    async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
      let result: T | undefined;
      // PGlite 是单连接，事务天然串行；回调抛错时自动回滚。
      await client.transaction(async (tx) => {
        result = await fn(wrapClient(tx as unknown as MiniClient));
      });
      return result as T;
    },
    async close() {
      await client.close();
    },
  };
}

async function openPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10, idleTimeoutMillis: 30_000 });
  // 启动时就连一次，配置错了立刻暴露，而不是等到第一个请求。
  await pool.query('SELECT 1');
  return {
    mode: 'postgres',
    async query<T>(text: string, params?: unknown[]) {
      const r = await pool.query(text, params as unknown[]);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
    async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: Queryable = {
          async query<TR>(text: string, params?: unknown[]) {
            const r = await client.query(text, params as unknown[]);
            return { rows: r.rows as TR[], rowCount: r.rowCount ?? 0 };
          },
        };
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}
