import type { ChainPuzzle, ClickGlyph, ClickTextPuzzle, FlashPuzzle, HoldPuzzle, SliderPuzzle } from '@mshield/protocol';
import { h, injectStyles } from '../common/dom';
import { currentLang, translator, type Lang, type T } from '../common/i18n';
/**
 * 三种交互题：滑块拼图、点字类（点字、接力每一步、闪现）、蓄力。
 *
 * 滑块：背景图上缺了一块，把下面的拼块拖到缺口里。服务端只认拼块左边缘在背景图坐标系里的位置和拖动的轨迹。
 * 点字类：一张壁纸背景上散着几个彩色的字（或符号），按提示的顺序点。客户端上报「点在了哪里」（题面坐标）、每次点击的时刻、
 *       题目画好的时刻和指针的移动采样；每次点击是否落在要点的字上、点得像不像人，由服务端拿封存的字的位置和这些记录来判。
 *       点过的位置画一个带序号的圆圈（1、2、3…）。
 *       接力（S6）：每步只有一个字要点，服务端答对才下发下一步，整条链 15 秒。
 *       闪现（S4）：提示只显示一小会儿，之后凭记忆点，提示消失 6 秒内交卷（截止时刻在服务端）。
 * 蓄力：按住一个大按钮，一根指针在轨道上往返，指针进入高亮区时松手，连做三轮。
 *       按下、松开各上报一次；「算不算对」只看服务端收到这两次请求的时刻，客户端报的时间只用于一致性核对。
 */

export type Trail = [number, number, number][];

/**
 * 一次点击：题目开始渲染之后的毫秒数，以及点击的位置（题面逻辑坐标）。
 * 和服务端 shield-core 里的 ClickSample 同形；这里不直接引它：那个包带着 Node 的类型，浏览器端用不了。
 */
export interface ClickSample {
  t: number;
  x: number;
  y: number;
}

export interface PuzzleAnswer {
  answer: unknown;
  trail?: Trail;
  /** 点字题：每次点击的时刻（题目开始渲染后的毫秒数）和位置（题面逻辑坐标），按点击顺序。 */
  clicks?: ClickSample[];
  /** 点字题：题目画好的时刻（题目开始渲染后的毫秒数）。 */
  readyAt?: number;
  /** 是用手指（或触控笔）点的。 */
  touch?: boolean;
  /** 用键盘完成的。轨迹检查对键盘不适用，服务端会跳过。 */
  keyboard?: boolean;
  /** 蓄力题：这一次上报的是按下还是松开（在 answer 里），以及客户端估计的服务端时刻（只做一致性核对）。 */
  hold?: { step: number; seq: number; at: number; down?: number };
  /** 接力题：这一步是第几步。服务端要求它和下发的序号一致。 */
  step?: number;
}

export interface PuzzleOptions {
  /** 中止信号（比如访客点了「换一题」）。中止后题目立刻收尾，这个 promise 以「已取消」结束，不算访客的失败。 */
  signal?: AbortSignal;
  /** 宿主自己画标题栏（人机验证组件：标题 + 换一题）时传 true，题目不再画「点字验证」那一行，免得出现两个标题。 */
  headless?: boolean;
  /**
   * 取题往返时间的一半（毫秒），用来估计服务端时间。只影响画面上的指针位置，
   * 不影响判定：服务端按自己的到达时刻判，对时误差由松手窗口吸收。
   */
  latencyMs?: number;
  /** 题面上方那行标题（默认「点字验证」）。 */
  title?: string;
  /**
   * 题面文案用哪种语言。宿主（组件、嵌入式防护盾、拦截页）把自己定好的语言传进来，
   * 保证外壳标题和题面提示是同一句话的语言；不传就按 ①data-lang ②setLang ③navigator.language 自己定。
   */
  lang?: Lang;
}

/** 闪现题额外要一个「再看一次」的回调：组件和防护盾的接口不同，由调用方发请求。 */
export interface FlashOptions extends PuzzleOptions {
  /** 第 seq 次重看。返回还剩几次；error 表示这次不给看（次数用完、题目过期等）。 */
  reveal?: (seq: number) => Promise<{ revealsLeft?: number; revealsMax?: number; deadline?: number; error?: string }>;
}

/** 题目被取消时抛的错误。调用方据此直接换题，不计入失败。 */
export class PuzzleCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'PuzzleCancelled';
  }
}

export const isPuzzleCancelled = (err: unknown): boolean => err instanceof PuzzleCancelled;

/** 素材地址是相对防护盾域名的；嵌在别的网站上时要补上协议和域名。字形现在是 data URL，本身就带着协议，原样返回。 */
export function assetUrl(path: string, base: string): string {
  if (path.startsWith('data:')) return path;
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
  const t = translator(options.lang ?? currentLang());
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
    const thumb = h('div', { class: 'ms-thumb', role: 'slider', tabindex: '0', 'aria-label': t('sliderAria'), 'aria-valuemin': '0', 'aria-valuemax': String(Math.round(maxLeft)), 'aria-valuenow': '0' }, '⟨⟩');
    const track = h('div', { class: 'ms-track' }, thumb);
    const hint = h('div', { class: 'ms-hint', 'aria-live': 'polite' }, t('sliderHint'));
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
      // 松手只是交卷，还没判定。这里只显示「确认中」并锁住拼块；服务端通过之后由组件那边打勾。
      // 原来松手就打勾，没对准也会先看到一个 ✓（2026-12-22 用户反馈）。
      track.classList.add('is-busy');
      thumb.textContent = '…';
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

function loadOnce(url: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('puzzle image failed to load'));
    img.src = url;
  });
}

/**
 * 加载一张图片。按地址缓存的只有网络图片（背景、旧式的字形图集）：它们每道题都一样，换题时不用再取。
 * 字形现在是 data URL，每道题都不一样，缓存起来只会越积越多，直接加载、用完就丢。
 */
function loadImage(url: string): Promise<HTMLImageElement> {
  if (url.startsWith('data:')) return loadOnce(url);
  let pending = imageCache.get(url);
  if (!pending) {
    pending = loadOnce(url);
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
 * 只看透明度，所以字形图是完整的 RGBA 还是只有透明度通道都行。
 */
function tintedStamp(img: HTMLImageElement, glyph: ClickGlyph, color: string): HTMLCanvasElement {
  const sx = glyph.ox ?? 0;
  const sy = glyph.oy ?? 0;
  const sw = glyph.ow ?? img.naturalWidth;
  const sh = glyph.oh ?? img.naturalHeight;
  const key = `${img.src}|${sx},${sy},${sw},${sh}|${color}`;
  // 只有图集里的字形值得缓存（同一块在不同题目、不同颜色下会反复裁）；data URL 的字形每道题都不一样，没有可复用的。
  const cached = img.src.startsWith('data:') ? undefined : stampCache.get(key);
  if (cached) return cached;
  const stamp = document.createElement('canvas');
  stamp.width = Math.max(1, sw);
  stamp.height = Math.max(1, sh);
  const c = stamp.getContext('2d');
  if (c) {
    c.drawImage(img, sx, sy, sw, sh, 0, 0, stamp.width, stamp.height);
    c.globalCompositeOperation = 'source-in';
    c.fillStyle = color;
    c.fillRect(0, 0, stamp.width, stamp.height);
  }
  if (!img.src.startsWith('data:')) {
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
 * 点字类题面（点字、接力每一步、闪现）的公共交互。三种题的题面形状一样：一张壁纸 + 几个变形字 +
 * 一行提示，按顺序点其中的几个字。差别只在「提示怎么显示、什么时候截止、点几个」：
 *   - 点字：提示常显，点 3 个；
 *   - 接力：每步只有一个字要点，整条链 15 秒；
 *   - 闪现：提示只显示一小会儿，点 3 个，提示消失之后 6 秒截止。
 *
 * 返回值里 answer 是 { points: [[x, y], …] }（题面逻辑坐标），另外带指针轨迹、每次点击的记录、
 * 题目画好的时刻；服务端拿这些判「点没点对」和「点得像不像人」。
 *
 * 操作：鼠标或手指点；也可以用键盘——方向键移动十字光标，回车落点，退格撤销。点在已有的圆圈上是把它去掉。
 */
export interface GlyphCanvasHint {
  /** 已经点了几个。 */
  clicked: number;
  /** 一共要点几个。 */
  wanted: number;
  /** 离截止还有多久（毫秒）。没有限时就是 null。 */
  leftMs: number | null;
}

interface GlyphCanvasSpec {
  width: number;
  height: number;
  background: { url: string; w: number; h: number };
  glyphs: ClickGlyph[];
  /** 要按顺序点几个字。点够了就自动交卷。 */
  wanted: number;
  /** 题面上方的标题行。null 表示调用方自己画了标题（headless）。 */
  head: HTMLElement | null;
  /** 「请依次点击 xxx」那一行。由调用方画好，核心只负责摆位置（闪现要能把它换掉）。 */
  prompt: HTMLElement;
  /** 底栏里除了「撤销」之外的按钮（闪现的「再看一次」）。 */
  extraButtons?: HTMLElement[];
  /** 点了几下之后提示行写什么。 */
  hintText: (hint: GlyphCanvasHint) => string;
  /** 截止时刻（服务端毫秒）。给了就显示倒计时，到点自动交卷（过没过由服务端判）。 */
  deadline?: number;
  /** 服务端时间的估计（毫秒），只用来算倒计时。 */
  serverNow?: number;
  /** 字都画出来的那一刻回调。闪现的提示从这时开始计时消失。 */
  onReady?: () => void;
  /** 画布的读屏说明。 */
  ariaLabel: string;
}

function renderGlyphCanvas(container: HTMLElement, spec: GlyphCanvasSpec, assetBase: string, options: PuzzleOptions): Promise<PuzzleAnswer> {
  injectStyles();
  const t = translator(options.lang ?? currentLang());
  return new Promise((resolve, reject) => {
    const displayWidth = Math.max(240, Math.min(container.clientWidth || 320, spec.width));
    // scale：题面的逻辑像素 → 屏幕像素。交卷的坐标按逻辑像素上报。
    const scale = displayWidth / spec.width;
    const displayHeight = Math.round(spec.height * scale);
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));

    const canvas = h('canvas', { class: 'ms-canvas', tabindex: '0', role: 'img', 'aria-label': spec.ariaLabel });
    canvas.style.width = `${displayWidth}px`;
    canvas.style.height = `${displayHeight}px`;
    canvas.width = Math.round(displayWidth * dpr);
    canvas.height = Math.round(displayHeight * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error(t('errCanvas')));
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const undo = h('button', { type: 'button', 'aria-label': t('undoAria'), disabled: true }, t('undo'));
    const hint = h('div', { class: 'ms-hint', 'aria-live': 'polite' }, t('loading'));
    const foot = h('div', { class: 'ms-click-foot' }, hint, ...(spec.extraButtons ?? []), undo);
    // 题面（画布 + 下面一行提示和按钮）占的宽度和画布一样，居中放，提示语的中心和画布对齐。
    const body = h('div', { class: 'ms-click-body', style: `width:${displayWidth}px` }, canvas, foot);
    container.replaceChildren(...(spec.head ? [spec.head] : []), spec.prompt, body);

    const wanted = spec.wanted;
    const points: ClickPoint[] = [];
    const trail: Trail = [];
    /** 每次点击的时刻和位置，和 points 一一对应。服务端拿它看点击的节奏像不像人。 */
    const clicks: ClickSample[] = [];
    /** 题目画好的时刻（图片加载完、字画出来）。从它到第一次点击是访客的反应时间。 */
    let readyAt: number | undefined;
    let usedTouch = false;
    let usedKeyboard = false;
    const startedAt = performance.now();
    let lastSample = 0;
    let finished = false;
    let images: { bg: HTMLImageElement; glyphs: Array<{ glyph: ClickGlyph; img: HTMLImageElement }> } | null = null;
    // 键盘模式的十字光标（逻辑坐标）。没用过键盘时是 null，不画。
    let cursor: ClickPoint | null = null;
    // 上报的坐标留一位小数。取整的话，沿斜线匀速挪过去的指针在记录里每一步长短不一，服务端就认不出「匀速」。
    const round1 = (v: number): number => Math.round(v * 10) / 10;
    // 服务端时间的估计值：只影响画面上的倒计时，不影响判定。
    const skew = spec.serverNow === undefined ? 0 : spec.serverNow - performance.now();
    let ticker: ReturnType<typeof setInterval> | null = null;

    const leftMs = (): number | null => (spec.deadline === undefined ? null : Math.round(spec.deadline - (performance.now() + skew)));

    const toLogical = (clientX: number, clientY: number): ClickPoint => {
      const rect = canvas.getBoundingClientRect();
      return [(clientX - rect.left) / scale, (clientY - rect.top) / scale];
    };
    const clamp = (p: ClickPoint): ClickPoint => [Math.max(0, Math.min(spec.width, p[0])), Math.max(0, Math.min(spec.height, p[1]))];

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
      hint.textContent = spec.hintText({ clicked: points.length, wanted, leftMs: leftMs() });
      undo.disabled = finished || points.length === 0;
    };

    /** 交卷：把点过的位置和记录收好交出去。点够了、或者到了截止时刻都走这里。 */
    const submit = (): void => {
      if (finished) return;
      finished = true;
      hint.textContent = t('confirming');
      if (ticker) clearInterval(ticker);
      ticker = null;
      // 让最后一个圆圈先画出来。
      setTimeout(() => {
        cleanup();
        resolve({
          answer: { points: points.map((q) => [q[0], q[1]] as ClickPoint) },
          ...(trail.length > 1 ? { trail } : {}),
          clicks: clicks.map((c) => ({ t: c.t, x: c.x, y: c.y })),
          readyAt,
          touch: usedTouch,
          keyboard: usedKeyboard,
        });
      }, 200);
    };

    /** 在某个位置落一个点。点在已有的圆圈上：去掉那个圆圈。via 说明是点的还是按键盘落的。 */
    const place = (raw: ClickPoint, via: 'pointer' | 'keyboard'): void => {
      if (finished || !images) return;
      if (via === 'keyboard') usedKeyboard = true;
      const p = clamp(raw);
      const hit = points.findIndex((q) => Math.hypot((q[0] - p[0]) * scale, (q[1] - p[1]) * scale) <= MARKER_RADIUS * scale);
      if (hit >= 0) {
        points.splice(hit, 1);
        clicks.splice(hit, 1);
        draw();
        updateHint();
        return;
      }
      if (points.length >= wanted) return;
      const at: ClickPoint = [round1(p[0]), round1(p[1])];
      const now = Math.round(performance.now() - startedAt);
      points.push(at);
      clicks.push({ t: now, x: at[0], y: at[1] });
      // 点击也留一个轨迹采样：服务端按时刻把它和移动采样分开。
      trail.push([now, at[0], at[1]]);
      draw();
      updateHint();
      if (points.length === wanted) submit();
    };

    const onDown = (ev: PointerEvent): void => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      cursor = null;
      // 手指、触控笔点按之间没有移动采样，服务端对触屏少查几项。
      if (ev.pointerType !== 'mouse') usedTouch = true;
      place(toLogical(ev.clientX, ev.clientY), 'pointer');
    };
    const onMove = (ev: PointerEvent): void => {
      // 指针轨迹：每 16 毫秒最多记一个点。服务端用它看操作像不像人。
      const now = performance.now() - startedAt;
      if (now - lastSample < 16 || trail.length >= 600) return;
      lastSample = now;
      const p = toLogical(ev.clientX, ev.clientY);
      if (p[0] < 0 || p[1] < 0 || p[0] > spec.width || p[1] > spec.height) return;
      trail.push([Math.round(now), round1(p[0]), round1(p[1])]);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (!images) return;
      const step = ev.shiftKey ? 2 : 8;
      if (!cursor) cursor = [spec.width / 2, spec.height / 2];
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
          place(cursor, 'keyboard');
          break;
        case 'Backspace':
        case 'Delete':
          if (points.length > 0) {
            points.pop();
            clicks.pop();
          }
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
      clicks.pop();
      draw();
      updateHint();
    };
    let detachAbort = (): void => undefined;
    const cleanup = (): void => {
      // 收尾之后不再做任何事：图片晚到了也不画。
      finished = true;
      if (ticker) clearInterval(ticker);
      ticker = null;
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

    // 限时题：每 200 毫秒刷新一次倒计时，到点自动交卷（服务端按到达时刻判，这里只是别让访客干等着）。
    if (spec.deadline !== undefined) {
      ticker = setInterval(() => {
        if (finished) return;
        updateHint();
        const left = leftMs();
        if (left !== null && left <= 0) submit();
      }, 200);
    }

    // 加载背景和字形图。字形可能合在图集里，按地址去重。
    const bgUrl = assetUrl(spec.background.url, assetBase);
    const glyphUrls = [...new Set(spec.glyphs.map((g) => assetUrl(g.img, assetBase)))];
    Promise.all([loadImage(bgUrl), ...glyphUrls.map((url) => loadImage(url))])
      .then(([bg, ...loaded]) => {
        if (finished) return;
        const byUrl = new Map(glyphUrls.map((url, i) => [url, loaded[i]!]));
        images = { bg, glyphs: spec.glyphs.map((glyph) => ({ glyph, img: byUrl.get(assetUrl(glyph.img, assetBase))! })) };
        draw();
        updateHint();
        // 字画出来了，题目才算准备好。反应时间从这里开始算。
        readyAt = Math.round(performance.now() - startedAt);
        spec.onReady?.();
      })
      .catch((err: unknown) => {
        if (finished) return;
        finished = true;
        cleanup();
        // 图片没加载出来和「题本身画不出来」分开说：前者多半是网络，后者是浏览器不支持。
        const failed = err instanceof Error && err.message === 'puzzle-image-load-failed';
        reject(new Error(failed ? t('errImage') : t('errPuzzle')));
      });
  });
}

/** 「再看一次」剩下的次数写成一句话。 */
function revealsLabel(left: number, t: T): string {
  return left > 0 ? t('revealLeft', { n: left }) : t('revealNone');
}

/** 把倒计时拼进提示行。 */
function withLeft(text: string, leftMs: number | null, t: T): string {
  if (leftMs === null) return text;
  const seconds = Math.max(0, leftMs / 1000);
  return `${text}${t('leftSec', { sec: seconds.toFixed(1) })}`;
}

export function renderClickText(container: HTMLElement, puzzle: ClickTextPuzzle, assetBase: string, options: PuzzleOptions = {}): Promise<PuzzleAnswer> {
  const t = translator(options.lang ?? currentLang());
  const prompt = h('div', { class: 'ms-prompt' }, h('span', { style: 'background:none;color:#666;font-weight:400' }, t('clickIntro')), ...puzzle.prompt.map((c: string) => h('span', {}, c)));
  return renderGlyphCanvas(
    container,
    {
      width: puzzle.width,
      height: puzzle.height,
      background: puzzle.background,
      glyphs: puzzle.glyphs,
      wanted: puzzle.prompt.length,
      head: options.headless ? null : h('div', { class: 'ms-pop-head' }, h('b', {}, options.title ?? t('titleClickText'))),
      prompt,
      hintText: ({ clicked, wanted }) => (clicked === 0 ? t('clickHintIdle', { n: wanted }) : t('clickHintProgress', { c: clicked, w: wanted })),
      ariaLabel: t('clickAria'),
    },
    assetBase,
    options,
  );
}

/**
 * 接力题的一步：四个字点一个。题面和点字题一样，只是只有一个目标字、整条链有截止时刻。
 * 交卷时额外带 step（第几步），服务端要求它和下发的那一步一致。
 */
export function renderChain(container: HTMLElement, puzzle: ChainPuzzle, assetBase: string, options: PuzzleOptions = {}): Promise<PuzzleAnswer> {
  const t = translator(options.lang ?? currentLang());
  const stepText = t('chainStep', { step: puzzle.step, steps: puzzle.steps });
  const prompt = h('div', { class: 'ms-prompt' }, h('span', { style: 'background:none;color:#666;font-weight:400' }, t('chainIntro')), ...puzzle.prompt.map((c: string) => h('span', {}, c)));
  return renderGlyphCanvas(
    container,
    {
      width: puzzle.width,
      height: puzzle.height,
      background: puzzle.background,
      glyphs: puzzle.glyphs,
      wanted: 1,
      head: options.headless ? null : h('div', { class: 'ms-pop-head' }, h('b', {}, t('chainTitle', { step: stepText }))),
      prompt,
      hintText: ({ clicked, leftMs }) => withLeft(clicked === 0 ? t('chainHintIdle', { step: stepText }) : t('chainHintClicked', { step: stepText }), leftMs, t),
      deadline: puzzle.deadline,
      serverNow: puzzle.serverNow,
      ariaLabel: t('chainAria', { step: stepText }),
    },
    assetBase,
    options,
  ).then((answer) => ({ ...answer, step: puzzle.step }));
}

/**
 * 闪现题：六个字、按顺序点三个。提示只显示 hintMs（默认 1.2 秒）就从 DOM 里整个拿掉——
 * 留在里面的话，随便截一次图或者读一次页面就拿到答案了。之后凭记忆点，提示消失 6 秒内交卷（服务端判）。
 * 「再看一次」要服务端记一次（走 options.reveal），最多 revealsMax 次，而且不会延长截止时刻。
 */
export function renderFlash(container: HTMLElement, puzzle: FlashPuzzle, assetBase: string, options: FlashOptions = {}): Promise<PuzzleAnswer> {
  injectStyles();
  const t = translator(options.lang ?? currentLang());
  let revealsLeft = puzzle.revealsMax;
  let seq = 0;
  let hiding: ReturnType<typeof setTimeout> | null = null;
  let hintVisible = false;
  const prompt = h('div', { class: 'ms-prompt' });
  // 字还没画出来（提示还没开始显示）时不能点「再看一次」：那会把一次机会浪费在「还没看到第一个提示」上。
  const revealButton = h('button', { type: 'button', class: 'ms-reveal', disabled: true }, revealsLabel(revealsLeft, t));

  const showPrompt = (): void => {
    hintVisible = true;
    prompt.replaceChildren(h('span', { style: 'background:none;color:#666;font-weight:400' }, t('clickIntro')), ...puzzle.prompt.map((ch: string) => h('span', {}, ch)));
    // 只有提示在显示的时候才关掉「再看一次」：这会儿没必要再要一次。
    revealButton.disabled = true;
  };
  const hidePrompt = (): void => {
    hintVisible = false;
    // 整个换掉，DOM 里不留答案。
    prompt.replaceChildren(h('span', { style: 'background:none;color:#666;font-weight:400' }, t('flashHidden')));
    revealButton.textContent = revealsLabel(revealsLeft, t);
    revealButton.disabled = revealsLeft <= 0;
  };
  const showForAWhile = (): void => {
    if (hiding) clearTimeout(hiding);
    showPrompt();
    hiding = setTimeout(hidePrompt, puzzle.hintMs);
  };

  revealButton.addEventListener('click', () => {
    if (hintVisible || revealsLeft <= 0 || !options.reveal) return;
    revealButton.disabled = true;
    void options
      .reveal(seq + 1)
      .then((res) => {
        if (typeof res.revealsLeft === 'number') revealsLeft = res.revealsLeft;
        if (res.error) {
          revealButton.textContent = t('revealUnavailable');
          revealButton.disabled = true;
          return;
        }
        seq += 1;
        showForAWhile();
      })
      .catch(() => {
        revealButton.textContent = t('revealUnavailable');
        revealButton.disabled = true;
      });
  });

  const finished = renderGlyphCanvas(
    container,
    {
      width: puzzle.width,
      height: puzzle.height,
      background: puzzle.background,
      glyphs: puzzle.glyphs,
      wanted: puzzle.prompt.length,
      head: options.headless ? null : h('div', { class: 'ms-pop-head' }, h('b', {}, t('flashHead'))),
      prompt,
      extraButtons: [revealButton],
      hintText: ({ clicked, wanted, leftMs }) =>
        withLeft(clicked === 0 ? (hintVisible ? t('flashWatching') : t('flashMemory', { n: wanted })) : t('clickHintProgress', { c: clicked, w: wanted }), leftMs, t),
      deadline: puzzle.deadline,
      serverNow: puzzle.serverNow,
      // 提示从字画出来那一刻开始计时：图片还没加载完就先扣时间，真人会觉得提示一闪而过。
      onReady: () => showForAWhile(),
      ariaLabel: t('flashAria'),
    },
    assetBase,
    options,
  );
  const stopTimers = (): void => {
    if (hiding) clearTimeout(hiding);
    hiding = null;
  };
  return finished.then(
    (answer) => {
      stopTimers();
      return answer;
    },
    (err: unknown) => {
      stopTimers();
      throw err;
    },
  );
}

// ---------- 蓄力（按住，指针进入高亮区时松手） ----------

const TAU = Math.PI * 2;

/**
 * 指针在轨道上的位置（逻辑像素）。和服务端 shield-core/src/hold.ts 的 holdPointerAt 是同一个公式：
 * 参数一样，算出来的位置就必须一样，否则画在屏幕上的和判在服务端上的会错开。
 * 这里不直接引那个包（它带着 Node 的加密模块，浏览器端用不了）；端到端测试会读页面上的位置，
 * 再用服务端公式算一遍对照，公式被改歪会立刻露出来。
 */
export function holdPointerAt(track: HoldPuzzle['track'], at: number): number {
  const seconds = (at - track.ref) / 1000;
  const { base, amp, t1, t2, phase1, phase2 } = track.speed;
  const w1 = TAU / (t1 / 1000);
  const w2 = TAU / (t2 / 1000);
  const travel = base * seconds + amp * (0.6 * (Math.cos(phase1) - Math.cos(w1 * seconds + phase1)) / w1 + 0.4 * (Math.cos(phase2) - Math.cos(w2 * seconds + phase2)) / w2);
  const period = track.track * 2;
  let m = (track.origin + track.dir * travel) % period;
  if (m < 0) m += period;
  return m <= track.track ? m : period - m;
}

/**
 * 一轮蓄力题的界面状态。按下和松开是两个阶段、两次 renderHold 调用，但视觉上必须是同一轮：
 * 按会话（roundId）留在内存里，第二阶段的调用把同一个节点搬回容器，指针不会跳回起点。
 */
interface HoldSession {
  /** 这一轮第一次拿到的题面（两个阶段的运动参数相同）。 */
  puzzle: HoldPuzzle;
  root: HTMLElement;
  button: HTMLButtonElement;
  pointer: HTMLElement;
  hint: HTMLElement;
  /** 显示像素 ÷ 逻辑像素。 */
  scale: number;
  /** 本地 performance.now() + skew ≈ 服务端毫秒（估计值，只影响画面）。 */
  skew: number;
  frame: number;
  pressedAt: number | null;
  releasedAt: number | null;
  usedTouch: boolean;
  phase: 'ready' | 'armed';
  onPress: (() => void) | null;
  onRelease: (() => void) | null;
  stop: () => void;
}

const holdSessions = new Map<string, HoldSession>();

/** 服务端时间的估计值（毫秒）。 */
const serverTimeOf = (session: HoldSession, local: number): number => Math.round(local + session.skew);

function endHoldSession(session: HoldSession): void {
  session.stop();
  if (holdSessions.get(session.puzzle.roundId) === session) holdSessions.delete(session.puzzle.roundId);
}

function createHoldSession(container: HTMLElement, puzzle: HoldPuzzle, options: PuzzleOptions, t: T): HoldSession {
  // 题面是服务端生成的，serverNow 记的是「响应发出前后」的服务端时刻。往返时间里有一半算作回程，
  // 但服务端的处理时间（冷启动查库时可能几百毫秒）也在这个往返里，不能全算成网络延迟：
  // 估多了的话画出来的指针会跑到服务端时间前面，真人照着画面松手反而被判「没进区」。所以这里封顶 60 毫秒。
  const latency = Math.max(0, Math.min(60, options.latencyMs ?? 0));
  const skew = puzzle.serverNow + latency - performance.now();
  const logical = puzzle.track.track;
  const available = Math.max(200, (container.clientWidth || 340) - 8);
  const scale = Math.min(1, available / logical);
  const zone = h('div', { class: 'ms-hold-zone', 'aria-hidden': 'true' });
  const pointer = h('div', { class: 'ms-hold-pointer', 'aria-hidden': 'true' });
  const track = h('div', { class: 'ms-hold-track', 'aria-hidden': 'true' }, zone, pointer);
  track.style.width = `${Math.round(logical * scale)}px`;
  zone.style.left = `${(puzzle.track.zoneFrom * scale).toFixed(1)}px`;
  zone.style.width = `${(puzzle.track.zoneWidth * scale).toFixed(1)}px`;
  const button = h('button', { type: 'button', class: 'ms-hold-btn' }, t('holdButton'));
  const hint = h('div', { class: 'ms-hint', 'aria-live': 'polite' }, t('holdHint', { step: puzzle.step, rounds: puzzle.rounds }));
  // data-hold-round / data-pos 是给自动化脚本和排查用的：当前指针在轨道上的逻辑位置。
  const root = h('div', { class: 'ms-hold', 'data-hold-round': puzzle.roundId, 'data-pos': '', 'data-at': '' }, hint, track, button);
  const session: HoldSession = {
    puzzle,
    root,
    button,
    pointer,
    hint,
    scale,
    skew,
    frame: 0,
    pressedAt: null,
    releasedAt: null,
    usedTouch: false,
    phase: puzzle.phase,
    onPress: null,
    onRelease: null,
    stop: () => undefined,
  };
  // 同一时刻只可能有一轮蓄力题在做：上一轮的会话（连着它的 document 监听和动画）在这里收掉。
  for (const other of [...holdSessions.values()]) endHoldSession(other);
  const press = (viaTouch: boolean): void => {
    // 一轮只认一次按下：松开之后又按下去不算「这一次」。
    if (session.pressedAt !== null) return;
    session.pressedAt = performance.now();
    session.usedTouch = session.usedTouch || viaTouch;
    session.button.classList.add('is-down');
    session.onPress?.();
  };
  const release = (): void => {
    if (session.pressedAt === null || session.releasedAt !== null) return;
    session.releasedAt = performance.now();
    session.button.classList.remove('is-down');
    session.onRelease?.();
  };
  const onDown = (ev: PointerEvent): void => {
    // 鼠标只认左键；触屏和触控笔照常。preventDefault 免得长按弹出系统菜单、拖动选中文字。
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    press(ev.pointerType !== 'mouse');
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== ' ' && ev.key !== 'Enter') return;
    ev.preventDefault();
    if (ev.repeat) return;
    press(false);
  };
  const onKeyUp = (ev: KeyboardEvent): void => {
    if (ev.key !== ' ' && ev.key !== 'Enter') return;
    ev.preventDefault();
    release();
  };
  const onUp = (ev: PointerEvent): void => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    release();
  };
  const onContextMenu = (ev: Event): void => ev.preventDefault();
  // 松开可能发生在按钮外面（按住后把指针拖走再松手），也可能发生在新一阶段的界面挂上之前，
  // 所以在 document 上一直听着，直到这一轮结束。
  const listen = (on: boolean): void => {
    const method = on ? 'addEventListener' : 'removeEventListener';
    document[method]('pointerup', onUp as EventListener, true);
    document[method]('pointercancel', onUp as EventListener, true);
    document[method]('keyup', onKeyUp as EventListener, true);
  };
  button.addEventListener('pointerdown', onDown);
  button.addEventListener('keydown', onKeyDown);
  button.addEventListener('keyup', onKeyUp);
  button.addEventListener('contextmenu', onContextMenu);
  listen(true);
  const tick = (): void => {
    const at = performance.now() + session.skew;
    const pos = holdPointerAt(session.puzzle.track, at);
    session.pointer.style.left = `${(pos * session.scale).toFixed(1)}px`;
    session.root.dataset.pos = pos.toFixed(1);
    session.root.dataset.at = String(Math.round(at));
    session.frame = requestAnimationFrame(tick);
  };
  session.frame = requestAnimationFrame(tick);
  session.stop = () => {
    cancelAnimationFrame(session.frame);
    listen(false);
    button.removeEventListener('pointerdown', onDown);
    button.removeEventListener('keydown', onKeyDown);
    button.removeEventListener('keyup', onKeyUp);
    button.removeEventListener('contextmenu', onContextMenu);
    session.onPress = null;
    session.onRelease = null;
  };
  holdSessions.set(puzzle.roundId, session);
  return session;
}

/**
 * 蓄力题。一次调用交一个事件：
 *   ready 阶段按下按钮 → 返回「按下」；服务端回一份 armed 的题面，再调一次 → 返回「松开」。
 * 每次的 answer 只带 { hold: { step, phase } }，关键字段在 hold 里（序号、对时估计）。
 *
 * 键盘：Tab 到按钮上按住空格（或回车）再松开，和按住鼠标一样。触屏：按住按钮，松手即松开。
 */
export function renderHold(container: HTMLElement, puzzle: HoldPuzzle, options: PuzzleOptions = {}): Promise<PuzzleAnswer> {
  injectStyles();
  const t = translator(options.lang ?? currentLang());
  const session = holdSessions.get(puzzle.roundId) ?? createHoldSession(container, puzzle, options, t);
  session.phase = puzzle.phase;
  // 同一轮续接时把原来的节点搬过来：指针位置连续，按下的状态也还在。
  container.replaceChildren(session.root);
  session.button.classList.toggle('is-armed', puzzle.phase === 'armed');
  session.button.textContent = t('holdButton');
  session.hint.textContent = puzzle.phase === 'armed' ? t('holdHintArmed') : t('holdHint', { step: puzzle.step, rounds: puzzle.rounds });

  return new Promise<PuzzleAnswer>((resolve, reject) => {
    let detached = false;
    let detachAbort = (): void => undefined;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      session.onPress = null;
      session.onRelease = null;
      detachAbort();
    };
    const answer = (phase: 'down' | 'up'): PuzzleAnswer => {
      const at = serverTimeOf(session, (phase === 'down' ? session.pressedAt : session.releasedAt)!);
      const down = session.pressedAt === null ? undefined : serverTimeOf(session, session.pressedAt);
      // phase 放在 answer 里（只做记录），上报的 hold 字段是协议定的四个：第几轮、序号、对时估计、按下估计。
      return {
        answer: { hold: { step: puzzle.step, phase } },
        hold: { step: puzzle.step, seq: phase === 'down' ? 1 : 2, at, ...(phase === 'up' && down !== undefined ? { down } : {}) },
        ...(session.usedTouch ? { touch: true } : {}),
      };
    };
    if (puzzle.phase === 'ready') {
      session.onPress = () => {
        if (session.pressedAt === null) return;
        const bound = answer('down');
        detach();
        resolve(bound);
      };
      detachAbort = watchAbort(options, () => {
        detach();
        endHoldSession(session);
      }, reject);
      return;
    }
    session.onRelease = () => {
      if (session.releasedAt === null) return;
      const bound = answer('up');
      detach();
      endHoldSession(session);
      resolve(bound);
    };
    detachAbort = watchAbort(options, () => {
      detach();
      endHoldSession(session);
    }, reject);
    // 按下和松开之间要等一次往返（按下要上报给服务端才有 T_down）。松开先到的情况很常见，直接交。
    if (session.releasedAt !== null) session.onRelease();
  });
}
