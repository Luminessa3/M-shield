/**
 * 检查生产数据库：用和线上完全一样的方式读配置、建连接池，报告 TLS、版本、待执行的迁移、各表行数、延迟和体积。只读，不改任何数据。
 *
 *   pnpm --filter @mshield/api exec tsx scripts/db-check.ts             只读检查
 *   pnpm --filter @mshield/api exec tsx scripts/db-check.ts --migrate   顺便跑迁移、建站长账号（和服务启动时做的一样）
 *
 * 默认读 apps/api/.env.prod。设了环境变量 MESHIELD_DATABASE_URL 就改用它（再配好主密钥等其余项）。
 * 输出里不打印任何密钥。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tls from 'node:tls';
import pg from 'pg';
import { loadConfig } from '../src/config';
import { openDatabase, prepareDatabaseUrl } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import { bootstrapOwner } from '../src/modules/auth';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TABLES = ['users', 'sites', 'policy_versions', 'list_entries', 'events', 'rollups_1m', 'ip_reputation', 'audit_log', 'sessions'];

function prodEnv(): NodeJS.ProcessEnv {
  if (process.env.MESHIELD_DATABASE_URL) return { ...process.env, MESHIELD_SKIP_DOTENV: '1' };
  // 和 run.sh 加载 mshield.env 的方式一致：KEY=value 一行一项。
  const env: NodeJS.ProcessEnv = { ...process.env, MESHIELD_SKIP_DOTENV: '1' };
  for (const raw of readFileSync(resolve(apiRoot, '.env.prod'), 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}

async function clientLegTls(url: string): Promise<Record<string, unknown>> {
  const pool = new pg.Pool({ connectionString: prepareDatabaseUrl(url), max: 1 });
  try {
    const client = await pool.connect();
    const stream = (client as unknown as { connection: { stream: unknown } }).connection.stream;
    client.release();
    if (!(stream instanceof tls.TLSSocket)) return { encrypted: false, note: '客户端到数据库这一段没有加密' };
    const cipher = stream.getCipher();
    return {
      encrypted: true,
      protocol: stream.getProtocol(),
      cipher: cipher ? cipher.standardName ?? cipher.name : null,
      // authorized 为 true 表示校验了服务器证书（sslmode=verify-full）。只写 sslmode=require 时加密但不校验，这里是 false。
      verified: stream.authorized,
      authorizationError: stream.authorizationError ?? null,
    };
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const migrate = process.argv.includes('--migrate');
  const config = loadConfig(prodEnv(), apiRoot);
  if (config.database.mode !== 'postgres' || !config.database.url) {
    console.log('没有配置 MESHIELD_DATABASE_URL：现在用的是进程内的临时库，数据不持久。');
    process.exit(migrate ? 1 : 0);
  }
  const target = new URL(config.database.url);
  console.log(`目标        : ${target.hostname}:${target.port || 5432}${target.pathname}（用户 ${decodeURIComponent(target.username)}）`);
  console.log(`SSL 模式    : ${target.searchParams.get('sslmode') ?? '（没写）'}${target.searchParams.get('sslrootcert') ? `，根证书 ${target.searchParams.get('sslrootcert')}` : ''}`);

  const t0 = Date.now();
  const db = await openDatabase(config.database, { onError: (err) => console.log('连接池里有一条空闲连接出错了：', err.message) });
  console.log(`连上用时    : ${Date.now() - t0} ms`);
  console.log(`客户端 TLS  : ${JSON.stringify(await clientLegTls(config.database.url))}`);

  const ver = await db.query<{ v: string }>('select version() as v');
  console.log(`服务器      : ${ver.rows[0]!.v.replace(/, compiled by.*$/, '')}`);
  const size = async () => (Number((await db.query<{ b: string }>('select pg_database_size(current_database()) as b')).rows[0]!.b) / 1048576).toFixed(1);
  console.log(`库的大小    : ${await size()} MB`);

  const { rows: applied } = await db.query<{ id: string }>('select id from schema_migrations').catch(() => ({ rows: [] as { id: string }[] }));
  const done = new Set(applied.map((r) => r.id));
  const pending = MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id);
  console.log(`迁移        : ${pending.length === 0 ? '全部已执行' : `待执行 ${pending.join(', ')}`}`);

  if (migrate) {
    const result = await runMigrations(db);
    console.log(`执行迁移    : ${result.applied.length ? result.applied.join(', ') : '没有新的'}`);
    if (config.bootstrap.email && config.bootstrap.password) console.log(`站长账号    : ${await bootstrapOwner(db, config.bootstrap.email, config.bootstrap.password)}`);
  }

  const tables = await db.query<{ table_name: string }>("select table_name from information_schema.tables where table_schema = 'public'");
  const names = new Set(tables.rows.map((r) => r.table_name));
  const parts: string[] = [];
  for (const table of TABLES) {
    if (!names.has(table)) continue;
    parts.push(`${table}=${(await db.query<{ n: string }>(`select count(*) as n from ${table}`)).rows[0]!.n}`);
  }
  console.log(`行数        : ${parts.join('  ') || '（还没有建表）'}`);

  const lat: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const s = Date.now();
    await db.query('select 1');
    lat.push(Date.now() - s);
  }
  console.log(`单次查询往返: ${lat.join(' / ')} ms`);
  await db.close();
}

main().catch((err: unknown) => {
  console.error('检查失败：', err instanceof Error ? `${(err as { code?: string }).code ?? ''} ${err.message}`.trim() : err);
  process.exit(1);
});
