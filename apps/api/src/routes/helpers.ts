import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { SiteDto } from '@mshield/protocol';
import { toOriginDto } from '../modules/origins';
import { getOrigin } from '../modules/origins';
import { effectivePolicy } from '../modules/policies';
import { getSite, toSiteDto, type SiteWithState } from '../modules/sites';
import type { AuthContext } from '../modules/auth';

export const SiteParams = Type.Object({ siteId: Type.String({ minLength: 1, maxLength: 64 }) });

/** 按当前登录账号取站点。不是这个账号的站点一律 404，不泄露它是否存在。 */
export async function loadSite(app: FastifyInstance, auth: AuthContext, siteId: string): Promise<SiteWithState> {
  return getSite(app.db, auth.account.id, siteId);
}

/** 站点的对外表示。模式取自当前生效的策略版本。 */
export async function siteDto(app: FastifyInstance, site: SiteWithState): Promise<SiteDto> {
  const [policy, origin] = await Promise.all([effectivePolicy(app.db, site.id), getOrigin(app.db, site.id)]);
  return toSiteDto(site, toOriginDto(origin), policy.document.mode);
}
