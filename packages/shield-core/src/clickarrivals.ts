/**
 * 逐击到达时刻和客户端上报的点击节奏的对照。
 *
 * 现在交卷时客户端上报的 `clicks`（每次点击的时刻和坐标）和 `trail` 全是客户端自己写的。
 * 一个会写轨迹生成器的 bot 只要按真人分布造一串「像人」的数字就能过——我们自己的测试里
 * 合成的像人轨迹 1000/1000 通过（见 test/shield-core.test.ts 的轨迹分布用例）。
 *
 * 破局点在于「服务端也能自己观测时间」：如果页面每点一下就单独调一次
 * POST /shield/api/v1/captcha/tap（见 apps/api/src/shield/engine.ts 的 verifyTap），
 * 服务端就拿到了每条点击的**到达时刻**。把「相邻两次点击的客户端间隔」和「相邻两次上报的服务端间隔」对起来比：
 *   - 真人：两个间隔几乎一样（只差网络抖动）；
 *   - 伪造时间轴的 bot：客户端间隔是编的（比如 600、700 毫秒），服务端间隔却是「连着发出去」的几十毫秒，
 *     或者反过来（脚本真的等了，但上报的间隔是编的）。
 *
 * 只比**间隔**不比绝对时刻：客户端时钟的起点是「题目开始渲染」那一刻，它和服务端的出题时刻之间隔着
 * 渲染、贴图、首帧，这个偏移每台机器都不一样，直接比绝对值一定误伤。
 *
 * 这只是「信号」，不是硬判定：没上报就不判（老版本 SDK 不上报），上报了但偏差不大也不判。
 */

/** 相邻两次点击的服务端间隔与客户端间隔之差的累计容忍值（毫秒）。 */
export const CLICK_SERVER_GAP_TOLERANCE_MS = 800;

/** 客户端上报的一次点击（只用到时刻，坐标在别处判）。 */
export interface ClientClickTime {
  t: number;
}

/** 服务端记下的一次点击上报：序号（从 1 开始）和到达时刻（服务端毫秒）。 */
export interface ServerTap {
  seq: number;
  at: number;
}

export interface ClickArrivalComparison {
  /** 真正比较过的间隔数（两次点击之间算一个）。 */
  compared: number;
  /** 所有间隔的偏差绝对值之和（毫秒）。 */
  deviationMs: number;
  /** 单个间隔里最大的偏差（毫秒）。 */
  worstMs: number;
  /** 偏差明细，给事件写可读说明用。 */
  gaps: Array<{ from: number; to: number; clientMs: number; serverMs: number; diffMs: number }>;
}

/**
 * 对比客户端上报的点击间隔和服务端的到达间隔。
 *
 * 只有「两次点击的客户端记录和服务端记录都在」的间隔才参与比较：
 * 少报几次（老 SDK、限流丢掉一两个上报）时按能对上的部分算，不会把「漏报」当成伪造。
 */
export function compareClickArrivals(clicks: readonly ClientClickTime[], taps: readonly ServerTap[]): ClickArrivalComparison {
  const bySeq = new Map<number, number>();
  for (const tap of taps) if (Number.isFinite(tap.at)) bySeq.set(tap.seq, tap.at);
  const gaps: ClickArrivalComparison['gaps'] = [];
  let deviationMs = 0;
  let worstMs = 0;
  for (let i = 1; i < clicks.length; i += 1) {
    const prevClick = clicks[i - 1];
    const click = clicks[i];
    // 序号是 1 起的：clicks[0] 是第 1 次点击。
    const prevAt = bySeq.get(i);
    const at = bySeq.get(i + 1);
    if (!prevClick || !click || prevAt === undefined || at === undefined) continue;
    const clientMs = click.t - prevClick.t;
    const serverMs = at - prevAt;
    // 客户端上报的时刻倒退（脚本乱写）：这个间隔没法比，跳过。
    if (!Number.isFinite(clientMs) || clientMs < 0) continue;
    const diffMs = Math.abs(clientMs - serverMs);
    gaps.push({ from: i, to: i + 1, clientMs: Math.round(clientMs), serverMs: Math.round(serverMs), diffMs: Math.round(diffMs) });
    deviationMs += diffMs;
    if (diffMs > worstMs) worstMs = diffMs;
  }
  return { compared: gaps.length, deviationMs: Math.round(deviationMs), worstMs: Math.round(worstMs), gaps };
}

/** 偏差大到要记信号的程度。没比较过任何间隔（没上报）时一律不判。 */
export function clickArrivalsSuspect(cmp: ClickArrivalComparison, tolerance = CLICK_SERVER_GAP_TOLERANCE_MS): boolean {
  return cmp.compared >= 1 && cmp.deviationMs > tolerance;
}

/** 给事件写的一句话。 */
export function describeClickArrivals(cmp: ClickArrivalComparison): string {
  const worst = cmp.gaps.reduce<ClickArrivalComparison['gaps'][number] | undefined>((a, b) => (a === undefined || b.diffMs > a.diffMs ? b : a), undefined);
  const detail = worst ? `，最大一处是第 ${worst.from}→${worst.to} 次：客户端报 ${worst.clientMs} 毫秒，服务端记录 ${worst.serverMs} 毫秒` : '';
  return `服务端记录的点击间隔和上报的对不上：累计偏差 ${cmp.deviationMs} 毫秒（比较了 ${cmp.compared} 处间隔）${detail}`;
}
