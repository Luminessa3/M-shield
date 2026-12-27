import type { IngestEvent } from '@mshield/protocol';
import type { Db } from '../db/db';
import { ingestEvents } from '../modules/events';
import type { EventInput } from './engine';
import type { Visitor } from './visitor';

/**
 * 高峰期每个站点每分钟最多存多少条原始事件。超过的部分只计入聚合和信誉，不存原始记录。
 * 「放行」占绝大多数，给得少；挑战、拒绝这些是排查依据，给得多。
 * 另有定时清理按保留期和总条数兜底（见 modules/events 的 cleanupEvents），这里是第一道闸。
 */
const STORE_PER_MINUTE = { pass: 120, other: 300 } as const;

interface PendingEvent {
  ev: IngestEvent;
  /** 原始记录要不要存。false 的只计入聚合和信誉。 */
  store: boolean;
}

/**
 * 事件记录器。防护路径上不直接写事件表：先放进内存，每隔一小会儿批量落库。
 * 实例休眠或重启时最多丢掉最后一两秒的事件，对控制台的报表没有影响。
 * 同时在内存里留最近一分钟的计数，用来判断「现在是不是在被攻击」。
 */
export class EventRecorder {
  private readonly pending = new Map<string, PendingEvent[]>();
  /** 每个站点本分钟已经收到多少条，用来决定原始记录要不要抽样。 */
  private readonly sampling = new Map<string, { minute: number; pass: number; other: number }>();
  private readonly window: Array<{ at: number; siteId: string; challenged: boolean }> = [];
  private head = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly stats = { recorded: 0, flushed: 0, dropped: 0, sampled: 0, failedBatches: 0 };

  constructor(
    private readonly db: Db,
    private readonly opts: { flushIntervalMs: number; maxPending: number } = { flushIntervalMs: 1_000, maxPending: 5_000 },
  ) {}

  /** 开始定时落库。定时器不阻止进程退出。 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.opts.flushIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  record(siteId: string, visitor: Visitor, event: EventInput): void {
    if (event.kind === 'challenge' && !event.challenge) return;
    const list = this.pending.get(siteId);
    if (list && list.length >= this.opts.maxPending) {
      this.stats.dropped += 1;
      return;
    }
    const ev: IngestEvent = {
      ts: new Date().toISOString(),
      kind: event.kind,
      mode: event.mode,
      // 名单放行和评分放行在报表里都是「放行」，原因码里能看出区别。
      action: event.action === 'allow' ? 'pass' : event.action,
      ...(event.wouldAction !== undefined ? { wouldAction: event.wouldAction } : {}),
      reasons: event.reasons.slice(0, 20).map((r) => r.slice(0, 64)),
      score: Math.max(0, Math.min(100, Math.round(event.score))),
      ip: visitor.ip ?? '',
      // 国家和 ASN 优先取边缘透传的头，没有头时由离线 IP 库补上（见 visitor.ts / geo.ts）。有值就记下来：事件列表、来源 Top 和告警邮件都要用。
      asn: visitor.asn !== null ? `AS${visitor.asn}` : undefined,
      country: visitor.country ?? undefined,
      ua: visitor.ua ? visitor.ua.slice(0, 1024) : undefined,
      method: event.method?.slice(0, 16),
      path: event.path ? event.path.slice(0, 2048) : undefined,
      status: event.status ?? null,
      hasToken: event.hasToken ?? false,
      bytes: Math.max(0, Math.round(event.bytes ?? 0)),
      challenge: event.challenge,
      trace: event.trace,
    };
    const item: PendingEvent = { ev, store: this.shouldStore(siteId, ev) };
    if (list) list.push(item);
    else this.pending.set(siteId, [item]);
    this.stats.recorded += 1;

    const now = Date.now();
    this.window.push({ at: now, siteId, challenged: event.kind === 'request' && (event.action === 'silent' || event.action === 'light' || event.action === 'interactive' || event.action === 'block') });
    // 摊还清理：每次顺手扔掉一截过期的记录。
    if (this.head < this.window.length && now - (this.window[this.head]?.at ?? now) > 60_000) {
      this.head = Math.min(this.window.length, this.head + Math.max(1, Math.floor(this.window.length / 16)));
    }
    if (this.head > 4096) {
      this.window.splice(0, this.head);
      this.head = 0;
    }
  }

  /**
   * 这条事件的原始记录要不要存。没到每分钟上限的都存；到了之后按「上限 ÷ 当前条数」的比例存，
   * 这样被存下来的在整个分钟里是均匀分布的，排查时不会只看到开头那一截。
   */
  private shouldStore(siteId: string, ev: IngestEvent): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    const cls = ev.action === 'pass' ? 'pass' : 'other';
    let s = this.sampling.get(siteId);
    if (!s || s.minute !== minute) {
      s = { minute, pass: 0, other: 0 };
      this.sampling.set(siteId, s);
    }
    s[cls] += 1;
    const cap = STORE_PER_MINUTE[cls];
    return s[cls] <= cap || s[cls] % Math.ceil(s[cls] / cap) === 0;
  }

  /** 最近一分钟里这个站点被挑战或拒绝的请求占比。样本太少时返回 0。 */
  attackRatio(siteId: string): number {
    const cutoff = Date.now() - 60_000;
    let total = 0;
    let challenged = 0;
    for (let i = this.window.length - 1; i >= this.head; i -= 1) {
      const w = this.window[i]!;
      if (w.at < cutoff) break;
      if (w.siteId !== siteId) continue;
      total += 1;
      if (w.challenged) challenged += 1;
    }
    if (total < 30) return 0;
    return challenged / total;
  }

  /** 忘掉最近一分钟的计数。给测试隔离用。 */
  clearWindow(): void {
    this.window.length = 0;
    this.head = 0;
  }

  /** 站点被删掉之后调用：还攒在内存里没落库的事件直接丢弃，不然下一次落库会把它写成一个没有站点的孤儿。 */
  forget(siteId: string): void {
    this.pending.delete(siteId);
    this.sampling.delete(siteId);
  }

  get pendingCount(): number {
    let n = 0;
    for (const list of this.pending.values()) n += list.length;
    return n;
  }

  get counters(): Readonly<typeof this.stats> {
    return this.stats;
  }

  /** 把攒下的事件写进库。返回存下原始记录的条数；没存的也已经计入了聚合和信誉。 */
  async flush(): Promise<number> {
    if (this.pending.size === 0) return 0;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    let written = 0;
    for (const [siteId, list] of batch) {
      for (let i = 0; i < list.length; i += 500) {
        const chunk = list.slice(i, i + 500);
        try {
          const stored = await ingestEvents(
            this.db,
            siteId,
            chunk.map((x) => x.ev),
            { store: chunk.map((x) => x.store) },
          );
          written += stored;
          this.stats.sampled += chunk.length - stored;
        } catch (err) {
          this.stats.failedBatches += 1;
          this.stats.dropped += chunk.length;
          console.error(JSON.stringify({ level: 'error', msg: 'flush shield events failed', siteId, count: chunk.length, err: err instanceof Error ? err.message : String(err) }));
        }
      }
    }
    this.stats.flushed += written;
    return written;
  }
}
