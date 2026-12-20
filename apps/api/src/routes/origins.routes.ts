import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { OriginCheckResult, OriginSecretDto, RotateOriginKeyResult, SiteDto, UpdateOriginBody } from '@mshield/protocol';
import { audit } from '../lib/audit';
import { invalid, notFound } from '../lib/errors';
import { checkOrigin, getOrigin, insertOrigin, prepareOrigin, updateOriginKeyId, updateOriginRow } from '../modules/origins';
import { getSiteSecrets, rotateSiteSecret } from '../modules/secrets';
import { authOf, requireAuth } from '../plugins/auth';
import { SiteParams, loadSite, siteDto } from './helpers';

const UpdateOriginResult = Type.Object({
  site: SiteDto,
  /** 只在第一次给站点配置源站时返回，因为那时密钥还没给任何人看过。 */
  originSecret: Type.Optional(OriginSecretDto),
});

export const originRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // 新增或修改源站地址。
  app.put('/api/v1/sites/:siteId/origin', { preHandler: requireAuth, schema: { params: SiteParams, body: UpdateOriginBody, response: { 200: UpdateOriginResult } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const existing = await getOrigin(app.db, site.id);
    const url = req.body.url ?? existing?.url;
    if (!url) throw invalid('请填写源站地址');
    // 域名解析放在事务外做。
    const prepared = await prepareOrigin(
      { url, requireSignature: req.body.requireSignature ?? existing?.require_signature, kind: existing?.kind },
      app.config,
    );
    let originSecret: OriginSecretDto | undefined;
    await app.db.transaction(async (tx) => {
      if (existing) {
        await updateOriginRow(tx, site.id, { url: prepared.url, requireSignature: prepared.requireSignature, kind: prepared.kind });
      } else {
        // 第一次配置源站：轮换一把新密钥，并把明文交给用户去装中间件。
        const rotated = await rotateSiteSecret(tx, app.config.masterKey, site.id, 'origin');
        await insertOrigin(tx, site.id, prepared, rotated.keyId);
        originSecret = rotated;
      }
      await audit(tx, {
        accountId: site.account_id,
        userId: auth.user.id,
        siteId: site.id,
        action: 'origin.update',
        target: site.id,
        meta: { url: prepared.url, requireSignature: prepared.requireSignature, created: !existing },
      });
    });
    app.shield.store.invalidate(site.id);
    return { site: await siteDto(app, await loadSite(app, auth, site.id)), ...(originSecret ? { originSecret } : {}) };
  });

  // 轮换回源签名的密钥。旧密钥立刻作废，所以要先在新密钥可用之后再改源站的配置。
  app.post('/api/v1/sites/:siteId/origin/rotate-key', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: RotateOriginKeyResult } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const origin = await getOrigin(app.db, site.id);
    if (!origin) throw notFound('源站');
    const rotated = await app.db.transaction(async (tx) => {
      const result = await rotateSiteSecret(tx, app.config.masterKey, site.id, 'origin');
      await updateOriginKeyId(tx, site.id, result.keyId);
      await audit(tx, { accountId: site.account_id, userId: auth.user.id, siteId: site.id, action: 'origin.rotate_key', target: result.keyId });
      return result;
    });
    app.shield.store.invalidate(site.id);
    return rotated;
  });

  // 连通性检测 + 绕过测试。
  app.post('/api/v1/sites/:siteId/origin/check', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: OriginCheckResult } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const origin = await getOrigin(app.db, site.id);
    if (!origin) throw notFound('源站');
    const secrets = await getSiteSecrets(app.db, app.config.masterKey, site.id);
    return checkOrigin(origin, secrets.origin, origin.key_id);
  });
};
