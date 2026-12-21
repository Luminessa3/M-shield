import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { isConnectionError, openDatabase, prepareDatabaseUrl, resolveSslRootCert } from '../src/db/db';
import { cleanupEvents, cleanupRollups, ingestEvents } from '../src/modules/events';
import { EventRecorder } from '../src/shield/events';
import type { EventInput } from '../src/shield/engine';
import type { Visitor } from '../src/shield/visitor';
import { createSite, createTestContext, ev, type TestContext } from './helpers';

describe('事件采样、清理与外部数据库连接', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  const scalar = async (sql: string, params: unknown[] = []): Promise<number> => Number((await ctx.db.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);

  it('抽样：没让存的不存原始记录，但照样计入聚合', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '抽样' });
    const events = Array.from({ length: 10 }, (_, i) => ev({ ts: new Date(Date.now() - (10 - i) * 10).toISOString(), ip: `192.0.2.${i + 1}`, action: i < 4 ? 'block' : 'pass' }));
    const stored = await ingestEvents(ctx.db, site.id, events, { store: events.map((_, i) => i % 2 === 0) });
    assert.equal(stored, 5, '返回存下来的条数');
    assert.equal(await scalar('SELECT COUNT(*) AS n FROM events WHERE site_id = $1', [site.id]), 5);
    const agg = (await ctx.db.query<{ requests: string; blocked: string }>('SELECT SUM(requests) AS requests, SUM(blocked) AS blocked FROM rollups_1m WHERE site_id = $1', [site.id])).rows[0];
    assert.equal(Number(agg?.requests), 10, '聚合按全部事件算');
    assert.equal(Number(agg?.blocked), 4);
  });

  it('记录器：一分钟内超过上限的会被抽样，统计数字仍然准确', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '记录器抽样' });
    const recorder = new EventRecorder(ctx.db, { flushIntervalMs: 60_000, maxPending: 10_000 });
    const visitor = { ip: '198.51.100.7', ua: 'Mozilla/5.0' } as Visitor;
    const pass: EventInput = { mode: 'protect', kind: 'request', action: 'pass', reasons: ['R_TOKEN_VALID'], score: 0 };
    const block: EventInput = { mode: 'protect', kind: 'request', action: 'block', reasons: ['R_RATE_IP'], score: 100 };
    // 多记一些：即使跨了分钟边界（计数清零），两边也都超过了上限。
    for (let i = 0; i < 1500; i += 1) recorder.record(site.id, visitor, pass);
    for (let i = 0; i < 900; i += 1) recorder.record(site.id, visitor, block);
    const written = await recorder.flush();
    const agg = (await ctx.db.query<{ requests: string; passed: string; blocked: string }>('SELECT SUM(requests) AS requests, SUM(passed) AS passed, SUM(blocked) AS blocked FROM rollups_1m WHERE site_id = $1', [site.id])).rows[0];
    assert.equal(Number(agg?.requests), 2400, '聚合一条不少');
    assert.equal(Number(agg?.passed), 1500);
    assert.equal(Number(agg?.blocked), 900);
    assert.equal(recorder.counters.sampled, 2400 - written, '没存原始记录的条数');
    assert.ok(written < 2400 && written > 240, `原始记录被抽样（存了 ${written} 条）`);
    const byAction = await ctx.db.query<{ action: string; n: string }>('SELECT action, COUNT(*) AS n FROM events WHERE site_id = $1 GROUP BY action', [site.id]);
    assert.equal(byAction.rows.length, 2, '两种处置都还有样本，排查时都能看到');
    assert.equal(await scalar('SELECT COUNT(*) AS n FROM events WHERE site_id = $1 AND action = $2', [site.id, 'block']), Number(byAction.rows.find((r) => r.action === 'block')?.n));
  });

  it('清理：过了保留期的删掉；超过上限的站点从最旧的删起', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '清理' });
    const now = Date.now();
    await ingestEvents(ctx.db, site.id, [
      ev({ ts: new Date(now - 40 * 86_400_000).toISOString(), ip: '192.0.2.1' }),
      ev({ ts: new Date(now - 5 * 86_400_000).toISOString(), ip: '192.0.2.2' }),
      ...Array.from({ length: 8 }, (_, i) => ev({ ts: new Date(now - (i + 1) * 60_000).toISOString(), ip: `192.0.2.${10 + i}` })),
    ]);
    assert.equal(await cleanupEvents(ctx.db, { retentionDays: 0, maxPerSite: 0 }), 0, '都不限制时什么都不删');
    await cleanupEvents(ctx.db, { retentionDays: 30, maxPerSite: 5 });
    const rows = await ctx.db.query<{ ip: string }>('SELECT ip FROM events WHERE site_id = $1 ORDER BY ts DESC', [site.id]);
    assert.deepEqual(rows.rows.map((r) => r.ip), ['192.0.2.10', '192.0.2.11', '192.0.2.12', '192.0.2.13', '192.0.2.14'], '过期的和最旧的都没了，留下最新的 5 条');
    assert.equal(await scalar('SELECT COUNT(*) AS n FROM events WHERE site_id = $1 AND ip = $2', [site.id, '192.0.2.1']), 0);
  });

  it('分钟聚合：过了保留期的删掉', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '聚合清理' });
    await ctx.db.query('INSERT INTO rollups_1m (site_id, bucket, requests) VALUES ($1, $2, 1), ($1, $3, 1)', [site.id, new Date(Date.now() - 100 * 86_400_000), new Date(Date.now() - 60_000)]);
    assert.equal(await cleanupRollups(ctx.db, 0), 0);
    assert.ok((await cleanupRollups(ctx.db, 90)) >= 1);
    assert.equal(await scalar('SELECT COUNT(*) AS n FROM rollups_1m WHERE site_id = $1', [site.id]), 1, '最近的留下');
  });

  it('连接串用内置的根证书：写到临时目录、换成路径；证书和参考副本一字不差、没过期', async () => {
    const prepared = new URL(prepareDatabaseUrl('postgresql://u:p@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=builtin%3Asupabase-root-2021'));
    const file = prepared.searchParams.get('sslrootcert') ?? '';
    assert.ok(isAbsolute(file), `应换成绝对路径：${file}`);
    assert.equal(prepared.searchParams.get('sslmode'), 'verify-full', '其它参数不动');
    assert.equal(prepared.searchParams.get('sslrootcert')?.includes('builtin'), false);
    const written = await readFile(file, 'utf8');
    const reference = await readFile(join(import.meta.dirname, '..', 'certs', 'supabase-root-2021-ca.pem'), 'utf8');
    assert.equal(written.trim(), reference.trim(), '内置的证书和 apps/api/certs/ 里的参考副本一致');
    const cert = new X509Certificate(written);
    assert.equal(cert.subject.split('\n').find((l) => l.startsWith('CN=')), 'CN=Supabase Root 2021 CA');
    assert.equal(cert.fingerprint256, '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA');
    assert.ok(new Date(cert.validTo).getTime() - Date.now() > 365 * 24 * 3600 * 1000, `证书快到期了（${cert.validTo}），要换成新的根证书`);
    // 名字叫错了直接报错，不要带着错误的配置去连数据库。
    assert.throws(() => prepareDatabaseUrl('postgresql://u:p@db:5432/x?sslrootcert=builtin%3Anope'), /没有叫这个名字的内置根证书/);
    // 没有用内置写法的连接串原样通过。
    assert.equal(prepareDatabaseUrl('postgresql://u:p@db:5432/x?sslmode=require'), 'postgresql://u:p@db:5432/x?sslmode=require');
  });

  it('只有「连接断了」才算连接错误', () => {
    // 连接串里的相对证书路径：当前目录找不到时，按源码目录找得到。
    const resolved = new URL(resolveSslRootCert('postgresql://u:p@db.example:5432/x?sslmode=verify-full&sslrootcert=certs%2Fsupabase-root-2021-ca.pem'));
    assert.equal(resolved.searchParams.get('sslrootcert')?.replace(/\\/g, '/').endsWith('/apps/api/certs/supabase-root-2021-ca.pem'), true);
    assert.equal(resolveSslRootCert('postgresql://u:p@db.example:5432/x?sslmode=require'), 'postgresql://u:p@db.example:5432/x?sslmode=require', '没有 sslrootcert 就原样返回');
    assert.equal(resolveSslRootCert('not a url'), 'not a url');
    assert.equal(isConnectionError(Object.assign(new Error('connection terminated'), { code: 'ECONNRESET' })), true);
    assert.equal(isConnectionError(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })), true);
    assert.equal(isConnectionError(Object.assign(new Error('connection exception'), { code: '08006' })), true);
    assert.equal(isConnectionError(new Error('Client has encountered a connection error and is not queryable')), true);
    assert.equal(isConnectionError(Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })), false, '约束冲突重试也没用');
    assert.equal(isConnectionError(Object.assign(new Error('syntax error'), { code: '42601' })), false);
    assert.equal(isConnectionError('connection terminated'), false);
    assert.equal(isConnectionError(null), false);
  });

  it('启动时连不上外部数据库：按给定的次数重试后才报错', async () => {
    const started = Date.now();
    await assert.rejects(
      openDatabase({ url: 'postgresql://user:password@127.0.0.1:1/none', pgliteDir: ':memory:', startupRetries: { attempts: 3, baseDelayMs: 20, maxDelayMs: 50 } }),
      (err: unknown) => (err as { code?: string }).code === 'ECONNREFUSED',
      '重试完把最后一次的错误抛出来',
    );
    assert.ok(Date.now() - started >= 20 + 40, '三次尝试之间有 20、40 毫秒的间隔');
  });
});
