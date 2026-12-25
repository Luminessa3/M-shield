/** 交互题目的判分。题目的答案封在服务端签发的不透明令牌里，客户端拿不到。 */

/** 滑块落点的容差：图片宽度的 2.5%，至少 6 像素。 */
export function sliderTolerance(width: number): number {
  return Math.max(6, Math.round(width * 0.025));
}

export function checkSlider(answerX: number, expectedX: number, width: number): boolean {
  return Number.isFinite(answerX) && Math.abs(answerX - expectedX) <= sliderTolerance(width);
}

/** 旧式点字答案：客户端上报点的是哪些格子的编号。按顺序比对。 */
export function checkClickOrder(submitted: readonly string[], expected: readonly string[]): boolean {
  return submitted.length === expected.length && submitted.every((id, i) => id === expected[i]);
}

// ---------- 点字题（按坐标判定） ----------

/** 题面上的一个字所占的范围：左上角、宽高（题面的逻辑像素），以及旋转角度。 */
export interface ClickGlyphBox {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  /**
   * 笔画遮罩：把字迹缩成 32×32，一格一位（base64）。有它的时候，点不仅要落在字框里，还要落在笔画附近。
   * 只封在服务端的答案里，不下发给客户端。老题目没有这个字段，退回「只看字框」。
   */
  ink?: string;
}

/** 题面坐标里的一个点：[x, y]。 */
export type ClickPoint = [number, number];

/**
 * 给 count 个字在 width × height 的题面上找互不重叠的位置，每个字大约占 size × size，带一点旋转。
 * 先用「随机放 + 查重叠」；试了 enough 轮还放不下（题面太挤），就退回整齐的网格加一点抖动，保证一定能放完。
 *
 * 字和字之间要留够空隙（gap）：字会旋转 ±25°，旋转后实际占的地方比方框大一些，空隙太小的话两个字迹会贴在一起。
 * 2026-12-21 实测（2 万道题）：空隙 20% 时字迹之间最少 8 像素；16% 时约 0.4% 的题不到 8 像素。
 * 判断重叠要用中心点比：x、y 是左上角，字框大小又有 ±8% 的浮动，直接比左上角会让实际空隙比设定的小。
 */
export function layoutClickGlyphs(count: number, opts: { width: number; height: number; size: number; random: () => number }): ClickGlyphBox[] {
  const { width, height, size, random } = opts;
  const gap = Math.round(size * 0.2);
  const pick = (): ClickGlyphBox => {
    const w = Math.round(size * (0.92 + random() * 0.16));
    return {
      w,
      h: w,
      x: Math.round(gap + random() * Math.max(0, width - w - gap * 2)),
      y: Math.round(gap + random() * Math.max(0, height - w - gap * 2)),
      r: Math.round((random() - 0.5) * 50),
    };
  };
  const overlaps = (a: ClickGlyphBox, b: ClickGlyphBox): boolean => Math.abs(a.x + a.w / 2 - (b.x + b.w / 2)) < (a.w + b.w) / 2 + gap && Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) < (a.h + b.h) / 2 + gap;
  const placed: ClickGlyphBox[] = [];
  for (let i = 0; i < count; i += 1) {
    let candidate = pick();
    for (let attempt = 0; attempt < 400 && placed.some((p) => overlaps(p, candidate)); attempt += 1) candidate = pick();
    if (placed.some((p) => overlaps(p, candidate))) {
      // 随机放不下了：退回网格。列数按题面的宽高比来定。
      const cols = Math.ceil(Math.sqrt((count * width) / height));
      const rows = Math.ceil(count / cols);
      const cellW = width / cols;
      const cellH = height / rows;
      return Array.from({ length: count }, (_, k) => {
        const w = Math.round(Math.min(size, cellW - gap, cellH - gap));
        return {
          w,
          h: w,
          x: Math.round((k % cols) * cellW + (cellW - w) / 2 + (random() - 0.5) * Math.max(0, cellW - w - gap)),
          y: Math.round(Math.floor(k / cols) * cellH + (cellH - w) / 2 + (random() - 0.5) * Math.max(0, cellH - w - gap)),
          r: Math.round((random() - 0.5) * 50),
        };
      });
    }
    placed.push(candidate);
  }
  return placed;
}

/** 点击判定的容差：字的大小的一成多，至少 5 像素。字迹只占字框的七成左右，所以实际手感更宽松。 */
export function clickTolerance(w: number, h: number): number {
  return Math.max(5, Math.round(Math.min(w, h) * 0.12));
}

/** 点是否落在字的范围里。字是旋转过的，先把点换算回字自己的坐标再比。 */
export function pointInGlyph(px: number, py: number, g: ClickGlyphBox): boolean {
  if (!Number.isFinite(px) || !Number.isFinite(py)) return false;
  const dx = px - (g.x + g.w / 2);
  const dy = py - (g.y + g.h / 2);
  const a = (-g.r * Math.PI) / 180;
  const lx = dx * Math.cos(a) - dy * Math.sin(a);
  const ly = dx * Math.sin(a) + dy * Math.cos(a);
  const tol = clickTolerance(g.w, g.h);
  return Math.abs(lx) <= g.w / 2 + tol && Math.abs(ly) <= g.h / 2 + tol;
}

/**
 * 点字题的判分：第 i 次点击必须落在第 i 个目标字的范围里。点数不对、顺序不对、位置不对都算不过。
 * 返回第一处不对的地方（给服务端记事件用）；全部正确返回 null。
 */
const INK_GRID = 32;
/**
 * 允许点偏差几格（32 格里差 3 格，约字宽的十分之一，和原来的容差相当）。
 * 导出给构建脚本用：它按同一个值检查「这个字在题面上到底有没有够大的可点区域」
 * （见 apps/api/scripts/build-assets.ts 的 MIN_CLICK_PX 检查）。
 */
export const INK_SLACK = 3;

/** 点是不是落在字迹所在的那一片（字框里带墨迹遮罩时用）。 */
export function pointNearInk(px: number, py: number, g: ClickGlyphBox, ink: Uint8Array): boolean {
  const dx = px - (g.x + g.w / 2);
  const dy = py - (g.y + g.h / 2);
  const a = (-g.r * Math.PI) / 180;
  const lx = dx * Math.cos(a) - dy * Math.sin(a);
  const ly = dx * Math.sin(a) + dy * Math.cos(a);
  const gx = Math.round(((lx + g.w / 2) / g.w) * (INK_GRID - 1));
  const gy = Math.round(((ly + g.h / 2) / g.h) * (INK_GRID - 1));
  // 字的笔画落在哪一片，就只认那一片（外扩 INK_SLACK 格）。点在字框的空角上就落到外面了。
  let minX = INK_GRID;
  let minY = INK_GRID;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < INK_GRID; y += 1) {
    for (let x = 0; x < INK_GRID; x += 1) {
      const i = y * INK_GRID + x;
      if ((ink[i >> 3]! & (1 << (i & 7))) === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return true; // 遮罩是空的（不该发生）：退回只看字框，别把正常人挡住。
  return gx >= minX - INK_SLACK && gx <= maxX + INK_SLACK && gy >= minY - INK_SLACK && gy <= maxY + INK_SLACK;
}

/** 把 base64 的遮罩还原成字节。格式不对时返回 null（这时退回只看字框，不至于把正常人挡住）。 */
function decodeInk(mask: string): Uint8Array | null {
  try {
    const bin = typeof Buffer !== 'undefined' ? Buffer.from(mask, 'base64') : Uint8Array.from(atob(mask), (c) => c.charCodeAt(0));
    return bin.length === (INK_GRID * INK_GRID) / 8 ? new Uint8Array(bin) : null;
  } catch {
    return null;
  }
}

export function firstClickMiss(points: readonly ClickPoint[], targets: readonly ClickGlyphBox[]): { index: number; why: 'count' | 'outside' } | null {
  if (points.length !== targets.length) return { index: -1, why: 'count' };
  for (let i = 0; i < targets.length; i += 1) {
    const p = points[i];
    const target = targets[i]!;
    if (!p || !pointInGlyph(p[0], p[1], target)) return { index: i, why: 'outside' };
    // 有笔画遮罩时再严一层：点在字框的空角上不算。
    const ink = target.ink ? decodeInk(target.ink) : null;
    if (ink && !pointNearInk(p[0], p[1], target, ink)) return { index: i, why: 'outside' };
  }
  return null;
}

export function checkClickPoints(points: readonly ClickPoint[], targets: readonly ClickGlyphBox[]): boolean {
  return targets.length > 0 && firstClickMiss(points, targets) === null;
}
