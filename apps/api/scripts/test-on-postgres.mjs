/**
 * 对着一个真的 Postgres 把整套 API 测试跑一遍（平时测试用的是进程内的 PGlite）。
 *
 *   pnpm --filter @mshield/api exec node --import tsx scripts/test-on-postgres.mjs
 *
 * 连接串取环境变量 MESHIELD_DATABASE_URL，没设就读 apps/api/.env.prod 里的那一行（也就是线上在用的数据库服务器）。
 * 连接串里的 sslrootcert=builtin:…（内置根证书）由 src/db/db.ts 处理，所以要带 --import tsx 才能跑。
 * 脚本会在同一台服务器上建一个叫 mshield_test 的数据库来跑测试：每个测试文件用一个全新的空库，互不干扰；
 * 正式库（postgres）只用来建、删这个测试库，别的一概不碰。跑完把测试库删掉。
 *
 * 什么时候跑：换了数据库供应商、改了 SQL 或迁移脚本之后。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { prepareDatabaseUrl } from '../src/db/db.ts';

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, '..');
const TEST_DB = 'mshield_test';

function adminUrl() {
  if (process.env.MESHIELD_DATABASE_URL) return process.env.MESHIELD_DATABASE_URL;
  for (const raw of readFileSync(join(apiRoot, '.env.prod'), 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('MESHIELD_DATABASE_URL=')) return line.slice('MESHIELD_DATABASE_URL='.length);
  }
  throw new Error('没有找到数据库连接串（环境变量 MESHIELD_DATABASE_URL 或 apps/api/.env.prod）');
}

function testUrl(url) {
  const u = new URL(url);
  u.pathname = `/${TEST_DB}`;
  return u.toString();
}

async function recreateTestDb() {
  // 连接池会掐掉空闲一段时间的连接（上一个测试文件跑几分钟时，这条管理连接一直是空闲的），所以每个操作都带重试。
  await adminQuery((p) => p.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`));
  await adminQuery((p) => p.query(`CREATE DATABASE ${TEST_DB}`));
}

const isConnectionError = (err) => /ECONNRESET|connection terminated|EPIPE|57P01|57P02|57P03|socket hang up|EOF/i.test(`${err?.code ?? ''} ${err?.message ?? ''}`);

async function adminQuery(fn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(pool);
    } catch (err) {
      if (attempt >= 4 || !isConnectionError(err)) throw err;
      console.log(`   管理连接断了（${String(err.message).slice(0, 60)}），重试第 ${attempt} 次`);
      await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
}

const only = process.argv.slice(2);
const files = readdirSync(join(apiRoot, 'test'))
  .filter((f) => f.endsWith('.test.ts') && (only.length === 0 || only.some((o) => f.includes(o))))
  .sort();
if (files.length === 0) throw new Error('没有匹配的测试文件');

const url = prepareDatabaseUrl(adminUrl());
const parsed = new URL(url);
console.log(`数据库服务器：${parsed.hostname}:${parsed.port || 5432}（正式库 ${parsed.pathname.slice(1)} 不会被写入）`);
const pool = new pg.Pool({ connectionString: url, max: 1 });
pool.on('error', (err) => console.error('管理连接出错：', err.message));

let pass = 0;
let fail = 0;
const failedFiles = [];
try {
  for (const file of files) {
    const started = Date.now();
    let run;
    try {
      await recreateTestDb();
      run = spawnSync(process.execPath, ['--import', 'tsx', '--test', join('test', file)], {
        cwd: apiRoot,
        env: { ...process.env, MESHIELD_TEST_DATABASE_URL: testUrl(url), MESHIELD_SKIP_DOTENV: '1' },
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (err) {
      fail += 1;
      failedFiles.push(file);
      console.log(`FAIL ${file.padEnd(28)} 准备测试库或运行失败：${String(err instanceof Error ? err.message : err).slice(0, 160)}`);
      continue;
    }
    const out = `${run.stdout}\n${run.stderr}`;
    const num = (label) => Number(new RegExp(`^# ${label} (\\d+)$`, 'm').exec(out)?.[1] ?? 0);
    const p = num('pass');
    const f = num('fail');
    pass += p;
    fail += f;
    if (f > 0 || run.status !== 0) failedFiles.push(file);
    console.log(`${f === 0 && run.status === 0 ? 'ok  ' : 'FAIL'} ${file.padEnd(28)} ${String(p).padStart(4)} 通过 ${String(f).padStart(3)} 失败  ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
    if (f > 0 || run.status !== 0) {
      // 只把失败的用例和它们的报错打出来，免得整份输出刷屏。
      const lines = out.split('\n');
      lines.forEach((line, i) => {
        if (/^\s*not ok/.test(line) || /error:|expected|actual|Error:/.test(line)) console.log('     ' + line.trim().slice(0, 240));
        void i;
      });
    }
  }
} finally {
  await adminQuery((p) => p.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)).catch((err) => console.error('删除测试库失败：', err.message));
  await pool.end();
}

console.log(`\n对着真 Postgres：${pass} 通过，${fail} 失败`);
process.exit(fail > 0 || failedFiles.length > 0 ? 1 : 0);
