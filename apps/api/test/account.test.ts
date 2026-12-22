import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { HTTPMethods } from 'fastify';
import type { AccountDto, SessionDto, SessionItemDto } from '@mshield/protocol';
import { createUserWithAccount } from '../src/modules/auth';
import { anon, api, auditRows, body, createSite, createTestContext, errorCode, ingest, ev, ipHeaders, visitorHeaders, type TestAccount, type TestContext } from './helpers';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** 建一个专门的账号并登录，免得把夹具里的 A、B 弄乱。 */
async function newUser(ctx: TestContext, email: string, password: string): Promise<TestAccount> {
  const created = await createUserWithAccount(ctx.db, { email, password });
  return { email, password, userId: created.user.id, accountId: created.account.id, cookie: await ctx.login(email, password) };
}

describe('账号设置', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  it('没登录：账号接口一律 401', async () => {
    const calls: Array<[HTTPMethods, string, unknown]> = [
      ['PUT', '/api/v1/account', { name: '改名' }],
      ['PUT', '/api/v1/account/password', { currentPassword: 'old-passphrase', newPassword: 'new-passphrase' }],
      ['GET', '/api/v1/account/sessions', undefined],
      ['DELETE', '/api/v1/account/sessions/sess_does-not-exist', undefined],
      ['POST', '/api/v1/account/logout-others', undefined],
      ['DELETE', '/api/v1/account', { confirmEmail: 'a@example.com' }],
    ];
    for (const [method, url, payload] of calls) {
      const res = await anon(ctx, method, url, payload);
      assert.equal(res.statusCode, 401, `${method} ${url}：${res.body}`);
      assert.equal(errorCode(res), 'UNAUTHORIZED');
    }
  });

  it('头像：预设 emoji、上传的小图片都行；太大或格式不对拒绝；清除后恢复默认；/auth/me 跟着变', async () => {
    // 预设头像。
    const preset = await api(ctx, ctx.a, 'PUT', '/api/v1/account/avatar', { avatar: 'preset:🐱' });
    assert.equal(preset.statusCode, 200, preset.body);
    assert.equal(body<SessionDto>(preset).user.avatar, 'preset:🐱');
    assert.equal(body<SessionDto>(await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).user.avatar, 'preset:🐱');
    // 一张 1×1 的 PNG（真实的 data URL），够小。
    const tiny = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    assert.equal((await api(ctx, ctx.a, 'PUT', '/api/v1/account/avatar', { avatar: tiny })).statusCode, 200);
    assert.equal(body<SessionDto>(await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).user.avatar, tiny);
    // 格式不对、太大：422（和其它参数校验一致），头像不变。
    assert.equal((await api(ctx, ctx.a, 'PUT', '/api/v1/account/avatar', { avatar: 'https://example.com/a.png' })).statusCode, 422);
    const huge = `data:image/png;base64,${'A'.repeat(220 * 1024)}`;
    const tooBig = await api(ctx, ctx.a, 'PUT', '/api/v1/account/avatar', { avatar: huge });
    assert.equal(tooBig.statusCode, 422);
    assert.match(body<{ error: { message: string } }>(tooBig).error.message, /太大/);
    assert.equal(body<SessionDto>(await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).user.avatar, tiny, '失败时头像没被改掉');
    // 清除。
    assert.equal(body<SessionDto>(await api(ctx, ctx.a, 'PUT', '/api/v1/account/avatar', { avatar: null })).user.avatar, null);
    assert.equal(body<SessionDto>(await api(ctx, ctx.b, 'GET', '/api/v1/auth/me')).user.avatar, null, '别的账号不受影响');
    // 审计里只记类型，不记内容。
    const rows = await auditRows(ctx, 'account.avatar');
    assert.ok(rows.length >= 3);
    for (const row of rows) assert.equal(JSON.stringify(row.meta).includes('data:image'), false);
  });

  it('改账号名：返回新的账号信息，/auth/me 跟着变，别的账号不受影响', async () => {    const res = await api(ctx, ctx.a, 'PUT', '/api/v1/account', { name: '  甲的工作区  ' });
    assert.equal(res.statusCode, 200, res.body);
    const account = body<AccountDto>(res);
    assert.deepEqual(account, { id: ctx.a.accountId, name: '甲的工作区', createdAt: account.createdAt });
    assert.match(account.createdAt, ISO);
    assert.equal(body<SessionDto>(await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).account.name, '甲的工作区');
    assert.equal(body<SessionDto>(await api(ctx, ctx.b, 'GET', '/api/v1/auth/me')).account.name, 'b');
    // 改回原来的名字，免得影响后面按名字判断的用例。
    assert.equal((await api(ctx, ctx.a, 'PUT', '/api/v1/account', { name: 'a' })).statusCode, 200);
  });

  it('账号名只有空格：422；不传名字：400', async () => {
    const blank = await api(ctx, ctx.a, 'PUT', '/api/v1/account', { name: '   ' });
    assert.equal(blank.statusCode, 422, blank.body);
    assert.equal(errorCode(blank), 'VALIDATION_FAILED');
    assert.equal(body<SessionDto>(await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).account.name, 'a', '名字没被改掉');
    assert.equal((await api(ctx, ctx.a, 'PUT', '/api/v1/account', {})).statusCode, 400);
  });

  it('登录设备：记下每次登录的 IP 和浏览器，新的在前，当前会话只有一个', async () => {
    const ip = '203.0.113.77';
    const ua = 'Mozilla/5.0 (TestSession) Chrome/131';
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: ctx.a.password }, headers: { ...ipHeaders(ip), 'user-agent': ua } });
    assert.equal(res.statusCode, 200, res.body);
    const secondIp = '203.0.113.78';
    const second = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: ctx.a.password }, headers: { ...ipHeaders(secondIp), 'user-agent': ua } });
    assert.equal(second.statusCode, 200, second.body);

    const cookie = `mshield_sid=${res.cookies[0]!.value}`;
    const list = body<SessionItemDto[]>(await api(ctx, { ...ctx.a, cookie }, 'GET', '/api/v1/account/sessions'));
    assert.ok(list.length >= 3, `至少有夹具登录的一次和这里两次：${list.length}`);
    assert.equal(list.filter((s) => s.current).length, 1, '当前会话只有一个');
    const current = list.find((s) => s.current)!;
    assert.equal(current.ip, ip, '记下登录时的访客 IP');
    assert.equal(current.userAgent, ua, '记下登录时的浏览器');
    assert.ok(current.lastSeenAt, '刚用过，有最近活动时间');
    assert.match(current.createdAt, ISO);
    assert.ok(list.findIndex((s) => s.ip === secondIp) < list.findIndex((s) => s.current), '新的在前');
  });

  it('认不出访客 IP 的登录：会话里 IP 空着', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: ctx.a.password } });
    assert.equal(res.statusCode, 200, res.body);
    const sessions = body<SessionItemDto[]>(await ctx.app.inject({ method: 'GET', url: '/api/v1/account/sessions', headers: { cookie: `mshield_sid=${res.cookies[0]!.value}` } }));
    assert.equal(sessions.find((s) => s.current)!.ip, null);
  });

  it('下线一个设备：那个会话失效，其它的还在；再下线一次 404；下线不了别人的会话', async () => {
    const target = await newUser(ctx, 'kick-target@example.com', 'kick-target-pass');
    const other = await newUser(ctx, 'kick-other@example.com', 'kick-other-pass');

    const sessions = body<SessionItemDto[]>(await api(ctx, target, 'GET', '/api/v1/account/sessions'));
    const id = sessions.find((s) => s.current)!.id;

    assert.equal((await api(ctx, other, 'DELETE', `/api/v1/account/sessions/${id}`)).statusCode, 404, '别人下线不了这个会话');
    const removed = await api(ctx, target, 'DELETE', `/api/v1/account/sessions/${id}`);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.deepEqual(body(removed), { ok: true });
    assert.equal((await api(ctx, target, 'GET', '/api/v1/auth/me')).statusCode, 401, '被下线的会话失效');
    assert.equal((await api(ctx, other, 'GET', '/api/v1/auth/me')).statusCode, 200, '别的会话不受影响');
    assert.equal((await api(ctx, target, 'DELETE', `/api/v1/account/sessions/${id}`)).statusCode, 401, '会话已经没了，请求本身就变成未登录');
    assert.equal((await api(ctx, other, 'DELETE', `/api/v1/account/sessions/${id}`)).statusCode, 404, '重复下线 404');
  });

  it('下线其它所有设备：只剩当前这个', async () => {
    const user = await newUser(ctx, 'logout-others@example.com', 'logout-others-pass');
    const older = await ctx.login(user.email, user.password);
    const current = { ...user, cookie: await ctx.login(user.email, user.password) };

    const res = await api(ctx, current, 'POST', '/api/v1/account/logout-others');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { revoked: 2 }, '夹具里登录的那次和 older 都被下线');
    assert.equal((await api(ctx, { ...current, cookie: older }, 'GET', '/api/v1/auth/me')).statusCode, 401);
    assert.equal((await api(ctx, { ...current, cookie: user.cookie }, 'GET', '/api/v1/auth/me')).statusCode, 401);
    assert.equal((await api(ctx, current, 'GET', '/api/v1/auth/me')).statusCode, 200, '当前会话还在');
    assert.deepEqual(body(await api(ctx, current, 'POST', '/api/v1/account/logout-others')), { revoked: 0 });
  });

  it('改密码：当前密码不对 401 WRONG_PASSWORD，密码不变', async () => {
    const user = await newUser(ctx, 'pw-user@example.com', 'pw-old-passphrase');
    const res = await api(ctx, user, 'PUT', '/api/v1/account/password', { currentPassword: 'not-the-password', newPassword: 'pw-new-passphrase' });
    assert.equal(res.statusCode, 401, res.body);
    assert.equal(errorCode(res), 'WRONG_PASSWORD');
    assert.equal((await api(ctx, user, 'GET', '/api/v1/auth/me')).statusCode, 200, '密码错了不影响当前登录');
    assert.equal((await ctx.login('pw-user@example.com', 'pw-old-passphrase')).length > 0, true, '还是旧密码');
  });

  it('改密码：别的会话失效、当前的还在；旧密码不能登录、新密码可以；写了审计', async () => {
    const user = await newUser(ctx, 'pw-user-2@example.com', 'pw-old-passphrase');
    const otherDevice = await ctx.login('pw-user-2@example.com', 'pw-old-passphrase');
    assert.notEqual(user.cookie, otherDevice);

    const res = await api(ctx, user, 'PUT', '/api/v1/account/password', { currentPassword: 'pw-old-passphrase', newPassword: 'pw-new-passphrase' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { ok: true });
    assert.equal((await api(ctx, { ...user, cookie: otherDevice }, 'GET', '/api/v1/auth/me')).statusCode, 401, '别的设备被踢下线');
    assert.equal((await api(ctx, user, 'GET', '/api/v1/auth/me')).statusCode, 200, '当前设备还在');
    assert.equal(body<SessionItemDto[]>(await api(ctx, user, 'GET', '/api/v1/account/sessions')).length, 1);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'pw-user-2@example.com', password: 'pw-old-passphrase' })).statusCode, 401);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'pw-user-2@example.com', password: 'pw-new-passphrase' })).statusCode, 200);

    const rows = await auditRows(ctx, 'account.change_password');
    const mine = rows.filter((r) => r.account_id === user.accountId);
    assert.equal(mine.length, 1, '改密码记一次审计');
    assert.equal(mine[0]!.user_id, user.userId);
    assert.equal(mine[0]!.target, user.userId);
    assert.equal(JSON.stringify(mine[0]!.meta ?? null).includes('pw-new-passphrase'), false, '审计里不出现密码');
  });

  it('改密码的请求体不合法：400', async () => {
    assert.equal((await api(ctx, ctx.a, 'PUT', '/api/v1/account/password', { currentPassword: 'x', newPassword: 'short' })).statusCode, 400);
  });

  it('注销：确认邮箱不一致 400 CONFIRM_MISMATCH，账号还在', async () => {
    const user = await newUser(ctx, 'delete-me@example.com', 'delete-me-pass');
    const res = await api(ctx, user, 'DELETE', '/api/v1/account', { confirmEmail: 'someone-else@example.com' });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(errorCode(res), 'CONFIRM_MISMATCH');
    assert.equal((await api(ctx, user, 'GET', '/api/v1/auth/me')).statusCode, 200, '没注销成，登录还在');
    assert.equal((await ctx.db.query('SELECT id FROM users WHERE id = $1', [user.userId])).rows.length, 1, '账号还在');
  });

  it('系统管理员不能注销自己：403', async () => {
    const res = await api(ctx, ctx.a, 'DELETE', '/api/v1/account', { confirmEmail: 'a@example.com' });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(errorCode(res), 'FORBIDDEN');
    assert.equal((await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).statusCode, 200);
    assert.equal((await auditRows(ctx, 'account.delete')).length, 0, '没删成，不记审计');
  });

  it('注销：账号、站点和站点的数据全部删除，会话失效，站点标识不再可用，留下一条审计', async () => {
    const user = await newUser(ctx, 'gone@example.com', 'gone-pass');
    const first = await createSite(ctx, user, { name: '要没了的站', hostnames: ['gone.example.com'] });
    const second = await createSite(ctx, user, { name: '要没了的站二', hostnames: ['gone2.example.com'] });
    await ingest(ctx, first.site.id, [ev(), ev()]);
    await api(ctx, user, 'DELETE', `/api/v1/sites/${second.site.id}`); // 已经软删的站点也要一起清掉
    const count = async (sql: string, params: unknown[] = []): Promise<number> => Number((await ctx.db.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM events WHERE site_id = $1', [first.site.id]), 2, '前提：站点下有事件');

    const res = await api(ctx, user, 'DELETE', '/api/v1/account', { confirmEmail: ' GONE@example.com ' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { ok: true });
    assert.equal(res.cookies[0]?.name, 'mshield_sid', '顺手清掉 Cookie');

    assert.equal((await api(ctx, user, 'GET', '/api/v1/auth/me')).statusCode, 401);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'gone@example.com', password: 'gone-pass' })).statusCode, 401);
    assert.equal(await count('SELECT COUNT(*) AS n FROM users WHERE account_id = $1', [user.accountId]), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM accounts WHERE id = $1', [user.accountId]), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM sites WHERE account_id = $1', [user.accountId]), 0, '包括已经软删的站点');
    assert.equal(await count('SELECT COUNT(*) AS n FROM events WHERE site_id = $1', [first.site.id]), 0);
    assert.equal(await count('SELECT COUNT(*) AS n FROM site_hostnames WHERE hostname = $1', ['gone.example.com']), 0);

    const sitekey = first.site.siteKey;
    const start = await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey }, headers: visitorHeaders('203.0.113.9') });
    assert.equal(start.statusCode, 404, '站点标识不再对应任何站点');
    const hostname = await createSite(ctx, ctx.b, { name: '别人 reuse', hostnames: ['gone.example.com'] });
    assert.equal(hostname.site.hostnames[0], 'gone.example.com', '主机名随即可以给别人用');

    const rows = (await auditRows(ctx, 'account.delete')).filter((r) => r.account_id === user.accountId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.user_id, user.userId);
    assert.equal(rows[0]!.target, user.accountId);
    assert.deepEqual((rows[0]!.meta as { siteCount?: number }).siteCount, 1, '审计里记下注销时有几个站点（不含已删除的）');
  });

  it('夹具里的两个账号都还能用（上面的用例没有误伤）', async () => {
    assert.equal((await api(ctx, ctx.a, 'GET', '/api/v1/auth/me')).statusCode, 200);
    assert.equal((await api(ctx, ctx.b, 'GET', '/api/v1/auth/me')).statusCode, 200);
  });
});
