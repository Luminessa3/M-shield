import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  /** 连接池里的空闲连接出错时（远端数据库断线、重启）的回调。不处理的话这类错误会让进程直接退出。 */
  onError?: (err: Error) => void;
  /** 启动时连不上外部数据库时的重试：次数、起始间隔、最大间隔。远端数据库可能正在唤醒，线路也可能抖一下。 */
  startupRetries?: { attempts: number; baseDelayMs: number; maxDelayMs: number };
}

const DEFAULT_STARTUP_RETRIES = { attempts: 8, baseDelayMs: 1_000, maxDelayMs: 5_000 } as const;

export async function openDatabase(opts: OpenDatabaseOptions): Promise<Db> {
  if (opts.url) return openPostgres(opts.url, opts);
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

/**
 * 内置的根证书：数据库服务商公开发布的 CA 证书（公开信息，不是密钥），用来校验数据库服务器的身份。
 * 连接串里写 sslrootcert=builtin:<名字> 就用它，启动时写到系统临时目录、再把路径换上去（见 prepareDatabaseUrl）。
 * 这样发布包里不用带 .pem 文件（托管平台不允许源码包里出现 .pem），也不受运行目录的影响。
 */
const BUILTIN_ROOT_CERTS: Record<string, string> = {
  // Supabase Root 2021 CA。有效期 2021-04-28 至 2031-04-26；
  // SHA-256 指纹 80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA（2026-12-21 用本文件核对过）。
  'supabase-root-2021': `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----
`,
};

/** 连接串里的 sslrootcert 是 builtin:<名字> 时，把那张证书写到系统临时目录，返回换成了实际路径的连接串。不是就原样返回。 */
function materializeBuiltinRootCert(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const root = parsed.searchParams.get('sslrootcert');
  if (!root || !root.startsWith('builtin:')) return url;
  const name = root.slice('builtin:'.length);
  const pem = BUILTIN_ROOT_CERTS[name];
  if (!pem) throw new Error(`sslrootcert=builtin:${name}：没有叫这个名字的内置根证书（有：${Object.keys(BUILTIN_ROOT_CERTS).join('、')}）`);
  // 文件名带上内容的哈希：同一个证书永远写到同一个文件，已经写过就不再写。
  const file = join(tmpdir(), `mshield-root-${name}-${createHash('sha256').update(pem).digest('hex').slice(0, 12)}.pem`);
  if (!existsSync(file)) writeFileSync(file, pem, { mode: 0o644 });
  parsed.searchParams.set('sslrootcert', file.split('\\').join('/'));
  return parsed.toString();
}

/**
 * 把配置里的连接串变成 pg 能直接用的：
 *   sslrootcert=builtin:<名字>  → 内置根证书写到临时目录，换成路径；
 *   sslrootcert=<相对路径>      → 依次按「当前目录 → 程序所在目录 → 源码目录下的 apps/api」找，换成绝对路径。
 * 凡是自己拿连接串建连接的脚本也要先过这一遍。
 */
export function prepareDatabaseUrl(url: string): string {
  return resolveSslRootCert(materializeBuiltinRootCert(url));
}

const CONNECTION_ERROR_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'PROTOCOL_VIOLATION', '57P01', '57P02', '57P03']);
const CONNECTION_ERROR_MESSAGES = /connection terminated|connection error and is not queryable|socket hang up/i;

/**
 * 连接串里的 sslrootcert 写的是相对路径时（配置里写 certs/xxx.pem），pg 按「当前目录」找。
 * 线上的启动脚本会先切到程序所在目录，没问题；但本地从别的目录跑脚本时会找不到。
 * 所以依次按「当前目录 → 程序所在目录（发布包里证书就在这里）→ 源码目录下的 apps/api」找，找到就换成绝对路径。
 * 都找不到就原样返回，让 pg 自己报「文件不存在」。
 */
export function resolveSslRootCert(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const root = parsed.searchParams.get('sslrootcert');
  if (!root || isAbsolute(root)) return url;
  const here = dirname(fileURLToPath(import.meta.url));
  const found = [resolve(process.cwd(), root), resolve(here, root), resolve(here, '..', '..', root)].find((p) => existsSync(p));
  if (!found) return url;
  parsed.searchParams.set('sslrootcert', found.split('\\').join('/'));
  return parsed.toString();
}

/**
 * 这个错误是不是「连接断了」。是的话换一条连接重试一次通常就好了；SQL 写错、约束冲突这类重试也没用，不算。
 * 只认网络层的错误码（ECONNRESET、EPIPE …）、PostgreSQL 的 57P0x（对方把连接关了）和 08xxx（连接异常），
 * 以及 pg 在连接已经不可用时抛的那几种错误。
 */
export function isConnectionError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && (CONNECTION_ERROR_CODES.has(e.code) || /^08\d{3}$/.test(e.code))) return true;
  return typeof e.message === 'string' && CONNECTION_ERROR_MESSAGES.test(e.message);
}

async function openPostgres(url: string, opts: Pick<OpenDatabaseOptions, 'onError' | 'startupRetries'>): Promise<Db> {
  // 外部数据库在远端：建一条连接要几百毫秒（TCP、TLS、认证各一来回），所以空闲的连接多留一会儿，别隔 30 秒就重连。
  // 连接数保持 10：每个请求都要查一次库，按到东京约 90 毫秒的往返算，10 条连接刚好够平台 100 QPS 的上限用。
  const pool = new pg.Pool({
    connectionString: prepareDatabaseUrl(url),
    application_name: 'mshield',
    max: 10,
    idleTimeoutMillis: 4 * 60_000,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  // 空闲连接出错时连接池会发 error 事件；没有监听的话进程会直接退出。远端数据库断线、重启是迟早会遇到的事。
  pool.on('error', (err) => opts.onError?.(err));

  // 启动时就连一次，配置错了立刻暴露，而不是等到第一个请求。远端数据库可能正在唤醒，给几次重试。
  const retry = { ...DEFAULT_STARTUP_RETRIES, ...opts.startupRetries };
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch (err) {
      if (attempt >= retry.attempts) {
        await pool.end().catch(() => undefined);
        throw err;
      }
      await sleep(Math.min(retry.maxDelayMs, retry.baseDelayMs * attempt));
    }
  }

  const run = <T>(text: string, params?: unknown[]) =>
    pool.query(text, params as unknown[]).then((r) => ({ rows: r.rows as T[], rowCount: r.rowCount ?? 0 }));
  return {
    mode: 'postgres',
    // 单条语句（不在事务里）遇到「连接断了」：等一下换一条连接再来一次。
    // 断在半路的语句要么没执行，要么是计数、写事件这类重复执行也无妨的写入，所以重试是安全的；事务里的不重试。
    async query<T>(text: string, params?: unknown[]) {
      try {
        return await run<T>(text, params);
      } catch (err) {
        if (!isConnectionError(err)) throw err;
        await sleep(200);
        return run<T>(text, params);
      }
    },
    async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
      const client = await pool.connect();
      // 因为「连接断了」失败的，这条连接不能再还回池里。
      let broken = false;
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
        broken = err instanceof Error && isConnectionError(err);
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release(broken);
      }
    },
    async close() {
      await pool.end();
    },
  };
}
