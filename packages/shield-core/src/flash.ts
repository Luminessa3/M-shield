/**
 * 闪现题（S4）的时间参数与判定。题面上六个变形字，「按顺序点这三个字」的提示只显示 0.7 秒。
 *
 * 全靠服务端时间：
 *   截止时刻 deadline = 出题时刻 + 提示显示时长（0.7 秒）+ 记答案的预算（4 秒）；
 *   交卷的**到达时刻**晚于 deadline 直接拒（原因码 too-slow），客户端报的时间不看。
 * 「再看一次」只增加一次提示显示，不延长 deadline——总时间预算不变，否则多按几次就能把限时题变成不限时。
 *
 * 为什么 4 秒：设计文档 5.5 的取值，真人背三个字再点完 3–5 秒（含 0.7 秒看提示），
 * 这里给的 4 秒是从提示消失之后开始算的，等于把设计里的总时长放宽到 4.7 秒。
 * 合成分布的通过率见 test/shield-core.test.ts。
 */

/** 题面上有几个字（三个目标 + 三个干扰）。 */
export const FLASH_GLYPHS = 6;
/** 要按顺序点几个字。 */
export const FLASH_TARGETS = 3;
/** 提示显示多久（毫秒）。0.7 秒：真人够看三个字，按轮次截图的代理大概率整段错过。 */
export const FLASH_HINT_MS = 700;
/** 提示消失之后还有多久可以交卷（毫秒）。 */
export const FLASH_ANSWER_MS = 4_000;
/** 每题最多「再看一次」几次。 */
export const FLASH_MAX_REVEALS = 2;

/** 交卷截止时刻（服务端毫秒）。 */
export function flashDeadline(issuedAt: number): number {
  return issuedAt + FLASH_HINT_MS + FLASH_ANSWER_MS;
}

/** 提示隐藏的时刻（服务端毫秒）。 */
export function flashHintHiddenAt(issuedAt: number): number {
  return issuedAt + FLASH_HINT_MS;
}

export interface FlashTiming {
  ok: boolean;
  /** 交卷到达得太晚。 */
  why: 'late' | null;
  /** 晚了多少毫秒（没晚就是 0）。 */
  lateMs: number;
}

/** 判交卷的到达时刻。只和封存的截止时刻比，不看客户端报的任何时间。 */
export function judgeFlashTiming(input: { deadline: number; arrivedAt: number }): FlashTiming {
  const lateMs = input.arrivedAt - input.deadline;
  return lateMs > 0 ? { ok: false, why: 'late', lateMs } : { ok: true, why: null, lateMs: 0 };
}
