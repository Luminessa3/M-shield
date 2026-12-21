import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { api, body, createTestContext, type TestContext } from './helpers';

describe('登录与会话', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  it('健康检查不需要登录', async () => {
    const alive = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(alive.statusCode, 200);
    assert.deepEqual(body(alive), { ok: true });
    const ready = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(ready.statusCode, 200);
    // 按实际配置的库来判断（平时是进程内的 PGlite；用 scripts/test-on-postgres.mjs 跑时是外部 Postgres）。
    assert.equal(body<{ ok: boolean; database: string }>(ready).database, ctx.config.database.mode, '就绪检查要真的查一次数据库');
    assert.equal(body<{ ok: boolean }>(ready).ok, true);
  });

  it('密码正确时登录成功，Cookie 带 HttpOnly', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: ctx.a.password } });
    assert.equal(res.statusCode, 200, res.body);
    const me = body<{ user: { email: string; role: string }; account: { id: string } }>(res);
    assert.equal(me.user.email, 'a@example.com');
    assert.equal(me.user.role, 'owner');
    assert.equal(me.account.id, ctx.a.accountId);
    const cookie = res.cookies[0];
    assert.ok(cookie);
    assert.equal(cookie.name, 'mshield_sid');
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.sameSite, 'Lax');
  });

  it('邮箱大小写和空格不影响登录', async () => {
    const cookie = await ctx.login('  A@Example.com ', ctx.a.password);
    assert.match(cookie, /^mshield_sid=/);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
    assert.equal(me.statusCode, 200);
  });

  it('密码错误和账号不存在返回同样的错误', async () => {
    const wrongPassword = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'a@example.com', password: 'not-the-password' } });
    const unknown = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'nobody@example.com', password: 'not-the-password' } });
    assert.equal(wrongPassword.statusCode, 401);
    assert.equal(unknown.statusCode, 401);
    assert.equal(body<{ error: { code: string } }>(wrongPassword).error.code, body<{ error: { code: string } }>(unknown).error.code);
  });

  it('未登录访问业务接口返回 401', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/sites' });
    assert.equal(res.statusCode, 401);
    assert.equal(body<{ error: { code: string } }>(res).error.code, 'UNAUTHORIZED');
  });

  it('伪造的会话 Cookie 当作未登录', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: 'mshield_sid=forged-token' } });
    assert.equal(res.statusCode, 401);
  });

  it('退出登录后会话失效', async () => {
    const cookie = await ctx.login('a@example.com', ctx.a.password);
    const logout = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } });
    assert.equal(logout.statusCode, 200);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
    assert.equal(me.statusCode, 401);
  });

  it('请求体不合法时返回 400 和字段明细', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'ab', password: '' } });
    assert.equal(res.statusCode, 400);
    const parsed = body<{ error: { code: string; message: string; details: unknown[] } }>(res);
    assert.equal(parsed.error.code, 'VALIDATION_FAILED');
    assert.ok(Array.isArray(parsed.error.details) && parsed.error.details.length >= 2, '邮箱太短、密码为空，两个字段都应报出来');
  });

  it('来源不在白名单的写请求被拒绝，在白名单的放行', async () => {
    const evil = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: ctx.a.cookie, origin: 'https://evil.example.com' },
    });
    assert.equal(evil.statusCode, 403);
    assert.equal(body<{ error: { code: string } }>(evil).error.code, 'ORIGIN_NOT_ALLOWED');
    const allowed = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: ctx.a.cookie, origin: 'http://console.test' },
    });
    assert.equal(allowed.statusCode, 200);
  });

  it('不存在的接口返回统一的 404 结构', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/nothing' });
    assert.equal(res.statusCode, 404);
    assert.equal(body<{ error: { code: string } }>(res).error.code, 'NOT_FOUND');
  });
});
