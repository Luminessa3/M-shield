/**
 * 滑块的轨迹分析。一道好的滑块题，防线不在图片上（图像识别很容易找到缺口），
 * 而在人拖动时留下的痕迹：真人会有停顿、微调、回拉和上下抖动，程序合成的是匀速直线。
 */

/** 轨迹点：[毫秒时间戳, x 坐标, y 坐标]。 */
export type TrailPoint = [number, number, number];

export interface TrailAnalysis {
  human: boolean;
  reasons: string[];
  samples: number;
  durationMs: number;
}

export function normalizeTrail(raw: unknown): TrailPoint[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is [number, number, number] => Array.isArray(p) && p.length >= 3 && p.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n)))
    .slice(0, 600)
    .map((p) => [p[0], p[1], p[2]]);
}

export function analyzeSliderTrail(trail: TrailPoint[], opts: { touch: boolean; moved: number }): TrailAnalysis {
  const reasons: string[] = [];
  const samples = trail.length;
  if (samples < 6) reasons.push('轨迹点太少');
  const sorted = [...trail].sort((a, b) => a[0] - b[0]);
  const durationMs = samples >= 2 ? sorted[sorted.length - 1]![0] - sorted[0]![0] : 0;
  if (durationMs < 250) reasons.push(`拖动太快（${Math.round(durationMs)} 毫秒）`);
  if (durationMs > 20000) reasons.push('拖动太慢');

  if (sorted.length >= 3) {
    const dx: number[] = [];
    const dt: number[] = [];
    const ys = new Set<number>();
    let reversals = 0;
    let sign = 0;
    for (let i = 1; i < sorted.length; i += 1) {
      const a = sorted[i - 1]!;
      const b = sorted[i]!;
      const d = b[1] - a[1];
      dx.push(d);
      dt.push(Math.max(0, b[0] - a[0]));
      ys.add(Math.round(b[2]));
      if (d !== 0) {
        const s = d > 0 ? 1 : -1;
        if (sign !== 0 && s !== sign) reversals += 1;
        sign = s;
      }
    }
    const mean = dx.reduce((s, v) => s + v, 0) / dx.length;
    const variance = dx.reduce((s, v) => s + (v - mean) ** 2, 0) / dx.length;
    const cv = mean !== 0 ? Math.sqrt(variance) / Math.abs(mean) : 0;
    // 匀速直线：每一步的位移几乎一样。真人的手做不到。
    if (dx.length >= 5 && cv < 0.12) reasons.push('速度太均匀，不像人手');
    if (dx.length >= 8 && reversals === 0 && cv < 0.3) reasons.push('一次停顿和回拉都没有');
    const steps = dt.filter((t) => t > 0);
    if (steps.length >= 6) {
      const meanDt = steps.reduce((s, v) => s + v, 0) / steps.length;
      const varDt = steps.reduce((s, v) => s + (v - meanDt) ** 2, 0) / steps.length;
      if (meanDt > 0 && Math.sqrt(varDt) / meanDt < 0.15) reasons.push('事件间隔像定时器');
    }
    // 鼠标拖动时 y 一定会有一点抖动；触摸事件没有 y 变化，不查。
    if (!opts.touch && ys.size < 3) reasons.push('纵向完全没有抖动');
  }
  if (opts.moved < 3) reasons.push('几乎没有移动');
  return { human: reasons.length === 0, reasons, samples, durationMs };
}
