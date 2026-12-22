/**
 * 对着一个真的 Postgres 把整套 API 测试跑一遍（平时测试用的是进程内的 PGlite）。
 *
 *   pnpm --filter @mshield/api exec node --import tsx scripts/test-on-postgres.mjs [文件名过滤…] [--jobs=3]
 *
 * 连接串取环境变量 MESHIELD_DATABASE_URL，没设就读 apps/api/.env.prod 里的那一行（也就是线上在用的数据库服务器）。
 * 连接串里的 sslrootcert=builtin:…（内置根证书）由 src/db/db.ts 处理，所以要带 --import tsx 才能跑。
 *
 * 脚本会在同一台服务器上建测试库来跑测试：每个并行的工作人员用自己的库（mshield_test_1、mshield_test_2 …），
 * 每跑一个测试文件就重建一次，互不干扰；正式库（postgres）只用来建、删这些测试库，别的一概不碰。跑完把测试库删掉。
 *
 * 为什么要并行：每次查库都要跨到东京一个来回（约 90 毫秒），一个测试文件里有几千次查库，逐个文件串行要跑二十多分钟。
 * 默认开 3 个工作人员（--jobs=N 改），总时间和服务器、本机的负载有关。
 *
 * 什么时候跑：换了数据库供应商、改了 SQL 或迁移脚本之后。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { prepareDatabaseUrl } from '../src/db/db.ts';

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, '..');
const TEST_DB_PREFIX = 'mshield_test';

function adminUrl() {
  if (process.env.MESHIELD_DATABASE_URL) return process.env.MESHIELD_DATABASE_URL;
  for (const raw of readFileSync(join(apiRoot, '.env.prod'), 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('MESHIELD_DATABASE_URL=')) return line.slice('MESHIELD_DATABASE_URL='.length).replace(/^["']|["']$/g, '');
  }
  throw new Error('没有找到数据库连接串（环境变量 MESHIELD_DATABASE_URL 或 apps/api/.env.prod）');
}

const dbName = (worker) => `${TEST_DB_PREFIX}_${worker}`;

function testUrl(url, worker) {
  const u = new URL(url);
  u.pathname = `/${dbName(worker)}`;
  return u.toString();
}

async function recreateTestDb(worker) {
  // 连接池会掐掉空闲一段时间的连接（上一个测试文件跑几分钟时，这条管理连接一直是空闲的），所以每个操作都带重试。
  await adminQuery((p) => p.query(`DROP DATABASE IF EXISTS ${dbName(worker)} WITH (FORCE)`));
  await adminQuery((p) => p.query(`CREATE DATABASE ${dbName(worker)}`));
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

const args = process.argv.slice(2);
const jobsArg = args.find((a) => a.startsWith('--jobs='));
const only = args.filter((a) => !a.startsWith('--jobs='));
const files = readdirSync(join(apiRoot, 'test'))
  .filter((f) => f.endsWith('.test.ts') && (only.length === 0 || only.some((o) => f.includes(o))))
  .sort();
if (files.length === 0) throw new Error('没有匹配的测试文件');
const jobs = Math.max(1, Math.min(files.length, jobsArg ? Number(jobsArg.slice('--jobs='.length)) || 1 : Math.min(3, Math.max(1, (availableParallelism?.() ?? 4) - 1))));

const url = prepareDatabaseUrl(adminUrl());
const parsed = new URL(url);
console.log(`数据库服务器：${parsed.hostname}:${parsed.port || 5432}（正式库 ${parsed.pathname.slice(1)} 不会被写入）`);
console.log(`测试文件 ${files.length} 个，${jobs} 个并行；测试库 ${dbName(1)} … ${dbName(jobs)}`);
const pool = new pg.Pool({ connectionString: url, max: jobs });
pool.on('error', (err) => console.error('管理连接出错：', err.message));

/** 跑一个测试文件，返回它的输出。 */
const runTestFile = (file, worker) =>
  new Promise((resolveRun) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--test', join('test', file)], {
      cwd: apiRoot,
      env: { ...process.env, MESHIELD_TEST_DATABASE_URL: testUrl(url, worker), MESHIELD_SKIP_DOTENV: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('close', (status) => resolveRun({ status, out }));
  });

let pass = 0;
let fail = 0;
const failedFiles = [];
const queue = [...files];
const startedAt = Date.now();

async function workerLoop(worker) {
  for (;;) {
    const file = queue.shift();
    if (!file) return;
    const started = Date.now();
    let status;
    let out;
    try {
      await recreateTestDb(worker);
      ({ status, out } = await runTestFile(file, worker));
    } catch (err) {
      fail += 1;
      failedFiles.push(file);
      console.log(`FAIL ${file.padEnd(28)} 准备测试库或运行失败：${String(err instanceof Error ? err.message : err).slice(0, 160)}`);
      continue;
    }
    const num = (label) => Number(new RegExp(`^# ${label} (\\d+)$`, 'm').exec(out)?.[1] ?? 0);
    const p = num('pass');
    const f = num('fail');
    pass += p;
    fail += f;
    const ok = f === 0 && status === 0;
    if (!ok) failedFiles.push(file);
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${file.padEnd(28)} ${String(p).padStart(4)} 通过 ${String(f).padStart(3)} 失败  ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
    if (!ok) {
      // 只把失败的用例和它们的报错打出来，免得整份输出刷屏。
      for (const line of out.split('\n')) {
        if (/^\s*not ok/.test(line) || /error:|expected|actual|Error:/.test(line)) console.log('     ' + line.trim().slice(0, 240));
      }
    }
  }
}

try {
  await Promise.all(Array.from({ length: jobs }, (_, i) => workerLoop(i + 1)));
} finally {
  for (let worker = 1; worker <= jobs; worker += 1) {
    await adminQuery((p) => p.query(`DROP DATABASE IF EXISTS ${dbName(worker)} WITH (FORCE)`)).catch((err) => console.error(`删除测试库 ${dbName(worker)} 失败：`, err.message));
  }
  await pool.end();
}

console.log(`\n对着真 Postgres：${pass} 通过，${fail} 失败，用时 ${((Date.now() - startedAt) / 1000).toFixed(0)} 秒`);
process.exit(fail > 0 || failedFiles.length > 0 ? 1 : 0);
