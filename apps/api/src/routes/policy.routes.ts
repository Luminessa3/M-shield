import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { ImpactDto, PolicyStateDto, PolicyVersionDto, SavePolicyBody } from '@mshield/protocol';
import { getImpact, getPolicyState, listPolicyVersions, rollbackPolicy, savePolicy } from '../modules/policies';
import { authOf, requireAuth } from '../plugins/auth';
import { SiteParams, loadSite } from './helpers';

const RollbackBody = Type.Object({
  version: Type.Integer({ minimum: 1 }),
  note: Type.Optional(Type.String({ maxLength: 200 })),
});

const ImpactQuery = Type.Object({
  hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 168 })),
});

export const policyRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/api/v1/sites/:siteId/policy', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: PolicyStateDto } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    return getPolicyState(app.db, site.id);
  });

  app.put('/api/v1/sites/:siteId/policy', { preHandler: requireAuth, schema: { params: SiteParams, body: SavePolicyBody, response: { 200: PolicyStateDto } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const result = await savePolicy(app.db, site, auth.user, req.body);
    app.shield.store.invalidate(site.id);
    return result;
  });

  app.post('/api/v1/sites/:siteId/policy/rollback', { preHandler: requireAuth, schema: { params: SiteParams, body: RollbackBody, response: { 200: PolicyStateDto } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const result = await rollbackPolicy(app.db, site, auth.user, req.body.version, req.body.note);
    app.shield.store.invalidate(site.id);
    return result;
  });

  app.get('/api/v1/sites/:siteId/policy/versions', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: Type.Array(PolicyVersionDto) } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    return listPolicyVersions(app.db, site.id);
  });

  // 观察模式的影响预览。
  app.get('/api/v1/sites/:siteId/policy/impact', { preHandler: requireAuth, schema: { params: SiteParams, querystring: ImpactQuery, response: { 200: ImpactDto } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    return getImpact(app.db, site.id, req.query.hours ?? 24);
  });
};
