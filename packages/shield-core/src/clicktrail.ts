/**
 * 点字题的点击轨迹与节奏分析。点字题的答案可以靠看图认字拿到，所以光点对不够，还要看「怎么点的」：
 * 真人看到题面要先认字、再找位置、把指针移过去、停一下再按；程序往往是指针瞬移到字框正中直接点，或者沿直线匀速挪过去。
 * 每一项检查都是「机械操作才会出现」的特征，命中任何一项就判不像人。
 *
 * 这里的阈值都用合成轨迹验证过（见 test/shield-core.test.ts）：像人的一组全部通过，机械的几组全部拦下。
 * 它们只对「模拟出来的行为」有效，不能外推成能拦住所有自动化程序。
 */
import { normalizeTrail, type TrailPoint } from './trail';

/** 一次点击：题目开始渲染之后的毫秒数，以及点击的位置（题面的逻辑坐标）。 */
export interface ClickSample {
  t: number;
  x: number;
  y: number;
}

export interface ClickTrailInput {
  /** 按时间排好序的点击记录。 */
  clicks: ClickSample[];
  /** 指针移动的采样 [毫秒, x, y]，和滑块题的轨迹同一种格式。 */
  trail: TrailPoint[];
  /** 题目画好的时刻（毫秒，相对题目开始渲染）。没有上报时为 null，这时不查反应时间。 */
  readyAt: number | null;
}

export interface ClickTrailOptions {
  /** 触屏：手指点按之间没有移动采样，不查和移动有关的项；反应时间照样查。 */
  touch: boolean;
  /** 答案里有几个点。给了就和点击记录逐条对上：记录比答案少，等于有的点击没有轨迹可查。 */
  expected?: number;
}

export interface ClickTrailAnalysis {
  human: boolean;
  /** 判定依据，每条一句话。给服务端记事件用。 */
  reasons: string[];
  /** 不单独定罪、但值得记下来的观察。 */
  notes: string[];
  /** 各段移动里用到的采样总数。 */
  samples: number;
}

// ---------- 阈值 ----------

/** 反应时间：题目画好到第一次点击。要先看提示、在题面上找到字、再移过去，450 毫秒已经很快了。 */
export const MIN_REACTION_MS = 450;
/** 相邻两次点击之间，移动采样至少要有几个。采样最多每 16 毫秒一个，4 个就是至少 48 毫秒的移动。 */
export const MIN_SEGMENT_SAMPLES = 4;
/** 相邻两次点击之间，移动至少要持续多久。比这还短的就是指针直接跳过去的。 */
export const MIN_SEGMENT_MS = 80;
/** 固定节奏：相邻两个点击间隔相差不超过 max(60 毫秒, 这两个间隔均值的 8%)。 */
export const RHYTHM_SLACK_MS = 60;
export const RHYTHM_SLACK_RATIO = 0.08;
/** 点得很快时不按固定节奏算：真人连点时每次间隔本来就不长，相差几十毫秒很常见。 */
export const RHYTHM_MIN_MEAN_MS = 250;
/**
 * 笔直：采样点到两次点击连线的最大垂直偏差不到这么多像素，且连线长度、采样数都够。
 * 条件故意定得严（2026-12-22 收紧过一次）：鼠标坐标是整数时（显示缩放 100%），真人手快的直线甩动也可能几个采样共线，
 * 而真人被误判三次就会被限流 10 分钟，代价比放过一条机械直线大得多。机械的线性插值在四舍五入到 0.1 像素之后偏差也不到 0.1 像素，
 * 仍然拦得住；只有 6 个采样、40 像素的短直线不再算。
 */
export const STRAIGHT_DEV_PX = 0.35;
export const STRAIGHT_MIN_LEN_PX = 60;
export const STRAIGHT_MIN_SAMPLES = 8;
/** 匀速：一步的长度的变异系数（标准差 ÷ 均值）不到这么多。 */
export const UNIFORM_CV = 0.08;
export const UNIFORM_MIN_SAMPLES = 8;
/** 一次最多看多少个采样、多少次点击，和滑块轨迹的上限一致。 */
export const MAX_TRAIL_SAMPLES = 600;
export const MAX_CLICKS = 12;

// ---------- 上报数据的整理 ----------

/** 客户端上报的点击记录，按时间排好序。没有上报、或者一条有效的都没有时返回 null。 */
export function normalizeClicks(raw: unknown): ClickSample[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ClickSample[] = [];
  for (const c of raw.slice(0, MAX_CLICKS)) {
    if (typeof c !== 'object' || c === null) continue;
    const o = c as { t?: unknown; x?: unknown; y?: unknown };
    if (typeof o.t !== 'number' || !Number.isFinite(o.t) || o.t < 0) continue;
    if (typeof o.x !== 'number' || !Number.isFinite(o.x) || typeof o.y !== 'number' || !Number.isFinite(o.y)) continue;
    out.push({ t: o.t, x: o.x, y: o.y });
  }
  return out.length > 0 ? out.sort((a, b) => a.t - b.t) : null;
}

/** 题目画好的时刻。没有上报、或者不是非负的有限数，返回 null。 */
export function normalizeReadyAt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

/** 把客户端上报的几个字段整理成分析的输入。没有点击记录时返回 null。轨迹的格式不对的点会被丢掉。 */
export function normalizeClickTrail(raw: unknown): ClickTrailInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as { clicks?: unknown; trail?: unknown; readyAt?: unknown };
  const clicks = normalizeClicks(r.clicks);
  if (!clicks) return null;
  return { clicks, trail: normalizeTrail(r.trail).slice(0, MAX_TRAIL_SAMPLES), readyAt: normalizeReadyAt(r.readyAt) };
}

/** 没有上报点击记录时的说明。 */
export const NO_CLICK_RECORD = '没有上报点击记录';

// ---------- 判定 ----------

/** 相邻两次点击之间的一段移动：from、to 是两次点击的位置，samples 是这中间的移动采样（不含点击本身）。 */
interface Segment {
  from: ClickSample;
  to: ClickSample;
  samples: TrailPoint[];
  /** 给人看的名字：「第 2 次点击之前」。 */
  label: string;
}

/**
 * 把轨迹按点击的时刻切成几段。点击自己也会在轨迹里留一个采样（时刻和点击记录相同），按时刻把它去掉，只留真正的移动。
 * 只取两次点击之间的段。第一次点击之前那一段不看：指针进画布之前在哪里记不到，这一段往往是移动的后半截，
 * 人手减速接近目标的那一小段本来就又直又匀（2026-12-22 用合成轨迹试过：把它算进去，像人的一组 3000 组里有 16 组被判成匀速、6 组被判成笔直）。
 */
function segmentsBetween(trail: TrailPoint[], clicks: ClickSample[]): Segment[] {
  const sorted = [...trail].sort((a, b) => a[0] - b[0]);
  const clickAt = new Set(clicks.map((c) => c.t));
  const moves = sorted.filter((p) => !clickAt.has(p[0]));
  const out: Segment[] = [];
  for (let i = 1; i < clicks.length; i += 1) {
    const from = clicks[i - 1]!;
    const to = clicks[i]!;
    out.push({ from, to, samples: moves.filter((p) => p[0] > from.t && p[0] < to.t), label: `第 ${i + 1} 次点击之前` });
  }
  return out;
}

const mean = (xs: number[]): number => (xs.length > 0 ? xs.reduce((s, v) => s + v, 0) / xs.length : 0);

/** 步长的变异系数。一步都没动（均值是 0）时没有匀速可言，返回 null。 */
function stepCv(samples: TrailPoint[]): number | null {
  const steps: number[] = [];
  for (let i = 1; i < samples.length; i += 1) steps.push(Math.hypot(samples[i]![1] - samples[i - 1]![1], samples[i]![2] - samples[i - 1]![2]));
  const m = mean(steps);
  if (!(m > 0)) return null;
  return Math.sqrt(mean(steps.map((v) => (v - m) ** 2))) / m;
}

/** 采样点到 from→to 连线的最大垂直偏差（叉积除以连线长度）。 */
function maxDeviation(seg: Segment): number {
  const dx = seg.to.x - seg.from.x;
  const dy = seg.to.y - seg.from.y;
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return 0;
  let worst = 0;
  for (const p of seg.samples) worst = Math.max(worst, Math.abs((p[1] - seg.from.x) * dy - (p[2] - seg.from.y) * dx) / len);
  return worst;
}

/** 相邻的点击间隔几乎相等，而且点得不快。间隔不到两个时无从比较，返回 false。 */
export function fixedRhythm(clicks: readonly ClickSample[]): boolean {
  if (clicks.length < 3) return false;
  for (let i = 2; i < clicks.length; i += 1) {
    const d1 = clicks[i - 1]!.t - clicks[i - 2]!.t;
    const d2 = clicks[i]!.t - clicks[i - 1]!.t;
    const m = (d1 + d2) / 2;
    if (m < RHYTHM_MIN_MEAN_MS) return false;
    if (Math.abs(d1 - d2) > Math.max(RHYTHM_SLACK_MS, RHYTHM_SLACK_RATIO * m)) return false;
  }
  return true;
}

/** 点击间隔的说法，例如「803、801 毫秒」。 */
function rhythmText(clicks: readonly ClickSample[]): string {
  const gaps: number[] = [];
  for (let i = 1; i < clicks.length; i += 1) gaps.push(Math.round(clicks[i]!.t - clicks[i - 1]!.t));
  return gaps.join('、');
}

/**
 * 把判定的中间数值摘出来，给「真人数据校准」用（见 apps/api/src/modules/clickTrailStats.ts）。
 * 只返回数值，不含任何内容：不记坐标、不记是哪个字。旧客户端没报 clicks 时返回全空。
 */
export interface ClickTrailFeatures {
  reactionMs: number | null;
  samples: number | null;
  maxDevPx: number | null;
  uniformCv: number | null;
  rhythmDeltaMs: number | null;
}

export function clickTrailFeatures(input: ClickTrailInput | null): ClickTrailFeatures {
  if (!input) return { reactionMs: null, samples: null, maxDevPx: null, uniformCv: null, rhythmDeltaMs: null };
  const { clicks, trail, readyAt } = input;
  const segments = segmentsBetween(trail, clicks);
  const reactionMs = readyAt !== null ? Math.round(clicks[0]!.t - readyAt) : null;
  const samples = segments.length > 0 ? Math.min(...segments.map((s) => s.samples.length)) : null;
  // 「最直的那段」「最匀的那段」最接近被判定的那一段，所以取最小偏差、最小变异系数。
  const devs = segments.filter((s) => s.samples.length >= 2).map(maxDeviation);
  const cvs = segments.map((s) => stepCv(s.samples)).filter((v): v is number => v !== null);
  let rhythmDeltaMs: number | null = null;
  if (clicks.length >= 3) {
    const gaps: number[] = [];
    for (let i = 1; i < clicks.length; i += 1) gaps.push(clicks[i]!.t - clicks[i - 1]!.t);
    for (let i = 1; i < gaps.length; i += 1) {
      const delta = Math.abs(gaps[i]! - gaps[i - 1]!);
      rhythmDeltaMs = rhythmDeltaMs === null ? delta : Math.min(rhythmDeltaMs, delta);
    }
  }
  return {
    reactionMs,
    samples,
    maxDevPx: devs.length > 0 ? Math.round(Math.min(...devs) * 100) / 100 : null,
    uniformCv: cvs.length > 0 ? Math.round(Math.min(...cvs) * 1000) / 1000 : null,
    rhythmDeltaMs: rhythmDeltaMs === null ? null : Math.round(rhythmDeltaMs),
  };
}

/**
 * 分析一次点字题的点击。任何一项命中就不像人，reasons 里写明是哪一项、具体数值。
 *
 * 没有上报点击记录（旧版脚本、或者故意不带）按不像人处理，和滑块题没有轨迹时的做法一致：
 * 否则程序只要少发一个字段就能绕过整项检查。
 *
 * 「点击间隔几乎一样」只记在 notes 里，不单独定罪：题目只点三个字，能比的间隔只有一对，
 * 真人两次间隔碰巧相差不到 60 毫秒并不少见（2026-12-22 合成轨迹实测 3000 组里有 601 组，20%），
 * 单凭它判死会误伤两成真人。它和别的项同时出现时，说明程序连节奏都是定死的，一起记进事件。
 */
export function analyzeClickTrail(input: ClickTrailInput | null, opts: ClickTrailOptions): ClickTrailAnalysis {
  if (!input) return { human: false, reasons: [NO_CLICK_RECORD], notes: [], samples: 0 };
  const { clicks, trail, readyAt } = input;
  const segments = segmentsBetween(trail, clicks);
  const samples = segments.reduce((s, seg) => s + seg.samples.length, 0);
  const reasons: string[] = [];
  const notes: string[] = [];

  if (opts.expected !== undefined && clicks.length !== opts.expected) reasons.push(`点击记录有 ${clicks.length} 条，答案里有 ${opts.expected} 个点`);

  // a. 反应时间。题目画好的时刻没上报时不查。
  if (readyAt !== null && clicks[0]!.t - readyAt < MIN_REACTION_MS) reasons.push(`题目出来 ${Math.max(0, Math.round(clicks[0]!.t - readyAt))} 毫秒就点了第一次`);

  // c. 固定节奏。触屏也看：手指连点的时间间隔同样会有快有慢。
  if (fixedRhythm(clicks)) notes.push(`点击间隔几乎一样（${rhythmText(clicks)} 毫秒）`);

  // b、d、e 都要看指针是怎么移过去的。手指点按之间没有移动采样，触屏不查。
  if (!opts.touch) {
    for (const seg of segments) {
      const first = seg.samples[0];
      const last = seg.samples[seg.samples.length - 1];
      if (seg.samples.length < MIN_SEGMENT_SAMPLES) reasons.push(`${seg.label}指针几乎没有移动（${seg.samples.length} 个采样）`);
      else if (first && last && last[0] - first[0] < MIN_SEGMENT_MS) reasons.push(`${seg.label}指针是瞬移过去的（移动只用了 ${Math.round(last[0] - first[0])} 毫秒）`);
      if (seg.samples.length >= STRAIGHT_MIN_SAMPLES && Math.hypot(seg.to.x - seg.from.x, seg.to.y - seg.from.y) > STRAIGHT_MIN_LEN_PX && maxDeviation(seg) < STRAIGHT_DEV_PX) reasons.push(`${seg.label}指针走的是一条笔直的线`);
      const cv = seg.samples.length >= UNIFORM_MIN_SAMPLES ? stepCv(seg.samples) : null;
      if (cv !== null && cv < UNIFORM_CV) reasons.push(`${seg.label}指针是匀速挪过去的`);
    }
  }
  return { human: reasons.length === 0, reasons, notes, samples };
}
