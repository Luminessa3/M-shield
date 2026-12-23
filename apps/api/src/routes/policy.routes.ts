import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { ImpactDto, PolicyStateDto, PolicyVersionDto, SavePolicyBody } from '@mshield/protocol';
import { AppError } from '../lib/errors';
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

  app.put(
    '/api/v1/sites/:siteId/policy',
    {
      preHandler: requireAuth,
      schema: { params: SiteParams, body: SavePolicyBody, response: { 200: PolicyStateDto } },
      // 请求体可以不直接放 document，改放 documentBase64（策略文档的 JSON 经 base64 编码）。在这里解开、换成 document，
      // 再由上面的 schema 做完整的校验，后面的代码不用改。
      // 为什么要这么绕一下：平台边缘的防火墙会检查请求体，里面有「敏感路径」就当成攻击直接拦掉（空响应体的 403）；
      // 而策略里的蜜罐路径正是这类字符串，所以 2026-12-22 之前线上一直存不了策略。编码之后边缘看不到内容。
      preValidation: async (req) => {
        const raw = req.body;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
        const body = raw as Record<string, unknown>;
        if (body.document === undefined && typeof body.documentBase64 === 'string') {
          let document: unknown;
          try {
            document = JSON.parse(Buffer.from(body.documentBase64, 'base64').toString('utf8'));
          } catch {
            throw new AppError(400, 'INVALID_DOCUMENT_BASE64', '策略文档的编码不对，解不开。请刷新页面后重试');
          }
          if (typeof document !== 'object' || document === null || Array.isArray(document)) throw new AppError(400, 'INVALID_DOCUMENT_BASE64', '策略文档的编码不对，解开后不是一个对象');
          delete body.documentBase64;
          body.document = document;
        }
        // 旧版控制台（浏览器缓存里的构建）保存策略时不会带之后新增的字段。规则表是 2026-12 加的：
        // 缺它就补成空数组，免得旧页面一点保存就 400；其它新增字段的默认值走 normalizePolicyDocument 那一套。
        const doc = body.document;
        if (typeof doc === 'object' && doc !== null && !Array.isArray(doc) && (doc as Record<string, unknown>).rules === undefined) {
          (doc as Record<string, unknown>).rules = [];
        }
      },
    },
    async (req) => {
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
