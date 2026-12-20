import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { GatewayConfig, SiteDto } from '@mshield/protocol';
import { api, body, createSite, createTestContext, internal, type TestContext } from './helpers';

describe('站点', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  it('建站：默认观察模式，策略版本为 1', async () => {
    const created = await createSite(ctx, ctx.a, { name: '博客', hostnames: ['blog.Example.com'] });
    assert.equal(created.site.name, '博客');
    assert.equal(created.site.mode, 'observe');
    assert.equal(created.site.policyVersion, 1);
    assert.deepEqual(created.site.hostnames, ['blog.example.com'], '主机名应转成小写');
    assert.equal(created.site.origin, null);
    assert.equal(created.originSecret, undefined);
  });

  it('建站并配置源站：密钥只返回一次', async () => {
    const created = await createSite(ctx, ctx.a, { name: '商城', hostnames: ['shop.example.com'], origin: { url: 'https://origin.example.com/' } });
    assert.ok(created.originSecret?.secret, '应返回源站密钥明文');
    assert.match(created.originSecret?.keyId ?? '', /^key_[0-9a-f]{12}$/);
    assert.equal(created.site.origin?.url, 'https://origin.example.com', '末尾斜杠应被去掉');
    assert.equal(created.site.origin?.requireSignature, true);

    const fetched = body<SiteDto>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${created.site.id}`));
    assert.equal(fetched.origin?.keyId, created.originSecret?.keyId);
    assert.equal(JSON.stringify(fetched).includes(created.originSecret?.secret ?? '__none__'), false, '之后任何接口都不能再出现密钥明文');
  });

  it('同一账号下站点名不能重复', async () => {
    const first = await createSite(ctx, ctx.a, { name: '重名测试' });
    const dup = await api(ctx, ctx.a, 'POST', '/api/v1/sites', { name: '重名测试', hostnames: ['dup.example.com'] });
    assert.equal(dup.statusCode, 409);
    assert.equal(body<{ error: { code: string } }>(dup).error.code, 'SITE_NAME_TAKEN');
    assert.notEqual(first.site.id, '');
  });

  it('主机名全局唯一，别的账号也不能占用', async () => {
    await createSite(ctx, ctx.a, { name: '甲的站', hostnames: ['shared.example.com'] });
    const dup = await api(ctx, ctx.b, 'POST', '/api/v1/sites', { name: '乙的站', hostnames: ['shared.example.com'] });
    assert.equal(dup.statusCode, 409);
    assert.equal(body<{ error: { code: string } }>(dup).error.code, 'HOSTNAME_TAKEN');
  });

  it('账号之间互相看不到对方的站点', async () => {
    const created = await createSite(ctx, ctx.a, { name: '甲的私有站' });
    const asB = await api(ctx, ctx.b, 'GET', `/api/v1/sites/${created.site.id}`);
    assert.equal(asB.statusCode, 404, '别人账号的站点应表现为不存在');

    const listA = body<SiteDto[]>(await api(ctx, ctx.a, 'GET', '/api/v1/sites'));
    const listB = body<SiteDto[]>(await api(ctx, ctx.b, 'GET', '/api/v1/sites'));
    assert.ok(listA.some((s) => s.id === created.site.id));
    assert.equal(listB.some((s) => s.id === created.site.id), false);

    const patchAsB = await api(ctx, ctx.b, 'PATCH', `/api/v1/sites/${created.site.id}`, { name: '改名' });
    assert.equal(patchAsB.statusCode, 404);
  });

  it('修改站名和主机名', async () => {
    const created = await createSite(ctx, ctx.a, { name: '旧名' });
    const res = await api(ctx, ctx.a, 'PATCH', `/api/v1/sites/${created.site.id}`, { name: '新名', hostnames: ['new.example.com'] });
    assert.equal(res.statusCode, 200, res.body);
    const updated = body<SiteDto>(res);
    assert.equal(updated.name, '新名');
    assert.deepEqual(updated.hostnames, ['new.example.com']);
  });

  it('主机名格式不对时返回 400', async () => {
    const res = await api(ctx, ctx.a, 'POST', '/api/v1/sites', { name: '坏主机名', hostnames: ['https://bad example.com'] });
    assert.equal(res.statusCode, 400);
    assert.equal(body<{ error: { code: string } }>(res).error.code, 'VALIDATION_FAILED');
  });

  it('关闭「允许内网源站」后，内网和本机地址被拒绝', async () => {
    const strict = await createTestContext({ allowPrivateOrigins: false });
    try {
      for (const url of ['http://127.0.0.1:3000', 'http://10.0.0.5', 'http://192.168.1.10:8080', 'http://localhost:4000']) {
        const res = await api(strict, strict.a, 'POST', '/api/v1/sites', { name: `内站-${url.length}`, hostnames: [`${Math.random().toString(36).slice(2, 8)}.example.com`], origin: { url } });
        assert.equal(res.statusCode, 422, `${url} 应被拒绝：${res.body}`);
      }
    } finally {
      await strict.close();
    }
  });

  it('源站地址的规则：协议、路径、traesite 域名', async () => {
    const cases: { url: string; kind?: 'custom' | 'traesite'; status: number }[] = [
      { url: 'ftp://example.com', status: 422 },
      { url: 'https://example.com/some/path', status: 422 },
      { url: 'https://user:pass@example.com', status: 422 },
      { url: 'https://example.com?x=1', status: 422 },
      { url: 'not a url', status: 422 },
      { url: 'http://app.traesite.cn', status: 422, kind: 'traesite' },
      { url: 'https://app.example.com', status: 422, kind: 'traesite' },
      { url: 'https://app.traesite.cn', status: 201 },
      { url: 'http://app.traesite.cn', status: 201, kind: 'custom' },
    ];
    for (const [i, c] of cases.entries()) {
      const res = await api(ctx, ctx.a, 'POST', '/api/v1/sites', {
        name: `源站规则-${i}`,
        hostnames: [`rule${i}.example.com`],
        origin: { url: c.url, ...(c.kind ? { kind: c.kind } : {}) },
      });
      assert.equal(res.statusCode, c.status, `${c.url}（kind=${c.kind ?? 'auto'}）应为 ${c.status}：${res.body}`);
    }
  });

  it('删除站点：之后表现为不存在，主机名随即可以给别人用', async () => {
    const created = await createSite(ctx, ctx.a, { name: '待删除', hostnames: ['gone.example.com'], origin: { url: 'https://gone.traesite.cn' } });
    // 别的账号删不了。
    assert.equal((await api(ctx, ctx.b, 'DELETE', `/api/v1/sites/${created.site.id}`)).statusCode, 404);

    const res = await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${created.site.id}`);
    assert.equal(res.statusCode, 204);

    assert.equal((await api(ctx, ctx.a, 'GET', `/api/v1/sites/${created.site.id}`)).statusCode, 404);
    assert.equal(body<SiteDto[]>(await api(ctx, ctx.a, 'GET', '/api/v1/sites')).some((s) => s.id === created.site.id), false);
    assert.equal((await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${created.site.id}`)).statusCode, 404, '不能重复删除');

    // 它名下的事件、策略、源站这些子资源的接口也一并 404。
    assert.equal((await api(ctx, ctx.a, 'GET', `/api/v1/sites/${created.site.id}/events`)).statusCode, 404);
    assert.equal((await api(ctx, ctx.a, 'GET', `/api/v1/sites/${created.site.id}/policy`)).statusCode, 404);

    // 主机名和站名都被释放。
    const reused = await createSite(ctx, ctx.b, { name: '别人的站', hostnames: ['gone.example.com'] });
    assert.equal(reused.site.hostnames[0], 'gone.example.com');
    const sameName = await createSite(ctx, ctx.a, { name: '待删除', hostnames: ['again.example.com'] });
    assert.equal(sameName.site.name, '待删除');

    const config = body<GatewayConfig>(await internal(ctx, 'GET', '/internal/v1/gateway/config'));
    assert.equal(config.sites.some((s) => s.siteId === created.site.id), false, '网关配置里不再有它');
  });

  it('内部接口：没有令牌或令牌错误都是 401', async () => {
    const noToken = await internal(ctx, 'GET', '/internal/v1/health', undefined, null);
    assert.equal(noToken.statusCode, 401);
    const wrong = await internal(ctx, 'GET', '/internal/v1/health', undefined, 'wrong-token');
    assert.equal(wrong.statusCode, 401);
    const ok = await internal(ctx, 'GET', '/internal/v1/health');
    assert.equal(ok.statusCode, 200);
  });

  it('网关配置包含主机名、策略、源站和密钥明文', async () => {
    const created = await createSite(ctx, ctx.a, {
      name: '网关配置站',
      hostnames: ['gw1.example.com', 'gw2.example.com'],
      origin: { url: 'https://gw-origin.example.com' },
      initialMode: 'protect',
    });
    const res = await internal(ctx, 'GET', '/internal/v1/gateway/config');
    assert.equal(res.statusCode, 200, res.body);
    const config = body<GatewayConfig>(res);
    const site = config.sites.find((s) => s.siteId === created.site.id);
    assert.ok(site);
    assert.deepEqual(site.hostnames, ['gw1.example.com', 'gw2.example.com']);
    assert.equal(site.mode, 'protect');
    assert.equal(site.policy.mode, 'protect');
    assert.equal(site.policy.thresholds.block, 90, '没填的字段应有默认值');
    assert.equal(site.policyVersion, 1);
    assert.equal(site.origin?.url, 'https://gw-origin.example.com');
    assert.equal(site.secrets.origin, created.originSecret?.secret, '网关拿到的就是创建时给用户的密钥');
    assert.match(site.secrets.token, /^[A-Za-z0-9_-]{40,}$/);
    assert.match(site.secrets.pow, /^[A-Za-z0-9_-]{40,}$/);
    assert.match(config.revision, /^[0-9a-f]{64}$/);

    const again = body<GatewayConfig>(await internal(ctx, 'GET', '/internal/v1/gateway/config'));
    assert.equal(again.revision, config.revision, '内容不变时 revision 不变');
  });

  it('原因码目录可读，且每条都有解释', async () => {
    const res = await api(ctx, ctx.a, 'GET', '/api/v1/reason-codes');
    assert.equal(res.statusCode, 200);
    const codes = body<{ code: string; title: string; explanation: string }[]>(res);
    assert.ok(codes.length >= 30);
    for (const c of codes) {
      assert.ok(c.title && c.explanation, `${c.code} 缺少解释`);
    }
  });
});
