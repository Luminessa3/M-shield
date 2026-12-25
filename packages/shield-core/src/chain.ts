/**
 * 接力题（S6）的时间判定。玩法是三步链式点字：每步四个变形字点一个，答对才由服务端下发下一步。
 *
 * 这里只管「时间」这一层，字形和点击判分复用点字题（见 puzzle.ts）。判定只用服务端自己的时刻：
 *   第 k 步的到达时刻 − 这一份题的下发时刻，必须落在 [下限, 5 秒]；整条链的到达时刻不得超过链的截止时刻（15 秒）。
 *
 * 下限按步分开（见 answerTiming.ts）：第 1 步 900 毫秒（一整屏新字，要认字），之后每步 350 毫秒
 * （服务端刚下发的一屏新字，人至少要看一眼）。以前全程是 150 毫秒——那条线只挡得住「不渲染直接答」，
 * 挡不住「知道答案、按 200 毫秒一步连过三步」的脚本，那正是接力题本该挡住的那一类。
 *
 * 为什么上限是 5 秒：设计文档 5.7 给每步的预算含 1 秒网络往返；三步 5 秒刚好等于整链 15 秒，
 * 单个数字超出预算就等于整链必然超时，单独判出来能说清是哪一步慢。
 *
 * 纯函数，没有 I/O；阈值和通过率见 test/shield-core.test.ts 里的合成分布。
 */
import { answerFloorMs } from './answerTiming';

/** 三步。少一步挡不住「一轮批量点完」，多一步真人和慢网络都开始难受。 */
export const CHAIN_STEPS = 3;
/** 整条链的有效期（毫秒）。设计文档 5.7：整链 15 秒内完成。 */
export const CHAIN_TTL_MS = 15_000;
/** 每一步最多能花多久（毫秒）。 */
export const CHAIN_STEP_MAX_MS = 5_000;
/**
 * 下一步的目标字离上一步的目标字至少这么远（题面像素）。
 * 为什么要这条：一步的画面在 1 秒之内是静止的，所以「按 1 秒前的画面点」的代理在步内总是对的；
 * 只有步骤切换之后它拿的还是旧画面。如果新目标字恰好摆在上一步目标字的位置上，它就会白捡一次。
 * 字框半对角线约 38 像素、判定还外扩 6.5，所以 56 像素之外就一定点空。
 */
export const CHAIN_STEP_AVOID_PX = 56;

export type ChainStepProblem = 'expired' | 'early' | 'too-slow' | null;

export interface ChainStepTiming {
  ok: boolean;
  /** 没过的原因：整条链过期、这一步太快、这一步太慢。 */
  why: ChainStepProblem;
  /** 这一步花了多久（服务端到达时刻 − 下发时刻）。 */
  stepMs: number;
  /** 整条链还剩多久（毫秒）。负数表示已经超时。 */
  chainLeftMs: number;
}

/**
 * 判一步的时间。顺序有讲究：
 *   1. 先看整条链有没有过期——过期是「换一道新题」，不算访客失败，所以要先于其它判断。
 *   2. 再看这一步是不是快到不可能（脚本不渲染直接答）。
 *   3. 最后看这一步是不是拖得太久。
 * 客户端报的时间一概不看：它由客户端提供，可以随意改，只做一致性核对（在引擎里做）。
 */
export function judgeChainStepTiming(input: { issuedAt: number; arrivedAt: number; deadline: number; step?: number }): ChainStepTiming {
  const stepMs = input.arrivedAt - input.issuedAt;
  const chainLeftMs = input.deadline - input.arrivedAt;
  if (!(chainLeftMs >= 0)) return { ok: false, why: 'expired', stepMs, chainLeftMs };
  if (stepMs < answerFloorMs('chain', { step: input.step })) return { ok: false, why: 'early', stepMs, chainLeftMs };
  if (stepMs > CHAIN_STEP_MAX_MS) return { ok: false, why: 'too-slow', stepMs, chainLeftMs };
  return { ok: true, why: null, stepMs, chainLeftMs };
}
