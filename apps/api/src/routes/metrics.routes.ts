import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { OverviewDto, RangeQuery, SeriesDto, SeriesQuery, TopDto, TopQuery } from '@mshield/protocol';
import { resolveRange } from '../lib/time';
import { getOverview, getSeries, getTop } from '../modules/metrics';
import { effectivePolicy } from '../modules/policies';
import { listSites } from '../modules/sites';
import { authOf, requireAuth } from '../plugins/auth';
import { SiteParams, loadSite } from './helpers';

export const metricsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // 总览：当前账号全部站点的汇总，外加每个站点一行。
  app.get('/api/v1/overview', { preHandler: requireAuth, schema: { querystring: RangeQuery, response: { 200: OverviewDto } } }, async (req) => {
    const auth = authOf(req);
    const range = resolveRange(req.query.from, req.query.to, 24);
    const sites = await listSites(app.db, auth.account.id);
    const withModes = await Promise.all(
      sites.map(async (site) => ({ id: site.id, name: site.name, hostnames: site.hostnames, siteKey: site.site_key, mode: (await effectivePolicy(app.db, site.id)).document.mode })),
    );
    return getOverview(app.db, withModes, range, app.config.egressDailyLimitBytes);
  });

  app.get('/api/v1/sites/:siteId/series', { preHandler: requireAuth, schema: { params: SiteParams, querystring: SeriesQuery, response: { 200: SeriesDto } } }, async (req) => {
    const site = await loadSite(app, authOf(req), req.params.siteId);
    const range = resolveRange(req.query.from, req.query.to, 24);
    return getSeries(app.db, site.id, range, req.query.bucket ?? '1m');
  });

  app.get('/api/v1/sites/:siteId/top', { preHandler: requireAuth, schema: { params: SiteParams, querystring: TopQuery, response: { 200: TopDto } } }, async (req) => {
    const site = await loadSite(app, authOf(req), req.params.siteId);
    const range = resolveRange(req.query.from, req.query.to, 24);
    return getTop(app.db, site.id, req.query.kind, range, req.query.flaggedOnly ?? true, req.query.limit ?? 10);
  });
};
