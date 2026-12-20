import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { CreateSiteBody, CreateSiteResult, RotateSiteKeyResult, SiteDto, SiteKeysDto, UpdateSiteBody } from '@mshield/protocol';
import { audit } from '../lib/audit';
import { createSite, deleteSite, listSites, updateSite } from '../modules/sites';
import { getSecretKeyId, rotateSiteSecret } from '../modules/secrets';
import { authOf, requireAuth } from '../plugins/auth';
import { SiteParams, loadSite, siteDto } from './helpers';

export const sitesRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/api/v1/sites', { preHandler: requireAuth, schema: { response: { 200: Type.Array(SiteDto) } } }, async (req) => {
    const auth = authOf(req);
    const sites = await listSites(app.db, auth.account.id);
    return Promise.all(sites.map((site) => siteDto(app, site)));
  });

  app.post('/api/v1/sites', { preHandler: requireAuth, schema: { body: CreateSiteBody, response: { 201: CreateSiteResult } } }, async (req, reply) => {
    const auth = authOf(req);
    const result = await createSite({ db: app.db, config: app.config, accountId: auth.account.id, userId: auth.user.id, body: req.body });
    return reply.code(201).send(result);
  });

  app.get('/api/v1/sites/:siteId', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: SiteDto } } }, async (req) => {
    const auth = authOf(req);
    return siteDto(app, await loadSite(app, auth, req.params.siteId));
  });

  app.patch('/api/v1/sites/:siteId', { preHandler: requireAuth, schema: { params: SiteParams, body: UpdateSiteBody, response: { 200: SiteDto } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    await updateSite({ db: app.db, accountId: auth.account.id, userId: auth.user.id, site, body: req.body });
    app.shield.store.invalidate(site.id);
    return siteDto(app, await loadSite(app, auth, req.params.siteId));
  });

  app.delete('/api/v1/sites/:siteId', { preHandler: requireAuth, schema: { params: SiteParams }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    await deleteSite(app.db, site, auth.user.id);
    app.shield.store.invalidate(site.id);
    return reply.code(204).send();
  });

  // 站点密钥的公开信息：siteKey 和当前密钥的编号。密钥本身只在建站和轮换时给。
  app.get('/api/v1/sites/:siteId/keys', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: SiteKeysDto } } }, async (req) => {
    const site = await loadSite(app, authOf(req), req.params.siteId);
    const keyId = await getSecretKeyId(app.db, site.id, 'token');
    if (!keyId) throw new Error(`站点 ${site.id} 缺少站点密钥`);
    return { siteKey: site.site_key, keyId, keyCreatedAt: site.created_at.toISOString() };
  });

  // 轮换站点密钥。旧密钥立刻作废：所有已签发的通行令牌和表单凭证都验不过了，网站后端要同步换成新密钥。
  app.post('/api/v1/sites/:siteId/keys/rotate', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: RotateSiteKeyResult } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const rotated = await app.db.transaction(async (tx) => {
      const result = await rotateSiteSecret(tx, app.config.masterKey, site.id, 'token');
      await audit(tx, { accountId: site.account_id, userId: auth.user.id, siteId: site.id, action: 'site.rotate_key', target: result.keyId });
      return result;
    });
    app.shield.store.invalidate(site.id);
    return { siteKey: site.site_key, keyId: rotated.keyId, secret: rotated.secret };
  });
};
