import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { CreateListEntryBody, ListEntriesDto, ListEntryDto } from '@mshield/protocol';
import { createListEntry, listEntries, revokeListEntry } from '../modules/lists';
import { authOf, requireAuth } from '../plugins/auth';
import { SiteParams, loadSite } from './helpers';

const EntryParams = Type.Object({
  siteId: Type.String({ minLength: 1, maxLength: 64 }),
  entryId: Type.String({ minLength: 1, maxLength: 64 }),
});

export const listsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/api/v1/sites/:siteId/lists', { preHandler: requireAuth, schema: { params: SiteParams, response: { 200: ListEntriesDto } } }, async (req) => {
    const site = await loadSite(app, authOf(req), req.params.siteId);
    return listEntries(app.db, site.id);
  });

  app.post('/api/v1/sites/:siteId/lists', { preHandler: requireAuth, schema: { params: SiteParams, body: CreateListEntryBody, response: { 201: ListEntryDto } } }, async (req, reply) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const created = await createListEntry(app.db, site, auth.user, req.body);
    app.shield.store.invalidate(site.id);
    return reply.code(201).send(created);
  });

  app.delete('/api/v1/sites/:siteId/lists/:entryId', { preHandler: requireAuth, schema: { params: EntryParams, response: { 200: ListEntryDto } } }, async (req) => {
    const auth = authOf(req);
    const site = await loadSite(app, auth, req.params.siteId);
    const revoked = await revokeListEntry(app.db, site, auth.user, req.params.entryId);
    app.shield.store.invalidate(site.id);
    return revoked;
  });
};
