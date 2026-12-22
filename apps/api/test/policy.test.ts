import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { ImpactDto, PolicyStateDto, PolicyVersionDto, SiteDto } from '@mshield/protocol';
import { defaultPolicyDocument } from '@mshield/protocol';
import { api, body, createSite, createTestContext, ev, ingest, waitFor, type TestContext } from './helpers';

describe('策略', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  function url(siteId: string, suffix = ''): string {
    return `/api/v1/sites/${siteId}/policy${suffix}`;
  }

  it('新建站点的默认策略', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '默认策略' });
    const state = body<PolicyStateDto>(await api(ctx, ctx.a, 'GET', url(site.id)));
    assert.equal(state.activeVersion, 1);
    assert.equal(state.effective.mode, 'observe');
    assert.deepEqual(state.effective.thresholds, { silent: 20, light: 40, interactive: 65, block: 90 });
    assert.equal(state.expiresAt, null);
    assert.equal(state.revertToVersion, null);
  });

  it('保存策略生成新版本，记录说明和操作人', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '保存策略' });
    const doc = defaultPolicyDocument('protect');
    doc.thresholds.block = 85;
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), { document: doc, note: '放宽拒绝阈值' });
    assert.equal(res.statusCode, 200, res.body);
    const state = body<PolicyStateDto>(res);
    assert.equal(state.activeVersion, 2);
    assert.equal(state.effective.mode, 'protect');
    assert.equal(state.effective.thresholds.block, 85);
    assert.equal(state.current.note, '放宽拒绝阈值');
    assert.equal(state.current.createdByEmail, 'a@example.com');
    assert.equal(state.current.temporary, false);

    const siteDto = body<SiteDto>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.id}`));
    assert.equal(siteDto.mode, 'protect', '站点的模式跟着生效的策略走');
    assert.equal(siteDto.policyVersion, 2);
  });

  it('策略可以用 base64 编码的形式保存（线上必须用这种：边缘防火墙会拦掉含敏感路径的请求体）', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '编码保存' });
    const doc = defaultPolicyDocument('protect');
    doc.thresholds.block = 86;
    // 蜜罐路径就是会触发边缘防火关的那类字符串，确认原样带着它也能存。
    assert.ok(doc.waf.honeypotPaths.some((p) => p.includes('.env')));
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), { documentBase64: encode(doc), note: '编码保存' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(body<PolicyStateDto>(res).effective.thresholds.block, 86);
    assert.equal(body<PolicyStateDto>(res).current.note, '编码保存');
    // 编码坏了、解开后不是对象、两个都没给：都是 400，并且说清楚原因。
    const broken = await api(ctx, ctx.a, 'PUT', url(site.id), { documentBase64: '这不是 base64' });
    assert.equal(broken.statusCode, 400);
    assert.equal(body<{ error: { code: string } }>(broken).error.code, 'INVALID_DOCUMENT_BASE64');
    const notObject = await api(ctx, ctx.a, 'PUT', url(site.id), { documentBase64: Buffer.from('[1,2]').toString('base64') });
    assert.equal(notObject.statusCode, 400);
    assert.equal(body<{ error: { code: string } }>(notObject).error.code, 'INVALID_DOCUMENT_BASE64');
    assert.equal((await api(ctx, ctx.a, 'PUT', url(site.id), { note: '什么都没给' })).statusCode, 400);
    // 解开之后照样要做完整的结构校验：未知字段不能悄悄混进去。
    const smuggled = await api(ctx, ctx.a, 'PUT', url(site.id), { documentBase64: encode({ ...doc, nope: 1 }) });
    assert.equal(smuggled.statusCode, 400, smuggled.body);
    assert.equal(body<PolicyStateDto>(await api(ctx, ctx.a, 'GET', url(site.id))).activeVersion, 2, '失败的几次都不该生成新版本');
  });

  it('阈值顺序不对时被拒绝，并说明原因', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '坏阈值' });
    const doc = defaultPolicyDocument('protect');
    doc.thresholds.light = 10;
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), { document: doc });
    assert.equal(res.statusCode, 422);
    const parsed = body<{ error: { code: string; details: string[] } }>(res);
    assert.equal(parsed.error.code, 'VALIDATION_FAILED');
    assert.ok(parsed.error.details.some((d) => d.includes('阈值')));
  });

  it('路径规则的正则无法编译时被拒绝', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '坏正则' });
    const doc = defaultPolicyDocument('protect');
    doc.pathRules.push({ id: 'r1', match: { type: 'regex', value: '(/unclosed' }, action: 'block' });
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), { document: doc });
    assert.equal(res.statusCode, 422);
    assert.ok(body<{ error: { details: string[] } }>(res).error.details.some((d) => d.includes('正则')));
  });

  it('结构校验：未知字段被拒绝（不悄悄丢掉），类型不对也被拒绝', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '结构校验' });
    const withExtra = await api(ctx, ctx.a, 'PUT', url(site.id), {
      document: { ...defaultPolicyDocument('protect'), hacker: true, thresholds: { ...defaultPolicyDocument().thresholds, evil: 1 } },
    });
    // 以前是悄悄丢掉未知字段。字段名写错（比如 thresholds 拼成 threshold）会被当成没填，出问题很难查，所以改成报错。
    assert.equal(withExtra.statusCode, 400, withExtra.body);
    assert.equal(body<{ error: { code: string } }>(withExtra).error.code, 'VALIDATION_FAILED');
    assert.ok(body<{ error: { details: unknown[] } }>(withExtra).error.details.some((d) => JSON.stringify(d).includes('additionalProperties')));

    const wrongType = await api(ctx, ctx.a, 'PUT', url(site.id), { document: { ...defaultPolicyDocument('protect'), thresholds: { silent: 20, light: 40, interactive: 65, block: '九十' } } });
    assert.equal(wrongType.statusCode, 400);
    // 两次都被拒绝，策略还是建站时的版本。
    const state = body<PolicyStateDto>(await api(ctx, ctx.a, 'GET', url(site.id)));
    assert.equal(state.activeVersion, 1);
  });

  it('临时策略到期后自动回到上一个版本', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '临时策略' });
    await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('protect'), note: '常规' });
    // 到期时间要留足余量：对着远端数据库跑时（scripts/test-on-postgres.mjs），这一个请求内部就有五六次数据库往返，要几百毫秒。
    // 写得太短，响应生成时临时策略就已经过期、自动回退了。
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), {
      document: defaultPolicyDocument('emergency'),
      note: '临时进入紧急模式',
      expiresAt: new Date(Date.now() + 3_000).toISOString(),
    });
    const temp = body<PolicyStateDto>(res);
    assert.equal(temp.activeVersion, 3);
    assert.equal(temp.effective.mode, 'emergency');
    assert.equal(temp.current.temporary, true);
    assert.ok(temp.current.expiresAt);
    assert.equal(temp.revertToVersion, 2);

    await waitFor(async () => body<PolicyStateDto>(await api(ctx, ctx.a, 'GET', url(site.id))).activeVersion === 2, 8_000);
    const reverted = body<PolicyStateDto>(await api(ctx, ctx.a, 'GET', url(site.id)));
    assert.equal(reverted.effective.mode, 'protect');
    assert.equal(reverted.expiresAt, null);
    assert.equal(reverted.revertToVersion, null);
    assert.equal(reverted.current.temporary, false);
  });

  it('到期时间不晚于现在时被拒绝', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '过期时间' });
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('protect'), expiresAt: new Date(Date.now() - 1_000).toISOString() });
    assert.equal(res.statusCode, 422);
  });

  it('长期策略会清掉还在生效的临时策略', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '清除临时' });
    await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('emergency'), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const res = await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('protect') });
    const state = body<PolicyStateDto>(res);
    assert.equal(state.activeVersion, 3);
    assert.equal(state.expiresAt, null);
    assert.equal(state.revertToVersion, null);
  });

  it('回退到历史版本：生成新版本，内容是旧版本的', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '回退' });
    await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('protect') });
    await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('emergency') });
    const res = await api(ctx, ctx.a, 'POST', url(site.id, '/rollback'), { version: 2 });
    const state = body<PolicyStateDto>(res);
    assert.equal(state.activeVersion, 4, '回退也是一次新的保存');
    assert.equal(state.effective.mode, 'protect');
    assert.equal(state.current.note, '回退到 v2');

    const missing = await api(ctx, ctx.a, 'POST', url(site.id, '/rollback'), { version: 99 });
    assert.equal(missing.statusCode, 404);
  });

  it('版本历史倒序排列', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '版本历史' });
    await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('protect'), note: '二' });
    await api(ctx, ctx.a, 'PUT', url(site.id), { document: defaultPolicyDocument('off'), note: '三' });
    const versions = body<PolicyVersionDto[]>(await api(ctx, ctx.a, 'GET', url(site.id, '/versions')));
    assert.deepEqual(versions.map((v) => v.version), [3, 2, 1]);
    assert.equal(versions[0]?.note, '三');
    assert.equal(versions[2]?.createdByEmail, 'a@example.com');
  });

  it('影响预览：统计观察模式下本来会被怎么处置', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '影响预览', initialMode: 'observe' });
    await ingest(ctx, site.id, [
      ...Array.from({ length: 12 }, () => ev({ mode: 'observe', action: 'pass', wouldAction: null })),
      ...Array.from({ length: 5 }, (_, i) => ev({ mode: 'observe', action: 'pass', wouldAction: 'silent', ip: '198.51.100.1' })),
      ...Array.from({ length: 3 }, () => ev({ mode: 'observe', action: 'pass', wouldAction: 'light', ip: '198.51.100.2' })),
      ...Array.from({ length: 2 }, (_, i) => ev({ mode: 'observe', action: 'pass', wouldAction: 'interactive', ip: `198.51.100.${10 + i}` })),
      ...Array.from({ length: 4 }, () => ev({ mode: 'observe', action: 'pass', wouldAction: 'block', ip: '198.51.100.3' })),
      // 这一条是真实通过过交互验证的 IP，之后又出现在「本来会被拒绝」里，算作疑似误伤。
      ev({ kind: 'challenge', action: 'challenge', mode: 'observe', ip: '198.51.100.3', reasons: ['R_INTERACTIVE_FAIL'], challenge: { type: 'interactive', outcome: 'passed', ms: 2100 } }),
    ]);
    const impact = body<ImpactDto>(await api(ctx, ctx.a, 'GET', `${url(site.id, '/impact')}?hours=1`));
    assert.equal(impact.windowHours, 1);
    assert.equal(impact.totalRequests, 26);
    assert.equal(impact.wouldSilent, 5);
    assert.equal(impact.wouldLight, 3);
    assert.equal(impact.wouldInteractive, 2);
    assert.equal(impact.wouldBlock, 4);
    assert.equal(impact.knownHumanAffected, 1);
  });

  it('别的账号读不到、也改不了这个站点的策略', async () => {
    const { site } = await createSite(ctx, ctx.a, { name: '私有策略' });
    assert.equal((await api(ctx, ctx.b, 'GET', url(site.id))).statusCode, 404);
    assert.equal((await api(ctx, ctx.b, 'PUT', url(site.id), { document: defaultPolicyDocument('off') })).statusCode, 404);
    assert.equal((await api(ctx, ctx.b, 'POST', url(site.id, '/rollback'), { version: 1 })).statusCode, 404);
  });
});
