import type { ClickGlyph, ClickTextPuzzle, SliderPuzzle } from '@mshield/protocol';
import { h, injectStyles } from '../common/dom';
/**
 * 两道交互题：滑块拼图和点字。
 *
 * 滑块：背景图上缺了一块，把下面的拼块拖到缺口里。服务端只认拼块左边缘在背景图坐标系里的位置和拖动的轨迹。
 * 点字：一张壁纸背景上散着几个彩色的字（或符号），按提示的顺序点。客户端只上报「点在了哪里」（题面坐标），
 *       每次点击是否落在要点的字上，由服务端拿封存的字的位置来判。点过的位置画一个带序号的圆圈（1、2、3…）。
 */

export type Trail = [number, number, number][];

export interface PuzzleAnswer {
  answer: unknown;
  trail?: Trail;
  /** 用键盘完成的。轨迹检查对键盘不适用，服务端会跳过。 */
  keyboard?: boolean;
}

export interface PuzzleOptions {
  /** 中止信号（比如访客点了「换一题」）。中止后题目立刻收尾，这个 promise 以「已取消」结束，不算访客的失败。 */
  signal?: AbortSignal;
  /** 宿主自己画标题栏（人机验证组件：标题 + 换一题）时传 true，题目不再画「点字验证」那一行，免得出现两个标题。 */
  headless?: boolean;
}

/** 题目被取消时抛的错误。调用方据此直接换题，不计入失败。 */
export class PuzzleCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'PuzzleCancelled';
  }
}

export const isPuzzleCancelled = (err: unknown): boolean => err instanceof PuzzleCancelled;

/** 素材地址是相对防护盾域名的；嵌在别的网站上时要补上协议和域名。 */
export function assetUrl(path: string, base: string): string {
  try {
    return new URL(path, base).toString();
  } catch {
    return path;
  }
}

/** 盯着中止信号：一旦中止就收尾并以「已取消」结束。返回一个函数，正常收尾时调用它，免得中止后再去收尾一次。 */
function watchAbort(options: PuzzleOptions, cleanup: () => void, reject: (err: unknown) => void): () => void {
  const signal = options.signal;
  if (!signal) return () => undefined;
  const onAbort = (): void => {
    cleanup();
    reject(new PuzzleCancelled());
  };
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

// ---------- 滑块 ----------

export function renderSlider(container: HTMLElement, puzzle: SliderPuzzle, assetBase: string, options: PuzzleOptions = {}): Promise<PuzzleAnswer> {
  injectStyles();
  return new Promise((resolve, reject) => {
    const displayWidth = Math.max(220, Math.min(container.clientWidth || 320, puzzle.bw));
    // scale 是「显示像素 → 背景图像素」的比率：交卷时把显示坐标换算成背景坐标用它乘；把背景尺寸换算成显示尺寸用它除。
    const scale = puzzle.bw / displayWidth;
    const displayHeight = Math.round(puzzle.bh / scale);
    const pieceWidth = Math.max(18, Math.round(puzzle.pw / scale));
    const pieceHeight = Math.max(18, Math.round(puzzle.ph / scale));
    const maxLeft = displayWidth - pieceWidth;
    let left = 0;
    const trail: Trail = [[0, 0, 0]];
    const startedAt = performance.now();

    const bg = h('img', { src: assetUrl(puzzle.bgUrl, assetBase), alt: '', draggable: 'false' });
    bg.style.width = `${displayWidth}px`;
    bg.style.height = `${displayHeight}px`;
    // 拼块可能是一张单独的图片，也可能是图集里的一块。统一用背景图来画：把整张图按显示比例缩放
    // （比例 = 拼块的显示宽度 ÷ 拼块在图里的宽度），再用背景位置把要的那一块挪进来。
    const piece = h('div', { class: 'ms-piece', 'aria-hidden': 'true' });
    const pieceScale = pieceWidth / puzzle.pw;
    piece.style.width = `${pieceWidth}px`;
    piece.style.height = `${pieceHeight}px`;
    piece.style.top = `${Math.round(puzzle.pieceY / scale)}px`;
    piece.style.backgroundImage = `url("${assetUrl(puzzle.pieceUrl, assetBase)}")`;
    piece.style.backgroundSize = `${(puzzle.pieceSheetW * pieceScale).toFixed(3)}px ${(puzzle.pieceSheetH * pieceScale).toFixed(3)}px`;
    piece.style.backgroundPosition = `${-(puzzle.pieceSx * pieceScale).toFixed(3)}px ${-(puzzle.pieceSy * pieceScale).toFixed(3)}px`;
    const thumb = h('div', { class: 'ms-thumb', role: 'slider', tabindex: '0', 'aria-label': '拖动滑块完成验证', 'aria-valuemin': '0', 'aria-valuemax': String(Math.round(maxLeft)), 'aria-valuenow': '0' }, '⟨⟩');
    const track = h('div', { class: 'ms-track' }, thumb);
    const hint = h('div', { class: 'ms-hint', 'aria-live': 'polite' }, '拖动滑块，把拼块移到缺口处');
    container.replaceChildren(h('div', { class: 'ms-slider' }, bg, piece), track, hint);

    const draw = (): void => {
      piece.style.left = `${left}px`;
      thumb.style.left = `${left}px`;
      thumb.setAttribute('aria-valuenow', String(Math.round(left)));
    };

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let lastT = 0;
    const onDown = (e: PointerEvent): void => {
      if (dragging) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      thumb.setPointerCapture?.(e.pointerId);
      piece.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    };
    const onMove = (e: PointerEvent): void => {
      if (!dragging) return;
      const next = Math.max(0, Math.min(maxLeft, e.clientX - startX));
      if (next === left && trail.length > 1) return;
      left = next;
      const now = performance.now() - startedAt;
      // 采样：每 8 毫秒最多记一个点，一次拖动几百个点足够了。
      if (now - lastT >= 8 || trail.length < 2) {
        trail.push([Math.round(now), Math.round(left * scale), Math.round(e.clientY - startY)]);
        lastT = now;
      }
      draw();
    };
    const onUp = (): void => {
      if (!dragging) return;
      dragging = false;
      if (left < 4) return; // 只是点了一下，没拖
      trail.push([Math.round(performance.now() - startedAt), Math.round(left * scale), trail[trail.length - 1]?.[2] ?? 0]);
      cleanup();
      track.classList.add('is-done');
      thumb.textContent = '✓';
      resolve({ answer: Math.round(left * scale), trail });
    };
    const onKey = (e: KeyboardEvent): void => {
      const delta = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -3 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 3 : 0;
      if (!delta) return;
      e.preventDefault();
      left = Math.max(0, Math.min(maxLeft, left + delta));
      draw();
    };
    // Enter 交卷。用键盘拖不出真人样的轨迹，交卷时带上 keyboard 标记，服务端不查轨迹。
    const onEnter = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && left > 0) {
        e.preventDefault();
        cleanup();
        resolve({ answer: Math.round(left * scale), keyboard: true });
      }
    };
    let detachAbort = (): void => undefined;
    const cleanup = (): void => {
      for (const el of [piece, thumb]) {
        el.removeEventListener('pointerdown', onDown as EventListener);
        el.removeEventListener('pointermove', onMove as EventListener);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
      }
      thumb.removeEventListener('keydown', onKey);
      thumb.removeEventListener('keydown', onEnter);
      detachAbort();
      hint.textContent = '';
    };
    for (const el of [piece, thumb]) {
      el.addEventListener('pointerdown', onDown as EventListener);
      el.addEventListener('pointermove', onMove as EventListener);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    }
    thumb.addEventListener('keydown', onKey);
    thumb.addEventListener('keydown', onEnter);
    draw();
    thumb.focus({ preventScroll: true });
    detachAbort = watchAbort(options, cleanup, reject);
  });
}

// ---------- 点字 ----------

type ClickPoint = [number, number];

/** 点过的位置画的圆圈的半径（题面逻辑像素）。 */
const MARKER_RADIUS = 13;
/** 轮廓色：字周围的深色描边，压在照片上才看得清。 */
const OUTLINE = '#0f1115';

const imageCache = new Map<string, Promise<HTMLImageElement>>();

function loadImage(url: string): Promise<HTMLImageElement> {
  let pending = imageCache.get(url);
  if (!pending) {
    pending = new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('题目图片没有加载出来'));
      img.src = url;
    });
    // 加载失败不留在缓存里，换一题时可以重新加载。
    pending.catch(() => imageCache.delete(url));
    imageCache.set(url, pending);
  }
  return pending;
}

const stampCache = new Map<string, HTMLCanvasElement>();

/**
 * 从图片（或图集里的一块）裁出一个字，染成指定的颜色。字形图是纯白的遮罩：
 * 先按原样画一遍，再用 source-in 铺一层颜色，形状不变、颜色换成要的。
 */
function tintedStamp(img: HTMLImageElement, glyph: ClickGlyph, color: string): HTMLCanvasElement {
  const sx = glyph.ox ?? 0;
  const sy = glyph.oy ?? 0;
  const sw = glyph.ow ?? img.naturalWidth;
  const sh = glyph.oh ?? img.naturalHeight;
  const key = `${img.src}|${sx},${sy},${sw},${sh}|${color}`;
  let stamp = stampCache.get(key);
  if (!stamp) {
    stamp = document.createElement('canvas');
    stamp.width = Math.max(1, sw);
    stamp.height = Math.max(1, sh);
    const c = stamp.getContext('2d');
    if (c) {
      c.drawImage(img, sx, sy, sw, sh, 0, 0, stamp.width, stamp.height);
      c.globalCompositeOperation = 'source-in';
      c.fillStyle = color;
      c.fillRect(0, 0, stamp.width, stamp.height);
    }
    if (stampCache.size > 400) stampCache.clear();
    stampCache.set(key, stamp);
  }
  return stamp;
}

const OUTLINE_OFFSETS: ReadonlyArray<readonly [number, number]> = [[-1, 0], [1, 0], [0, -1], [0, 1], [-0.7, -0.7], [0.7, -0.7], [-0.7, 0.7], [0.7, 0.7]];

/** 把一个字画到题面上：先在八个方向各画一遍深色的当描边，再在中间画亮色的。 */
function drawGlyph(ctx: CanvasRenderingContext2D, img: HTMLImageElement, glyph: ClickGlyph, scale: number): void {
  const w = glyph.w * scale;
  const h = glyph.h * scale;
  const outline = tintedStamp(img, glyph, OUTLINE);
  const fill = tintedStamp(img, glyph, glyph.color);
  const o = Math.max(1.5, w * 0.04);
  ctx.save();
  ctx.translate((glyph.x + glyph.w / 2) * scale, (glyph.y + glyph.h / 2) * scale);
  ctx.rotate((glyph.r * Math.PI) / 180);
  for (const [dx, dy] of OUTLINE_OFFSETS) ctx.drawImage(outline, -w / 2 + dx * o, -h / 2 + dy * o, w, h);
  ctx.drawImage(fill, -w / 2, -h / 2, w, h);
  ctx.restore();
}

/** 点过的位置：一个带序号的圆圈。 */
function drawMarker(ctx: CanvasRenderingContext2D, x: number, y: number, n: number, scale: number): void {
  const r = MARKER_RADIUS * scale;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,.96)';
  ctx.fill();
  ctx.lineWidth = Math.max(1.5, 2 * scale);
  ctx.strokeStyle = OUTLINE;
  ctx.stroke();
  ctx.fillStyle = OUTLINE;
  ctx.font = `700 ${Math.max(12, Math.round(14 * scale))}px system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(n), x, y + 1);
  ctx.restore();
}

function drawCrosshair(ctx: CanvasRenderingContext2D, x: number, y: number, scale: number): void {
  const r = 9 * scale;
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = OUTLINE;
  ctx.beginPath();
  ctx.arc(x, y, r + 2, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = '#fff';
  ctx.beginPath();
  ctx.moveTo(x - r, y);
  ctx.lineTo(x + r, y);
  ctx.moveTo(x, y - r);
  ctx.lineTo(x, y + r);
  ctx.stroke();
  ctx.restore();
}

/**
 * 点字题。按提示的顺序在题面上点击。返回的 answer 是 { points: [[x, y], …] }，坐标是题面的逻辑坐标；
 * 另外带上指针在题面上移动的轨迹 [毫秒, x, y]，服务端拿它看操作像不像人。
 *
 * 操作：鼠标或手指点；也可以用键盘——方向键移动十字光标，回车落点，退格撤销。
 * 点在已有的圆圈上是把它去掉。
 */
export function renderClickText(container: HTMLElement, puzzle: ClickTextPuzzle, assetBase: string, options: PuzzleOptions = {}): Promise<PuzzleAnswer> {
  injectStyles();
  return new Promise((resolve, reject) => {
    const displayWidth = Math.max(240, Math.min(container.clientWidth || 320, puzzle.width));
    // scale：题面的逻辑像素 → 屏幕像素。交卷的坐标按逻辑像素上报。
    const scale = displayWidth / puzzle.width;
    const displayHeight = Math.round(puzzle.height * scale);
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));

    const canvas = h('canvas', { class: 'ms-canvas', tabindex: '0', role: 'img', 'aria-label': '点字验证。按提示的顺序点击文字或符号；也可以用方向键移动光标、按回车落点。' });
    canvas.style.width = `${displayWidth}px`;
    canvas.style.height = `${displayHeight}px`;
    canvas.width = Math.round(displayWidth * dpr);
    canvas.height = Math.round(displayHeight * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('这个浏览器不支持画布，没法显示点字题'));
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const prompt = h('div', { class: 'ms-prompt' }, h('span', { style: 'background:none;color:#666;font-weight:400' }, '请依次点击'), ...puzzle.prompt.map((c: string) => h('span', {}, c)));
    const undo = h('button', { type: 'button', 'aria-label': '撤销上一个', disabled: true }, '撤销');
    // 题面（画布 + 下面一行提示和「撤销」）占的宽度和画布一样，居中放，提示语的中心和画布对齐。
    const hint = h('div', { class: 'ms-hint', 'aria-live': 'polite' }, '正在加载题目…');
    const foot = h('div', { class: 'ms-click-foot' }, hint, undo);
    const body = h('div', { class: 'ms-click-body', style: `width:${displayWidth}px` }, canvas, foot);
    container.replaceChildren(...(options.headless ? [] : [h('div', { class: 'ms-pop-head' }, h('b', {}, '点字验证'))]), prompt, body);

    const wanted = puzzle.prompt.length;
    const points: ClickPoint[] = [];
    const trail: Trail = [];
    const startedAt = performance.now();
    let lastSample = 0;
    let finished = false;
    let images: { bg: HTMLImageElement; glyphs: Array<{ glyph: ClickGlyph; img: HTMLImageElement }> } | null = null;
    // 键盘模式的十字光标（逻辑坐标）。没用过键盘时是 null，不画。
    let cursor: ClickPoint | null = null;

    const toLogical = (clientX: number, clientY: number): ClickPoint => {
      const rect = canvas.getBoundingClientRect();
      return [(clientX - rect.left) / scale, (clientY - rect.top) / scale];
    };
    const clamp = (p: ClickPoint): ClickPoint => [Math.max(0, Math.min(puzzle.width, p[0])), Math.max(0, Math.min(puzzle.height, p[1]))];

    const draw = (): void => {
      ctx.clearRect(0, 0, displayWidth, displayHeight);
      if (!images) {
        ctx.fillStyle = '#e9edf3';
        ctx.fillRect(0, 0, displayWidth, displayHeight);
        return;
      }
      // 背景：等比铺满，多出来的部分居中裁掉。
      const bg = images.bg;
      const cover = Math.max(displayWidth / bg.naturalWidth, displayHeight / bg.naturalHeight);
      const sw = displayWidth / cover;
      const sh = displayHeight / cover;
      ctx.drawImage(bg, (bg.naturalWidth - sw) / 2, (bg.naturalHeight - sh) / 2, sw, sh, 0, 0, displayWidth, displayHeight);
      // 压暗一点，字更清楚。
      ctx.fillStyle = 'rgba(0,0,0,.2)';
      ctx.fillRect(0, 0, displayWidth, displayHeight);
      for (const { glyph, img } of images.glyphs) drawGlyph(ctx, img, glyph, scale);
      points.forEach((p, i) => drawMarker(ctx, p[0] * scale, p[1] * scale, i + 1, scale));
      if (cursor) drawCrosshair(ctx, cursor[0] * scale, cursor[1] * scale, scale);
    };

    const updateHint = (): void => {
      if (!images) return;
      hint.textContent = points.length === 0 ? `按顺序点击 ${wanted} 个字或符号` : `已点击 ${points.length} / ${wanted}`;
      undo.disabled = finished || points.length === 0;
    };

    /** 在某个位置落一个点。点在已有的圆圈上：去掉那个圆圈。 */
    const place = (raw: ClickPoint): void => {
      if (finished || !images) return;
      const p = clamp(raw);
      const hit = points.findIndex((q) => Math.hypot((q[0] - p[0]) * scale, (q[1] - p[1]) * scale) <= MARKER_RADIUS * scale);
      if (hit >= 0) {
        points.splice(hit, 1);
        draw();
        updateHint();
        return;
      }
      if (points.length >= wanted) return;
      points.push([Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
      trail.push([Math.round(performance.now() - startedAt), Math.round(p[0]), Math.round(p[1])]);
      draw();
      updateHint();
      if (points.length === wanted) {
        finished = true;
        hint.textContent = '正在确认…';
        // 让最后一个圆圈先画出来。
        setTimeout(() => {
          cleanup();
          resolve({ answer: { points: points.map((q) => [q[0], q[1]] as ClickPoint) }, ...(trail.length > 1 ? { trail } : {}) });
        }, 200);
      }
    };

    const onDown = (ev: PointerEvent): void => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      cursor = null;
      place(toLogical(ev.clientX, ev.clientY));
    };
    const onMove = (ev: PointerEvent): void => {
      // 指针轨迹：每 16 毫秒最多记一个点。服务端用它看操作像不像人。
      const now = performance.now() - startedAt;
      if (now - lastSample < 16 || trail.length >= 600) return;
      lastSample = now;
      const p = toLogical(ev.clientX, ev.clientY);
      if (p[0] < 0 || p[1] < 0 || p[0] > puzzle.width || p[1] > puzzle.height) return;
      trail.push([Math.round(now), Math.round(p[0]), Math.round(p[1])]);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (!images) return;
      const step = ev.shiftKey ? 2 : 8;
      if (!cursor) cursor = [puzzle.width / 2, puzzle.height / 2];
      switch (ev.key) {
        case 'ArrowLeft':
          cursor = clamp([cursor[0] - step, cursor[1]]);
          break;
        case 'ArrowRight':
          cursor = clamp([cursor[0] + step, cursor[1]]);
          break;
        case 'ArrowUp':
          cursor = clamp([cursor[0], cursor[1] - step]);
          break;
        case 'ArrowDown':
          cursor = clamp([cursor[0], cursor[1] + step]);
          break;
        case 'Enter':
        case ' ':
          place(cursor);
          break;
        case 'Backspace':
        case 'Delete':
          if (points.length > 0) points.pop();
          updateHint();
          break;
        default:
          return;
      }
      ev.preventDefault();
      draw();
    };
    const onUndo = (): void => {
      if (finished) return;
      points.pop();
      draw();
      updateHint();
    };
    let detachAbort = (): void => undefined;
    const cleanup = (): void => {
      // 收尾之后不再做任何事：图片晚到了也不画。
      finished = true;
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('keydown', onKey);
      undo.removeEventListener('click', onUndo);
      detachAbort();
    };
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('keydown', onKey);
    undo.addEventListener('click', onUndo);
    draw();
    detachAbort = watchAbort(options, cleanup, reject);

    // 加载背景和字形图。字形可能合在图集里，按地址去重。
    const bgUrl = assetUrl(puzzle.background.url, assetBase);
    const glyphUrls = [...new Set(puzzle.glyphs.map((g) => assetUrl(g.img, assetBase)))];
    Promise.all([loadImage(bgUrl), ...glyphUrls.map((url) => loadImage(url))])
      .then(([bg, ...loaded]) => {
        if (finished) return;
        const byUrl = new Map(glyphUrls.map((url, i) => [url, loaded[i]!]));
        images = { bg, glyphs: puzzle.glyphs.map((glyph) => ({ glyph, img: byUrl.get(assetUrl(glyph.img, assetBase))! })) };
        draw();
        updateHint();
      })
      .catch((err: unknown) => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(err instanceof Error ? err : new Error('题目没有加载出来'));
      });
  });
}
