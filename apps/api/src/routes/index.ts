import type { FastifyInstance } from 'fastify';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { accountRoutes } from './account.routes';
import { adminRoutes } from './admin.routes';
import { authRoutes } from './auth.routes';
import { eventsRoutes } from './events.routes';
import { integrationRoutes } from './integration.routes';
import { internalRoutes } from './internal.routes';
import { listsRoutes } from './lists.routes';
import { metaRoutes } from './meta.routes';
import { metricsRoutes } from './metrics.routes';
import { originRoutes } from './origins.routes';
import { policyRoutes } from './policy.routes';
import { sitesRoutes } from './sites.routes';

export const ROUTES: FastifyPluginAsyncTypebox[] = [
  metaRoutes,
  authRoutes,
  accountRoutes,
  adminRoutes,
  sitesRoutes,
  policyRoutes,
  listsRoutes,
  eventsRoutes,
  metricsRoutes,
  originRoutes,
  integrationRoutes,
  internalRoutes,
];

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  for (const route of ROUTES) {
    await app.register(route);
  }
}
