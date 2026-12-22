import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  AuthSettingsDto,
  ForgotPasswordBody,
  LoginBody,
  OkDto,
  RegisterBody,
  RequestEmailCodeBody,
  RequestEmailCodeDto,
  ResetPasswordBody,
  SessionDto,
} from '@mshield/protocol';
import { audit } from '../lib/audit';
import { hashPassword } from '../lib/crypto';
import { AppError, badRequest, conflict } from '../lib/errors';
import {
  assertEmailLooksValid,
  createSession,
  createUserWithAccount,
  findUserByEmail,
  getSession,
  normalizeEmail,
  revokeSession,
  revokeUserSessions,
  setPasswordHash,
  verifyLogin,
  type AuthContext,
} from '../modules/auth';
import { codeEmail, generateEmailCode } from '../modules/email';
import { EMAIL_CODE_RESEND_SEC, issueEmailCode, verifyEmailCode, withdrawEmailCode, type EmailCodePurpose } from '../modules/emailCodes';
import { checkRegistrationGate, getPlatformSettings } from '../modules/platform';
import { clearLoginFailures, loginNeedsCaptcha, noteLoginFailure, selfCaptchaEnabled, selfCaptchaScript, selfCaptchaSiteKey, verifySelfCaptcha } from '../modules/selfCaptcha';
import { SESSION_COOKIE, authOf, clearSessionCookie, clientIpOf, requireAuth, sessionMetaOf, setSessionCookie } from '../plugins/auth';

export function toSessionDto(auth: AuthContext): SessionDto {
  return {
    user: { id: auth.user.id, email: auth.user.email, role: auth.user.role, systemRole: auth.user.system_role, avatar: auth.user.avatar ?? null, createdAt: auth.user.created_at.toISOString() },
    account: { id: auth.account.id, name: auth.account.name, createdAt: auth.account.created_at.toISOString() },
  };
}

/** 请求验证码那条路由每个 IP 每小时最多几次。发信是要花钱（或占配额）的，不能让人随便刷。 */
export const EMAIL_CODE_PER_IP_PER_HOUR = 10;
/** 正式注册每个 IP 每分钟最多几次。 */
export const REGISTER_PER_IP_PER_MINUTE = 5;
/** 重置密码每个 IP 每分钟最多几次。验证码只有六位，不能让人对着接口穷举。 */
export const RESET_PASSWORD_PER_IP_PER_MINUTE = 10;

/** 这几条公开接口被限速时的回应：错误码统一成 TOO_MANY_REQUESTS，并说清楚还要等多久。 */
export function tooManyRequests(what: string): (req: FastifyRequest, ctx: { ttl: number }) => AppError {
  return (_req, ctx) => new AppError(429, 'TOO_MANY_REQUESTS', `${what}，请 ${Math.max(1, Math.ceil(ctx.ttl / 1000))} 秒后再试`);
}

const GATE_MESSAGES = {
  REGISTRATION_CLOSED: '现在没有开放注册',
  INVITE_CODE_INVALID: '邀请码不对',
} as const;

function codeInvalid(reason: 'missing' | 'expired' | 'invalid' | 'exhausted'): AppError {
  const message = reason === 'exhausted' ? '验证码已失效（输错的次数太多），请重新获取' : reason === 'expired' ? '验证码已过期，请重新获取' : '验证码不对';
  return badRequest('CODE_INVALID', message);
}

type CodeRequestOutcome = { kind: 'sent' | 'skipped' | 'unconfigured' } | { kind: 'limited'; waitSec: number };

/** 邮件没发出去。detail 是发信模块抛的原始错误，只用来写日志。 */
class EmailSendFailure extends Error {
  constructor(readonly detail: unknown) {
    super('email send failed');
    this.name = 'EmailSendFailure';
  }
}

/**
 * 发验证码邮件的共同逻辑（发验证码的接口和忘记密码的接口共用）。
 *
 * 不该发信的情况一律「照常返回成功、照常限频，只是不发」：
 *   - 注册：这个邮箱已经注册了（正式注册时自然会报「邮箱已被占用」；这里不发也不说，免得被人拿它一个个试某个邮箱有没有注册）；
 *   - 找回密码：邮箱没有注册，或者账号已被停用。
 * 这几种情况在响应内容、是否限频上和「真的发了」一模一样，从响应里看不出邮箱有没有注册。
 * 发信失败抛 EmailSendFailure，由调用方决定对外怎么说。
 */
async function requestEmailCode(app: FastifyInstance, input: { email: string; purpose: EmailCodePurpose; inviteCode?: string }): Promise<CodeRequestOutcome> {
  const email = normalizeEmail(input.email);
  if (input.purpose === 'register') {
    assertEmailLooksValid(email);
    const gate = await checkRegistrationGate(app.db, input.inviteCode);
    if (gate) throw new AppError(403, gate, GATE_MESSAGES[gate]);
  }
  if (!app.email.configured) {
    if (input.purpose === 'reset-password') throw badRequest('EMAIL_NOT_CONFIGURED', '邮件服务没有配置，暂时不能通过邮件找回密码');
    return { kind: 'unconfigured' };
  }

  const existing = await findUserByEmail(app.db, email);
  const deliver = input.purpose === 'register' ? existing === null : existing !== null && existing.disabled_at === null;

  const now = new Date();
  const code = generateEmailCode();
  const issued = await issueEmailCode(app.db, app.config.masterKey, { email, purpose: input.purpose, code, now });
  if (!issued.ok) return { kind: 'limited', waitSec: issued.waitSec };
  if (!deliver) return { kind: 'skipped' };

  try {
    await app.email.send(codeEmail({ to: email, kind: input.purpose, code }));
  } catch (err) {
    // 没发出去就把刚记下的那笔撤掉，用户不用白等 60 秒。
    await withdrawEmailCode(app.db, { email, purpose: input.purpose, issuedAt: now }).catch(() => undefined);
    throw new EmailSendFailure(err);
  }
  return { kind: 'sent' };
}

/** 发信失败：记日志，对外回 502。 */
function emailSendFailed(req: FastifyRequest, err: EmailSendFailure): AppError {
  req.log.error({ err: err.detail }, 'email send failed');
  return new AppError(502, 'EMAIL_SEND_FAILED', '邮件发送失败，请稍后再试');
}

export const authRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // 登录页据此决定显示哪些入口。公开的：没登录的人也要能看。
  app.get('/api/v1/auth/settings', { schema: { response: { 200: AuthSettingsDto } } }, async () => {
    const { registrationOpen, inviteRequired } = await getPlatformSettings(app.db);
    return {
      registrationOpen,
      inviteRequired,
      emailConfigured: app.email.configured,
      // 控制台自己启用了「登录失败要过人机验证」时，告诉登录页怎么渲染组件（siteKey 是公开信息）。
      ...(selfCaptchaEnabled() ? { selfCaptcha: { sitekey: selfCaptchaSiteKey(), script: selfCaptchaScript() } } : {}),
    };
  });

  // 登录接口单独收紧限速。
  app.post(
    '/api/v1/auth/login',
    {
      schema: { body: LoginBody, response: { 200: SessionDto } },
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const ip = clientIpOf(req);
      const email = normalizeEmail(req.body.email);
      // 失败到一定次数之后，这个「访客 + 邮箱」必须再过一次人机验证（控制台保护自己，见 modules/selfCaptcha.ts）。
      if (loginNeedsCaptcha(email, ip)) {
        const checked = await verifySelfCaptcha(app, req, req.body.captcha);
        if (!checked.ok) {
          const message =
            checked.reason === 'missing'
              ? '请先完成人机验证'
              : checked.reason === 'expired'
                ? '人机验证过期了，请重新验证'
                : checked.reason === 'replay'
                  ? '这个验证结果用过了，请重新验证'
                  : checked.reason === 'site-missing'
                    ? '人机验证配置有误（站点不存在），请联系管理员'
                    : '人机验证没有通过，请重试';
          throw new AppError(403, checked.reason === 'missing' ? 'CAPTCHA_REQUIRED' : 'CAPTCHA_INVALID', message);
        }
      }
      const user = await verifyLogin(app.db, req.body.email, req.body.password);
      if (!user) {
        // 失败到门槛时直接回「要验证」，登录页据此把组件亮出来，用户下一次提交就带上凭证。
        const needsNow = noteLoginFailure(email, ip);
        if (needsNow) throw new AppError(403, 'CAPTCHA_REQUIRED', '登录失败次数较多，请先完成人机验证');
        throw new AppError(401, 'LOGIN_FAILED', '邮箱或密码不对');
      }
      // 先验密码再说停用：只有拿着正确密码的人才会知道「这个账号被停用了」。
      if (user.disabled_at) throw new AppError(403, 'ACCOUNT_DISABLED', '这个账号已被停用，如有疑问请联系管理员');
      clearLoginFailures(email, ip);
      const token = await createSession(app.db, user.id, app.config.sessionTtlHours, sessionMetaOf(req), { markLogin: true });
      setSessionCookie(reply, token, app.config);
      const ctx = await getSession(app.db, token);
      if (!ctx) throw new AppError(500, 'SESSION_MISSING', '会话数据不完整');
      return toSessionDto(ctx);
    },
  );

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await revokeSession(app.db, token);
    clearSessionCookie(reply);
    return { ok: true as const };
  });

  app.get('/api/v1/auth/me', { preHandler: requireAuth, schema: { response: { 200: SessionDto } } }, async (req) => toSessionDto(authOf(req)));

  // 发邮箱验证码。每个 IP 每小时 10 次；同一个邮箱 60 秒一次的限制在 requestEmailCode 里。
  app.post(
    '/api/v1/auth/email-code',
    {
      schema: { body: RequestEmailCodeBody, response: { 200: RequestEmailCodeDto } },
      config: { rateLimit: { max: EMAIL_CODE_PER_IP_PER_HOUR, timeWindow: '1 hour', errorResponseBuilder: tooManyRequests('验证码发送得太频繁') } },
    },
    async (req) => {
      const outcome = await requestEmailCode(app, { email: req.body.email, purpose: req.body.purpose, inviteCode: req.body.inviteCode }).catch((err: unknown) => {
        if (err instanceof EmailSendFailure) throw emailSendFailed(req, err);
        throw err;
      });
      if (outcome.kind === 'limited') throw new AppError(429, 'TOO_MANY_REQUESTS', `验证码刚发过，请 ${outcome.waitSec} 秒后再试`);
      if (outcome.kind === 'unconfigured') return { ok: true as const, emailRequired: false, resendAfterSec: 0 };
      return { ok: true as const, emailRequired: true, resendAfterSec: EMAIL_CODE_RESEND_SEC };
    },
  );

  app.post(
    '/api/v1/auth/register',
    {
      schema: { body: RegisterBody, response: { 201: SessionDto } },
      config: { rateLimit: { max: REGISTER_PER_IP_PER_MINUTE, timeWindow: '1 minute', errorResponseBuilder: tooManyRequests('注册请求太频繁') } },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      assertEmailLooksValid(email);
      const gate = await checkRegistrationGate(app.db, req.body.inviteCode);
      if (gate) throw new AppError(403, gate, GATE_MESSAGES[gate]);
      if (await findUserByEmail(app.db, email)) throw conflict('EMAIL_TAKEN', '这个邮箱已经注册过了');
      // 邮件服务配置好之后，必须带着邮箱里收到的验证码，证明这个邮箱真的是他的。没配置时只凭邀请码。
      if (app.email.configured) {
        if (req.body.code === undefined) throw codeInvalid('missing');
        const check = await verifyEmailCode(app.db, app.config.masterKey, { email, purpose: 'register', code: req.body.code.trim(), now: new Date() });
        if (!check.ok) throw codeInvalid(check.reason);
      }
      const accountName = req.body.accountName?.trim() || undefined;
      const created = await createUserWithAccount(app.db, { email, password: req.body.password, accountName });
      await audit(app.db, {
        accountId: created.account.id,
        userId: created.user.id,
        action: 'account.register',
        target: created.user.id,
        meta: { email, accountName: created.account.name, emailVerified: app.email.configured },
      });
      const token = await createSession(app.db, created.user.id, app.config.sessionTtlHours, sessionMetaOf(req), { markLogin: true });
      setSessionCookie(reply, token, app.config);
      const ctx = await getSession(app.db, token);
      if (!ctx) throw new AppError(500, 'SESSION_MISSING', '会话数据不完整');
      return reply.code(201).send(toSessionDto(ctx));
    },
  );

  // 忘记密码。不管邮箱有没有注册，对外都一个样：没注册的不发信、发信失败也回 ok，只有限频照常回 429。
  // 否则这个接口就成了「某个邮箱注册了没有」的查询器。
  app.post(
    '/api/v1/auth/forgot-password',
    {
      schema: { body: ForgotPasswordBody, response: { 200: OkDto } },
      config: { rateLimit: { max: EMAIL_CODE_PER_IP_PER_HOUR, timeWindow: '1 hour', errorResponseBuilder: tooManyRequests('请求太频繁') } },
    },
    async (req) => {
      const outcome = await requestEmailCode(app, { email: req.body.email, purpose: 'reset-password' }).catch((err: unknown) => {
        // 邮件没发出去（服务故障）时也回 ok：发信只会发生在邮箱已注册的情况下，这时候报错就等于告诉对方「这个邮箱注册过」。原因写进日志。
        if (!(err instanceof EmailSendFailure)) throw err;
        req.log.error({ err: err.detail }, 'forgot-password email send failed');
        return { kind: 'skipped' } as const;
      });
      // 限频照常回 429：已注册和没注册的邮箱在这条规则下表现一样，不构成泄露；前端还能据此显示倒计时。
      if (outcome.kind === 'limited') throw new AppError(429, 'TOO_MANY_REQUESTS', `验证码刚发过，请 ${outcome.waitSec} 秒后再试`);
      return { ok: true as const };
    },
  );

  // 用邮件里的验证码重置密码。成功后这个用户的所有会话作废（包括正在用的：密码都换了，以前的登录不该还算数）。
  app.post(
    '/api/v1/auth/reset-password',
    {
      schema: { body: ResetPasswordBody, response: { 200: OkDto } },
      config: { rateLimit: { max: RESET_PASSWORD_PER_IP_PER_MINUTE, timeWindow: '1 minute', errorResponseBuilder: tooManyRequests('尝试的次数太多') } },
    },
    async (req) => {
      const email = normalizeEmail(req.body.email);
      const user = await findUserByEmail(app.db, email);
      const check = await verifyEmailCode(app.db, app.config.masterKey, { email, purpose: 'reset-password', code: req.body.code.trim(), now: new Date() });
      // 邮箱没注册、码不对、码过期，对外是同一句话。
      if (!check.ok || !user) throw codeInvalid(check.ok ? 'missing' : check.reason);
      const passwordHash = await hashPassword(req.body.newPassword);
      await app.db.transaction(async (tx) => {
        await setPasswordHash(tx, user.id, passwordHash);
        await revokeUserSessions(tx, user.id);
        await audit(tx, { accountId: user.account_id, userId: user.id, action: 'account.reset_password', target: user.id });
      });
      return { ok: true as const };
    },
  );
};
