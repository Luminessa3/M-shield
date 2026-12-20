import type { IngestEvent } from '@mshield/protocol';
import type { Db } from '../db/db';
import { ingestEvents } from '../modules/events';
import type { EventInput } from './engine';
import type { Visitor } from './visitor';

/**
 * 事件记录器。防护路径上不直接写事件表：先放进内存，每隔一小会儿批量落库。
 * 实例休眠或重启时最多丢掉最后一两秒的事件，对控制台的报表没有影响。
 * 同时在内存里留最近一分钟的计数，用来判断「现在是不是在被攻击」。
 */
export class EventRecorder {
  private readonly pending = new Map<string, IngestEvent[]>();
  private readonly window: Array<{ at: number; siteId: string; challenged: boolean }> = [];
  private head = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly stats = { recorded: 0, flushed: 0, dropped: 0, failedBatches: 0 };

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
      ua: visitor.ua ? visitor.ua.slice(0, 1024) : undefined,
      method: event.method?.slice(0, 16),
      path: event.path ? event.path.slice(0, 2048) : undefined,
      status: event.status ?? null,
      hasToken: event.hasToken ?? false,
      bytes: Math.max(0, Math.round(event.bytes ?? 0)),
      challenge: event.challenge,
      trace: event.trace,
    };
    if (list) list.push(ev);
    else this.pending.set(siteId, [ev]);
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

  get pendingCount(): number {
    let n = 0;
    for (const list of this.pending.values()) n += list.length;
    return n;
  }

  get counters(): Readonly<typeof this.stats> {
    return this.stats;
  }

  /** 把攒下的事件写进库。返回写进去的条数。 */
  async flush(): Promise<number> {
    if (this.pending.size === 0) return 0;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    let written = 0;
    for (const [siteId, events] of batch) {
      for (let i = 0; i < events.length; i += 500) {
        const chunk = events.slice(i, i + 500);
        try {
          written += await ingestEvents(this.db, siteId, chunk);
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
