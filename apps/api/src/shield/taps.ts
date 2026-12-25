/**
 * 逐击上报的到达时刻（服务端的证据）。
 *
 * 页面每点一下，可以单独调一次 POST /shield/api/v1/captcha/tap。服务端在这里记下「这道题的第 seq 次点击是什么时候到的」。
 * 交卷时把它和客户端上报的 clicks 对照（见 shield-core 的 clickarrivals.ts），就能发现「时间轴是编的」。
 *
 * 为什么放内存而不是数据库：这是**热路径**（每次点击一次请求），一个题目的点击记录最多活一分钟。
 * 放进数据库要多一次往返，而且这些数据没有保留价值。代价是：
 *   - 进程重启 / 实例休眠会丢：丢了等于「没上报」，按「没证据」处理，不会误伤；
 *   - 多实例部署时，点击和交卷可能落在不同实例上：同样退化成「没有证据」。
 *   两种退化都是「少一个加分信号」，方向安全。
 *
 * 防滥用：
 *   - 每道题最多记 12 条（和协议里 clicks 的上限一致），超出的直接丢掉；
 *   - 同一个 (题, seq) 只认第一次到达（重试不算新的点击）；
 *   - 入口处按 IP 限速（见 engine.ts 的 verifyTap），并且必须带着能解开的 challengeId 才记（否则谁都能往表里灌垃圾）。
 */

export interface TapEntry {
  /** 第几次点击（从 1 开始）。 */
  seq: number;
  /** 到达时刻（服务端毫秒）。 */
  at: number;
}

interface Entry {
  taps: TapEntry[];
  /** 这道题的吊销时刻（服务端毫秒）：到点连题带记录一起清掉。 */
  expiresAt: number;
}

export interface TapStoreOptions {
  /** 一道题最多记几条。 */
  maxTapsPerChallenge?: number;
  /** 最多同时记多少道题。超出时先清理过期的，还超就按最久没动过的淘汰。 */
  maxChallenges?: number;
  now?: () => number;
}

/** 和协议里 ClickSamplesSchema 的上限一致：一次点击最多 12 下。 */
export const MAX_TAPS_PER_CHALLENGE = 12;

export class TapStore {
  private readonly entries = new Map<string, Entry>();
  private readonly maxTaps: number;
  private readonly maxChallenges: number;
  private readonly now: () => number;

  constructor(opts: TapStoreOptions = {}) {
    this.maxTaps = Math.max(1, opts.maxTapsPerChallenge ?? MAX_TAPS_PER_CHALLENGE);
    this.maxChallenges = Math.max(16, opts.maxChallenges ?? 20_000);
    this.now = opts.now ?? Date.now;
  }

  /**
   * 记一次点击。返回 'ok' 表示记下了，'duplicate' 表示这个 seq 之前已经记过（保留第一次的到达时刻），
   * 'full' 表示这道题已经记满或者不能记。
   */
  record(challenge: string, seq: number, at: number, expiresAt: number): 'ok' | 'duplicate' | 'full' {
    const existing = this.entries.get(challenge);
    if (existing && existing.expiresAt > at) {
      if (existing.taps.some((t) => t.seq === seq)) return 'duplicate';
      if (existing.taps.length >= this.maxTaps) return 'full';
      existing.taps.push({ seq, at });
      return 'ok';
    }
    // 新的一道题（或者旧的已经过期）。
    this.entries.delete(challenge);
    this.entries.set(challenge, { taps: [{ seq, at }], expiresAt });
    if (this.entries.size > this.maxChallenges) this.evict(at);
    return 'ok';
  }

  /** 取走这道题记下的点击（按到达顺序），顺手删掉。没有记录时返回空数组。 */
  take(challenge: string): TapEntry[] {
    const entry = this.entries.get(challenge);
    if (!entry) return [];
    this.entries.delete(challenge);
    return [...entry.taps].sort((a, b) => a.seq - b.seq);
  }

  /** 清掉一道题的记录。 */
  clear(challenge: string): void {
    this.entries.delete(challenge);
  }

  /** 全部清空（测试用）。 */
  reset(): void {
    this.entries.clear();
  }

  /** 清掉过期的记录，返回清掉的条数。 */
  sweep(at = this.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= at) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    return this.entries.size;
  }

  private evict(at: number): void {
    this.sweep(at);
    while (this.entries.size > this.maxChallenges) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}
