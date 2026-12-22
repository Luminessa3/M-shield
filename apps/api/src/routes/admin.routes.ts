import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import {
  AdminCreateUserBody,
  AdminCreateUserDto,
  AdminPauseSiteBody,
  AdminResetPasswordDto,
  AdminSettingsDto,
  AdminSiteDto,
  AdminSitePageDto,
  AdminStatsDto,
  AdminUpdateSettingsBody,
  AdminUpdateUserBody,
  AdminUserDto,
  AdminUserPageDto,
} from '@mshield/protocol';
import {
  adminActorOf,
  adminCreateUser,
  adminDeleteUser,
  adminResetPassword,
  adminSetSitePaused,
  adminStats,
  adminUpdateSettings,
  adminUpdateUser,
  listSitesForAdmin,
  listUsersForAdmin,
  normalizePage,
  toAdminSettingsDto,
} from '../modules/admin';
import { getPlatformSettings } from '../modules/platform';
import { authOf, requireAdmin } from '../plugins/auth';
import { dropSitesFromShield } from './account.routes';

/** 系统管理后台的接口。全部要先登录、并且是系统管理员（见 requireAdmin）。 */

const AdminParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

const AdminListQuery = Type.Object({
  query: Type.Optional(Type.String({ maxLength: 100 })),
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
  pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

export const adminRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // ---------- 用户 ----------

  app.get('/api/v1/admin/users', { preHandler: requireAdmin, schema: { querystring: AdminListQuery, response: { 200: AdminUserPageDto } } }, async (req) => listUsersForAdmin(app.db, normalizePage(req.query)));

  app.post('/api/v1/admin/users', { preHandler: requireAdmin, schema: { body: AdminCreateUserBody, response: { 201: AdminCreateUserDto } } }, async (req, reply) =>
    reply.code(201).send(await adminCreateUser(app.db, adminActorOf(authOf(req).user), req.body)),
  );

  app.patch('/api/v1/admin/users/:id', { preHandler: requireAdmin, schema: { params: AdminParams, body: AdminUpdateUserBody, response: { 200: AdminUserDto } } }, async (req) =>
    adminUpdateUser(app.db, adminActorOf(authOf(req).user), req.params.id, req.body),
  );

  app.post('/api/v1/admin/users/:id/reset-password', { preHandler: requireAdmin, schema: { params: AdminParams, response: { 200: AdminResetPasswordDto } }, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) =>
    adminResetPassword(app.db, adminActorOf(authOf(req).user), req.params.id),
  );

  app.delete('/api/v1/admin/users/:id', { preHandler: requireAdmin, schema: { params: AdminParams }, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    // 和用户自己注销一样：先让攒着的事件落库，再连账号一起删，最后清掉防护盾的内存缓存。
    await app.shield.recorder.flush().catch(() => undefined);
    const siteIds = await adminDeleteUser(app.db, adminActorOf(authOf(req).user), req.params.id);
    dropSitesFromShield(app, siteIds);
    return reply.code(204).send();
  });

  // ---------- 站点 ----------

  app.get('/api/v1/admin/sites', { preHandler: requireAdmin, schema: { querystring: AdminListQuery, response: { 200: AdminSitePageDto } } }, async (req) => listSitesForAdmin(app.db, normalizePage(req.query)));

  app.post('/api/v1/admin/sites/:id/pause', { preHandler: requireAdmin, schema: { params: AdminParams, body: AdminPauseSiteBody, response: { 200: AdminSiteDto } } }, async (req) => {
    const site = await adminSetSitePaused(app.db, adminActorOf(authOf(req).user), req.params.id, req.body.paused);
    // 站点缓存立刻清掉：暂停要马上生效，不能等两秒的缓存过期。
    app.shield.store.invalidate(site.id);
    return site;
  });

  // ---------- 概况与设置 ----------

  app.get('/api/v1/admin/stats', { preHandler: requireAdmin, schema: { response: { 200: AdminStatsDto } } }, async () => adminStats(app.db));

  app.get('/api/v1/admin/settings', { preHandler: requireAdmin, schema: { response: { 200: AdminSettingsDto } } }, async () => toAdminSettingsDto(await getPlatformSettings(app.db)));

  app.put('/api/v1/admin/settings', { preHandler: requireAdmin, schema: { body: AdminUpdateSettingsBody, response: { 200: AdminSettingsDto } } }, async (req) =>
    adminUpdateSettings(app.db, adminActorOf(authOf(req).user), req.body),
  );
};
