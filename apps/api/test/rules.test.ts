import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import type { CreateSiteResult, EventDto, PolicyDocument, RuleConditions, SiteRule } from '@mshield/protocol';
import { defaultPolicyDocument, validatePolicyDocument } from '@mshield/protocol';
import { firstMatchingRule, matchRule, type RuleRequest } from '@mshield/shield-core';
import { MemoryMailer } from '../src/modules/email';
import { resetAttackAlertCooldown, runAttackAlerts } from '../src/modules/alerts';
import { beginShield, judge } from '../src/shield/engine';
import { visitorFromRequest, type HeaderMap } from '../src/shield/visitor';
import { visitorHeaders } from '../src/testkit';
import { api, body, createSite, createTestContext, startFakeOrigin, type FakeOrigin, type TestContext } from './helpers';

/**
 * 自定义规则、路径限速、攻击告警邮件。
 * 前半部分是纯函数和策略校验（不需要数据库），后半部分走真实的代理和引擎。
 */

const REQ = (patch: Partial<RuleRequest> = {}): RuleRequest => ({
  path: '/admin/users',
  rawPath: '/admin/users',
  method: 'GET',
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
  ip: '203.0.113.9',
  country: 'CN',
  asn: 4134,
  ...patch,
});

const rule = (conditions: RuleConditions, action: SiteRule['action'] = 'block', patch: Partial<SiteRule> = {}): SiteRule => ({ id: 'r1', action, conditions, ...patch });

describe('自定义规则：单个条件', () => {
  it('path：前缀和正则各自命中，正则也可以拿解码后的路径匹配', () => {
    assert.ok(matchRule(rule({ path: { type: 'prefix', value: '/admin' } }), REQ()), '前缀命中');
    assert.equal(matchRule(rule({ path: { type: 'prefix', value: '/admins' } }), REQ()), null, '不是前缀就不命中');
    assert.ok(matchRule(rule({ path: { type: 'regex', value: '^/admin/(users|roles)$' } }), REQ()), '正则命中');
    assert.equal(matchRule(rule({ path: { type: 'regex', value: '^/admin/users/[0-9]+$' } }), REQ()), null, '正则不命中');
    // 编码过的路径：原始路径里是 %61dmin，解码后是 /admin，两个都试。
    const encoded = REQ({ path: '/admin/users', rawPath: '/%61dmin/users' });
    assert.ok(matchRule(rule({ path: { type: 'prefix', value: '/admin' } }), encoded), '解码后的路径也参与前缀匹配');
    assert.ok(matchRule(rule({ path: { type: 'regex', value: '^/admin' } }), encoded), '解码后的路径也参与正则匹配');
  });

  it('methods：只在列出的方法上命中', () => {
    assert.ok(matchRule(rule({ methods: ['GET', 'HEAD'] }), REQ()), 'GET 命中');
    assert.equal(matchRule(rule({ methods: ['POST'] }), REQ()), null, 'GET 不在列表里');
    assert.ok(matchRule(rule({ methods: ['POST'] }), REQ({ method: 'POST' })), 'POST 命中');
  });

  it('ua：包含 / 不包含，都是子串比较、忽略大小写', () => {
    assert.ok(matchRule(rule({ ua: { mode: 'include', value: 'chrome' } }), REQ()), '小写的 chrome 也命中');
    assert.equal(matchRule(rule({ ua: { mode: 'include', value: 'curl' } }), REQ()), null, '没有这段文字');
    assert.equal(matchRule(rule({ ua: { mode: 'exclude', value: 'Chrome' } }), REQ()), null, '包含 Chrome，所以不包含条件不成立');
    assert.ok(matchRule(rule({ ua: { mode: 'exclude', value: 'curl' } }), REQ()), '不包含成立');
  });

  it('ip：单个地址和网段都支持，不在里面就不命中', () => {
    assert.ok(matchRule(rule({ ip: '203.0.113.9' }), REQ()), '单个 IP 命中');
    assert.equal(matchRule(rule({ ip: '203.0.113.10' }), REQ()), null, '别的 IP 不命中');
    assert.ok(matchRule(rule({ ip: '203.0.113.0/24' }), REQ()), 'CIDR 命中');
    assert.equal(matchRule(rule({ ip: '198.51.100.0/24' }), REQ()), null, '别的网段不命中');
    assert.equal(matchRule(rule({ ip: '203.0.113.0/24' }), REQ({ ip: null })), null, '认不出 IP 时不命中');
  });

  it('country：两位国家码，大小写不敏感；访客国家取不到时不算命中', () => {
    assert.ok(matchRule(rule({ country: 'CN' }), REQ()), 'CN 命中');
    assert.ok(matchRule(rule({ country: 'cn' }), REQ()), '小写也命中');
    assert.equal(matchRule(rule({ country: 'US' }), REQ()), null, '别的国家不命中');
    assert.equal(matchRule(rule({ country: 'CN' }), REQ({ country: null })), null, '取不到国家时不命中');
  });

  it('asn：数字相等才命中；取不到 ASN 时不命中', () => {
    assert.ok(matchRule(rule({ asn: 4134 }), REQ()), '同样的 ASN 命中');
    assert.equal(matchRule(rule({ asn: 4135 }), REQ()), null, '别的 ASN 不命中');
    assert.equal(matchRule(rule({ asn: 4134 }), REQ({ asn: null })), null, '取不到 ASN 时不命中');
  });

  it('停用的规则不参与匹配', () => {
    assert.equal(matchRule(rule({ path: { type: 'prefix', value: '/admin' } }, 'block', { enabled: false }), REQ()), null);
  });
});

describe('自定义规则：组合与顺序', () => {
  it('同一规则里写了几个条件就必须全部满足，命中说明里列出命中的条件', () => {
    const all = rule({ path: { type: 'prefix', value: '/admin' }, methods: ['GET'], ua: { mode: 'include', value: 'chrome' }, ip: '203.0.113.0/24', country: 'CN', asn: 4134 });
    const hit = matchRule(all, REQ());
    assert.ok(hit);
    assert.deepEqual(hit.details, ['路径前缀 /admin', '方法 GET', 'UA 包含 chrome', 'IP 203.0.113.0/24', '国家 CN', 'ASN 4134']);
    // 任何一项不满足都不命中。
    assert.equal(matchRule(all, REQ({ method: 'POST' })), null);
    assert.equal(matchRule(all, REQ({ country: 'US' })), null);
    assert.equal(matchRule(all, REQ({ ip: '198.51.100.1' })), null);
  });

  it('多条规则时第一条命中的说了算，后面的不看', () => {
    const first = rule({ path: { type: 'prefix', value: '/admin' } }, 'pass', { id: 'first' });
    const second = rule({ path: { type: 'prefix', value: '/admin/users' } }, 'block', { id: 'second' });
    assert.equal(firstMatchingRule([first, second], REQ())?.id, 'first');
    assert.equal(firstMatchingRule([second, first], REQ())?.id, 'second', '换个顺序就是另一条先命中');
    assert.equal(firstMatchingRule([second], REQ({ path: '/other', rawPath: '/other' })), null, '都不命中时返回 null');
  });
});

describe('自定义规则：策略校验', () => {
  const docWith = (rules: SiteRule[]): PolicyDocument => ({ ...defaultPolicyDocument('protect'), rules });

  it('正则编译不了直接拒', () => {
    const errors = validatePolicyDocument(docWith([rule({ path: { type: 'regex', value: '(/unclosed' } })]));
    assert.ok(errors.some((e) => e.includes('正则无法编译')), errors.join('；'));
  });

  it('最多 50 条', () => {
    const rules = Array.from({ length: 51 }, (_, i) => rule({ path: { type: 'prefix', value: `/p${i}` } }, 'block', { id: `r${i}` }));
    const errors = validatePolicyDocument(docWith(rules));
    assert.ok(errors.some((e) => e.includes('最多 50 条')), errors.join('；'));
    // 正好 50 条不报数量问题。
    const ok = validatePolicyDocument(docWith(rules.slice(0, 50)));
    assert.equal(ok.filter((e) => e.includes('最多 50')).length, 0, ok.join('；'));
  });

  it('id 重复、IP 不合法、国家码不对、方法不认识、空条件都被拒', () => {
    const errors = validatePolicyDocument(
      docWith([
        rule({ path: { type: 'prefix', value: '/a' } }, 'block', { id: 'dup' }),
        rule({ path: { type: 'prefix', value: '/b' } }, 'block', { id: 'dup' }),
        rule({ ip: '203.0.113.0/33' }, 'block', { id: 'bad-ip' }),
        rule({ country: 'CHN' }, 'block', { id: 'bad-country' }),
        rule({ methods: ['FETCH' as 'GET'] }, 'block', { id: 'bad-method' }),
        rule({}, 'block', { id: 'empty' }),
      ]),
    );
    const text = errors.join('；');
    assert.ok(text.includes('id 重复'), text);
    assert.ok(text.includes('IP 不是合法'), text);
    assert.ok(text.includes('国家码'), text);
    assert.ok(text.includes('方法不认识'), text);
    assert.ok(text.includes('没有任何条件'), text);
  });
});

describe('自定义规则 / 路径限速 / 攻击告警：走接口', () => {
  let ctx: TestContext;
  let origin: FakeOrigin;
  let site: CreateSiteResult;
  const siteKey = (): string => site.site.siteKey;
  const slug = (): string => site.site.slug;
  let ipSeq = 0;
  const freshIp = (): string => {
    ipSeq += 1;
    return `198.51.100.${ipSeq}`;
  };

  const inject = (opts: InjectOptions): Promise<LightMyRequestResponse> => ctx.app.inject(opts) as unknown as Promise<LightMyRequestResponse>;
  const get = (url: string, headers: Record<string, string> = visitorHeaders(freshIp())): Promise<LightMyRequestResponse> => inject({ method: 'GET', url, headers });

  const savePolicy = async (patch: Partial<PolicyDocument>): Promise<void> => {
    const current = body<{ effective: PolicyDocument }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`));
    const doc: PolicyDocument = { ...current.effective, ...patch, mode: patch.mode ?? current.effective.mode };
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: doc });
    assert.equal(res.statusCode, 200, res.body);
    ctx.app.shield.store.invalidate(site.site.id);
  };

  const runtime = async () => {
    const rt = await ctx.app.shield.store.bySiteKey(siteKey());
    if (!rt) throw new Error('站点没了');
    return rt;
  };

  const checkRulesApi = async (rules: SiteRule[]): Promise<{ statusCode: number; body: string }> => {
    const current = body<{ effective: PolicyDocument }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`));
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: { ...current.effective, rules } });
    return { statusCode: res.statusCode, body: res.body };
  };

  before(async () => {
    origin = await startFakeOrigin(true);
    ctx = await createTestContext();
    site = await createSite(ctx, ctx.a, { name: '规则测', slug: 'rules-test', hostnames: ['rules.example.com'], origin: { url: origin.url }, initialMode: 'protect' });
    origin.secret = site.originSecret?.secret ?? '';
    await savePolicy({ mode: 'protect' });
  });

  beforeEach(() => {
    resetAttackAlertCooldown();
  });

  after(async () => {
    await origin.close();
    await ctx.close();
  });

  it('规则的条件走接口：没命中不拦，命中就按动作办', async () => {
    // 只认 CN，别的国家的人照常处理（这里没令牌，所以是无感验证，不是拒绝）。
    await savePolicy({ rules: [rule({ country: 'CN' }, 'block', { id: 'cn-only' })] });
    const cn = await get(`/s/${slug()}/`, { ...visitorHeaders(freshIp()), 'x-country': 'CN' });
    assert.equal(cn.statusCode, 403);
    const us = await get(`/s/${slug()}/`, { ...visitorHeaders(freshIp()), 'x-country': 'US' });
    assert.ok(us.statusCode === 403 && !us.body.includes('管理员'), '美国访客走正常的验证流程，不是按规则拒绝');
    const none = await get(`/s/${slug()}/`, visitorHeaders(freshIp()));
    assert.ok(!none.body.includes('管理员'), '没有国家头时这条规则不命中');
  });

  it('block / challenge / pass / skip 的效果：直接拒、至少交互、直接放行、完全不看', async () => {
    const visitorOf = (ip: string, patch: Record<string, string> = {}) =>
      visitorFromRequest({ headers: visitorHeaders(ip, patch) as HeaderMap, method: 'GET', url: '/admin/users', socketAddress: '127.0.0.1', trustedHops: 0 });

    // block：名单之后、评分之前下结论，原因码 R_RULE_MATCH。
    await savePolicy({ rules: [rule({ path: { type: 'prefix', value: '/admin' } }, 'block', { id: 'deny-admin' })] });
    const blockedJ = await judge(await runtime(), visitorOf(freshIp()), { mode: 'protect' }, ctx.app.shield.deps);
    assert.equal(blockedJ.action, 'block');
    assert.deepEqual(blockedJ.reasons, ['R_RULE_MATCH']);
    assert.equal(blockedJ.customRule?.id, 'deny-admin');
    assert.ok(blockedJ.signals.some((s) => s.key === 'rule' && s.hit && (s.detail ?? '').includes('deny-admin')));

    // challenge：就算风险分是 0、没有令牌，也至少要做交互验证。
    await savePolicy({ rules: [rule({ path: { type: 'prefix', value: '/admin' } }, 'challenge', { id: 'guard-admin' })] });
    const challengeJ = await judge(await runtime(), visitorOf(freshIp()), { mode: 'protect' }, ctx.app.shield.deps);
    assert.equal(challengeJ.action, 'interactive');
    assert.equal(challengeJ.level, 'interactive');
    assert.ok(challengeJ.reasons.includes('R_RULE_MATCH'), `要求验证也要记下「命中规则」：${challengeJ.reasons}`);

    // pass：跳过后续规则和阈值，直接按允许处理。
    await savePolicy({
      rules: [
        rule({ path: { type: 'prefix', value: '/admin' } }, 'pass', { id: 'let-in' }),
        rule({ path: { type: 'prefix', value: '/admin/users' } }, 'block', { id: 'never-reached' }),
      ],
    });
    const passJ = await judge(await runtime(), visitorOf(freshIp()), { mode: 'protect' }, ctx.app.shield.deps);
    assert.equal(passJ.action, 'allow', '不会再被后面的 block 规则拦住');
    assert.deepEqual(passJ.reasons, ['R_RULE_MATCH']);

    // skip：完全不看，连令牌都不要求，也不记事件。
    await savePolicy({ rules: [rule({ path: { type: 'prefix', value: '/skip-me' } }, 'skip', { id: 'skip-all' })] });
    const rt = await runtime();
    const skipVisitor = visitorFromRequest({ headers: visitorHeaders(freshIp(), { 'user-agent': 'curl/8.5.0' }) as HeaderMap, method: 'GET', url: '/skip-me', socketAddress: '127.0.0.1', trustedHops: 0 });
    const out = await beginShield(ctx.app.shield.deps, rt, skipVisitor, { page: '/skip-me' });
    assert.equal(out.step.status, 'pass', 'skip 规则下直接放行');
    assert.equal(out.event, undefined, 'skip 不记事件');
  });

  it('skip 规则在整站代理里也完全跳过：curl 的 UA 平时会被拦，这里直接回源', async () => {
    await savePolicy({ rules: [rule({ path: { type: 'prefix', value: '/open' } }, 'skip', { id: 'open-path' })] });
    const before = origin.count;
    const res = await get(`/s/${slug()}/open/x`, { 'user-agent': 'curl/8.5.0', accept: 'text/html', 'x-forwarded-for': `${freshIp()}, 150.139.140.77, 10.97.94.208` });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(origin.count, before + 1, '请求真的回源了');
  });

  it('顺序：第一条命中的说了算，把规则调个顺序结果就反过来', async () => {
    const passFirst = rule({ path: { type: 'prefix', value: '/order' } }, 'pass', { id: 'p' });
    const blockSecond = rule({ path: { type: 'prefix', value: '/order/x' } }, 'block', { id: 'b' });
    await savePolicy({ rules: [passFirst, blockSecond] });
    assert.equal((await get(`/s/${slug()}/order/x`)).statusCode, 200);
    await savePolicy({ rules: [blockSecond, passFirst] });
    assert.equal((await get(`/s/${slug()}/order/x`)).statusCode, 403);
  });

  it('命中写进事件：原因码 R_RULE_MATCH，事件里说清是哪条规则、命中哪些条件', async () => {
    await savePolicy({ rules: [rule({ path: { type: 'prefix', value: '/banned' }, methods: ['GET'] }, 'block', { id: 'ban-get-banned' })] });
    const ip = freshIp();
    assert.equal((await get(`/s/${slug()}/banned/page`, { ...visitorHeaders(ip), 'x-country': 'JP' })).statusCode, 403);
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: EventDto[] }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=5`)).items;
    const hit = listed.find((e) => e.reasons.includes('R_RULE_MATCH'));
    assert.ok(hit, `事件里应有 R_RULE_MATCH：${JSON.stringify(listed.map((e) => e.reasons))}`);
    const signal = hit!.trace && typeof hit!.trace === 'object' ? (hit!.trace as { signals?: Array<{ key: string; detail: string | null }> }).signals?.find((s) => s.key === 'rule') : undefined;
    assert.ok(signal, '判定详情里有自定义规则这一项');
    assert.match(signal!.detail ?? '', /ban-get-banned/);
    assert.match(signal!.detail ?? '', /路径前缀 \/banned/);
    assert.equal(hit!.country, 'JP', '事件里记下了访客国家');
  });

  it('接口拒绝正则非法的规则和超过 50 条的规则', async () => {
    const invalid = await checkRulesApi([rule({ path: { type: 'regex', value: '(/unclosed' } })]);
    assert.equal(invalid.statusCode, 422, invalid.body);
    const tooMany = await checkRulesApi(Array.from({ length: 51 }, (_, i) => rule({ path: { type: 'prefix', value: `/p${i}` } }, 'block', { id: `r${i}` })));
    // 结构校验（schema 的 maxItems）先挡住，回 400；跨字段校验也会挡（纯函数那组测过）。
    assert.ok([400, 422].includes(tooMany.statusCode), tooMany.body);
    assert.match(tooMany.body, /50/, '错误信息里说清上限是 50');
    // 存完之后再读回来，规则和顺序都还在。
    const good = [rule({ path: { type: 'prefix', value: '/x' } }, 'challenge', { id: 'keep-me' })];
    const savedRes = await checkRulesApi(good);
    assert.equal(savedRes.statusCode, 200, savedRes.body);
    const saved = body<{ effective: PolicyDocument }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).effective;
    assert.deepEqual(saved.rules.map((r) => [r.id, r.action]), [['keep-me', 'challenge']]);
  });

  it('观察模式不套规则：规则命中也只记录不处置', async () => {
    await savePolicy({ mode: 'observe', rules: [rule({ path: { type: 'prefix', value: '/admin' } }, 'block', { id: 'obs-only' })] });
    const visitor = visitorFromRequest({ headers: visitorHeaders(freshIp()) as HeaderMap, method: 'GET', url: '/admin/users', socketAddress: '127.0.0.1', trustedHops: 0 });
    const out = await beginShield(ctx.app.shield.deps, await runtime(), visitor, { page: '/admin/users' });
    assert.notEqual(out.step.status, 'blocked', '观察模式不能因为规则拒绝访客');
    assert.ok(!(out.event?.reasons ?? []).includes('R_RULE_MATCH'), '规则在观察模式不下结论');
    await savePolicy({ mode: 'protect', rules: [] });
  });

  it('名单在规则之前：被封禁的 IP 就算命中 pass 规则也照样拒绝', async () => {
    const ip = '198.51.100.230';
    const created = await api(ctx, ctx.a, 'POST', `/api/v1/sites/${site.site.id}/lists`, { action: 'block', selectorType: 'ip', selectorValue: ip, note: '测试封禁' });
    assert.equal(created.statusCode, 201, created.body);
    await savePolicy({ rules: [rule({ path: { type: 'prefix', value: '/admin' } }, 'pass', { id: 'let-in' })] });
    const visitor = visitorFromRequest({ headers: visitorHeaders(ip) as HeaderMap, method: 'GET', url: '/admin/x', socketAddress: '127.0.0.1', trustedHops: 0 });
    const j = await judge(await runtime(), visitor, { mode: 'protect' }, ctx.app.shield.deps);
    assert.equal(j.action, 'block');
    assert.deepEqual(j.reasons, ['R_IP_BLOCKLIST'], '名单的原因码优先');
    const entryId = body<{ id: string }>(created).id;
    await api(ctx, ctx.a, 'DELETE', `/api/v1/sites/${site.site.id}/lists/${entryId}`);
  });

  it('旧版控制台保存的策略里没有 rules 字段：补成空列表，不报错', async () => {
    const current = body<{ effective: PolicyDocument }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).effective;
    const withoutRules = { ...current } as Record<string, unknown>;
    delete withoutRules.rules;
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: withoutRules });
    assert.equal(res.statusCode, 200, res.body);
    const saved = body<{ effective: PolicyDocument }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`)).effective;
    assert.deepEqual(saved.rules, [], '缺的字段按空列表存下来');
  });

  it('路径限速：正常不拦、超了拒、换 IP 不受影响、下一分钟恢复', async () => {
    await savePolicy({ rules: [], pathRules: [{ id: 'limited', match: { type: 'prefix', value: '/limited' }, action: 'allow', rate: { limit: 2 } }] });
    const ip = freshIp();
    const hit = (who: string): Promise<{ statusCode: number; body: string }> => get(`/s/${slug()}/limited/a`, visitorHeaders(who));
    assert.equal((await hit(ip)).statusCode, 200, '第 1 次');
    assert.equal((await hit(ip)).statusCode, 200, '第 2 次');
    const over = await hit(ip);
    assert.equal(over.statusCode, 403, '第 3 次超过每秒 2 次的限制');
    assert.match(over.body, /请求过于频繁|验证/);
    assert.equal((await hit(freshIp())).statusCode, 200, '换个 IP 重新计数');
    // 模拟「过了一分钟」：把计数清掉（真实实现里是按分钟分桶的，旧桶会被定时清掉）。
    await ctx.db.query("DELETE FROM rate_counters WHERE site_id = $1 AND key LIKE 'path:%'", [site.site.id]);
    assert.equal((await hit(ip)).statusCode, 200, '计数清掉之后恢复');
    await ctx.app.shield.recorder.flush();
    const listed = body<{ items: EventDto[] }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?ip=${ip}&limit=10`)).items;
    assert.ok(listed.some((e) => e.reasons.includes('R_RATE_PATH')), `事件里应有路径限速：${JSON.stringify(listed.map((e) => e.reasons))}`);
  });

  it('路径限速也可以带自己的动作：超了之后只要求交互验证', async () => {
    await savePolicy({ rules: [], pathRules: [{ id: 'soft', match: { type: 'prefix', value: '/soft' }, action: 'allow', rate: { limit: 1, action: 'interactive' } }] });
    const ip = freshIp();
    assert.equal((await get(`/s/${slug()}/soft/a`, visitorHeaders(ip))).statusCode, 200);
    const over = await get(`/s/${slug()}/soft/a`, visitorHeaders(ip));
    assert.equal(over.statusCode, 403);
    const config = /id="mshield-config">([^<]*)</.exec(over.body);
    assert.ok(config?.[1], '给的是挑战页而不是纯拒绝');
    const parsed = JSON.parse(config![1]!) as { step: { status: string } };
    assert.equal(parsed.step.status, 'interactive');
  });

  // ---------- 攻击告警邮件 ----------

  const alertMail = (to: string): { subject: string; text: string } | undefined => {
    const mailer = ctx.app.email;
    if (!(mailer instanceof MemoryMailer)) throw new Error('测试里应该是内存发信实现');
    return mailer.sent.filter((m) => m.to === to).at(-1);
  };
  const mailCount = (to: string): number => {
    const mailer = ctx.app.email;
    if (!(mailer instanceof MemoryMailer)) throw new Error('测试里应该是内存发信实现');
    return mailer.sent.filter((m) => m.to === to).length;
  };

  /** 给站点写入窗口内的聚合数据。 */
  const seedTraffic = async (siteId: string, requests: number, blocked: number): Promise<void> => {
    const bucket = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
    await ctx.db.query('INSERT INTO rollups_1m (site_id, bucket, requests, blocked) VALUES ($1, $2, $3, $4) ON CONFLICT (site_id, bucket) DO UPDATE SET requests = EXCLUDED.requests, blocked = EXCLUDED.blocked', [siteId, bucket, requests, blocked]);
  };

  const seedBlockedSources = async (siteId: string, sources: Array<[string, string | null, number]>): Promise<void> => {
    const ts = new Date(Date.now() - 30_000);
    for (const [ip, country, hits] of sources) {
      for (let i = 0; i < hits; i += 1) {
        await ctx.db.query("INSERT INTO events (site_id, ts, kind, mode, action, reasons, score, ip, country, bytes) VALUES ($1, $2, 'request', 'protect', 'block', ARRAY['R_RULE_MATCH'], 100, $3, $4, 0)", [siteId, ts, ip, country]);
      }
    }
  };

  const setAlertEmail = async (siteId: string, email: string | null): Promise<string | null> => {
    const res = await api(ctx, ctx.a, 'PATCH', `/api/v1/sites/${siteId}`, { alertEmail: email });
    assert.equal(res.statusCode, 200, res.body);
    return body<{ alertEmail: string | null }>(res).alertEmail;
  };

  it('告警邮箱的形状校验：乱填的地址被拒，空串等于关闭', async () => {
    const target = await createSite(ctx, ctx.a, { name: '邮箱校验站', slug: 'mail-check-site', hostnames: ['mailcheck.example.com'], initialMode: 'protect' });
    const bad = await api(ctx, ctx.a, 'PATCH', `/api/v1/sites/${target.site.id}`, { alertEmail: 'not-an-email' });
    assert.equal(bad.statusCode, 422, bad.body);
    assert.equal(await setAlertEmail(target.site.id, 'ok@example.com'), 'ok@example.com');
    assert.equal(await setAlertEmail(target.site.id, '  '), null, '只有空格等于清空');
    const read = body<{ alertEmail: string | null }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${target.site.id}`));
    assert.equal(read.alertEmail, null);
  });

  it('达到阈值发一封：站点名、窗口、请求数/拒绝数、来源 Top 3、控制台链接都在正文里', async () => {
    const target = await createSite(ctx, ctx.a, { name: '告警站', slug: 'alert-site', hostnames: ['alert.example.com'], initialMode: 'protect' });
    assert.equal(await setAlertEmail(target.site.id, 'ops@example.com'), 'ops@example.com', '告警邮箱存下来了，也回给了控制台');
    await seedTraffic(target.site.id, 200, 120);
    await seedBlockedSources(target.site.id, [
      ['198.51.100.201', 'CN', 3],
      ['198.51.100.202', 'US', 2],
      ['198.51.100.203', 'RU', 1],
      ['198.51.100.204', 'BR', 1],
    ]);
    const result = await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' });
    assert.ok(result.sent.includes(target.site.id), JSON.stringify(result));
    const mail = alertMail('ops@example.com');
    assert.ok(mail, '应该发到站点设置的邮箱');
    assert.match(mail!.subject, /告警站/);
    assert.match(mail!.text, /请求数：200/);
    assert.match(mail!.text, /拒绝数：120/);
    assert.match(mail!.text, /60\.0%/);
    assert.match(mail!.text, /198\.51\.100\.201（CN）：3 次/);
    assert.match(mail!.text, /198\.51\.100\.203（RU）：1 次/);
    assert.doesNotMatch(mail!.text, /198\.51\.100\.204/, '只列前三名');
    assert.ok(mail!.text.includes(`https://console.test/sites/${target.site.id}`), '带控制台链接');
  });

  it('冷却期内不再发：30 分钟内同一站点只发一封', async () => {
    const target = await createSite(ctx, ctx.a, { name: '冷却站', slug: 'cool-site', hostnames: ['cool.example.com'], initialMode: 'protect' });
    await setAlertEmail(target.site.id, 'cool@example.com');
    await seedTraffic(target.site.id, 200, 150);
    const first = await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' });
    assert.ok(first.sent.includes(target.site.id));
    const second = await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test', now: new Date(Date.now() + 60_000) });
    assert.ok(second.cooled.includes(target.site.id), JSON.stringify(second));
    assert.equal(mailCount('cool@example.com'), 1, '只发了一封');
  });

  it('不够阈值不发：拒绝数不到 100 或者比例不到一半都不发', async () => {
    const few = await createSite(ctx, ctx.a, { name: '少量站', slug: 'few-site', hostnames: ['few.example.com'], initialMode: 'protect' });
    await setAlertEmail(few.site.id, 'few@example.com');
    await seedTraffic(few.site.id, 500, 99);
    const result = await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' });
    assert.ok(!result.sent.includes(few.site.id));
    assert.equal(mailCount('few@example.com'), 0);

    const lowRatio = await createSite(ctx, ctx.a, { name: '低比例站', slug: 'ratio-site', hostnames: ['ratio.example.com'], initialMode: 'protect' });
    await setAlertEmail(lowRatio.site.id, 'ratio@example.com');
    await seedTraffic(lowRatio.site.id, 1000, 400);
    const second = await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' });
    assert.ok(!second.sent.includes(lowRatio.site.id));
    assert.equal(mailCount('ratio@example.com'), 0);
  });

  it('没配邮箱不发', async () => {
    const target = await createSite(ctx, ctx.a, { name: '没邮箱站', slug: 'no-mail-site', hostnames: ['nomail.example.com'], initialMode: 'protect' });
    await seedTraffic(target.site.id, 500, 400);
    const result = await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' });
    assert.ok(!result.sent.includes(target.site.id));
    assert.ok(!result.cooled.includes(target.site.id));
    // 把邮箱清空之后就再也不发。
    await setAlertEmail(target.site.id, 'temp@example.com');
    assert.ok((await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' })).sent.includes(target.site.id));
    assert.equal(await setAlertEmail(target.site.id, null), null);
    resetAttackAlertCooldown();
    assert.ok(!(await runAttackAlerts({ db: ctx.app.db, mailer: ctx.app.email, publicUrl: 'https://console.test' })).sent.includes(target.site.id), '清空之后不再发');
  });

  it('发信失败只记日志，不抛也不影响别的站点', async () => {
    const mailer = ctx.app.email;
    if (!(mailer instanceof MemoryMailer)) throw new Error('测试里应该是内存发信实现');
    const target = await createSite(ctx, ctx.a, { name: '失败站', slug: 'fail-site', hostnames: ['fail.example.com'], initialMode: 'protect' });
    await setAlertEmail(target.site.id, 'fail@example.com');
    await seedTraffic(target.site.id, 300, 200);
    mailer.failWith = new Error('邮件服务挂了');
    try {
      const result = await runAttackAlerts({ db: ctx.app.db, mailer, publicUrl: 'https://console.test' });
      assert.ok(result.failed.includes(target.site.id), JSON.stringify(result));
      assert.ok(!result.sent.includes(target.site.id));
    } finally {
      mailer.failWith = null;
    }
    assert.equal(mailCount('fail@example.com'), 0);
    // 失败不算进冷却：下一轮还能再试。
    const retry = await runAttackAlerts({ db: ctx.app.db, mailer, publicUrl: 'https://console.test' });
    assert.ok(retry.sent.includes(target.site.id), JSON.stringify(retry));
  });
});
