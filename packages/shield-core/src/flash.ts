/**
 * 闪现题（S4）的时间参数与判定。题面上六个变形字，「按顺序点这三个字」的提示只显示一小会儿（默认 1.2 秒，可按站点配）。
 *
 * 全靠服务端时间：
 *   截止时刻 deadline = 出题时刻 + 提示显示时长（hintMs）+ 记答案的预算（6 秒）；
 *   交卷的**到达时刻**晚于 deadline 直接拒（原因码 too-slow），客户端报的时间不看。
 * 「再看一次」只增加一次提示显示，不延长 deadline——总时间预算不变，否则多按几次就能把限时题变成不限时。
 *
 * 为什么把提示时长做成可配：答案本来就在下发的数据里，隐藏只对「看屏幕」的代理有意义；
 * 1.2 秒和更长的提示对读 DOM 的脚本没有区别，对逐帧截图的视觉代理也只差几帧。
 * 真正管住时间的是「提示隐藏之后只剩 6 秒」，那一段不随这个参数变。
 * 反过来说，提示太短会直接劝退真人（三个人里就有一个要重看），把题变成误伤工具，得不偿失。
 */

/** 题面上有几个字（三个目标 + 三个干扰）。 */
export const FLASH_GLYPHS = 6;
/** 要按顺序点几个字。 */
export const FLASH_TARGETS = 3;
/** 提示显示多久的默认值（毫秒）。策略里的 challenge.flashHintMs 可以覆盖。 */
export const FLASH_HINT_MS = 1_200;
/** 提示消失之后还有多久可以交卷（毫秒）。这个不随提示时长变。
 *  从 4 秒放宽到 6 秒：4 秒对「看清三个字 → 找到 → 逐个点」偏紧（e2e 的真人样操作会压线），
 *  而放宽这段对读 DOM 的脚本没有任何影响（答案本来就在数据里），对逐帧截图的代理也只是多几秒。 */
export const FLASH_ANSWER_MS = 6_000;
/** 每题最多「再看一次」几次。 */
export const FLASH_MAX_REVEALS = 2;

/** 交卷截止时刻（服务端毫秒）。 */
export function flashDeadline(issuedAt: number, hintMs: number = FLASH_HINT_MS): number {
  return issuedAt + hintMs + FLASH_ANSWER_MS;
}

/** 提示隐藏的时刻（服务端毫秒）。 */
export function flashHintHiddenAt(issuedAt: number, hintMs: number = FLASH_HINT_MS): number {
  return issuedAt + hintMs;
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
