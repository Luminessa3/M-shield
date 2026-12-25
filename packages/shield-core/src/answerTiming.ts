/**
 * 交卷到达时间的下限（按题型分开）。
 *
 * 以前所有交互题共用一条 150 毫秒的「题刚出就答」门槛。那条线只挡得住「完全不渲染、直接把答案打过来」的脚本：
 * 一个会读 DOM 的脚本从拿到题到把答案发回来，150 毫秒绰绰有余，所以它对「会写轨迹生成器」的定制 bot 几乎不起作用。
 *
 * 现在的做法是按题型的**最少耗时**给下限，全部用服务端的到达时刻判（客户端报的时间一概不信）：
 *   点字   出题后至少 900 毫秒：要看清六个变形字、认出三个目标、再逐个点三下。
 *   接力   第 1 步 900 毫秒（和点字一样要认字），之后每一步另外至少 350 毫秒：
 *          每步都是「服务端刚下发的一屏新字」，人至少要看一眼再点，不可能一步 100 毫秒连过三步。
 *   闪现   提示显示时长 + 400 毫秒（且不少于 900）：提示本身要显示 1.2 秒，加上反应时间。
 *   滑块   保持 150 毫秒：一眼能看完，拖一下就到了。
 *   蓄力   保持 150 毫秒：它是「按住 → 等指针进区 → 松手」，真实耗时由按住时长（HOLD_MIN_HOLD_MS）和数据本身决定。
 *
 * 下限取值的依据（不是拍脑袋）：
 *   - 真人点字题在 e2e 里的实测耗时为 1.5–3 秒（见 apps/api/scripts/e2e-browser.ts 的 C2/H1/H3 场景，
 *     以及 test/shield.test.ts 里 humanClickTrail 的形态：先看 0.7–1.3 秒再逐字移动、每次点击间隔 0.3–0.7 秒）；
 *   - 900 毫秒 ≈ 「看清题面」+ 「第一次点击」的下限，比真人实测最快值还低一截，所以不会误伤；
 *   - 它对轨迹生成器的约束是硬的：想通过就得真的等够时间，把每题的吞吐从每秒几十次压到每秒一次左右。
 *
 * 900 毫秒会不会误伤慢网络？不会：这个下限是从**服务端出题时刻**算到**服务端收卷时刻**，
 * 网络往返本身就计入耗时。慢网络只会让它更长，不会更短。
 */

/** 交互题的类型名（和封在 challengeId 里的 k 一一对应）。 */
export type TimedAnswerKind = 'slider' | 'click' | 'chain' | 'flash' | 'hold';

/**
 * 一眼能看完的题（滑块）和蓄力题的下限：一张图渲染出来、人眼看到、手再动，最快也要一百多毫秒。
 * 低于它的交卷说明题目根本没被看过。
 */
export const MIN_ANSWER_GAP_MS = 150;
/** 点字题：出题后至少这么久才能交卷（要看清六个字、认出三个目标、点三下）。 */
export const CLICK_ANSWER_MIN_MS = 900;
/** 接力题第 1 步的下限：和点字题同一个理由（也是一屏六个字里认一个）。 */
export const CHAIN_FIRST_STEP_MIN_MS = 900;
/** 接力题之后每一步的下限：服务端刚下发的一屏新字，人至少要看一眼。 */
export const CHAIN_STEP_MIN_MS = 350;
/** 闪现题：提示消失之后至少给这么久才可能点完（加上提示时长才是总下限）。 */
export const FLASH_AFTER_HINT_MIN_MS = 400;

export interface AnswerFloorInput {
  kind: TimedAnswerKind;
  /** 这一份题的下发时刻（服务端毫秒）。 */
  issuedAt: number;
  /** 交卷请求的到达时刻（服务端毫秒）。 */
  arrivedAt: number;
  /** 闪现题：提示显示时长。 */
  hintMs?: number;
  /** 接力题：这是第几步（从 1 开始）。其它题型忽略。 */
  step?: number;
}

export interface AnswerFloor {
  ok: boolean;
  /** 实际花了多久（服务端毫秒）。 */
  gapMs: number;
  /** 这种题在这一步的下限。 */
  floorMs: number;
}

/** 某种题在这一步的下限（毫秒）。 */
export function answerFloorMs(kind: TimedAnswerKind, opts: { hintMs?: number; step?: number } = {}): number {
  switch (kind) {
    case 'click':
      return CLICK_ANSWER_MIN_MS;
    case 'chain': {
      // 第 1 步是一整屏新题（认字），之后每步是「服务端刚下发的一屏新字」（看一眼再点）。
      const step = Number.isFinite(opts.step) ? Math.max(1, Math.round(opts.step as number)) : 1;
      return step <= 1 ? CHAIN_FIRST_STEP_MIN_MS : CHAIN_STEP_MIN_MS;
    }
    case 'flash': {
      const hint = Number.isFinite(opts.hintMs) ? Math.max(0, Math.round(opts.hintMs as number)) : 0;
      return Math.max(CLICK_ANSWER_MIN_MS, hint + FLASH_AFTER_HINT_MIN_MS);
    }
    default:
      return MIN_ANSWER_GAP_MS;
  }
}

/**
 * 判这一次交卷到得是不是太早。
 * 只比服务端的两个时刻，不看客户端报的任何时间——客户端的时间可以随便改，服务端的到达时刻改不了。
 */
export function judgeAnswerFloor(input: AnswerFloorInput): AnswerFloor {
  const floorMs = answerFloorMs(input.kind, { hintMs: input.hintMs, step: input.step });
  const gapMs = input.arrivedAt - input.issuedAt;
  return { ok: gapMs >= floorMs, gapMs, floorMs };
}
