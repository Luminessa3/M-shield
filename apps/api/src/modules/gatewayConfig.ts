import type { GatewayConfig, GatewaySiteConfig, ListEntryDto } from '@mshield/protocol';
import type { Queryable } from '../db/db';
import { sha256Hex } from '../lib/crypto';
import { effectivePolicy } from './policies';
import { activeListEntries } from './lists';
import { getOrigin } from './origins';
import { listAllSites } from './sites';
import { getSiteSecrets } from './secrets';

/**
 * 生成网关需要的全量配置：每个站点的主机名、生效策略、有效名单、源站和密钥明文。
 * 只有带内部令牌的请求能拿到。revision 是内容的哈希，内容不变它就不变。
 * 被系统管理员暂停的站点不在里面（和删掉的站点一样对待）：暂停的站点不该再被任何网关防护或转发。
 */
export async function buildGatewayConfig(db: Queryable, masterKey: Buffer): Promise<GatewayConfig> {
  const sites = await listAllSites(db);
  const out: GatewaySiteConfig[] = [];
  for (const site of sites) {
    const policy = await effectivePolicy(db, site.id);
    const lists: ListEntryDto[] = await activeListEntries(db, site.id);
    const origin = await getOrigin(db, site.id);
    const secrets = await getSiteSecrets(db, masterKey, site.id);
    out.push({
      siteId: site.id,
      hostnames: site.hostnames,
      mode: policy.document.mode,
      policy: policy.document,
      policyVersion: policy.version,
      lists,
      origin: origin ? { url: origin.url, requireSignature: origin.require_signature } : null,
      secrets,
    });
  }
  // sites 已按 id 排序，序列化结果是稳定的，可以直接拿来做哈希。
  return { revision: sha256Hex(JSON.stringify(out)), generatedAt: new Date().toISOString(), sites: out };
}
