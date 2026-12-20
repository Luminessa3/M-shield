import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { EventDto, EventPageDto, GatewayConfig, ListEntriesDto, ListEntryDto } from '@mshield/protocol';
import { api, body, createSite, createTestContext, ev, ingest, internal, type TestContext } from './helpers';

describe('安全事件', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  const eventsUrl = (siteId: string, query = '') => `/api/v1/sites/${siteId}/events${query ? `?${query}` : ''}`;

  it('上报一批事件并按时间倒序列出', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '事件列表' });
    const accepted = await ingest(ctx, site.id, [
      ev({ ts: new Date(Date.now() - 2_000).toISOString(), ip: '203.0.113.1', path: '/a' }),
      ev({ ts: new Date(Date.now() - 1_000).toISOString(), ip: '203.0.113.2', path: '/b' }),
      ev({ ts: new Date(Date.now() - 500).toISOString(), ip: '203.0.113.3', path: '/c' }),
    ]);
    assert.equal(accepted, 3);
    const page = body<EventPageDto>(await api(ctx, ctx.a, 'GET', eventsUrl(site.id)));
    assert.equal(page.items.length, 3);
    assert.deepEqual(page.items.map((e) => e.path), ['/c', '/b', '/a'], '最新的在前');
    assert.equal(page.nextCursor, null);
    assert.equal(page.items[0]?.ip, '203.0.113.3');
    assert.equal(page.items[0]?.reasons[0], 'R_TOKEN_VALID');
  });

  it('筛选：处置动作、原因码、IP、关键词', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '事件筛选' });
    await ingest(ctx, site.id, [
      ev({ ip: '198.51.100.1', path: '/login', action: 'block', reasons: ['R_IP_BLOCKLIST'], ua: 'python-requests/2.31' }),
      ev({ ip: '198.51.100.2', path: '/login', action: 'light', reasons: ['R_NO_TOKEN', 'R_RATE_IP'], ua: 'Mozilla/5.0 Chrome/120' }),
      ev({ ip: '198.51.100.3', path: '/goods/42', action: 'pass', reasons: ['R_TOKEN_VALID'], ua: 'Mozilla/5.0 Firefox/121' }),
      ev({ ip: '198.51.100.4', path: '/admin.php', action: 'block', reasons: ['R_SCANNER'], ua: 'Mozilla/5.0 Safari/17' }),
    ]);
    const list = async (query: string) => body<EventPageDto>(await api(ctx, ctx.a, 'GET', eventsUrl(site.id, query))).items;

    assert.deepEqual((await list('actions=block')).map((e) => e.ip), ['198.51.100.4', '198.51.100.1']);
    assert.deepEqual((await list('actions=block&actions=light')).length, 3);
    assert.deepEqual((await list('reasons=R_RATE_IP')).map((e) => e.ip), ['198.51.100.2']);
    assert.deepEqual((await list('ip=198.51.100.3')).map((e) => e.path), ['/goods/42']);
    assert.deepEqual((await list('q=python')).map((e) => e.ip), ['198.51.100.1']);
    assert.deepEqual((await list('q=%2Fgoods%2F42')).length, 1, '关键词里的斜杠不应被当作通配');
    assert.deepEqual((await list('q=%25')).length, 0, '百分号应按字面匹配，不是通配符');
  });

  it('游标分页：不重不漏', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '分页' });
    const base = Date.now() - 60_000;
    await ingest(
      ctx,
      site.id,
      Array.from({ length: 25 }, (_, i) => ev({ ts: new Date(base + i * 100).toISOString(), ip: `192.0.2.${i + 1}` })),
    );
    const fetchPage = (c: string | null) => api(ctx, ctx.a, 'GET', eventsUrl(site.id, `limit=10${c ? `&cursor=${encodeURIComponent(c)}` : ''}`));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await fetchPage(cursor);
      assert.equal(res.statusCode, 200, res.body);
      const page = body<EventPageDto>(res);
      seen.push(...page.items.map((e) => e.ip));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    assert.equal(pages, 3);
    assert.equal(seen.length, 25);
    assert.equal(new Set(seen).size, 25);
    assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => `192.0.2.${25 - i}`), '保持倒序');
  });

  it('只看观察模式下本来会被处置的请求', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '观察筛选' });
    await ingest(ctx, site.id, [
      ev({ mode: 'observe', action: 'pass', wouldAction: null, ip: '192.0.2.1' }),
      ev({ mode: 'observe', action: 'pass', wouldAction: 'block', ip: '192.0.2.2' }),
      ev({ mode: 'observe', action: 'pass', wouldAction: 'light', ip: '192.0.2.3' }),
    ]);
    const items = body<EventPageDto>(await api(ctx, ctx.a, 'GET', eventsUrl(site.id, 'wouldAct=true'))).items;
    assert.deepEqual(items.map((e) => e.ip), ['192.0.2.3', '192.0.2.2']);
  });

  it('单条事件详情带判定过程', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '事件详情' });
    await ingest(ctx, site.id, [
      ev({
        ip: '192.0.2.9',
        path: '/login',
        action: 'block',
        reasons: ['R_IP_BLOCKLIST', 'R_RATE_IP'],
        score: 95,
        trace: { stages: [{ stage: 'lists', verdict: 'block' }], signals: [{ key: 'ip_blocklist', weight: 80 }] },
      }),
    ]);
    const list = body<EventPageDto>(await api(ctx, ctx.a, 'GET', eventsUrl(site.id, 'ip=192.0.2.9')));
    const detail = body<EventDto>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/events/${list.items[0]?.id}`));
    assert.equal(detail.score, 95);
    assert.deepEqual(detail.reasons, ['R_IP_BLOCKLIST', 'R_RATE_IP']);
    assert.deepEqual(detail.trace, { stages: [{ stage: 'lists', verdict: 'block' }], signals: [{ key: 'ip_blocklist', weight: 80 }] });

    assert.equal((await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/events/99999999`)).statusCode, 404);
    assert.equal((await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}/events/not-a-number`)).statusCode, 400);
  });

  it('非法事件整批拒收，不留下半批数据', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '非法事件' });
    const badTs = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: site.id, events: [ev({ ip: '192.0.2.1' }), ev({ ts: 'not-a-time', ip: '192.0.2.2' })] });
    assert.equal(badTs.statusCode, 422);
    assert.ok(body<{ error: { details: { index: number } } }>(badTs).error.details.index === 1);

    const badIp = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: site.id, events: [ev({ ip: '999.999.1.1' })] });
    assert.equal(badIp.statusCode, 422);
    const badAction = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: site.id, events: [ev({ kind: 'request', action: 'challenge' })] });
    assert.equal(badAction.statusCode, 422);
    const missingChallenge = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: site.id, events: [ev({ kind: 'challenge', action: 'challenge' })] });
    assert.equal(missingChallenge.statusCode, 422);
    const empty = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: site.id, events: [] });
    assert.equal(empty.statusCode, 400);

    const page = body<EventPageDto>(await api(ctx, ctx.a, 'GET', eventsUrl(site.id)));
    assert.equal(page.items.length, 0, '被拒的批次一条都不该入库');
    const rollups = await ctx.db.query('SELECT COUNT(*)::int AS n FROM rollups_1m WHERE site_id = $1', [site.id]);
    assert.equal(rollups.rows[0]?.n, 0, '聚合表也不该有数据');
  });

  it('时间可以是 ISO 字符串，也可以是毫秒时间戳', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '时间格式' });
    const at = Math.floor((Date.now() - 10_000) / 1000) * 1000;
    await ingest(ctx, site.id, [ev({ ts: new Date(at).toISOString(), ip: '192.0.2.50' }), ev({ ts: String(at), ip: '192.0.2.51' }), ev({ ts: String(Math.floor(at / 1000)), ip: '192.0.2.52' })]);
    const items = body<EventPageDto>(await api(ctx, ctx.a, 'GET', eventsUrl(site.id, 'q=192.0.2.5'))).items;
    assert.equal(items.length, 3);
    assert.equal(new Set(items.map((e) => e.ts)).size, 1, '三种写法应是同一个时刻');
  });

  it('IPv6 地址被规范化，网段取 /64', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: 'IPv6' });
    await ingest(ctx, site.id, [ev({ ip: '2001:DB8:0:0:0:0:0:1' }), ev({ ip: '::FFFF:203.0.113.7' })]);
    const rows = await ctx.db.query<{ ip: string; ip_prefix: string | null }>('SELECT ip, ip_prefix FROM events WHERE site_id = $1 ORDER BY ip', [site.id]);
    assert.deepEqual(rows.rows, [
      { ip: '2001:db8::1', ip_prefix: '2001:db8::/64' },
      { ip: '203.0.113.7', ip_prefix: '203.0.113.0/24' },
    ]);
  });

  it('给不存在的站点上报返回 404；没有内部令牌返回 401', async () => {
    const missing = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: 'site_missing', events: [ev()] });
    assert.equal(missing.statusCode, 404);
    const noAuth = await internal(ctx, 'POST', '/internal/v1/events/batch', { siteId: 'site_x', events: [ev()] }, null);
    assert.equal(noAuth.statusCode, 401);
  });

  it('别的账号看不到这些事件', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '私有事件' });
    await ingest(ctx, site.id, [ev()]);
    assert.equal((await api(ctx, ctx.b, 'GET', eventsUrl(site.id))).statusCode, 404);
  });

  describe('名单', () => {
    const listsUrl = (siteId: string, suffix = '') => `/api/v1/sites/${siteId}/lists${suffix}`;

    it('添加条目：IP、网段、ASN 都会被规范化', async () => {
      const { site } = await createSite(ctx, ctx.a, { name: '名单规范化' });
      const add = async (payload: Record<string, unknown>) => body<ListEntryDto>(await api(ctx, ctx.a, 'POST', listsUrl(site.id), payload));
      const ip = await add({ action: 'block', selectorType: 'ip', selectorValue: ' 198.51.100.7 ' });
      assert.equal(ip.selectorValue, '198.51.100.7');
      assert.equal(ip.action, 'block');
      assert.equal(ip.expiresAt, null);
      assert.equal(ip.createdByEmail, 'a@example.com');
      const cidr = await add({ action: 'block', selectorType: 'cidr', selectorValue: '203.0.113.9/24' });
      assert.equal(cidr.selectorValue, '203.0.113.9/24');
      const asn = await add({ action: 'allow', selectorType: 'asn', selectorValue: 'as4134', note: '合作方' });
      assert.equal(asn.selectorValue, 'AS4134');
      assert.equal(asn.note, '合作方');

      const all = body<ListEntriesDto>(await api(ctx, ctx.a, 'GET', listsUrl(site.id)));
      assert.equal(all.active.length, 3);
      assert.equal(all.history.length, 0);
    });

    it('带有效期的条目到期后进入历史；可以手动撤销', async () => {
      const { site } = await createSite(ctx, ctx.a, { name: '名单有效期' });
      const timed = body<ListEntryDto>(await api(ctx, ctx.a, 'POST', listsUrl(site.id), { action: 'block', selectorType: 'ip', selectorValue: '198.51.100.20', ttlMinutes: 10 }));
      assert.ok(timed.expiresAt);
      const manual = body<ListEntryDto>(await api(ctx, ctx.a, 'POST', listsUrl(site.id), { action: 'block', selectorType: 'ip', selectorValue: '198.51.100.21' }));

      await ctx.db.query("UPDATE list_entries SET expires_at = now() - interval '1 minute' WHERE id = $1", [timed.id]);
      const revoked = body<ListEntryDto>(await api(ctx, ctx.a, 'DELETE', `${listsUrl(site.id)}/${manual.id}`));
      assert.ok(revoked.revokedAt);

      const all = body<ListEntriesDto>(await api(ctx, ctx.a, 'GET', listsUrl(site.id)));
      assert.equal(all.active.length, 0);
      assert.equal(all.history.length, 2);
    });

    it('写法不合法时返回 422', async () => {
      const { site } = await createSite(ctx, ctx.a, { name: '名单写法' });
      for (const selector of [
        { selectorType: 'ip', selectorValue: '256.1.1.1' },
        { selectorType: 'cidr', selectorValue: '203.0.113.0' },
        { selectorType: 'cidr', selectorValue: '203.0.113.0/33' },
        { selectorType: 'asn', selectorValue: '4134' },
      ]) {
        const res = await api(ctx, ctx.a, 'POST', listsUrl(site.id), { action: 'block', ...selector });
        assert.equal(res.statusCode, 422, `${JSON.stringify(selector)} 应被拒绝`);
      }
      const cross = await api(ctx, ctx.b, 'POST', listsUrl(site.id), { action: 'block', selectorType: 'ip', selectorValue: '198.51.100.1' });
      assert.equal(cross.statusCode, 404, '别的账号不能往这个站点加名单');
    });

    it('生效的名单出现在网关配置里，失效的不出现', async () => {
      const { site } = await createSite(ctx, ctx.a, { name: '名单下发' });
      const kept = await api(ctx, ctx.a, 'POST', listsUrl(site.id), { action: 'block', selectorType: 'cidr', selectorValue: '203.0.113.0/24' });
      const gone = body<ListEntryDto>(await api(ctx, ctx.a, 'POST', listsUrl(site.id), { action: 'allow', selectorType: 'ip', selectorValue: '198.51.100.5' }));
      await api(ctx, ctx.a, 'DELETE', `${listsUrl(site.id)}/${gone.id}`);
      const config = body<GatewayConfig>(await internal(ctx, 'GET', '/internal/v1/gateway/config'));
      const entry = config.sites.find((s) => s.siteId === site.id);
      assert.equal(kept.statusCode, 201);
      assert.deepEqual(entry?.lists.map((l) => `${l.action}:${l.selectorValue}`), ['block:203.0.113.0/24']);
    });
  });

  describe('IP 查询', () => {
    it('返回信誉和最近 24 小时的行为', async () => {
      await createSite(ctx, ctx.a, { name: 'IP 查询' });
      const site = (await createSite(ctx, ctx.a, { name: 'IP 查询二' })).site;
      await ingest(ctx, site.id, [
        ...Array.from({ length: 6 }, () => ev({ ip: '198.51.100.77', action: 'block', reasons: ['R_IP_BLOCKLIST'] })),
        ev({ ip: '198.51.100.77', action: 'pass' }),
        ev({ kind: 'challenge', action: 'challenge', ip: '198.51.100.77', reasons: [], challenge: { type: 'light', outcome: 'passed', ms: 800 } }),
      ]);
      const res = await api(ctx, ctx.a, 'GET', '/api/v1/ips/198.51.100.77');
      assert.equal(res.statusCode, 200, res.body);
      const lookup = body<{ ip: string; prefix: string; reputation: { score: number; blocked: number; passed: number } | null; events24h: number; blocked24h: number }>(res);
      assert.equal(lookup.ip, '198.51.100.77');
      assert.equal(lookup.prefix, '198.51.100.0/24');
      assert.equal(lookup.events24h, 8);
      assert.equal(lookup.blocked24h, 6);
      assert.ok(lookup.reputation);
      assert.equal(lookup.reputation.blocked, 6);
      assert.equal(lookup.reputation.passed, 1);
      assert.equal(lookup.reputation.score, 0, '50 + 2×1 − 10×6，低于 0 记 0');
      assert.equal((await api(ctx, ctx.a, 'GET', '/api/v1/ips/300.1.1.1')).statusCode, 422);
    });
  });
});
