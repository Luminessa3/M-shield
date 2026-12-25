import { signal, type Signal } from './types';

/**
 * 跨站点的访客信誉（零预算版）：同一个访客在**任意站点**上的验证失败 / 取题次数，汇总成一个风险分。
 *
 * 商业产品（Turnstile / hCaptcha）靠的是「全网数据」：同一个 IP 在别家站点的表现也算进来。我们没有那个规模，
 * 但我们有「同一个访客在多个站点之间的表现」——只要站点数大于 1 就有意义，尤其是：
 *   - 同一批肉鸡 / 打码平台把同一个 IP 段轮流用在多个受保护站点上；
 *   - 同一个脚本在 A 站点连错三次，换到 B 站点接着刷（以前每个站点各算各的，换了站就清零）。
 *
 * 三条边界，写在这里也写进文档：
 *   1. **单进程内存实现**：进程重启、实例休眠、多实例部署都会丢。丢了只会「少加分」，不会误伤。
 *   2. **不打码不落库**：键是 UA 哈希 + 网段（不含原始 IP），值只是时间戳数组，重启即忘。
 *   3. **只加分不拦人**：命中给 25 分（默认拒绝阈值 90），必须和其他信号叠加才有处置。
 *
 * 键的构成和令牌绑定一致（UA 哈希 + 网段）：同一台设备换了 IP 段就不算同一个访客，同一栋楼里不同设备也不算同一个。
 */

/** 统计窗口：10 分钟。和「连错三次」的失败计窗口相比更短，反应更快。 */
export const REP_WINDOW_MS = 10 * 60_000;
/** 窗口内失败到这个次数就算「批量刷验证」的嫌疑。 */
export const REP_FAIL_THRESHOLD = 3;
/** 命中时加多少分。 */
export const REP_FARM_WEIGHT = 25;
/** 窗口内取题到这个次数就算「取题过快」（和策略里的取题速率阈值默认值一致）。 */
export const REP_REQUEST_THRESHOLD = 20;
/** 取题过快加多少分。 */
export const REP_RATE_WEIGHT = 15;

export interface ReputationCounts {
  /** 窗口内的验证失败次数（任意站点）。 */
  fails: number;
  /** 窗口内的取题次数（任意站点）。 */
  requests: number;
}

interface Entry {
  fails: number[];
  requests: number[];
}

export interface ReputationOptions {
  windowMs?: number;
  /** 最多保留多少访客。超出时先清理过期项，还超就按「最久没动过」淘汰。 */
  maxEntries?: number;
  /** 每个访客每种事件最多记多少条时间戳（只影响计数上限，正常访客一窗口内远到不了）。 */
  maxEvents?: number;
  /** 取当前时间。测试注入用。 */
  now?: () => number;
}

/**
 * 一个进程内存里的信誉表。没有 I/O、没有定时器：过期数据在**读写时**顺手清理（惰性），
 * 这样不会为了「清理」拉起一个后台任务，也不会在空闲时白跑 CPU。
 */
export class VisitorReputation {
  private readonly entries = new Map<string, Entry>();
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly maxEvents: number;
  private readonly now: () => number;

  constructor(opts: ReputationOptions = {}) {
    this.windowMs = Math.max(1_000, opts.windowMs ?? REP_WINDOW_MS);
    this.maxEntries = Math.max(16, opts.maxEntries ?? 50_000);
    this.maxEvents = Math.max(4, opts.maxEvents ?? 64);
    this.now = opts.now ?? Date.now;
  }

  /** 记一次事件，返回该访客在本窗口内这一类事件的次数。 */
  private note(key: string, kind: 'fail' | 'request', at: number): number {
    const entry = this.entries.get(key) ?? { fails: [], requests: [] };
    // 先按窗口裁掉旧的。裁剪和写入在同一个同步块里：JS 单线程，不会和别的请求交错。
    const floor = at - this.windowMs;
    const list = kind === 'fail' ? entry.fails : entry.requests;
    while (list.length > 0 && list[0]! < floor) list.shift();
    list.push(at);
    // 单个访客的事件数封顶：窗口里超过 maxEvents 次时把最早的挤掉，内存不会因为一个刷子无限长。
    if (list.length > this.maxEvents) list.splice(0, list.length - this.maxEvents);
    entry.fails = entry.fails.filter((t) => t >= floor);
    entry.requests = entry.requests.filter((t) => t >= floor);
    // 重新插入到 Map 末尾：Map 的插入顺序就是「最久没动过」的顺序，淘汰时删第一个。
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) this.evict();
    return list.length;
  }

  /** 记一次验证失败。返回窗口内的失败次数。 */
  noteFailure(key: string, at = this.now()): number {
    return this.note(key, 'fail', at);
  }

  /** 记一次取题。返回窗口内的取题次数。 */
  noteRequest(key: string, at = this.now()): number {
    return this.note(key, 'request', at);
  }

  /** 读当前计数（不写）。过期的条目会被清掉。 */
  count(key: string, at = this.now()): ReputationCounts {
    const entry = this.entries.get(key);
    if (!entry) return { fails: 0, requests: 0 };
    const floor = at - this.windowMs;
    const fails = entry.fails.filter((t) => t >= floor).length;
    const requests = entry.requests.filter((t) => t >= floor).length;
    if (fails === 0 && requests === 0) this.entries.delete(key);
    return { fails, requests };
  }

  /** 验证通过了：把这个访客的失败记录清掉（不能因为一次连错就长期背标签）。 */
  forgive(key: string): void {
    const entry = this.entries.get(key);
    if (entry) entry.fails = [];
  }

  /** 清掉所有已经过期的条目，返回清掉的条数。定时任务可以调它（不调也不会涨）。 */
  sweep(at = this.now()): number {
    const floor = at - this.windowMs;
    let removed = 0;
    for (const [key, entry] of this.entries) {
      entry.fails = entry.fails.filter((t) => t >= floor);
      entry.requests = entry.requests.filter((t) => t >= floor);
      if (entry.fails.length === 0 && entry.requests.length === 0) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** 全部清空（测试用；也可以在紧急模式下当「重置信誉」用）。 */
  reset(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  /** 超过上限：先清理过期项，还超就淘汰最久没动过的。 */
  private evict(): void {
    this.sweep();
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/** 信誉键：UA 哈希 + 网段。和令牌绑定的粒度一致。 */
export function reputationKey(prefix: string | null, uaHash: string): string {
  return `${uaHash}|${prefix ?? 'unknown'}`;
}

/**
 * 信誉计数对应的信号。
 * 两个都留在列表里（不命中时 hit=false），控制台能看出查过了。
 */
export function reputationSignals(counts: ReputationCounts, opts: { failThreshold?: number; requestThreshold?: number } = {}): Signal[] {
  const failThreshold = opts.failThreshold ?? REP_FAIL_THRESHOLD;
  const requestThreshold = opts.requestThreshold ?? REP_REQUEST_THRESHOLD;
  const farm = counts.fails >= failThreshold;
  const fast = counts.requests >= requestThreshold;
  return [
    signal('rep.farm', REP_FARM_WEIGHT, farm, farm ? `这个访客 10 分钟内在各站点一共验证失败 ${counts.fails} 次（阈值 ${failThreshold}）` : undefined),
    signal('rep.rate', REP_RATE_WEIGHT, fast, fast ? `这个访客 10 分钟内在各站点一共取题 ${counts.requests} 次（阈值 ${requestThreshold}）` : undefined),
  ];
}
