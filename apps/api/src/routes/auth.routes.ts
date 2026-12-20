import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { LoginBody, SessionDto } from '@mshield/protocol';
import { AppError } from '../lib/errors';
import { createSession, revokeSession, verifyLogin, type AuthContext } from '../modules/auth';
import { SESSION_COOKIE, authOf, clearSessionCookie, requireAuth, setSessionCookie } from '../plugins/auth';

function toSessionDto(auth: AuthContext): SessionDto {
  return {
    user: { id: auth.user.id, email: auth.user.email, role: auth.user.role },
    account: { id: auth.account.id, name: auth.account.name, createdAt: auth.account.created_at.toISOString() },
  };
}

export const authRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // 登录接口单独收紧限速。
  app.post(
    '/api/v1/auth/login',
    {
      schema: { body: LoginBody, response: { 200: SessionDto } },
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const user = await verifyLogin(app.db, req.body.email, req.body.password);
      if (!user) throw new AppError(401, 'LOGIN_FAILED', '邮箱或密码不对');
      const token = await createSession(app.db, user.id, app.config.sessionTtlHours);
      setSessionCookie(reply, token, app.config);
      const { rows } = await app.db.query<{ name: string; created_at: Date }>('SELECT name, created_at FROM accounts WHERE id = $1', [user.account_id]);
      const account = rows[0];
      if (!account) throw new AppError(500, 'ACCOUNT_MISSING', '账号数据不完整');
      return toSessionDto({
        user: { id: user.id, account_id: user.account_id, email: user.email, role: user.role, created_at: user.created_at },
        account: { id: user.account_id, name: account.name, created_at: account.created_at },
        sessionId: '',
      });
    },
  );

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await revokeSession(app.db, token);
    clearSessionCookie(reply);
    return { ok: true as const };
  });

  app.get('/api/v1/auth/me', { preHandler: requireAuth, schema: { response: { 200: SessionDto } } }, async (req) => toSessionDto(authOf(req)));
};
