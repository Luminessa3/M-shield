import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { HTTPMethods, InjectOptions, LightMyRequestResponse } from 'fastify';
import type { AdminCreateUserDto, AdminCreateUserBody, AdminSettingsDto, AdminSiteDto, AdminSitePageDto, AdminStatsDto, AdminUserDto, AdminUserPageDto, CreateSiteResult, GatewayConfig, SiteverifyResult } from '@mshield/protocol';
import { runMigrations } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import { openDatabase, type Db } from '../src/db/db';
import {
  anon,
  api,
  auditRows,
  body,
  createSite,
  createTestContext,
  errorCode,
  ev,
  ingest,
  platformSettings,
  setPlatformSettings,
  startFakeOrigin,
  TEST_SITE_LIMIT,
  visitorHeaders,
  type FakeOrigin,
  type TestAccount,
  type TestContext,
} from './helpers';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const INVITE_CODE = /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/;
const ADMIN_ENDPOINTS: Array<[HTTPMethods, string, unknown]> = [
  ['GET', '/api/v1/admin/users', undefined],
  ['POST', '/api/v1/admin/users', { email: 'sneaky@example.com', password: 'sneaky-passphrase' }],
  ['PATCH', '/api/v1/admin/users/usr_x', { disabled: true }],
  ['POST', '/api/v1/admin/users/usr_x/reset-password', undefined],
  ['DELETE', '/api/v1/admin/users/usr_x', undefined],
  ['GET', '/api/v1/admin/sites', undefined],
  ['POST', '/api/v1/admin/sites/site_x/pause', { paused: true }],
  ['GET', '/api/v1/admin/stats', undefined],
  ['GET', '/api/v1/admin/settings', undefined],
  ['PUT', '/api/v1/admin/settings', { registrationOpen: true, inviteRequired: false, defaultSiteLimit: 99 }],
];

describe('系统管理', () => {
  let ctx: TestContext;
  let origin: FakeOrigin;
  /** B 的两个站点：一个开着防护（看取题和嵌入式防护盾），一个关着防护但配了源站（看整站代理和凭证校验）。 */
  let siteProtect: CreateSiteResult;
  let siteOff: CreateSiteResult;
  let seq = 0;

  const asAdmin = (method: HTTPMethods, url: string, payload?: unknown): Promise<LightMyRequestResponse> => api(ctx, ctx.a, method, url, payload);
  const asUser = (method: HTTPMethods, url: string, payload?: unknown): Promise<LightMyRequestResponse> => api(ctx, ctx.b, method, url, payload);
  const inject = (opts: InjectOptions): Promise<LightMyRequestResponse> => ctx.app.inject(opts) as unknown as Promise<LightMyRequestResponse>;
  const count = async (sql: string, params: unknown[] = []): Promise<number> => Number((await ctx.db.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);

  /** 用管理接口建一个用户并登录。不传 password 时服务端会生成临时密码，这里用它登录。 */
  async function madeByAdmin(extra: Partial<AdminCreateUserBody> = {}): Promise<{ dto: AdminCreateUserDto; account: TestAccount }> {
    seq += 1;
    const email = extra.email ?? `made-${seq}@example.com`;
    const res = await asAdmin('POST', '/api/v1/admin/users', { ...extra, email });
    assert.equal(res.statusCode, 201, res.body);
    const dto = body<AdminCreateUserDto>(res);
    const password = extra.password ?? dto.temporaryPassword;
    assert.ok(password, '要么传了密码，要么服务端生成了临时密码');
    return { dto, account: { email, password, userId: dto.user.id, accountId: '', cookie: await ctx.login(email, password) } };
  }

  before(async () => {
    origin = await startFakeOrigin(true);
    ctx = await createTestContext();
    siteProtect = await createSite(ctx, ctx.b, { name: '乙的防护站', slug: 'b-protect', hostnames: ['b-protect.example.com'], initialMode: 'protect' });
    siteOff = await createSite(ctx, ctx.b, { name: '乙的转发站', slug: 'b-off', hostnames: ['b-off.example.com'], origin: { url: origin.url }, initialMode: 'off' });
    origin.secret = siteOff.originSecret?.secret ?? '';
  });
  after(async () => {
    await ctx.close();
    await origin.close();
  });

  // ---------- 权限 ----------

  it('普通用户访问 /admin/* 一律 403；没登录 401', async () => {
    for (const [method, url, payload] of ADMIN_ENDPOINTS) {
      const forbidden = await asUser(method, url, payload);
      assert.equal(forbidden.statusCode, 403, `${method} ${url}：${forbidden.body}`);
      assert.equal(errorCode(forbidden), 'FORBIDDEN');
      assert.match(forbidden.json<{ error: { message: string } }>().error.message, /系统管理员/);
      const anonymous = await anon(ctx, method, url, payload);
      assert.equal(anonymous.statusCode, 401, `${method} ${url} 没登录`);
      assert.equal(errorCode(anonymous), 'UNAUTHORIZED');
    }
    // 上面那些请求一个都不该生效。
    assert.equal(await count('SELECT COUNT(*) AS n FROM users WHERE email = $1', ['sneaky@example.com']), 0);
    // 平台设置一点没变：初始是「开放注册 + 需要邀请码」，默认上限是夹具里调大的那个值。
    assert.deepEqual(await platformSettings(ctx), { registrationOpen: true, inviteRequired: true, inviteCode: (await platformSettings(ctx)).inviteCode, defaultSiteLimit: TEST_SITE_LIMIT });
  });

  it('普通用户看不到别人的用户信息，管理员看得到所有人', async () => {
    const list = body<AdminUserPageDto>(await asAdmin('GET', '/api/v1/admin/users?pageSize=100'));
    assert.ok(list.items.some((u) => u.id === ctx.a.userId));
    const b = list.items.find((u) => u.id === ctx.b.userId)!;
    assert.equal(b.email, 'b@example.com');
    assert.equal(b.systemRole, null);
    assert.equal(b.disabledAt, null);
    assert.equal(b.lastLoginAt !== null, true, 'B 在夹具里登录过');
    assert.match(b.createdAt, ISO);
    assert.equal(b.siteCount, 2);
    assert.equal(b.siteLimit, TEST_SITE_LIMIT, '没单独设过就是平台默认');
    const a = list.items.find((u) => u.id === ctx.a.userId)!;
    assert.equal(a.systemRole, 'admin');
  });

  // ---------- 用户 ----------

  it('用户列表：按邮箱模糊搜索、分页；不认识的参数 400', async () => {
    await madeByAdmin({ email: 'search.alpha@example.com' });
    await madeByAdmin({ email: 'search.beta@example.com' });
    const found = body<AdminUserPageDto>(await asAdmin('GET', '/api/v1/admin/users?query=SEARCH.alpha'));
    assert.equal(found.total, 1, '搜索不分大小写');
    assert.equal(found.items[0]!.email, 'search.alpha@example.com');
    assert.deepEqual([found.page, found.pageSize], [1, 20], '默认第 1 页、每页 20');

    const all = body<AdminUserPageDto>(await asAdmin('GET', '/api/v1/admin/users?pageSize=2&page=2'));
    assert.equal(all.pageSize, 2);
    assert.equal(all.page, 2);
    assert.equal(all.items.length, 2);
    assert.equal(all.total, await count('SELECT COUNT(*) AS n FROM users'));
    const first = body<AdminUserPageDto>(await asAdmin('GET', '/api/v1/admin/users?pageSize=2&page=1'));
    assert.equal(first.items.some((u) => all.items.some((x) => x.id === u.id)), false, '两页不重复');
    assert.equal(body<AdminUserPageDto>(await asAdmin('GET', '/api/v1/admin/users?query=%25_%5C')).total, 0, '通配符当普通字符');
    assert.equal((await asAdmin('GET', '/api/v1/admin/users?page=0')).statusCode, 400);
    assert.equal((await asAdmin('GET', '/api/v1/admin/users?pageSize=101')).statusCode, 400);
  });

  it('管理员建用户：不传密码就生成 12 位临时密码，只在响应里出现一次', async () => {
    const { dto, account } = await madeByAdmin();
    assert.equal(dto.user.email, account.email);
    assert.equal(dto.user.systemRole, null);
    assert.equal(dto.user.siteCount, 0);
    assert.equal(dto.user.disabledAt, null);
    assert.match(dto.temporaryPassword ?? '', /^[A-Za-z0-9]{12}$/, '12 位，不含 0/O、1/l/I 这些容易看错的字符');
    assert.equal(/[0O1lI]/.test(dto.temporaryPassword ?? 'x0'), false, '不含容易看错的字符');
    assert.ok(account.cookie.startsWith('mshield_sid='), '用临时密码能登录');
    assert.match(body<AdminUserPageDto>(await asAdmin('GET', `/api/v1/admin/users?query=${encodeURIComponent(account.email)}`)).items[0]!.lastLoginAt ?? '', ISO, '登录之后有了最近登录时间');
    // 之后任何接口都不再出现临时密码。
    const again = body<AdminUserDto>(await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, {}));
    assert.equal(JSON.stringify(again).includes(dto.temporaryPassword ?? '__none__'), false);
    const mine = (await auditRows(ctx, 'admin.user.create')).filter((r) => r.target === dto.user.id);
    assert.equal(mine.length, 1);
    assert.equal(JSON.stringify(mine[0]!.meta).includes(dto.temporaryPassword ?? '__none__'), false, '审计里不记密码');
    assert.equal((mine[0]!.meta as { temporaryPasswordGenerated: boolean }).temporaryPasswordGenerated, true, '只记下是系统生成的');
    // 两个用户的临时密码不一样。
    assert.notEqual((await madeByAdmin()).dto.temporaryPassword, dto.temporaryPassword);
  });

  it('管理员建用户：邮箱重复 409；可以指定密码（响应里没有临时密码）、管理员角色、站点上限', async () => {
    const dup = await asAdmin('POST', '/api/v1/admin/users', { email: 'B@Example.com', password: 'another-passphrase' });
    assert.equal(dup.statusCode, 409, dup.body);
    assert.equal(errorCode(dup), 'EMAIL_TAKEN');

    const res = await asAdmin('POST', '/api/v1/admin/users', { email: 'another-admin@example.com', password: 'chosen-passphrase', systemRole: 'admin', siteLimit: 3 });
    assert.equal(res.statusCode, 201, res.body);
    const dto = body<AdminCreateUserDto>(res);
    assert.equal(dto.temporaryPassword, undefined, '自己指定的密码不在响应里重复出现');
    assert.equal(dto.user.systemRole, 'admin');
    assert.equal(dto.user.siteLimit, 3);
    assert.equal((await ctx.login('another-admin@example.com', 'chosen-passphrase')).length > 0, true);
    // 新的管理员也能进管理后台。
    const promoted = body<AdminUserPageDto>(await api(ctx, { ...ctx.b, cookie: await ctx.login('another-admin@example.com', 'chosen-passphrase') }, 'GET', '/api/v1/admin/users?pageSize=1'));
    assert.equal(promoted.items.length, 1, '另一个系统管理员也能看用户列表');
    assert.equal(promoted.total >= 3, true);

    assert.equal((await asAdmin('POST', '/api/v1/admin/users', { email: 'not-an-email', password: 'x'.repeat(12) })).statusCode, 422, '邮箱明显不对');
    assert.equal((await asAdmin('POST', '/api/v1/admin/users', { email: 'short@example.com', password: 'short' })).statusCode, 400);
  });

  it('停用用户：已有会话立刻失效、登录 403 ACCOUNT_DISABLED；启用后恢复', async () => {
    const { dto, account } = await madeByAdmin();
    assert.equal((await api(ctx, account, 'GET', '/api/v1/auth/me')).statusCode, 200, '前提：登录着');

    const disabled = await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, { disabled: true });
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.match(body<AdminUserDto>(disabled).disabledAt ?? '', ISO);
    assert.equal((await api(ctx, account, 'GET', '/api/v1/auth/me')).statusCode, 401, '已有会话立刻失效');
    const login = await anon(ctx, 'POST', '/api/v1/auth/login', { email: account.email, password: account.password });
    assert.equal(login.statusCode, 403, login.body);
    assert.equal(errorCode(login), 'ACCOUNT_DISABLED');
    assert.equal(await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = $1', [dto.user.id]), 0, '会话被删掉，不只是标记');

    // 重复停用不改时间、不重复记审计。
    const again = body<AdminUserDto>(await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, { disabled: true }));
    assert.equal(again.disabledAt, body<AdminUserDto>(disabled).disabledAt);
    assert.equal((await auditRows(ctx, 'admin.user.disable')).filter((r) => r.target === dto.user.id).length, 1);

    const enabled = await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, { disabled: false });
    assert.equal(body<AdminUserDto>(enabled).disabledAt, null);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: account.email, password: account.password })).statusCode, 200);
  });

  it('设为管理员、取消管理员', async () => {
    const { dto } = await madeByAdmin();
    const promoted = await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, { systemRole: 'admin' });
    assert.equal(body<AdminUserDto>(promoted).systemRole, 'admin');
    const demoted = await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, { systemRole: null });
    assert.equal(body<AdminUserDto>(demoted).systemRole, null);
    for (const action of ['admin.user.set_admin', 'admin.user.unset_admin']) {
      const rows = (await auditRows(ctx, action)).filter((r) => r.target === dto.user.id);
      assert.equal(rows.length, 1, action);
      assert.equal(rows[0]!.user_id, ctx.a.userId, '记下是哪个管理员动的手');
    }
    assert.equal((await asAdmin('PATCH', `/api/v1/admin/users/${dto.user.id}`, { systemRole: 'boss' })).statusCode, 400);
  });

  it('管理员不能停用自己、不能取消自己的管理员权限、不能删除自己', async () => {
    const self = ctx.a.userId;
    for (const [url, payload] of [
      ['/api/v1/admin/users/' + self, { disabled: true }],
      ['/api/v1/admin/users/' + self, { systemRole: null }],
    ] as const) {
      const res = await asAdmin('PATCH', url, payload);
      assert.equal(res.statusCode, 403, `${JSON.stringify(payload)}：${res.body}`);
      assert.equal(errorCode(res), 'FORBIDDEN');
    }
    const del = await asAdmin('DELETE', `/api/v1/admin/users/${self}`);
    assert.equal(del.statusCode, 403, del.body);
    assert.equal(errorCode(del), 'FORBIDDEN');
    const me = body<{ user: { systemRole: string; disabledAt: string | null } }>(await api(ctx, ctx.a, 'GET', '/api/v1/auth/me'));
    assert.equal(me.user.systemRole, 'admin', '还是管理员');
    assert.equal(await count('SELECT COUNT(*) AS n FROM users WHERE id = $1 AND disabled_at IS NULL', [self]), 1, '没有被停用，也没有被删');
  });

  it('重置密码：给一个新的临时密码；旧密码、旧会话都失效', async () => {
    const { dto, account } = await madeByAdmin();
    const stale = await ctx.login(account.email, account.password);
    const res = await asAdmin('POST', `/api/v1/admin/users/${dto.user.id}/reset-password`);
    assert.equal(res.statusCode, 200, res.body);
    const out = body<{ temporaryPassword: string }>(res);
    assert.match(out.temporaryPassword, /^[A-Za-z0-9]{12}$/);
    assert.equal(Object.keys(out).join(','), 'temporaryPassword', '响应里只有临时密码，别的都不带');
    assert.equal((await api(ctx, account, 'GET', '/api/v1/auth/me')).statusCode, 401, '连他正开着的会话也作废');
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: stale } })).statusCode, 401);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: account.email, password: account.password })).statusCode, 401, '旧密码不能用了');
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: account.email, password: out.temporaryPassword })).statusCode, 200, '临时密码能登录');
    const audit = (await auditRows(ctx, 'admin.user.reset_password')).find((r) => r.target === dto.user.id);
    assert.ok(audit);
    assert.equal(JSON.stringify(audit.meta).includes(out.temporaryPassword), false, '审计里不记密码');
  });

  it('操作不存在的用户：404', async () => {
    for (const [method, url, payload] of [
      ['PATCH', '/api/v1/admin/users/usr_nope', { disabled: true }],
      ['POST', '/api/v1/admin/users/usr_nope/reset-password', undefined],
      ['DELETE', '/api/v1/admin/users/usr_nope', undefined],
    ] as const) {
      const res = await asAdmin(method, url, payload);
      assert.equal(res.statusCode, 404, `${method} ${url}`);
      assert.equal(errorCode(res), 'NOT_FOUND');
    }
  });

  it('删除用户：连同账号、站点和站点的数据一起删；本人不能再登录', async () => {
    const { dto, account } = await madeByAdmin();
    const accountId = (await ctx.db.query<{ account_id: string }>('SELECT account_id FROM users WHERE id = $1', [dto.user.id])).rows[0]!.account_id;
    const site = await createSite(ctx, account, { name: '要被删的站', hostnames: ['to-be-deleted.example.com'] });
    await ingest(ctx, site.site.id, [ev()]);

    const res = await asAdmin('DELETE', `/api/v1/admin/users/${dto.user.id}`);
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(await count('SELECT COUNT(*) AS n FROM users WHERE id = $1', [dto.user.id]), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM accounts WHERE id = $1', [accountId]), 0, '账号一起删');
    assert.equal(await count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = $1', [dto.user.id]), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM sites WHERE id = $1', [site.site.id]), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM events WHERE site_id = $1', [site.site.id]), 0);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: account.email, password: account.password })).statusCode, 401);
    const start = await inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: site.site.siteKey }, headers: visitorHeaders('203.0.113.20') });
    assert.equal(start.statusCode, 404, '站点标识不再对应任何站点');
    assert.equal((await asAdmin('DELETE', `/api/v1/admin/users/${dto.user.id}`)).statusCode, 404, '不能重复删除');
    const audit = (await auditRows(ctx, 'admin.user.delete')).find((r) => r.target === dto.user.id);
    assert.ok(audit, '记了审计');
  });

  // ---------- 站点 ----------

  it('站点上限：到了上限建站 403 SITE_LIMIT_REACHED，提示里写明上限；删站腾出名额；可以单独放宽', async () => {
    const { account } = await madeByAdmin();
    await setPlatformSettings(ctx, { defaultSiteLimit: 2 });
    try {
      const create = (name: string) => api(ctx, account, 'POST', '/api/v1/sites', { name, hostnames: [`${Math.random().toString(36).slice(2, 10)}.example.com`] });
      assert.equal((await create('名额一')).statusCode, 201);
      assert.equal((await create('名额二')).statusCode, 201);
      const third = await create('名额三');
      assert.equal(third.statusCode, 403, third.body);
      assert.equal(errorCode(third), 'SITE_LIMIT_REACHED');
      assert.match(third.json<{ error: { message: string } }>().error.message, /上限（2 个）/);

      // 管理员给这个用户单独放宽到 3。
      const raised = await asAdmin('PATCH', `/api/v1/admin/users/${account.userId}`, { siteLimit: 3 });
      assert.equal(body<AdminUserDto>(raised).siteLimit, 3);
      assert.equal((await create('名额三')).statusCode, 201);
      assert.equal(errorCode(await create('名额四')), 'SITE_LIMIT_REACHED');

      // 删掉一个就腾出一个名额。
      const list = body<Array<{ id: string; name: string }>>(await api(ctx, account, 'GET', '/api/v1/sites'));
      assert.equal((await api(ctx, account, 'DELETE', `/api/v1/sites/${list.find((s) => s.name === '名额一')!.id}`)).statusCode, 204);
      assert.equal((await create('名额四')).statusCode, 201);

      // 传 null：恢复用平台默认（2）。已有的站点不动，只是不能再建。
      const reset = await asAdmin('PATCH', `/api/v1/admin/users/${account.userId}`, { siteLimit: null });
      assert.equal(body<AdminUserDto>(reset).siteLimit, 2);
      const over = await create('名额五');
      assert.equal(errorCode(over), 'SITE_LIMIT_REACHED');
      assert.match(over.json<{ error: { message: string } }>().error.message, /上限（2 个）/);
      assert.equal(body<Array<{ id: string }>>(await api(ctx, account, 'GET', '/api/v1/sites')).length, 3, '已有的站点不受影响');
    } finally {
      await setPlatformSettings(ctx, { defaultSiteLimit: TEST_SITE_LIMIT });
    }
    // 默认上限恢复之后，新用户又能建站了（createSite 自己会断言 201）。
    const last = await madeByAdmin({ email: `limit-last-${seq}@example.com` });
    await createSite(ctx, last.account, { name: '恢复默认后又能建' });
  });

  it('站点列表：全部站点和主人邮箱；按站名、短名、主人邮箱搜索；分页；不含密钥', async () => {
    const byName = body<AdminSitePageDto>(await asAdmin('GET', '/api/v1/admin/sites?query=乙的防护站'));
    assert.equal(byName.total, 1);
    const item = byName.items[0]!;
    assert.equal(item.id, siteProtect.site.id);
    assert.equal(item.ownerEmail, 'b@example.com');
    assert.equal(item.accountId, ctx.b.accountId);
    assert.equal(item.slug, 'b-protect');
    assert.deepEqual(item.hostnames, ['b-protect.example.com']);
    assert.equal(item.mode, 'protect');
    assert.equal(item.paused, false);
    assert.match(item.createdAt, ISO);
    assert.equal(JSON.stringify(item).includes(siteProtect.secret?.secret ?? '__none__'), false, '不含任何密钥');
    assert.deepEqual(Object.keys(item).sort(), ['accountId', 'createdAt', 'hostnames', 'id', 'mode', 'name', 'ownerEmail', 'paused', 'slug'], '没有多余的字段');

    assert.equal(body<AdminSitePageDto>(await asAdmin('GET', '/api/v1/admin/sites?query=B-OFF')).items[0]!.id, siteOff.site.id, '按短名搜，不分大小写');
    const byOwner = body<AdminSitePageDto>(await asAdmin('GET', '/api/v1/admin/sites?query=b@example.com'));
    assert.equal(byOwner.total, 2, '按主人邮箱搜');
    const page = body<AdminSitePageDto>(await asAdmin('GET', '/api/v1/admin/sites?pageSize=1&page=2'));
    assert.deepEqual([page.page, page.pageSize, page.items.length], [2, 1, 1]);
    assert.equal(page.total, await count('SELECT COUNT(*) AS n FROM sites WHERE deleted_at IS NULL'));
    assert.equal((await asAdmin('GET', '/api/v1/admin/sites?pageSize=500')).statusCode, 400);
  });

  it('暂停站点：取题、交卷、嵌入式防护盾、凭证校验、整站代理、托管挑战页都按「没有开启防护」处理；恢复后一切照常', async () => {
    const protectKey = siteProtect.site.siteKey;
    const challenge = (ip: string): Promise<LightMyRequestResponse> => inject({ method: 'POST', url: '/shield/api/v1/captcha/challenge', payload: { sitekey: protectKey }, headers: visitorHeaders(ip) });
    const shieldStart = (ip: string): Promise<LightMyRequestResponse> => inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: protectKey }, headers: visitorHeaders(ip) });
    const siteverify = (secret: string, response: string): Promise<LightMyRequestResponse> => inject({ method: 'POST', url: '/shield/api/v1/captcha/siteverify', payload: { secret, response } });
    const proxy = (path: string, headers: Record<string, string>): Promise<LightMyRequestResponse> => inject({ method: 'GET', url: `/s/${siteOff.site.slug}${path}`, headers });
    const hosted = (ip: string): Promise<LightMyRequestResponse> => inject({ method: 'GET', url: `/shield/challenge?sitekey=${protectKey}`, headers: visitorHeaders(ip) });

    // ---- 暂停之前 ----
    assert.equal((await challenge('203.0.113.60')).statusCode, 200);
    assert.equal((await shieldStart('203.0.113.60')).statusCode, 200);
    assert.equal((await hosted('203.0.113.60')).statusCode, 200);
    const token = body<{ token: string }>(await inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: siteOff.site.siteKey }, headers: visitorHeaders('203.0.113.61') })).token;
    const secret = siteOff.secret?.secret ?? '';
    assert.ok(token && secret);
    assert.equal(body<SiteverifyResult>(await siteverify(secret, token)).success, true);
    const originSeen = origin.count;
    assert.equal((await proxy('/', visitorHeaders('203.0.113.62'))).statusCode, 200, '没暂停时正常转发');
    assert.equal(origin.count, originSeen + 1);

    // ---- 暂停 ----
    const pause = (site: CreateSiteResult, paused: boolean): Promise<LightMyRequestResponse> => asAdmin('POST', `/api/v1/admin/sites/${site.site.id}/pause`, { paused });
    for (const site of [siteProtect, siteOff]) {
      const res = await pause(site, true);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(body<AdminSiteDto>(res).paused, true);
    }

    const denied = await challenge('203.0.113.64');
    assert.equal(denied.statusCode, 429, denied.body);
    const deniedBody = body<{ error: { code: string; message: string } }>(denied);
    assert.equal(deniedBody.error.code, 'site-disabled');
    assert.match(deniedBody.error.message, /暂停/);

    const verify = await inject({ method: 'POST', url: '/shield/api/v1/captcha/verify', payload: { sitekey: protectKey, challengeId: 'x'.repeat(16), answer: 1 }, headers: visitorHeaders('203.0.113.64') });
    assert.equal(verify.statusCode, 429, verify.body);
    assert.deepEqual(body(verify), { success: false, error: 'site-disabled', attemptsLeft: 0 });

    const startDenied = await shieldStart('203.0.113.65');
    assert.equal(startDenied.statusCode, 403, startDenied.body);
    assert.equal(body<{ error: { code: string; message: string } }>(startDenied).error.code, 'site-disabled');
    assert.match(body<{ error: { message: string } }>(startDenied).error.message, /暂停/);

    const sv = await siteverify(secret, token);
    assert.equal(sv.statusCode, 200, sv.body);
    assert.deepEqual(body(sv), { success: false, error: 'site-disabled', error_codes: ['site-disabled'] });
    assert.deepEqual(body(await siteverify('wrong-secret', token)), { success: false, error: 'site-disabled', error_codes: ['site-disabled'] }, '密钥对不对都一样：暂停的站点什么都是 site-disabled');

    const page = await proxy('/some/page', visitorHeaders('203.0.113.66'));
    assert.equal(page.statusCode, 403, page.body);
    assert.match(page.body, /站点已被暂停，请联系管理员/);
    assert.equal(page.body.includes('shield-page.js'), false, '说明页不带脚本');
    assert.match(String(page.headers['cache-control'] ?? ''), /no-store/);
    const apiRequest = await proxy('/api/items', visitorHeaders('203.0.113.66', { accept: 'application/json' }));
    assert.equal(apiRequest.statusCode, 403, apiRequest.body);
    assert.deepEqual(body(apiRequest), { error: { code: 'site-paused', message: '站点已被暂停，请联系管理员。' } });

    const hostedDenied = await hosted('203.0.113.67');
    assert.equal(hostedDenied.statusCode, 403, hostedDenied.body);
    assert.match(hostedDenied.body, /站点已被暂停/);

    assert.equal(origin.count, originSeen + 1, '暂停期间一个请求都不回源');

    const gateway = body<GatewayConfig>(await inject({ method: 'GET', url: '/internal/v1/gateway/config', headers: ctx.internalHeaders() }));
    assert.equal(gateway.sites.some((s) => s.siteId === siteOff.site.id || s.siteId === siteProtect.site.id), false, '暂停的站点不在网关配置里');
    const listed = body<AdminSitePageDto>(await asAdmin('GET', `/api/v1/admin/sites?query=${siteOff.site.slug}`));
    assert.equal(listed.items[0]!.paused, true);

    // ---- 恢复 ----
    for (const site of [siteProtect, siteOff]) {
      const res = await pause(site, false);
      assert.equal(body<AdminSiteDto>(res).paused, false);
    }
    assert.equal((await challenge('203.0.113.68')).statusCode, 200, '恢复后又能取题');
    assert.equal((await hosted('203.0.113.68')).statusCode, 200);
    assert.equal((await proxy('/', visitorHeaders('203.0.113.69'))).statusCode, 200, '恢复后正常转发');
    assert.equal(body<SiteverifyResult>(await siteverify(secret, token)).success, true, '恢复后凭证又能校验通过');

    const actions = (await auditRows(ctx, 'admin.site.')).filter((r) => r.site_id === siteProtect.site.id).map((r) => r.action);
    assert.deepEqual(actions, ['admin.site.pause', 'admin.site.resume']);
    // 状态没变时不重复记。
    await pause(siteProtect, false);
    assert.equal((await auditRows(ctx, 'admin.site.resume')).filter((r) => r.site_id === siteProtect.site.id).length, 1);
  });

  it('暂停接口：站点不存在 404；paused 必填', async () => {
    assert.equal((await asAdmin('POST', '/api/v1/admin/sites/site_nope/pause', { paused: true })).statusCode, 404);
    assert.equal((await asAdmin('POST', `/api/v1/admin/sites/${siteProtect.site.id}/pause`, {})).statusCode, 400);
  });

  // ---------- 概况与设置 ----------

  it('概况统计：用户、站点、暂停的站点和库里的对得上；24 小时的数字来自分钟聚合', async () => {
    const before = body<AdminStatsDto>(await asAdmin('GET', '/api/v1/admin/stats'));
    assert.equal(before.users, await count('SELECT COUNT(*) AS n FROM users'));
    assert.equal(before.disabledUsers, await count('SELECT COUNT(*) AS n FROM users WHERE disabled_at IS NOT NULL'));
    assert.equal(before.adminUsers, await count("SELECT COUNT(*) AS n FROM users WHERE system_role = 'admin'"), '启动账号 + 上面提升过的一个');
    assert.equal(before.sites, await count('SELECT COUNT(*) AS n FROM sites WHERE deleted_at IS NULL'));
    assert.equal(before.pausedSites, await count('SELECT COUNT(*) AS n FROM sites WHERE deleted_at IS NULL AND paused_at IS NOT NULL'));

    await ingest(ctx, siteProtect.site.id, [ev(), ev({ action: 'block' }), ev({ action: 'light' })]);
    await asAdmin('POST', `/api/v1/admin/sites/${siteOff.site.id}/pause`, { paused: true });
    const after = body<AdminStatsDto>(await asAdmin('GET', '/api/v1/admin/stats'));
    assert.equal(after.events24h - before.events24h, 3);
    assert.equal(after.blocked24h - before.blocked24h, 1);
    assert.equal(after.challenged24h - before.challenged24h, 1);
    assert.equal(after.pausedSites, before.pausedSites + 1);
    await asAdmin('POST', `/api/v1/admin/sites/${siteOff.site.id}/pause`, { paused: false });
  });

  it('平台设置：读出默认值；修改后立刻生效；换邀请码后旧的作废', async () => {
    const got = body<AdminSettingsDto>(await asAdmin('GET', '/api/v1/admin/settings'));
    assert.equal(got.registrationOpen, true, '初始开放注册（凭邀请码）');
    assert.equal(got.inviteRequired, true);
    assert.equal(got.defaultSiteLimit, TEST_SITE_LIMIT, '夹具里把默认上限调大了');
    assert.match(got.inviteCode ?? '', INVITE_CODE);

    const put = await asAdmin('PUT', '/api/v1/admin/settings', { registrationOpen: true, inviteRequired: false, defaultSiteLimit: 12 });
    assert.equal(put.statusCode, 200, put.body);
    assert.deepEqual(body(put), { registrationOpen: true, inviteRequired: false, inviteCode: got.inviteCode, defaultSiteLimit: 12 }, '不要求换码时邀请码不变');
    assert.deepEqual(body(await asAdmin('GET', '/api/v1/admin/settings')), body(put));
    // 登录页看到的设置跟着变。
    assert.deepEqual(body(await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/settings' })), { registrationOpen: true, inviteRequired: false, emailConfigured: false });
    // 默认上限对没单独设置的用户立刻生效。
    assert.equal(body<AdminUserPageDto>(await asAdmin('GET', `/api/v1/admin/users?query=${encodeURIComponent('b@example.com')}`)).items[0]!.siteLimit, 12);

    // 旧邀请码作废、新邀请码可用。注册是开放的且需要邀请码，这样两种结果才分得出来。
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: true });
    const oldCode = (await platformSettings(ctx)).inviteCode!;
    const rotated = await asAdmin('PUT', '/api/v1/admin/settings', { registrationOpen: true, inviteRequired: true, defaultSiteLimit: 12, rotateInviteCode: true });
    assert.equal(rotated.statusCode, 200, rotated.body);
    const newCode = body<AdminSettingsDto>(rotated).inviteCode!;
    assert.match(newCode, INVITE_CODE);
    assert.notEqual(newCode, oldCode, '换了一个新的邀请码');
    const email = `invite-${Date.now()}@example.com`;
    const stale = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register', inviteCode: oldCode });
    assert.equal(stale.statusCode, 403, stale.body);
    assert.equal(errorCode(stale), 'INVITE_CODE_INVALID', '旧邀请码作废');
    const fresh = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register', inviteCode: newCode });
    assert.equal(fresh.statusCode, 200, `新邀请码可用（邮件没配置，所以不需要验证码）：${fresh.body}`);

    assert.equal((await asAdmin('PUT', '/api/v1/admin/settings', { registrationOpen: true, inviteRequired: false, defaultSiteLimit: 0 })).statusCode, 400);
    assert.equal((await asAdmin('PUT', '/api/v1/admin/settings', { registrationOpen: true, inviteRequired: false, defaultSiteLimit: 1001 })).statusCode, 400);
    assert.equal((await asAdmin('PUT', '/api/v1/admin/settings', { registrationOpen: 'yes', inviteRequired: false, defaultSiteLimit: 5 })).statusCode, 400);

    await setPlatformSettings(ctx, { registrationOpen: false, inviteRequired: true, defaultSiteLimit: TEST_SITE_LIMIT });
  });

  it('每个管理操作都记了审计：记的是哪个管理员、对谁、做了什么；不含密码和邀请码', async () => {
    const rows = await auditRows(ctx, 'admin.');
    const actions = new Set(rows.map((r) => r.action));
    for (const action of [
      'admin.user.create',
      'admin.user.disable',
      'admin.user.enable',
      'admin.user.set_admin',
      'admin.user.unset_admin',
      'admin.user.update',
      'admin.user.reset_password',
      'admin.user.delete',
      'admin.site.pause',
      'admin.site.resume',
      'admin.settings.update',
    ]) {
      assert.ok(actions.has(action), `缺 ${action}`);
    }
    assert.ok(rows.every((r) => r.user_id === ctx.a.userId), '都是管理员 A 动的手');
    assert.ok(rows.filter((r) => r.action.startsWith('admin.user.')).every((r) => typeof r.target === 'string' && r.target.startsWith('usr_')), '对用户做的事都记下对象的 id');
    assert.ok(rows.filter((r) => r.action.startsWith('admin.site.')).every((r) => typeof r.site_id === 'string' && r.site_id.startsWith('site_')), '对站点做的事都记下站点的 id');
    const dump = JSON.stringify(rows.map((r) => r.meta));
    assert.equal(dump.includes('chosen-passphrase'), false, '不记管理员填的密码');
    assert.ok(rows.filter((r) => r.action === 'admin.user.create').every((r) => !Object.keys((r.meta as Record<string, unknown>) ?? {}).some((k) => /password/i.test(k) && k !== 'temporaryPasswordGenerated')), '建用户的审计里只有「是不是临时密码」这一个和密码有关的字段');
    const { inviteCode } = await platformSettings(ctx);
    const codeDump = JSON.stringify((await auditRows(ctx, 'admin.settings.update')).map((r) => r.meta));
    assert.equal(codeDump.includes(inviteCode ?? '__none__'), false, '不记邀请码本身');
    assert.equal((await auditRows(ctx, 'admin.settings.update')).some((r) => (r.meta as { inviteCodeRotated?: boolean }).inviteCodeRotated === true), true, '记下有没有换过码');
  });
});

// ---------- 迁移 ----------

describe('迁移：0003-accounts', () => {
  /** 把 0003 之前的迁移原样执行一遍，得到一个「升级前」的库。 */
  async function legacyDb(): Promise<Db> {
    const db = await openDatabase({ pgliteDir: ':memory:' });
    await db.query(`CREATE TABLE schema_migrations (id text PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL)`);
    for (const m of MIGRATIONS) {
      if (m.id >= '0003-accounts') break;
      await db.transaction(async (tx) => {
        for (const sql of m.statements) await tx.query(sql);
        await tx.query('INSERT INTO schema_migrations (id, name, applied_at) VALUES ($1, $2, now())', [m.id, m.name]);
      });
    }
    return db;
  }

  async function legacyUser(db: Db, email: string, minutesAgo: number): Promise<void> {
    const suffix = email.toLowerCase().replace(/[^a-z0-9]/g, '');
    await db.query("INSERT INTO accounts (id, name, created_at) VALUES ($1, $2, now() - make_interval(mins => $3))", [`acct_${suffix}`, email, minutesAgo]);
    await db.query(
      "INSERT INTO users (id, account_id, email, password_hash, role, created_at) VALUES ($1, $2, $3, 'scrypt$1$1$1$AA==$AA==', 'owner', now() - make_interval(mins => $4))",
      [`usr_${suffix}`, `acct_${suffix}`, email, minutesAgo],
    );
  }

  it('迁移只是追加：旧的迁移原样还在、顺序不变，新的接在后面', () => {
    const ids = MIGRATIONS.map((m) => m.id);
    assert.deepEqual(ids.slice(0, 3), ['0001-init', '0002-shield', '0003-accounts'], '旧的迁移原样还在、顺序不变');
    for (const id of ids.slice(3)) assert.match(id, /^\d{4}-[a-z][a-z-]*$/, `新的迁移编号要接在后面：${id}`);
  });

  it('已经在用的库：admin@sam03.org 成为系统管理员（库里存的大小写不同也认）', async () => {
    const db = await legacyDb();
    try {
      await legacyUser(db, 'Admin@Sam03.org', 300);
      const { applied } = await runMigrations(db);
      assert.equal(applied[0], '0003-accounts');
      const { rows } = await db.query<{ email: string; system_role: string | null }>('SELECT email, system_role FROM users');
      assert.deepEqual(rows, [{ email: 'Admin@Sam03.org', system_role: 'admin' }]);
      const { applied: again } = await runMigrations(db);
      assert.deepEqual(again, [], '再跑一遍不会重复执行');
    } finally {
      await db.close();
    }
  });

  it('它不是最早注册的也优先；库里没有它时取最早注册的那个', async () => {
    const first = await legacyDb();
    try {
      await legacyUser(first, 'early@example.com', 600);
      await legacyUser(first, 'admin@sam03.org', 300);
      await legacyUser(first, 'late@example.com', 100);
      await runMigrations(first);
      assert.deepEqual((await first.query('SELECT email, system_role FROM users ORDER BY created_at')).rows, [
        { email: 'early@example.com', system_role: null },
        { email: 'admin@sam03.org', system_role: 'admin' },
        { email: 'late@example.com', system_role: null },
      ]);
    } finally {
      await first.close();
    }
    const fallback = await legacyDb();
    try {
      await legacyUser(fallback, 'second@example.com', 200);
      await legacyUser(fallback, 'first@example.com', 500);
      await runMigrations(fallback);
      assert.deepEqual((await fallback.query('SELECT email, system_role FROM users ORDER BY created_at')).rows, [
        { email: 'first@example.com', system_role: 'admin' },
        { email: 'second@example.com', system_role: null },
      ]);
    } finally {
      await fallback.close();
    }
  });

  it('初始化的平台设置：开放注册、需要邀请码、随机的邀请码、默认上限 10', async () => {
    const codes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const db = await legacyDb();
      try {
        await runMigrations(db);
        const { rows } = await db.query<{ key: string; value: unknown }>('SELECT key, value FROM platform_settings ORDER BY key');
        assert.deepEqual(rows, [
          { key: 'default_site_limit', value: 10 },
          { key: 'invite_code', value: rows.find((r) => r.key === 'invite_code')!.value },
          { key: 'invite_required', value: true },
          { key: 'registration_open', value: true },
        ]);
        const code = rows.find((r) => r.key === 'invite_code')!.value;
        assert.match(String(code), INVITE_CODE);
        codes.push(String(code));
        const cols = await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'email_codes' ORDER BY ordinal_position");
        assert.deepEqual(
          cols.rows.map((c) => c.column_name),
          ['email', 'purpose', 'code_hash', 'expires_at', 'created_at', 'attempts'],
        );
      } finally {
        await db.close();
      }
    }
    assert.notEqual(codes[0], codes[1], '每个库的邀请码都不一样');
  });

  it('全新的库：启动时建的第一个账号就是系统管理员', async () => {
    const fresh = await createTestContext();
    try {
      const me = body<{ user: { systemRole: string | null; email: string } }>(await api(fresh, fresh.a, 'GET', '/api/v1/auth/me'));
      assert.equal(me.user.systemRole, 'admin');
      assert.equal(me.user.email, 'a@example.com');
      // 普通用户看不到管理接口。
      assert.equal((await api(fresh, fresh.b, 'GET', '/api/v1/admin/stats')).statusCode, 403);
    } finally {
      await fresh.close();
    }
  });
});
