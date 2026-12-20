import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { OverviewDto, SeriesDto, TopDto } from '@mshield/protocol';
import { api, body, createSite, createTestContext, ev, ingest, type TestContext } from './helpers';

describe('指标', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  /** 对齐到分钟的一个过去时刻，保证事件落在确定的分钟桶里。 */
  function alignedMinutesAgo(minutes: number): Date {
    return new Date(Math.floor(Date.now() / 60_000) * 60_000 - minutes * 60_000);
  }

  const iso = (d: Date) => d.toISOString();

  it('时间序列：一分钟粒度，缺失的桶补零', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '时序' });
    const t0 = alignedMinutesAgo(5);
    await ingest(ctx, site.id, [
      ...Array.from({ length: 10 }, (_, i) => ev({ ts: iso(t0), action: 'pass', ip: `203.0.113.${i + 1}`, path: '/', bytes: 1000 })),
      ...Array.from({ length: 5 }, () => ev({ ts: iso(t0), action: 'block', ip: '198.51.100.1', path: '/login', reasons: ['R_IP_BLOCKLIST'], bytes: 300 })),
      ...Array.from({ length: 4 }, () => ev({ ts: iso(new Date(t0.getTime() + 60_000)), action: 'silent', ip: '198.51.100.2', path: '/', bytes: 2000 })),
      ev({ ts: iso(new Date(t0.getTime() + 60_000)), kind: 'challenge', action: 'challenge', ip: '198.51.100.2', challenge: { type: 'silent', outcome: 'passed', ms: 400 } }),
      ev({ ts: iso(new Date(t0.getTime() + 60_000)), kind: 'challenge', action: 'challenge', ip: '198.51.100.3', challenge: { type: 'silent', outcome: 'passed', ms: 1500 } }),
      ev({ ts: iso(new Date(t0.getTime() + 60_000)), kind: 'challenge', action: 'challenge', ip: '198.51.100.4', challenge: { type: 'silent', outcome: 'failed' } }),
      ...Array.from({ length: 2 }, () => ev({ ts: iso(new Date(t0.getTime() + 120_000)), action: 'interactive', ip: '198.51.100.1', path: '/login', bytes: 5000 })),
    ]);

    const from = new Date(t0.getTime() - 60_000);
    const to = new Date(t0.getTime() + 180_000);
    const series = body<SeriesDto>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/series?from=${iso(from)}&to=${iso(to)}&bucket=1m`));
    assert.equal(series.bucket, '1m');
    assert.equal(series.points.length, 4);
    assert.deepEqual(series.points.map((p) => p.requests), [0, 15, 4, 2], '第一分钟没有数据，应为 0');
    assert.deepEqual(series.points.map((p) => p.passed), [0, 10, 0, 0]);
    assert.deepEqual(series.points.map((p) => p.blocked), [0, 5, 0, 0]);
    assert.deepEqual(series.points.map((p) => p.silent), [0, 0, 4, 0]);
    assert.deepEqual(series.points.map((p) => p.interactive), [0, 0, 0, 2]);
    assert.deepEqual(series.points.map((p) => p.challengePassed), [0, 0, 2, 0]);
    assert.deepEqual(series.points.map((p) => p.challengeFailed), [0, 0, 1, 0]);
    assert.deepEqual(series.points.map((p) => p.bytes), [0, 11_500, 8_000, 10_000], '验证事件本身不计流量');
    assert.equal(series.points[1]?.bucket, iso(t0));

    const hourlyRes = await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/series?from=${iso(from)}&to=${iso(to)}&bucket=1h`);
    assert.equal(hourlyRes.statusCode, 200, hourlyRes.body);
    const hourly = body<SeriesDto>(hourlyRes);
    const sum = (pick: (p: SeriesDto['points'][number]) => number) => hourly.points.reduce((a, p) => a + pick(p), 0);
    assert.equal(sum((p) => p.requests), 21, '小时粒度只是把分钟桶加总');
    assert.equal(sum((p) => p.challengePassed), 2);
    assert.equal(sum((p) => p.bytes), 29_500);

    const dailyRes = await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/series?from=${iso(from)}&to=${iso(to)}&bucket=1d`);
    assert.equal(dailyRes.statusCode, 200, dailyRes.body);
    const daily = body<SeriesDto>(dailyRes);
    assert.equal(daily.points.reduce((a, p) => a + p.requests, 0), 21, '天粒度同理');
    assert.ok(daily.points.length === 1 || daily.points.length === 2, '除非跨了 UTC 零点，否则只有一个桶');
  });

  it('总览：汇总数字、验证通过率、分位数、流量', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '总览', initialMode: 'protect' });
    const t0 = alignedMinutesAgo(5);
    await ingest(ctx, site.id, [
      ...Array.from({ length: 10 }, () => ev({ ts: iso(t0), action: 'pass', bytes: 1000 })),
      ...Array.from({ length: 5 }, () => ev({ ts: iso(t0), action: 'block', bytes: 300 })),
      ...Array.from({ length: 4 }, () => ev({ ts: iso(new Date(t0.getTime() + 60_000)), action: 'silent', bytes: 2000 })),
      ev({ ts: iso(new Date(t0.getTime() + 60_000)), kind: 'challenge', action: 'challenge', challenge: { type: 'silent', outcome: 'passed', ms: 400 } }),
      ev({ ts: iso(new Date(t0.getTime() + 60_000)), kind: 'challenge', action: 'challenge', challenge: { type: 'silent', outcome: 'passed', ms: 1500 } }),
      ev({ ts: iso(new Date(t0.getTime() + 60_000)), kind: 'challenge', action: 'challenge', challenge: { type: 'silent', outcome: 'failed' } }),
      ...Array.from({ length: 2 }, () => ev({ ts: iso(new Date(t0.getTime() + 120_000)), action: 'interactive', bytes: 5000 })),
    ]);
    const overview = body<OverviewDto>(await api(ctx, ctx.a, 'GET', `/api/v1/overview?from=${iso(new Date(t0.getTime() - 60_000))}`));
    const own = overview.sites.find((s) => s.site.id === site.id);
    assert.ok(own);
    assert.equal(own.site.mode, 'protect');
    const t = own.totals;
    assert.equal(t.requests, 21);
    assert.equal(t.passed, 10);
    assert.equal(t.challenged, 6, '4 次无感验证加 2 次交互验证');
    assert.equal(t.silent, 4);
    assert.equal(t.interactive, 2);
    assert.equal(t.blocked, 5);
    assert.equal(t.challengePassed, 2);
    assert.equal(t.challengeFailed, 1);
    assert.equal(t.humanPassRate, Math.round((2 / 3) * 10_000) / 10_000);
    assert.equal(t.challengeMsP50, 500, '400 毫秒落在 250–500 的桶里，取桶的上界');
    assert.equal(t.challengeMsP99, 2000);
    assert.equal(t.bytes, 29_500);
    assert.equal(own.quota.egressBytes, 29_500);
    assert.equal(own.quota.dailyEgressLimitBytes, ctx.config.egressDailyLimitBytes);
    assert.equal(own.underAttack, false);
    assert.equal(overview.totals.requests >= 21, true, '总览的合计包含这个站点');

    const empty = await createSite(ctx, ctx.b, { name: '没有流量' });
    const bView = body<OverviewDto>(await api(ctx, ctx.b, 'GET', '/api/v1/overview'));
    const bSite = bView.sites.find((s) => s.site.id === empty.site.id);
    assert.ok(bSite);
    assert.equal(bSite.totals.requests, 0);
    assert.equal(bSite.totals.challengeMsP50, null);
    assert.equal(bSite.totals.humanPassRate, null);
  });

  it('排行榜：默认只看被挑战和被拒绝的', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '排行榜' });
    const t0 = alignedMinutesAgo(5);
    await ingest(ctx, site.id, [
      ...Array.from({ length: 5 }, () => ev({ ts: iso(t0), action: 'block', ip: '198.51.100.1', path: '/login' })),
      ...Array.from({ length: 2 }, () => ev({ ts: iso(t0), action: 'interactive', ip: '198.51.100.1', path: '/login' })),
      ...Array.from({ length: 4 }, () => ev({ ts: iso(t0), action: 'silent', ip: '198.51.100.2', path: '/' })),
      ...Array.from({ length: 10 }, () => ev({ ts: iso(t0), action: 'pass', ip: '203.0.113.9', path: '/' })),
    ]);
    const base = `/api/v1/sites/${site.id}/top?from=${iso(new Date(t0.getTime() - 60_000))}`;
    const ips = body<TopDto>(await api(ctx, ctx.a, 'GET', `${base}&kind=ip`));
    assert.deepEqual(ips.items.map((i) => [i.key, i.requests, i.blocked, i.challenged]), [
      ['198.51.100.1', 7, 5, 2],
      ['198.51.100.2', 4, 0, 4],
    ]);
    const paths = body<TopDto>(await api(ctx, ctx.a, 'GET', `${base}&kind=path`));
    assert.deepEqual(paths.items.map((i) => [i.key, i.requests]), [
      ['/login', 7],
      ['/', 4],
    ]);
    const everything = body<TopDto>(await api(ctx, ctx.a, 'GET', `${base}&kind=ip&flaggedOnly=false`));
    assert.equal(everything.items[0]?.key, '203.0.113.9');
    assert.equal(everything.items[0]?.requests, 10);
    const limited = body<TopDto>(await api(ctx, ctx.a, 'GET', `${base}&kind=ip&limit=1`));
    assert.equal(limited.items.length, 1);
  });

  it('最近 5 分钟攻击迹象的判定', async () => {
    const under = (await createSite(ctx, ctx.a, { name: '被攻击' })).site;
    const calm = (await createSite(ctx, ctx.a, { name: '平静' })).site;
    const now = new Date();
    await ingest(ctx, under.id, [
      ...Array.from({ length: 20 }, () => ev({ ts: iso(now), action: 'block', ip: '198.51.100.1' })),
      ...Array.from({ length: 5 }, () => ev({ ts: iso(now), action: 'pass', ip: '203.0.113.2' })),
    ]);
    await ingest(ctx, calm.id, [
      ...Array.from({ length: 10 }, () => ev({ ts: iso(now), action: 'block', ip: '198.51.100.1' })),
      ...Array.from({ length: 40 }, () => ev({ ts: iso(now), action: 'pass', ip: '203.0.113.2' })),
    ]);
    const overview = body<OverviewDto>(await api(ctx, ctx.a, 'GET', '/api/v1/overview?from=' + iso(new Date(now.getTime() - 3_600_000))));
    assert.equal(overview.sites.find((s) => s.site.id === under.id)?.underAttack, true, '20 个被拦，占八成');
    assert.equal(overview.sites.find((s) => s.site.id === calm.id)?.underAttack, false, '被拦的不到 20 个');
  });

  it('范围和粒度不合法时返回 422', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '范围校验' });
    const now = Date.now();
    const reversed = await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/series?from=${iso(new Date(now))}&to=${iso(new Date(now - 60_000))}`);
    assert.equal(reversed.statusCode, 422);
    const tooMany = await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/series?from=${iso(new Date(now - 3 * 86_400_000))}&bucket=1m`);
    assert.equal(tooMany.statusCode, 422);
    const badKind = await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/top?kind=password`);
    assert.equal(badKind.statusCode, 400);
  });
});
