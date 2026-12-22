import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { AccountDto, ChangePasswordBody, DeleteAccountBody, LogoutOthersDto, OkDto, SessionDto, SessionItemDto, UpdateAccountBody, UpdateAvatarBody } from '@mshield/protocol';
import { notFound } from '../lib/errors';
import { changePassword, deleteOwnAccount, listSessionItems, renameAccount, setAvatar } from '../modules/account';
import { revokeSessionById, revokeUserSessions } from '../modules/auth';
import { authOf, clearSessionCookie, requireAuth } from '../plugins/auth';
import { toSessionDto } from './auth.routes';

/** 登录用户自己管理自己的账号。都要先登录。 */

const SessionParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

export const accountRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.put('/api/v1/account', { preHandler: requireAuth, schema: { body: UpdateAccountBody, response: { 200: AccountDto } } }, async (req) => renameAccount(app.db, authOf(req), req.body.name));

  // 改头像：返回更新后的会话（控制台直接用它刷新右上角的头像）。
  app.put('/api/v1/account/avatar', { preHandler: requireAuth, schema: { body: UpdateAvatarBody, response: { 200: SessionDto } } }, async (req) => {
    const auth = authOf(req);
    const avatar = await setAvatar(app.db, auth, req.body.avatar);
    return toSessionDto({ ...auth, user: { ...auth.user, avatar } });
  });

  // 改密码要验当前密码，收紧一点，免得拿着别人的会话坐在这里试密码。
  app.put(
    '/api/v1/account/password',
    { preHandler: requireAuth, schema: { body: ChangePasswordBody, response: { 200: OkDto } }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req) => {
      await changePassword(app.db, authOf(req), req.body.currentPassword, req.body.newPassword);
      return { ok: true as const };
    },
  );

  app.get('/api/v1/account/sessions', { preHandler: requireAuth, schema: { response: { 200: Type.Array(SessionItemDto) } } }, async (req) => {
    const auth = authOf(req);
    return listSessionItems(app.db, auth.user.id, auth.sessionId);
  });

  // 踢掉一个登录设备。不是自己的会话一律 404，不泄露它存不存在。
  app.delete(
    '/api/v1/account/sessions/:id',
    { preHandler: requireAuth, schema: { params: SessionParams }, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (req) => {
      const removed = await revokeSessionById(app.db, authOf(req).user.id, req.params.id);
      if (!removed) throw notFound('登录会话');
      return { ok: true as const };
    },
  );

  app.post('/api/v1/account/logout-others', { preHandler: requireAuth, schema: { response: { 200: LogoutOthersDto } } }, async (req) => {
    const auth = authOf(req);
    return { revoked: await revokeUserSessions(app.db, auth.user.id, auth.sessionId) };
  });

  // 注销账号：不可恢复，删掉账号、全部站点和数据。所以既要输入邮箱确认，也限了速。
  app.delete(
    '/api/v1/account',
    { preHandler: requireAuth, schema: { body: DeleteAccountBody, response: { 200: OkDto } }, config: { rateLimit: { max: 5, timeWindow: '1 hour' } } },
    async (req, reply) => {
      // 先把攒着的这个账号的事件落库，紧接着整个账号（含事件）一起删掉。不先落库的话，正好在跑的一次落库可能写到删除之后，留下孤儿行。
      await app.shield.recorder.flush().catch(() => undefined);
      const siteIds = await deleteOwnAccount(app.db, authOf(req), req.body.confirmEmail);
      // 站点没了，防护盾内存里关于它们的东西也要清掉，不然最多两秒内还会按老缓存放行。
      dropSitesFromShield(app, siteIds);
      clearSessionCookie(reply);
      return { ok: true as const };
    },
  );
};

/** 站点被删掉之后调用：清掉站点缓存，丢弃还攒在内存里没落库的事件。 */
export function dropSitesFromShield(app: FastifyInstance, siteIds: readonly string[]): void {
  for (const siteId of siteIds) {
    app.shield.store.invalidate(siteId);
    app.shield.recorder.forget(siteId);
  }
}
