import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { OriginCheckResult, RotateOriginKeyResult, SiteDto } from '@mshield/protocol';
import { signOriginRequest, verifyOriginSignature } from '../src/lib/crypto';
import { api, body, createSite, createTestContext, startFakeOrigin, type FakeOrigin, type TestContext } from './helpers';

describe('源站与回源签名', () => {
  let ctx: TestContext;
  let strict: FakeOrigin;
  let open: FakeOrigin;
  before(async () => {
    ctx = await createTestContext();
    strict = await startFakeOrigin(true);
    open = await startFakeOrigin(false);
  });
  after(async () => {
    await strict.close();
    await open.close();
    await ctx.close();
  });

  it('签名格式：能验通过的、过期的、路径不对的、被篡改的', () => {
    const secret = 'test-secret';
    const now = 1_700_000_000;
    const header = signOriginRequest(secret, 'GET', '/goods?id=1', 'key_abc', now);
    assert.equal(header.split(':')[0], 'v1=key_abc');
    const check = (h: string, overrides: Partial<Parameters<typeof verifyOriginSignature>[0]> = {}) =>
      verifyOriginSignature({ header: h, secret, method: 'GET', pathWithQuery: '/goods?id=1', now, ...overrides });

    assert.deepEqual(check(header), { ok: true, keyId: 'key_abc' });
    assert.equal(check(header, { now: now + 300 }).ok, true, '偏差正好 300 秒还算有效');
    assert.equal(check(header, { now: now + 301 }).reason, '签名已过期');
    assert.equal(check(header, { pathWithQuery: '/goods?id=2' }).reason, '签名不匹配', '改了查询串就验不过');
    assert.equal(check(header, { method: 'POST' }).reason, '签名不匹配');
    assert.equal(check(header, { secret: 'other' }).reason, '签名不匹配');
    const tampered = header.slice(0, -1) + (header.endsWith('0') ? '1' : '0');
    assert.equal(check(tampered).reason, '签名不匹配');
    assert.equal(check('v1=key_abc:1700000000:nothex').reason, '签名格式不对');
    assert.equal(check('Bearer something').keyId, null);
  });

  it('第一次配置源站：返回密钥；检测显示防绕过已生效', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '源站检测' });
    strict.secret = '';
    const put = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.id}/origin`, { url: `${strict.url}/` });
    assert.equal(put.statusCode, 200, put.body);
    const result = body<{ site: SiteDto; originSecret: { keyId: string; secret: string } }>(put);
    assert.ok(result.originSecret?.secret, '第一次配置应给出密钥明文');
    assert.equal(result.site.origin?.url, strict.url, '末尾斜杠应被去掉');
    strict.secret = result.originSecret.secret;

    strict.seen.length = 0;
    const check = body<OriginCheckResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`));
    assert.equal(check.requireSignature, true);
    assert.equal(check.signed.ok, true);
    assert.equal(check.signed.status, 200);
    assert.equal(typeof check.signed.ms, 'number');
    assert.equal(check.unsigned?.status, 403);
    assert.equal(check.bypassProtected, true);
    assert.match(check.summary, /防绕过已生效/);
  });

  it('再次修改地址不会再返回密钥', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '改地址' });
    const first = body<{ originSecret?: { secret: string } }>(await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.id}/origin`, { url: open.url }));
    assert.ok(first.originSecret?.secret);
    const second = body<{ originSecret?: { secret: string }; site: SiteDto }>(await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.id}/origin`, { url: `${open.url}/`, requireSignature: false }));
    assert.equal(second.originSecret, undefined);
    assert.equal(second.site.origin?.requireSignature, false);
  });

  it('源站没装校验时，检测会指出可以绕过', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '未装中间件' });
    const put = body<{ originSecret?: { secret: string } }>(await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.id}/origin`, { url: open.url }));
    open.secret = put.originSecret?.secret ?? '';
    const check = body<OriginCheckResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`));
    assert.equal(check.signed.ok, true);
    assert.equal(check.unsigned?.status, 200);
    assert.equal(check.bypassProtected, false);
    assert.match(check.summary, /绕过网关直连源站/);
  });

  it('不要求签名时不做绕过测试', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '不要求签名', origin: { url: open.url, requireSignature: false } });
    const check = body<OriginCheckResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`));
    assert.equal(check.requireSignature, false);
    assert.equal(check.signed.ok, true);
    assert.equal(check.unsigned, null);
    assert.equal(check.bypassProtected, null);
  });

  it('源站不通时报告失败，而不是抛错', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '源站不通', origin: { url: 'http://127.0.0.1:9' } });
    const check = body<OriginCheckResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`));
    assert.equal(check.signed.ok, false);
    assert.equal(check.signed.status, null);
    assert.ok(check.signed.error, '应给出失败原因');
    assert.equal(check.bypassProtected, null, '两边都不通时无从判断');
    assert.match(check.summary, /带签名访问源站失败/);
  });

  it('轮换密钥后旧密钥立即失效', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '轮换', origin: { url: strict.url } });
    const created = body<SiteDto>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}`));
    const rotated = body<RotateOriginKeyResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/rotate-key`));
    assert.match(rotated.keyId, /^key_[0-9a-f]{12}$/);
    assert.notEqual(rotated.keyId, created.origin?.keyId);
    assert.ok(rotated.secret);

    // 源站还拿着旧密钥：现在应该验不过。
    const check = body<OriginCheckResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`));
    assert.equal(check.signed.ok, false);
    assert.equal(check.signed.status, 403);

    // 源站换成新密钥后恢复。
    strict.secret = rotated.secret;
    const fixed = body<OriginCheckResult>(await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`));
    assert.equal(fixed.signed.ok, true);
    const after = body<SiteDto>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}`));
    assert.equal(after.origin?.keyId, rotated.keyId);
  });

  it('还没配置源站的站点：检测返回 404，地址不合法返回 422', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '无源站' });
    assert.equal((await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/check`)).statusCode, 404);
    assert.equal((await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.id}/origin/rotate-key`)).statusCode, 404);
    const bad = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.id}/origin`, { url: 'javascript:alert(1)' });
    assert.equal(bad.statusCode, 422);
  });

  it('别的账号不能改我的源站，也不能触发检测', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '私有源站', origin: { url: open.url } });
    assert.equal((await api(ctx, ctx.b, 'PUT', `/api/v1/sites/${site.id}/origin`, { url: open.url })).statusCode, 404);
    assert.equal((await api(ctx, ctx.b, 'POST', `/api/v1/sites/${site.id}/origin/check`)).statusCode, 404);
    assert.equal((await api(ctx, ctx.b, 'POST', `/api/v1/sites/${site.id}/origin/rotate-key`)).statusCode, 404);
  });
});
