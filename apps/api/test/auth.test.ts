import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import type { SessionDto } from '@mshield/protocol';
import { EMAIL_SEND_TIMEOUT_MS, EmailSendError, MemoryMailer, codeEmail, createEmailThingMailer, type EmailMessage, type FetchLike } from '../src/modules/email';
import { createUserWithAccount } from '../src/modules/auth';
import { openPuzzle } from '../src/shield/puzzles';
import { anon, api, auditRows, body, codeFromMail, createSite, createTestContext, errorCode, platformSettings, setPlatformSettings, TEST_EMAIL, type TestContext } from './helpers';

const PASSWORD = 'a-good-passphrase';

/** 每个用例用自己的邮箱，免得 60 秒的发送限频在用例之间串扰。 */
let userSeq = 0;
const freshEmail = (): string => {
  userSeq += 1;
  return `new-user-${userSeq}@example.com`;
};

const errorMessage = (res: LightMyRequestResponse): string => res.json<{ error: { code: string; message: string } }>().error.message;

/** 发一封注册验证码，返回响应和发给这个邮箱的邮件（没发就是 undefined）。 */
async function requestRegisterCode(ctx: TestContext, email: string): Promise<{ res: LightMyRequestResponse; mail: EmailMessage | undefined; code: string }> {
  const sentBefore = ctx.mails().length;
  const res = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register' });
  const mail = ctx.mails().slice(sentBefore).find((m) => m.to === email);
  return { res, mail, code: mail ? codeFromMail(mail) : '' };
}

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

describe('注册与邀请码（邮件服务未配置）', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext();
  });
  after(async () => {
    await ctx.close();
  });

  it('登录响应带着系统角色和注册时间；启动时建的第一个账号是系统管理员，直接写库建的不是', async () => {
    const res = await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'a@example.com', password: ctx.a.password });
    assert.equal(res.statusCode, 200, res.body);
    const session = body<SessionDto>(res);
    assert.equal(session.user.systemRole, 'admin');
    assert.match(session.user.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const regular = body<SessionDto>(await api(ctx, ctx.b, 'GET', '/api/v1/auth/me'));
    assert.equal(regular.user.systemRole, null);
    assert.equal(regular.user.id, ctx.b.userId);
  });

  it('auth/settings 是公开的，如实报告注册是否开放、是否要邀请码、邮件有没有配置', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/settings' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { registrationOpen: true, inviteRequired: true, emailConfigured: false });
  });

  it('管理员关掉注册后：邀请码对也注册不了', async () => {
    await setPlatformSettings(ctx, { registrationOpen: false });
    const { inviteCode } = await platformSettings(ctx);
    assert.match(inviteCode ?? '', /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/, '迁移初始化的邀请码');
    const res = await anon(ctx, 'POST', '/api/v1/auth/register', { email: freshEmail(), password: PASSWORD, inviteCode });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(errorCode(res), 'REGISTRATION_CLOSED');
  });

  it('开放注册但需要邀请码：邀请码错 403；对了注册成功、种下 Cookie、不需要验证码', async () => {
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: true });
    const email = freshEmail();
    const wrong = await anon(ctx, 'POST', '/api/v1/auth/register', { email, password: PASSWORD, inviteCode: 'nope-nope-nope' });
    assert.equal(wrong.statusCode, 403, wrong.body);
    assert.equal(errorCode(wrong), 'INVITE_CODE_INVALID');

    const { inviteCode } = await platformSettings(ctx);
    assert.ok(inviteCode);
    const res = await anon(ctx, 'POST', '/api/v1/auth/register', { email: `  ${email.toUpperCase()}  `, password: PASSWORD, inviteCode: ` ${inviteCode.toUpperCase()} `, accountName: '  我的工作区  ' });
    assert.equal(res.statusCode, 201, res.body);
    const session = body<SessionDto>(res);
    assert.equal(session.user.email, email, '邮箱规整成小写、去掉首尾空格');
    assert.equal(session.user.systemRole, null, '自己注册的是普通用户');
    assert.equal(session.user.role, 'owner');
    assert.equal(session.account.name, '我的工作区', '账号名去掉首尾空格');
    const cookie = res.cookies[0];
    assert.ok(cookie && cookie.name === 'mshield_sid', '注册后直接登录');
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: `mshield_sid=${cookie.value}` } });
    assert.equal(me.statusCode, 200);
    assert.equal(body<SessionDto>(me).user.email, email);
    const audit = (await auditRows(ctx, 'account.register')).find((r) => r.target === session.user.id);
    assert.ok(audit, '注册记一次审计');
    assert.equal(audit.user_id, session.user.id);
    assert.equal(audit.account_id, session.account.id);
    assert.equal((audit.meta as { emailVerified: boolean }).emailVerified, false, '邮件没配置，这次注册没有验证邮箱');
  });

  it('不要求邀请码时，不带邀请码也能注册；账号名默认取邮箱 @ 前面的部分', async () => {
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
    const res = await anon(ctx, 'POST', '/api/v1/auth/register', { email: 'alice@example.com', password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(body<SessionDto>(res).account.name, 'alice');
  });

  it('邮箱已经注册过：409 EMAIL_TAKEN（大小写不同也算同一个）', async () => {
    const email = freshEmail();
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/register', { email, password: PASSWORD })).statusCode, 201);
    const dup = await anon(ctx, 'POST', '/api/v1/auth/register', { email: email.toUpperCase(), password: PASSWORD });
    assert.equal(dup.statusCode, 409, dup.body);
    assert.equal(errorCode(dup), 'EMAIL_TAKEN');
    const existing = await anon(ctx, 'POST', '/api/v1/auth/register', { email: 'A@Example.com', password: PASSWORD });
    assert.equal(existing.statusCode, 409, '启动时建的账号也算已注册');
  });

  it('邮件未配置：发验证码的接口说明不需要验证码，也不发信', async () => {
    const res = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email: freshEmail(), purpose: 'register' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { ok: true, emailRequired: false, resendAfterSec: 0 });
    assert.equal(ctx.mails().length, 0);
  });

  it('邮件未配置：找回密码不可用', async () => {
    const code = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email: 'b@example.com', purpose: 'reset-password' });
    assert.equal(code.statusCode, 400);
    assert.equal(errorCode(code), 'EMAIL_NOT_CONFIGURED');
    const forgot = await anon(ctx, 'POST', '/api/v1/auth/forgot-password', { email: 'b@example.com' });
    assert.equal(forgot.statusCode, 400);
    assert.equal(errorCode(forgot), 'EMAIL_NOT_CONFIGURED');
    assert.equal(ctx.mails().length, 0, '没有配置就不该试着发信');
  });

  it('注册接口每个 IP 每分钟最多 5 次，超了是 429 TOO_MANY_REQUESTS', async () => {
    const ip = '203.0.113.250';
    let last: LightMyRequestResponse | undefined;
    for (let i = 0; i < 5; i++) last = await anon(ctx, 'POST', '/api/v1/auth/register', { email: freshEmail(), password: PASSWORD }, ip);
    assert.equal(last?.statusCode, 201, '前 5 次正常');
    const sixth = await anon(ctx, 'POST', '/api/v1/auth/register', { email: freshEmail(), password: PASSWORD }, ip);
    assert.equal(sixth.statusCode, 429, sixth.body);
    assert.equal(errorCode(sixth), 'TOO_MANY_REQUESTS');
    assert.match(errorMessage(sixth), /\d+ 秒/);
    // 换一个 IP 不受影响
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/register', { email: freshEmail(), password: PASSWORD })).statusCode, 201);
  });

  it('密码太短、邮箱明显不是邮箱：422，并带上字段明细', async () => {
    const short = await anon(ctx, 'POST', '/api/v1/auth/register', { email: freshEmail(), password: 'short' });
    assert.equal(short.statusCode, 400);
    assert.equal(errorCode(short), 'VALIDATION_FAILED');
    const bad = await anon(ctx, 'POST', '/api/v1/auth/register', { email: 'not-an-email', password: PASSWORD });
    assert.equal(bad.statusCode, 422, bad.body);
    assert.equal(errorCode(bad), 'VALIDATION_FAILED');
  });

  it('停用的账号：登录 403 ACCOUNT_DISABLED，已有会话立刻失效，密码不对时仍然是普通的登录失败', async () => {
    await ctx.db.query("UPDATE users SET disabled_at = now() WHERE id = $1", [ctx.b.userId]);
    try {
      const me = await api(ctx, ctx.b, 'GET', '/api/v1/auth/me');
      assert.equal(me.statusCode, 401, '停用后旧会话当作没登录');
      const wrong = await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'b@example.com', password: 'not-the-password' });
      assert.equal(wrong.statusCode, 401, '不知道密码的人看不出这个账号被停用了');
      assert.equal(errorCode(wrong), 'LOGIN_FAILED');
      const right = await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'b@example.com', password: ctx.b.password });
      assert.equal(right.statusCode, 403, right.body);
      assert.equal(errorCode(right), 'ACCOUNT_DISABLED');
    } finally {
      await ctx.db.query('UPDATE users SET disabled_at = NULL WHERE id = $1', [ctx.b.userId]);
    }
    assert.equal((await ctx.login('b@example.com', ctx.b.password)).match(/^mshield_sid=/)?.[0], 'mshield_sid=', '恢复后能重新登录');
  });
});

interface CodeCheck {
  res: LightMyRequestResponse;
  mail: EmailMessage | undefined;
  code: string;
}

describe('邮箱验证码（邮件服务已配置）', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext({ email: TEST_EMAIL });
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
  });
  after(async () => {
    await ctx.close();
  });

  const code = async (email: string): Promise<CodeCheck> => requestRegisterCode(ctx, email);
  const register = (email: string, payload: Record<string, unknown> = {}): Promise<LightMyRequestResponse> => anon(ctx, 'POST', '/api/v1/auth/register', { email, password: PASSWORD, ...payload });

  it('auth/settings 报告邮件已配置', async () => {
    assert.equal(body<{ emailConfigured: boolean }>(await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/settings' })).emailConfigured, true);
  });

  it('注册必须带验证码', async () => {
    const email = freshEmail();
    const noCode = await register(email);
    assert.equal(noCode.statusCode, 400, noCode.body);
    assert.equal(errorCode(noCode), 'CODE_INVALID');
    assert.equal((await ctx.db.query('SELECT id FROM users WHERE email = $1', [email])).rows.length, 0, '没有建出账号');
  });

  it('发验证码：一封 10 分钟内有效的邮件，写明不是本人操作请忽略；库里只有哈希', async () => {
    const email = freshEmail();
    const first = await code(email);
    assert.equal(first.res.statusCode, 200, first.res.body);
    assert.deepEqual(body(first.res), { ok: true, emailRequired: true, resendAfterSec: 60 });
    assert.ok(first.mail, '应该发出一封邮件');
    assert.match(first.code, /^\d{6}$/, '六位数字');
    assert.match(first.mail.subject, /M-Shield.*验证码/);
    assert.match(first.mail.text, /10 分钟/);
    assert.match(first.mail.text, /不是您本人|不是你本人|不是本人/);
    assert.match(first.mail.text, /忽略/);
    assert.ok(first.mail.html.includes(first.code), 'HTML 版本里也有验证码');
    assert.equal(ctx.mails().filter((m) => m.to === email).length, 1);
    const { rows } = await ctx.db.query<{ code_hash: string; expires_at: Date }>('SELECT code_hash, expires_at FROM email_codes WHERE email = $1 AND purpose = $2', [email, 'register']);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.code_hash.includes(first.code), false, '库里不存明文');
    assert.match(rows[0]!.code_hash, /^[0-9a-f]{64}$/);
    const minutesLeft = (rows[0]!.expires_at.getTime() - Date.now()) / 60_000;
    assert.ok(minutesLeft > 9.5 && minutesLeft <= 10, `应该还有 10 分钟左右的有效期，实际 ${minutesLeft.toFixed(2)}`);
  });

  it('同一个邮箱 60 秒内只能发一次，并说清楚还要等多久；过了就能再发，旧码作废', async () => {
    const email = freshEmail();
    const first = await code(email);
    assert.equal(first.res.statusCode, 200, first.res.body);
    const again = await code(email);
    assert.equal(again.res.statusCode, 429, again.res.body);
    assert.equal(errorCode(again.res), 'TOO_MANY_REQUESTS');
    const wait = Number(/(\d+) 秒/.exec(errorMessage(again.res))?.[1]);
    assert.ok(wait >= 1 && wait <= 60, `等待时间应在 1 到 60 秒之间：${errorMessage(again.res)}`);
    assert.equal(ctx.mails().filter((m) => m.to === email).length, 1, '被限频的那次不发信');

    // 把上一次发送的时间拨回 61 秒之前，模拟过了一分钟。
    await ctx.db.query("UPDATE email_codes SET created_at = created_at - interval '61 seconds' WHERE email = $1", [email]);
    const third = await code(email);
    assert.equal(third.res.statusCode, 200, third.res.body);
    assert.notEqual(third.code, first.code, '重新发送会换一个码');
    const stale = await register(email, { code: first.code });
    assert.equal(stale.statusCode, 400, stale.body);
    assert.equal(errorCode(stale), 'CODE_INVALID', '旧码已经作废');
  });

  it('验证码填错 5 次后作废，之后填对也不行', async () => {
    const email = freshEmail();
    const sent = await code(email);
    for (let i = 1; i <= 4; i++) {
      const wrong = await register(email, { code: wrongCode(sent.code) });
      assert.equal(wrong.statusCode, 400, `第 ${i} 次填错：${wrong.body}`);
      assert.equal(errorCode(wrong), 'CODE_INVALID');
    }
    const { rows } = await ctx.db.query<{ attempts: number }>('SELECT attempts FROM email_codes WHERE email = $1', [email]);
    assert.equal(Number(rows[0]?.attempts), 4, '前 4 次填错只是记次数，码还有效');
    const fifth = await register(email, { code: wrongCode(sent.code) });
    assert.equal(fifth.statusCode, 400, fifth.body);
    assert.match(errorMessage(fifth), /次数太多|失效|重新获取/);
    const tooLate = await register(email, { code: sent.code });
    assert.equal(tooLate.statusCode, 400, '错满 5 次之后，正确的码也不认了');
    assert.equal(errorCode(tooLate), 'CODE_INVALID');
    assert.equal((await ctx.db.query('SELECT 1 FROM email_codes WHERE email = $1', [email])).rows.length, 0, '作废的码从库里删掉');
  });

  it('验证码过期后不能用', async () => {
    const email = freshEmail();
    const sent = await code(email);
    await ctx.db.query("UPDATE email_codes SET expires_at = now() - interval '1 second' WHERE email = $1", [email]);
    const res = await register(email, { code: sent.code });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(errorCode(res), 'CODE_INVALID');
    assert.match(errorMessage(res), /过期/);
  });

  it('带着正确的验证码注册成功；验证码只能用一次', async () => {
    const email = freshEmail();
    const sent = await code(email);
    const res = await register(email, { code: ` ${sent.code} ` });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(body<SessionDto>(res).user.email, email);
    assert.equal((await ctx.db.query('SELECT 1 FROM email_codes WHERE email = $1', [email])).rows.length, 0, '用过的码立刻作废');
    // 把账号删掉再拿同一个码注册一次：仍然不行。
    await ctx.db.query('DELETE FROM accounts WHERE id = $1', [body<SessionDto>(res).account.id]);
    const replay = await register(email, { code: sent.code });
    assert.equal(replay.statusCode, 400, replay.body);
    assert.equal(errorCode(replay), 'CODE_INVALID');
  });

  it('发验证码之前先过准入：没开放注册、邀请码不对，都不发信', async () => {
    await setPlatformSettings(ctx, { inviteRequired: true });
    const email = freshEmail();
    const badInvite = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register', inviteCode: 'wrong' });
    assert.equal(badInvite.statusCode, 403, badInvite.body);
    assert.equal(errorCode(badInvite), 'INVITE_CODE_INVALID');
    await setPlatformSettings(ctx, { registrationOpen: false });
    const closed = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register', inviteCode: (await platformSettings(ctx)).inviteCode });
    assert.equal(closed.statusCode, 403, closed.body);
    assert.equal(errorCode(closed), 'REGISTRATION_CLOSED');
    assert.equal(ctx.mails().some((m) => m.to === email), false, '没资格注册的不发信');
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
    const ok = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register' });
    assert.equal(ok.statusCode, 200, ok.body);
  });

  it('已经注册的邮箱要验证码：返回 ok，但不发信（不让人拿它试邮箱有没有注册）', async () => {
    const email = 'a@example.com';
    const res = await code(email);
    assert.equal(res.res.statusCode, 200, res.res.body);
    assert.deepEqual(body(res.res), { ok: true, emailRequired: true, resendAfterSec: 60 });
    assert.equal(res.mail, undefined);
    // 和没注册的邮箱一样受 60 秒限频：从响应上分不出这个邮箱注册没注册。
    const again = await code(email);
    assert.equal(again.res.statusCode, 429, again.res.body);
    assert.equal(errorCode(again.res), 'TOO_MANY_REQUESTS');
  });

  it('邮箱格式明显不对：422，不发信', async () => {
    const res = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email: 'nope', purpose: 'register' });
    assert.equal(res.statusCode, 422, res.body);
  });

  it('发信失败：502 EMAIL_SEND_FAILED，并且不占 60 秒的限频，马上能重试', async () => {
    const mailer = ctx.app.email as MemoryMailer;
    const email = freshEmail();
    mailer.failWith = new EmailSendError('邮件服务返回 500', 500, 'boom');
    try {
      const res = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register' });
      assert.equal(res.statusCode, 502, res.body);
      assert.equal(errorCode(res), 'EMAIL_SEND_FAILED');
      assert.equal(JSON.parse(res.body).error.message.includes('boom'), false, '不把上游的报错原样回给访客');
      assert.equal((await ctx.db.query('SELECT 1 FROM email_codes WHERE email = $1', [email])).rows.length, 0, '没发出去就不留下记录');
    } finally {
      mailer.failWith = null;
    }
    const retry = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email, purpose: 'register' });
    assert.equal(retry.statusCode, 200, retry.body);
  });

  it('发验证码每个 IP 每小时最多 10 次', async () => {
    const ip = '203.0.113.249';
    let last: LightMyRequestResponse | undefined;
    for (let i = 0; i < 10; i++) last = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email: `hourly-${i}@example.com`, purpose: 'register' }, ip);
    assert.equal(last?.statusCode, 200, `前 10 次正常：${last?.body}`);
    const eleventh = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email: 'hourly-10@example.com', purpose: 'register' }, ip);
    assert.equal(eleventh.statusCode, 429, eleventh.body);
    assert.equal(errorCode(eleventh), 'TOO_MANY_REQUESTS');
  });
});

/** 一个和给定验证码不同的六位数。 */
function wrongCode(code: string): string {
  return code === '000000' ? '000001' : '000000';
}

describe('忘记密码与重置密码', () => {
  let ctx: TestContext;
  before(async () => {
    ctx = await createTestContext({ email: TEST_EMAIL });
  });
  after(async () => {
    await ctx.close();
  });

  const forgot = (email: string): Promise<LightMyRequestResponse> => anon(ctx, 'POST', '/api/v1/auth/forgot-password', { email });
  const reset = (email: string, code: string, newPassword: string): Promise<LightMyRequestResponse> => anon(ctx, 'POST', '/api/v1/auth/reset-password', { email, code, newPassword });

  it('邮箱没有注册也返回 ok，并且不发信', async () => {
    const res = await forgot('nobody-here@example.com');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { ok: true });
    assert.equal(ctx.mails().some((m) => m.to === 'nobody-here@example.com'), false);
    // 和已注册的邮箱一样受 60 秒限频。
    const again = await forgot('nobody-here@example.com');
    assert.equal(again.statusCode, 429, again.body);
    assert.equal(errorCode(again), 'TOO_MANY_REQUESTS');
  });

  it('邮箱已注册：发一封重置密码的邮件', async () => {
    const res = await forgot('B@Example.com ');
    assert.equal(res.statusCode, 200, res.body);
    const mail = ctx.mails().find((m) => m.to === 'b@example.com');
    assert.ok(mail, '邮件发给规整后的邮箱');
    assert.match(mail.subject, /重置密码/);
    assert.match(mail.text, /10 分钟/);
    assert.match(codeFromMail(mail), /^\d{6}$/);
  });

  it('验证码不对：400 CODE_INVALID，密码不变', async () => {
    const mail = ctx.mails().find((m) => m.to === 'b@example.com');
    assert.ok(mail);
    const res = await reset('b@example.com', wrongCode(codeFromMail(mail)), 'another-passphrase');
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(errorCode(res), 'CODE_INVALID');
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'b@example.com', password: ctx.b.password })).statusCode, 200, '原密码还能用');
    // 没注册的邮箱、账号被停用的邮箱，都是同一句话。
    assert.equal(errorCode(await reset('ghost@example.com', '123456', 'another-passphrase')), 'CODE_INVALID');
  });

  it('重置成功：旧密码失效、所有旧会话失效，新密码能登录', async () => {
    const staleCookie = await ctx.login('b@example.com', ctx.b.password);
    const mail = ctx.mails().find((m) => m.to === 'b@example.com');
    assert.ok(mail);
    const res = await reset('b@example.com', codeFromMail(mail), 'the-new-passphrase');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(body(res), { ok: true });

    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: ctx.b.cookie } })).statusCode, 401, '重置之前登录的会话作废');
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: staleCookie } })).statusCode, 401);
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'b@example.com', password: ctx.b.password })).statusCode, 401, '旧密码不能用了');
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/login', { email: 'b@example.com', password: 'the-new-passphrase' })).statusCode, 200, '新密码能登录');
    // 同一个验证码不能再用一次。
    assert.equal(errorCode(await reset('b@example.com', codeFromMail(mail), 'yet-another-pass')), 'CODE_INVALID');
    ctx.b.password = 'the-new-passphrase';
  });

  it('停用的账号：忘记密码照样回 ok，但不发信，也重置不了', async () => {
    const disabled = await createUserWithAccount(ctx.db, { email: 'disabled-user@example.com', password: 'some-passphrase' });
    await ctx.db.query('UPDATE users SET disabled_at = now() WHERE id = $1', [disabled.user.id]);
    const sentBefore = ctx.mails().length;
    const res = await forgot(disabled.user.email);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(ctx.mails().length, sentBefore, '停用的账号不发信');
    assert.equal(errorCode(await reset(disabled.user.email, '123456', 'whatever-pass')), 'CODE_INVALID');
  });

  it('发信失败时忘记密码仍然回 ok（报错就等于承认这个邮箱注册过），重置密码的验证码接口则如实报 502', async () => {
    // 前面的用例刚给这个邮箱发过信，把发送时间拨回去，免得撞上 60 秒的限频。
    await ctx.db.query("UPDATE email_codes SET created_at = created_at - interval '61 seconds' WHERE email = 'b@example.com'");
    const mailer = ctx.app.email as MemoryMailer;
    mailer.failWith = new EmailSendError('邮件服务返回 500', 500, 'boom');
    try {
      assert.deepEqual(body(await forgot('b@example.com')), { ok: true });
      const explicit = await anon(ctx, 'POST', '/api/v1/auth/email-code', { email: 'b@example.com', purpose: 'reset-password' });
      assert.equal(explicit.statusCode, 502, explicit.body);
      assert.equal(errorCode(explicit), 'EMAIL_SEND_FAILED');
    } finally {
      mailer.failWith = null;
    }
  });

  it('重置密码的请求体不合法：400', async () => {
    assert.equal((await reset('b@example.com', '12', 'short')).statusCode, 400);
  });
});

describe('EmailThing 发信适配器', () => {
  interface Captured {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    signal: AbortSignal;
  }

  type Responder = (captured: Captured) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

  /** 记下每次请求，按 responder 回应。 */
  function capture(responder: Responder): { fetch: FetchLike; calls: Captured[] } {
    const calls: Captured[] = [];
    const fetch: FetchLike = async (input, init) => {
      const captured: Captured = { url: input, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown>, signal: init.signal };
      calls.push(captured);
      return responder(captured);
    };
    return { fetch, calls };
  }

  const text = (value: string) => async (): Promise<string> => value;
  const config = { apiUrl: 'https://api.emailthing.app/api/v0/send', apiToken: 'et__abc123', from: 'M-Shield <noreply@example.com>' };
  const message: EmailMessage = { to: 'user@example.com', subject: '验证码', text: '纯文本', html: '<b>HTML</b>' };

  it('按官方接口发：地址、Bearer 令牌、JSON 正文里的 to/from/subject/text/html', async () => {
    // 2026-12-22 对照官方仓库 apps/api/src/routes/v0/README.md 与 npm 包 emailthing 的 src/api.ts 核对过。
    const { fetch, calls } = capture(async () => ({ ok: true, status: 200, text: text(JSON.stringify({ success: true, emailId: 'mail_1', email_id: 'mail_1' })) }));
    const mailer = createEmailThingMailer(config, { fetch });
    assert.equal(mailer.configured, true);
    await mailer.send(message);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://api.emailthing.app/api/v0/send');
    assert.equal(calls[0]!.headers.authorization, 'Bearer et__abc123');
    assert.equal(calls[0]!.headers['content-type'], 'application/json');
    assert.deepEqual(calls[0]!.body, { to: ['user@example.com'], from: 'M-Shield <noreply@example.com>', subject: '验证码', text: '纯文本', html: '<b>HTML</b>' });
    assert.ok(calls[0]!.signal instanceof AbortSignal, '请求要能被超时打断');
  });

  it('2xx 且正文不是 JSON（README 里写的是 { success: true }）也算成功', async () => {
    for (const body of ['', 'ok', JSON.stringify({ success: true })]) {
      const mailer = createEmailThingMailer(config, { fetch: capture(async () => ({ ok: true, status: 200, text: text(body) })).fetch });
      await mailer.send(message);
    }
  });

  it('对方回 2xx 但明说没成功：按失败处理', async () => {
    const mailer = createEmailThingMailer(config, { fetch: capture(async () => ({ ok: true, status: 200, text: text(JSON.stringify({ success: false })) })).fetch });
    await assert.rejects(mailer.send(message), (err: unknown) => err instanceof EmailSendError && err.status === 200);
  });

  it('令牌不对（401，纯文本正文）、发得太多（429）、服务出错（500）都是 EmailSendError，带上状态码', async () => {
    const cases = [
      { status: 401, body: 'Unauthorized' },
      { status: 429, body: JSON.stringify({ error: 'Too many emails sent. Please try again later.' }) },
      { status: 500, body: JSON.stringify({ error: 'send failed' }) },
    ];
    for (const c of cases) {
      const mailer = createEmailThingMailer(config, { fetch: capture(async () => ({ ok: false, status: c.status, text: text(c.body) })).fetch });
      await assert.rejects(mailer.send(message), (err: unknown) => err instanceof EmailSendError && err.status === c.status && err.body === c.body);
    }
  });

  it('超时（默认 10 秒）和网络错误都包装成 EmailSendError，不半路挂着', async () => {
    assert.equal(EMAIL_SEND_TIMEOUT_MS, 10_000);
    // 假的 fetch 要自己撑住事件循环：AbortSignal.timeout 用的定时器不会阻止进程退出，光等它的话事件循环空了测试就挂起了。
    // 保活到 5 秒：到那时还没被打断，就说明超时没生效，直接判失败。
    const hanging = capture(
      (captured) =>
        new Promise((_, reject) => {
          const keepAlive = setTimeout(() => reject(new Error('请求没有被超时打断')), 5_000);
          captured.signal.addEventListener('abort', () => {
            clearTimeout(keepAlive);
            reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
          });
        }),
    );
    const started = Date.now();
    await assert.rejects(createEmailThingMailer(config, { fetch: hanging.fetch, timeoutMs: 30 }).send(message), (err: unknown) => err instanceof EmailSendError && /TimeoutError/.test(err.message));
    assert.ok(Date.now() - started < 5_000, '到点就断开');

    const broken = capture(async () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(createEmailThingMailer(config, { fetch: broken.fetch }).send(message), (err: unknown) => err instanceof EmailSendError && /fetch failed/.test(err.message));
  });

  it('令牌或发信地址缺一个就不算配置好，也不会去发', async () => {
    const { fetch, calls } = capture(async () => ({ ok: true, status: 200, text: text('{}') }));
    for (const partial of [{ ...config, apiToken: '' }, { ...config, from: '   ' }]) {
      const mailer = createEmailThingMailer(partial, { fetch });
      assert.equal(mailer.configured, false);
      await assert.rejects(mailer.send(message), EmailSendError);
    }
    assert.equal(calls.length, 0, '没配置就不该碰网络');
  });

  it('验证码邮件：中文，纯文本和 HTML 都有，写清 10 分钟有效和不是本人操作请忽略', () => {
    for (const kind of ['register', 'reset-password'] as const) {
      const mail = codeEmail({ to: 'u@example.com', kind, code: '012345' });
      assert.match(mail.subject, /M-Shield/);
      assert.match(mail.text, /012345/);
      assert.match(mail.text, /10 分钟/);
      assert.match(mail.text, /忽略/);
      assert.match(mail.html, /012345/);
      assert.match(mail.html, /10 分钟/);
      assert.match(mail.html, /lang="zh-CN"/);
      assert.equal(mail.html.includes('<script'), false);
    }
    assert.match(codeEmail({ to: 'u@example.com', kind: 'register', code: '1' }).text, /注册/);
    assert.match(codeEmail({ to: 'u@example.com', kind: 'reset-password', code: '1' }).text, /重置/);
  });

  it('内存假实现：留住邮件，能按失败/清空控制', async () => {
    const mailer = new MemoryMailer(true);
    await mailer.send(message);
    assert.equal(mailer.lastTo('user@example.com'), message);
    mailer.failWith = new Error('down');
    await assert.rejects(mailer.send(message), /down/);
    mailer.reset();
    assert.equal(mailer.sent.length, 0);
    assert.equal(mailer.failWith, null);
  });
});

describe('控制台保护自己：配置了人机验证就一直要求（fail-open 防锁死）', () => {
  let ctx: TestContext;
  before(async () => {
    // 不配邮件服务：注册只凭邀请码，几个用例不用为「注册要邮箱验证码」再铺一遍流程。
    ctx = await createTestContext();
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
  });
  after(async () => {
    await ctx.close();
  });

  const ENV = {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
    platform: 'Win32', languages: ['zh-CN'], plugins: 5, chrome: true, webdriver: false, cdp: false, screen: [1920, 1080], inner: [1900, 900], dpr: 1, touch: 0,
    webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', uaData: { platform: 'Windows', mobile: false }, worker: true, cookieEnabled: true,
  };
  const KEYBOARD_BEHAVIOR = { mouse: 0, key: 5, touch: 0, scroll: 0, durationMs: 1500, visible: true, regular: false };
  /** 凭证绑定「访客网段 + 浏览器」，所以解题和登录/注册要用同一个 IP（anon 默认每次换 IP）。 */
  const LOGIN_IP = '203.0.113.240';
  const REGISTER_IP = '203.0.113.232';
  const FAIL_OPEN_IP = '203.0.113.233';

  /** 解一道滑块题拿一个真的表单凭证。测试里知道答案，用键盘方式完成（不用造鼠标轨迹）。 */
  async function solveCaptcha(siteKey: string, ip: string): Promise<string> {
    const issued = body<{ challengeId: string }>(await anon(ctx, 'POST', '/shield/api/v1/captcha/challenge', { sitekey: siteKey, kind: 'slider', env: ENV }, ip));
    // 出题后 150 毫秒内就交卷会被当成「没有渲染直接答」直接拒（S7 的到达过早检查）。等一会儿再交。
    await new Promise((r) => setTimeout(r, 220));
    const rt = await ctx.app.shield.store.bySiteKey(siteKey);
    const sealed = openPuzzle(issued.challengeId, rt!.puzzleKey);
    if (!sealed || sealed.k !== 'slider') throw new Error('应为滑块题');
    const verified = body<{ success: boolean; token?: string }>(
      await anon(ctx, 'POST', '/shield/api/v1/captcha/verify', { sitekey: siteKey, challengeId: issued.challengeId, answer: sealed.x, keyboard: true, env: ENV, behavior: KEYBOARD_BEHAVIOR }, ip),
    );
    if (!verified.success || !verified.token) throw new Error(`没有拿到凭证：${JSON.stringify(verified)}`);
    return verified.token;
  }

  it('登录：一开始就要验证；没带凭证 403 CAPTCHA_REQUIRED、假凭证 403 CAPTCHA_INVALID；真凭证能登录而且只能用一次', async () => {
    const site = await createSite(ctx, ctx.a, { name: '控制台自身', slug: 'self-captcha', hostnames: ['console.test'] });
    const siteKey = site.site.siteKey;
    process.env.MESHIELD_SELF_CAPTCHA_SITEKEY = siteKey;
    try {
      const login = (payload: Record<string, unknown>) => anon(ctx, 'POST', '/api/v1/auth/login', payload, LOGIN_IP);
      // 第一次登录就要验证：密码是对的也一样（以前是连错 3 次才要）。
      const noToken = await login({ email: ctx.a.email, password: ctx.a.password });
      assert.equal(noToken.statusCode, 403, noToken.body);
      assert.equal(errorCode(noToken), 'CAPTCHA_REQUIRED');
      // 假凭证：真的验了，没过。
      const fake = await login({ email: ctx.a.email, password: ctx.a.password, captcha: 'x'.repeat(60) });
      assert.equal(fake.statusCode, 403, fake.body);
      assert.equal(errorCode(fake), 'CAPTCHA_INVALID');
      // 密码错的也先要验证：不能靠「要不要验证」探出密码对不对。
      assert.equal(errorCode(await login({ email: ctx.a.email, password: 'wrong-password' })), 'CAPTCHA_REQUIRED');
      // 登录页据此渲染组件：settings 里带着 siteKey 和脚本地址（都是公开信息）。
      const settings = body<{ selfCaptcha?: { sitekey: string; script: string } }>(await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/settings' }));
      assert.deepEqual(settings.selfCaptcha, { sitekey: siteKey, script: '/shield/cdn/stable/captcha.js' });
      // 拿真的凭证就能登录。
      const token = await solveCaptcha(siteKey, LOGIN_IP);
      const ok = await login({ email: ctx.a.email, password: ctx.a.password, captcha: token });
      assert.equal(ok.statusCode, 200, ok.body);
      // 同一个凭证不能再用一次（重放）。
      const replay = await login({ email: ctx.a.email, password: ctx.a.password, captcha: token });
      assert.equal(replay.statusCode, 403, replay.body);
      assert.equal(errorCode(replay), 'CAPTCHA_INVALID');
      // 别的站点签发的凭证不行：按控制台这个站点的密钥验签。
      const other = await createSite(ctx, ctx.a, { name: '别的站点', slug: 'self-captcha-other', hostnames: ['other.test'] });
      const foreign = await solveCaptcha(other.site.siteKey, LOGIN_IP);
      assert.equal(errorCode(await login({ email: ctx.a.email, password: ctx.a.password, captcha: foreign })), 'CAPTCHA_INVALID');
      // 密码错了 + 有效凭证：普通的登录失败（不是「还要验证」）。
      assert.equal(errorCode(await login({ email: ctx.a.email, password: 'wrong-password', captcha: await solveCaptcha(siteKey, LOGIN_IP) })), 'LOGIN_FAILED');
    } finally {
      delete process.env.MESHIELD_SELF_CAPTCHA_SITEKEY;
    }
  });

  it('注册：一开始就要验证；没带凭证 403 CAPTCHA_REQUIRED、假凭证 403 CAPTCHA_INVALID；真凭证能注册而且只能用一次', async () => {
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
    const site = await createSite(ctx, ctx.a, { name: '控制台自身（注册）', slug: 'self-captcha-register', hostnames: ['console-register.test'] });
    const siteKey = site.site.siteKey;
    process.env.MESHIELD_SELF_CAPTCHA_SITEKEY = siteKey;
    try {
      const register = (payload: Record<string, unknown>) => anon(ctx, 'POST', '/api/v1/auth/register', payload, REGISTER_IP);
      const email = freshEmail();
      const noToken = await register({ email, password: PASSWORD });
      assert.equal(noToken.statusCode, 403, noToken.body);
      assert.equal(errorCode(noToken), 'CAPTCHA_REQUIRED');
      assert.equal((await ctx.db.query('SELECT 1 FROM users WHERE email = $1', [email])).rows.length, 0, '没过验证就不该建账号');
      const fake = await register({ email, password: PASSWORD, captcha: 'x'.repeat(60) });
      assert.equal(fake.statusCode, 403, fake.body);
      assert.equal(errorCode(fake), 'CAPTCHA_INVALID');
      const token = await solveCaptcha(siteKey, REGISTER_IP);
      const ok = await register({ email, password: PASSWORD, captcha: token });
      assert.equal(ok.statusCode, 201, ok.body);
      assert.equal(body<SessionDto>(ok).user.email, email);
      // 同一个凭证不能再拿来注册第二个账号。
      const replay = await register({ email: freshEmail(), password: PASSWORD, captcha: token });
      assert.equal(replay.statusCode, 403, replay.body);
      assert.equal(errorCode(replay), 'CAPTCHA_INVALID');
    } finally {
      delete process.env.MESHIELD_SELF_CAPTCHA_SITEKEY;
    }
  });

  it('站点记录不存在（siteKey 写错、站点被删）：登录和注册都放行，不把人锁在门外', async () => {
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
    // 配置看着是有的（登录页照样会去渲染组件），但这个 siteKey 查不到站点：运维事故，按 fail-open 放行。
    process.env.MESHIELD_SELF_CAPTCHA_SITEKEY = 'sk_site_does_not_exist';
    try {
      const login = await anon(ctx, 'POST', '/api/v1/auth/login', { email: ctx.a.email, password: ctx.a.password }, FAIL_OPEN_IP);
      assert.equal(login.statusCode, 200, login.body);
      const email = freshEmail();
      const registered = await anon(ctx, 'POST', '/api/v1/auth/register', { email, password: PASSWORD }, FAIL_OPEN_IP);
      assert.equal(registered.statusCode, 201, registered.body);
      // 配置还在，登录页仍然知道要去渲染组件。
      const settings = body<{ selfCaptcha?: { sitekey: string } }>(await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/settings' }));
      assert.equal(settings.selfCaptcha?.sitekey, 'sk_site_does_not_exist');
    } finally {
      delete process.env.MESHIELD_SELF_CAPTCHA_SITEKEY;
    }
  });

  it('没配置 siteKey 时不用验证（默认行为不变）', async () => {
    await setPlatformSettings(ctx, { registrationOpen: true, inviteRequired: false });
    const res = await anon(ctx, 'POST', '/api/v1/auth/login', { email: ctx.a.email, password: ctx.a.password });
    assert.equal(res.statusCode, 200, res.body);
    const settings = body<Record<string, unknown>>(await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/settings' }));
    assert.equal('selfCaptcha' in settings, false, '没配置就不告诉前端去渲染组件');
    assert.equal((await anon(ctx, 'POST', '/api/v1/auth/register', { email: freshEmail(), password: PASSWORD })).statusCode, 201);
  });
});
