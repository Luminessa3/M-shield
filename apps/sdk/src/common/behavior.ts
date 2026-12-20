import type { BehaviorReport } from '../global';

/**
 * 记录验证期间的鼠标、键盘、触摸、滚动。真人打开一个页面等上几秒，多半会动一下鼠标；
 * 只会执行脚本的程序不会有任何输入事件。
 * 同时看鼠标事件的间隔是不是像定时器一样均匀：程序合成的 mousemove 常常是这样。
 */
export class BehaviorTracker {
  private mouse = 0;
  private key = 0;
  private touch = 0;
  private scroll = 0;
  private readonly intervals: number[] = [];
  private lastMouseAt = 0;
  private readonly startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  private attached = false;
  private readonly listenerOptions: AddEventListenerOptions = { passive: true, capture: true };

  attach(): void {
    if (this.attached || typeof document === 'undefined') return;
    this.attached = true;
    const on = (type: string, fn: EventListener): void => {
      document.addEventListener(type, fn, this.listenerOptions);
    };
    on('mousemove', () => {
      const now = performance.now();
      if (this.lastMouseAt > 0 && this.intervals.length < 400) this.intervals.push(now - this.lastMouseAt);
      this.lastMouseAt = now;
      this.mouse += 1;
    });
    on('mousedown', () => {
      this.mouse += 1;
    });
    on('keydown', () => {
      this.key += 1;
    });
    on('touchstart', () => {
      this.touch += 1;
    });
    on('wheel', () => {
      this.scroll += 1;
    });
    on('scroll', () => {
      this.scroll += 1;
    });
  }

  /** 到现在为止的记录。 */
  report(): BehaviorReport {
    return {
      mouse: this.mouse,
      key: this.key,
      touch: this.touch,
      scroll: this.scroll,
      durationMs: Math.max(0, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - this.startedAt)),
      visible: typeof document === 'undefined' || document.visibilityState !== 'hidden',
      regular: isRegular(this.intervals),
    };
  }
}

/** 间隔的标准差不到 1.5 毫秒、或者几乎每次间隔完全相同，就认为像定时器。 */
function isRegular(intervals: number[]): boolean {
  if (intervals.length < 24) return false;
  const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  if (mean <= 0) return false;
  const variance = intervals.reduce((a, b) => a + (b - mean) ** 2, 0) / intervals.length;
  if (Math.sqrt(variance) / mean < 0.08) return true;
  const distinct = new Set(intervals.map((v) => Math.round(v))).size;
  return distinct <= 3;
}
