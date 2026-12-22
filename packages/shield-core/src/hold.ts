/**
 * 蓄力题（S3）的运动参数与判定。这是整道题唯一需要和服务端时间对齐的地方：
 *
 *   指针在一条轨道上往返，位置只由「服务端时间」决定（参数在出题时封好，客户端照同一套公式画）。
 *   玩法是按住按钮，指针进入高亮区时松手，连做三轮。
 *
 * 判定完全不看客户端报的时间：服务端记下按下、松开的**到达时刻** T_down、T_up，
 * 只要 [T_up − B, T_up] 这段时间里指针到过高亮区，且 T_up − T_down 不少于 300 毫秒，这一轮就算过。
 * B 是给慢网络留的窗口：代理看到的是 B 之前的画面，B 越大它越容易蒙对，所以默认 600 毫秒、上限 1 秒。
 *
 * 这里的函数都是纯函数（除了 newHoldTrack 的随机数），单测里用合成轨迹量过通过率，见 test/shield-core.test.ts。
 */

/** 轮数：连做三次都过才算通过。 */
export const HOLD_ROUNDS = 3;
/** 高亮区宽度（逻辑像素）。设计值 48；笔尖速度最快 220 像素/秒时穿过它要 218 毫秒，够看清也够来不及思考。 */
export const HOLD_ZONE_WIDTH = 48;
/** 指针的平均速度和波动幅度：瞬时速度落在 120–220 像素/秒之间。 */
export const HOLD_SPEED_BASE = 170;
export const HOLD_SPEED_AMP = 50;
/** 一轮最少按住多久。一按一松（<300 毫秒）不算「按住等时机」，那是碰运气。 */
export const HOLD_MIN_HOLD_MS = 300;
/** 松手窗口：默认 600 毫秒，放宽的上限 1 秒。 */
export const HOLD_BASE_WINDOW_MS = 600;
export const HOLD_MAX_WINDOW_MS = 1000;
/** 触屏多加 100 毫秒：手指松开比鼠标晚一点，也没法微调。 */
export const HOLD_TOUCH_EXTRA_MS = 100;
/** 判定扫描的步长（毫秒）。最快 220 像素/秒时一步 0.9 像素，远小于高亮区宽度，不会漏掉穿过。 */
const SCAN_STEP_MS = 4;
const TAU = Math.PI * 2;

/** 一条轨道的参数。和协议里的 HoldTrack 同形。 */
export interface HoldTrackParams {
  track: number;
  zoneFrom: number;
  zoneWidth: number;
  /** 服务端毫秒：这一刻指针在 origin，朝 dir 走。 */
  ref: number;
  origin: number;
  dir: 1 | -1;
  speed: { base: number; amp: number; t1: number; t2: number; phase1: number; phase2: number };
}

/** 出题时随机生成一套参数。随机数从外面传进来，测试里可以固定。 */
export function newHoldTrack(now: number, random: () => number = Math.random): HoldTrackParams {
  // 轨道长度只影响一轮要等多久：340 像素、平均 170 像素/秒时，往返一趟约 4 秒，平均等 2 秒。
  const track = 320 + Math.round(random() * 60);
  const zoneWidth = HOLD_ZONE_WIDTH;
  // 高亮区要离两端足够远：贴边的话指针掉头之后很快就又进区了，
  // 一个「看到的是 1 秒前画面」的代理只要等下一次掉头就可能蒙对。留 88 像素：
  // 出区后走到头再折回来至少 (2×88)/220 = 800 毫秒，超过 600 毫秒的观察窗口。
  const margin = 88;
  const zoneFrom = margin + Math.round(random() * Math.max(0, track - zoneWidth - margin * 2));
  return {
    track,
    zoneFrom,
    zoneWidth,
    ref: now,
    origin: Math.round(random() * track),
    dir: random() < 0.5 ? 1 : -1,
    speed: {
      base: HOLD_SPEED_BASE,
      amp: HOLD_SPEED_AMP,
      t1: 1600 + Math.round(random() * 1000),
      t2: 700 + Math.round(random() * 400),
      phase1: random() * TAU,
      phase2: random() * TAU,
    },
  };
}

/** 指针走过的路程（像素，带符号：朝 dir 为正）。速度是 base + amp×(0.6sin+0.4sin) 的积分。 */
function holdTravel(speed: HoldTrackParams['speed'], seconds: number): number {
  const { base, amp, t1, t2, phase1, phase2 } = speed;
  const w1 = TAU / (t1 / 1000);
  const w2 = TAU / (t2 / 1000);
  return base * seconds + amp * (0.6 * (Math.cos(phase1) - Math.cos(w1 * seconds + phase1)) / w1 + 0.4 * (Math.cos(phase2) - Math.cos(w2 * seconds + phase2)) / w2);
}

/** 把位置折回 [0, track]：碰到两端就掉头。 */
function foldPosition(x: number, track: number): number {
  const period = track * 2;
  let m = x % period;
  if (m < 0) m += period;
  return m <= track ? m : period - m;
}

/** 服务端时间 at（毫秒）这一刻指针的位置（逻辑像素）。客户端画的是同一个公式，两边必须一致。 */
export function holdPointerAt(track: HoldTrackParams, at: number): number {
  const seconds = (at - track.ref) / 1000;
  return foldPosition(track.origin + track.dir * holdTravel(track.speed, seconds), track.track);
}

/** 指针是否在高亮区里。留 1 像素的边：位置是从浮点折回来的，卡在边界上算在里面更符合直觉。 */
export function holdInZone(track: HoldTrackParams, position: number): boolean {
  return position >= track.zoneFrom - 1 && position <= track.zoneFrom + track.zoneWidth + 1;
}

/**
 * 从 after（含）开始，指针下一次进入高亮区的时刻，以及离开的时刻。找不到（horizon 之内没进过）返回 null。
 * 给测试和端到端脚本用：真人样的松手时刻要按它算。
 */
export function holdNextEntry(track: HoldTrackParams, after: number, horizonMs = 12_000): { enter: number; leave: number } | null {
  let inside = holdInZone(track, holdPointerAt(track, after));
  let enter = after;
  for (let t = after; t <= after + horizonMs; t += SCAN_STEP_MS) {
    const now = holdInZone(track, holdPointerAt(track, t));
    if (now && !inside) enter = t;
    if (!now && inside) return { enter, leave: t };
    inside = now;
  }
  return null;
}

export interface HoldJudgeInput {
  track: HoldTrackParams;
  /** 服务端记下的按下、松开到达时刻（毫秒）。 */
  downAt: number;
  upAt: number;
  /** 松手窗口 B（毫秒）：松手前往前看这么久。 */
  windowMs: number;
  /** 最少按住多久（毫秒）。 */
  minHoldMs?: number;
}

export interface HoldJudge {
  ok: boolean;
  why: 'short' | 'missed' | null;
  /** 松手那一刻指针相对高亮区的位置：正数在区里（离最近一边有多少像素），负数在区外。 */
  offset: number;
  /** 窗口里最后一次「进入」高亮区的时刻（毫秒）；窗口里没进过区就是 null。 */
  enteredAt: number | null;
}

/**
 * 判一轮。只看两个服务端时刻和封好的运动参数：
 *   1. [T_up − B, T_up] 里指针有没有到过高亮区；
 *   2. 松手时指针已经离开高亮区、靠窗口 B 放宽的这一类，按住的时间要够（默认 300 毫秒）。
 * 「到过」而不是「松开时正好在区里」：网络把松手推后一点很正常，窗口 B 就是吸收这个的。
 * 早于进区的松手不算：它说明松手时看到的画面里指针还没进区，正是要挡的那种延迟。
 *
 * 为什么松手时就在区里就不再要求按住 300 毫秒：真人完全可能「按下」和「看到进区」几乎同时发生，
 * 随手一松只按了 200 毫秒——那正是要的那一下，不该判错（误伤真人的代价比放过一条机械点击大得多）。
 * 「点一下就松」仍然过不了：它拿不到 armed 那一份封印以外的任何东西，而按住时长的检查
 * 针对的是「靠 600 毫秒窗口蹭过去」的那一类松手。
 */
export function judgeHold(input: HoldJudgeInput): HoldJudge {
  const { track, downAt, upAt } = input;
  const windowMs = Number.isFinite(input.windowMs) ? Math.max(0, input.windowMs) : HOLD_BASE_WINDOW_MS;
  const minHoldMs = input.minHoldMs ?? HOLD_MIN_HOLD_MS;
  // 窗口按设计的写法取 [T_up − B, T_up]，不从按下时刻截断：指针在按下之前就在走了，
  // 紧挨着进区之后才按下、然后把按住的时间凑够，也是「看到了区才松手」，没有理由判错。
  const from = upAt - windowMs;
  let enteredAt: number | null = null;
  let inside = holdInZone(track, holdPointerAt(track, from));
  if (inside) enteredAt = from;
  for (let t = from + SCAN_STEP_MS; t <= upAt; t += SCAN_STEP_MS) {
    const now = holdInZone(track, holdPointerAt(track, t));
    if (now && !inside) enteredAt = t;
    inside = now;
  }
  const atUp = holdPointerAt(track, upAt);
  const inZoneAtUp = holdInZone(track, atUp);
  const offset = inZoneAtUp ? Math.min(atUp - track.zoneFrom, track.zoneFrom + track.zoneWidth - atUp) : -Math.min(Math.abs(atUp - track.zoneFrom), Math.abs(atUp - (track.zoneFrom + track.zoneWidth)));
  if (!inZoneAtUp && upAt - downAt < minHoldMs) return { ok: false, why: 'short', offset, enteredAt };
  if (enteredAt === null) return { ok: false, why: 'missed', offset, enteredAt };
  return { ok: true, why: null, offset, enteredAt };
}

/**
 * 这一轮接受多宽的松手窗口。默认 600 毫秒；触屏 +100；再按这次会话观测到的上行延迟放宽，最多 300、合计不超过 1 秒。
 * lagMs 是「服务端看到的按住时长比客户端自己算的长多少」：慢网络上行把松开推后，就是这个差值。
 * 它是客户端报的数、可以被伪造，但放宽有上限，代价最多是窗口从 600 变成 1000（设计文档已说明放宽后 1 秒档代理更容易过）。
 */
export function holdWindowMs(opts: { mobile?: boolean; touch?: boolean; lagMs?: number } = {}): number {
  const touchExtra = opts.mobile || opts.touch ? HOLD_TOUCH_EXTRA_MS : 0;
  const lag = Math.max(0, Math.min(300, opts.lagMs ?? 0));
  return Math.max(HOLD_BASE_WINDOW_MS, Math.min(HOLD_MAX_WINDOW_MS, HOLD_BASE_WINDOW_MS + touchExtra + lag));
}
