import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { EventDto, EventListQuery, EventPageDto } from '@mshield/protocol';
import { getEvent, listEvents, lookupIp } from '../modules/events';
import { listSites } from '../modules/sites';
import { authOf, requireAuth } from '../plugins/auth';
import { SiteParams, loadSite } from './helpers';

const EventParams = Type.Object({
  siteId: Type.String({ minLength: 1, maxLength: 64 }),
  eventId: Type.String({ pattern: '^\\d{1,20}$' }),
});

const IpParams = Type.Object({ ip: Type.String({ minLength: 1, maxLength: 64 }) });

const IpLookupResult = Type.Object({
  ip: Type.String(),
  prefix: Type.Union([Type.String(), Type.Null()]),
  reputation: Type.Union([
    Type.Object(
      {
        score: Type.Integer(),
        failed: Type.Integer(),
        passed: Type.Integer(),
        blocked: Type.Integer(),
        updatedAt: Type.String({ format: 'date-time' }),
      },
      { additionalProperties: false },
    ),
    Type.Null(),
  ]),
  events24h: Type.Integer(),
  blocked24h: Type.Integer(),
});

export const eventsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/api/v1/sites/:siteId/events', { preHandler: requireAuth, schema: { params: SiteParams, querystring: EventListQuery, response: { 200: EventPageDto } } }, async (req) => {
    const site = await loadSite(app, authOf(req), req.params.siteId);
    return listEvents(app.db, site.id, req.query);
  });

  app.get('/api/v1/sites/:siteId/events/:eventId', { preHandler: requireAuth, schema: { params: EventParams, response: { 200: EventDto } } }, async (req) => {
    const site = await loadSite(app, authOf(req), req.params.siteId);
    return getEvent(app.db, site.id, req.params.eventId);
  });

  // IP 查询工具：信誉和最近 24 小时的行为，范围是当前账号的全部站点。
  app.get('/api/v1/ips/:ip', { preHandler: requireAuth, schema: { params: IpParams, response: { 200: IpLookupResult } } }, async (req) => {
    const auth = authOf(req);
    const sites = await listSites(app.db, auth.account.id);
    return lookupIp(app.db, { siteIds: sites.map((s) => s.id) }, req.params.ip);
  });
};
