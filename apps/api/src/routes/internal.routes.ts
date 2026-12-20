import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { GatewayConfig, IngestBatchBody, IngestResult } from '@mshield/protocol';
import { notFound } from '../lib/errors';
import { ingestEvents } from '../modules/events';
import { buildGatewayConfig } from '../modules/gatewayConfig';
import { getSiteInternal } from '../modules/sites';
import { requireInternal } from '../plugins/auth';

/**
 * 网关专用的内部接口。不走登录会话，只认 Bearer 内部令牌。
 * 约定：路径都以 /internal/ 开头，这样会话解析的钩子会跳过它们。
 */
export const internalRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.post('/internal/v1/events/batch', { preHandler: requireInternal, schema: { body: IngestBatchBody, response: { 200: IngestResult } } }, async (req) => {
    const site = await getSiteInternal(app.db, req.body.siteId);
    if (!site) throw notFound('站点');
    return { accepted: await ingestEvents(app.db, site.id, req.body.events) };
  });

  app.get('/internal/v1/gateway/config', { preHandler: requireInternal, schema: { response: { 200: GatewayConfig } } }, async () =>
    buildGatewayConfig(app.db, app.config.masterKey),
  );

  app.get('/internal/v1/health', { preHandler: requireInternal }, async () => ({ ok: true as const, database: app.db.mode }));
};
