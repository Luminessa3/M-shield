import { createHmac } from 'node:crypto';
import type { ListEntryDto, PolicyDocument } from '@mshield/protocol';
import { normalizePolicyDocument } from '@mshield/protocol';
import type { Db, Queryable } from '../db/db';
import { effectivePolicy } from '../modules/policies';
import { activeListEntries } from '../modules/lists';
import { getOrigin, type OriginRow } from '../modules/origins';
import { getSiteByKey, getSiteBySlug, getSiteInternal, isSitePaused, listAllSites, type SiteWithState } from '../modules/sites';
import { getSiteSecrets } from '../modules/secrets';

/**
 * 防护盾在处理请求时需要的站点信息：站点本身、生效的策略、名单、源站、密钥。
 * 每个请求都要用，所以放在内存里缓存一小段时间。实例休眠或重启后缓存没了也不要紧，下次请求重新加载。
 * 控制台改了策略、名单、源站或密钥之后要调 invalidate()，不然最多几秒后才生效。
 */
export interface SiteRuntime {
  site: SiteWithState;
  policy: PolicyDocument;
  policyVersion: number;
  lists: ListEntryDto[];
  origin: OriginRow | null;
  /** 站点密钥。签发令牌；客户的后端用它校验。 */
  secret: string;
  /** 签发工作量证明用的密钥，不对外。 */
  powKey: string;
  /** 回源签名的密钥，不对外。 */
  originKey: string;
  /** 封装交互题答案用的密钥，不对外。由主密钥派生，不落库。 */
  puzzleKey: Buffer;
  /**
   * 被系统管理员暂停了。暂停的站点一律按「没有开启防护」处理：整站代理回 403，取题、交卷、校验凭证都回 site-disabled。
   * 这件事在接口入口处拦（api.ts、plugin.ts），引擎本身不用知道。
   */
  paused: boolean;
}

const TTL_MS = 2_000;

export class SiteStore {
  /** 加载中的 promise 也缓存，同一个站点的并发请求只查一次库。 */
  private readonly cache = new Map<string, { at: number; loaded: Promise<SiteRuntime> }>();

  constructor(
    private readonly db: Queryable,
    private readonly masterKey: Buffer,
  ) {}

  async bySiteKey(siteKey: string): Promise<SiteRuntime | null> {
    const site = await getSiteByKey(this.db, siteKey);
    return site ? this.load(site) : null;
  }

  async bySlug(slug: string): Promise<SiteRuntime | null> {
    const site = await getSiteBySlug(this.db, slug);
    return site ? this.load(site) : null;
  }

  async bySiteId(siteId: string): Promise<SiteRuntime | null> {
    const site = await getSiteInternal(this.db, siteId);
    return site ? this.load(site) : null;
  }

  /** 把全部站点加载一遍，刷新缓存。启动时和定时调用。暂停的站点也加载：请求进来时要靠它知道「这个站被暂停了」。返回加载成功的站点数。 */
  async refreshAll(): Promise<number> {
    const sites = await listAllSites(this.db, { includePaused: true });
    const fresh = new Map<string, Promise<SiteRuntime>>();
    for (const site of sites) {
      try {
        fresh.set(site.id, Promise.resolve(await this.fetch(site)));
      } catch (err) {
        // 单个站点坏了不影响别的站点。
        console.error(JSON.stringify({ level: 'error', msg: 'load site runtime failed', siteId: site.id, err: err instanceof Error ? err.message : String(err) }));
      }
    }
    const now = Date.now();
    this.cache.clear();
    for (const [id, loaded] of fresh) this.cache.set(id, { at: now, loaded });
    return fresh.size;
  }

  /** 配置变了之后调用。不传 siteId 表示全部清掉。 */
  invalidate(siteId?: string): void {
    if (siteId) this.cache.delete(siteId);
    else this.cache.clear();
  }

  /**
   * 站点行是每次请求刚从库里读出来的，缓存里的其它信息最多晚两秒。
   * 暂停标记单独盯一下：只要它和缓存里的不一样就重新加载，这样管理员暂停或恢复一个站点不用等缓存过期，也不依赖调用方记得 invalidate。
   */
  private async load(site: SiteWithState): Promise<SiteRuntime> {
    const paused = isSitePaused(site);
    const cached = this.cache.get(site.id);
    if (cached && Date.now() - cached.at < TTL_MS) {
      const loaded = await cached.loaded.catch(() => null);
      if (loaded && loaded.paused === paused) return loaded;
    }
    const loaded = this.fetch(site);
    this.cache.set(site.id, { at: Date.now(), loaded });
    // 加载失败不留缓存，下次请求重试。
    loaded.catch(() => this.cache.delete(site.id));
    return loaded;
  }

  private async fetch(site: SiteWithState): Promise<SiteRuntime> {
    const [policy, lists, origin, secrets] = await Promise.all([
      effectivePolicy(this.db, site.id),
      activeListEntries(this.db, site.id),
      getOrigin(this.db, site.id),
      getSiteSecrets(this.db, this.masterKey, site.id),
    ]);
    return {
      site,
      policy: normalizePolicyDocument(policy.document),
      policyVersion: policy.version,
      lists,
      origin,
      secret: secrets.token,
      powKey: secrets.pow,
      originKey: secrets.origin,
      puzzleKey: createHmac('sha256', this.masterKey).update(`puzzle:${site.id}`).digest(),
      paused: isSitePaused(site),
    };
  }
}
