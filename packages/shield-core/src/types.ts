import type { ClearanceLevel } from './token';

/** 一次验证里用到的信号。命中的才有权重，没命中的留在列表里是为了在控制台展示「查过了，没问题」。 */
export interface Signal {
  key: string;
  weight: number;
  hit: boolean;
  detail?: string;
}

/** 处置动作。allow 和 pass 的区别：allow 是名单或规则明确放行，pass 是评分通过。 */
export type Action = 'pass' | 'allow' | 'silent' | 'light' | 'interactive' | 'block';

/** 评分阈值（0–100）。 */
export interface Thresholds {
  silent: number;
  light: number;
  interactive: number;
  block: number;
}

export interface Decision {
  action: Action;
  score: number;
  /** 命中的信号对应的 reasons 码，给事件上报和控制台用。 */
  reasons: string[];
  /** 当前处置对应的验证等级。pass、allow、block 时为 null。 */
  level: ClearanceLevel | null;
}

export const signal = (key: string, weight: number, hit: boolean, detail?: string): Signal => ({ key, weight, hit, ...(detail ? { detail } : {}) });

/** 把信号列表折算成 0–100 的风险分。 */
export function scoreOf(signals: Signal[]): number {
  const total = signals.reduce((sum, s) => sum + (s.hit ? s.weight : 0), 0);
  return Math.max(0, Math.min(100, total));
}

/** 一个列表里第一个命中的信号。 */
export function firstHit(signals: Signal[], prefix: string): Signal | undefined {
  return signals.find((s) => s.hit && (prefix === '' || s.key === prefix || s.key.startsWith(`${prefix}.`)));
}
