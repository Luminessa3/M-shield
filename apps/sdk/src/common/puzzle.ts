import type { ClickTextPuzzle, SliderPuzzle } from '@mshield/protocol';
import { h, injectStyles } from '../common/dom';
/**
 * 滑块拼图。背景图上缺了一块，把下面的拼块拖到缺口里。
 * 服务端只认两样：拼块左边缘在背景图坐标系里的位置，和拖动过程中留下的轨迹。
 * 轨迹是真实的指针事件攒出来的：[毫秒, x, y]，y 是指针相对起点的纵向偏移，真人拖动时一定会有小幅抖动。
 */

export type Trail = [number, number, number][];

export interface PuzzleAnswer {
  answer: unknown;
  trail?: Trail;
  /** 用键盘完成的。轨迹检查对键盘不适用，服务端会跳过。 */
  keyboard?: boolean;
}

/** 素材地址是相对防护盾域名的；嵌在别的网站上时要补上协议和域名。 */
export function assetUrl(path: string, base: string): string {
  try {
    return new URL(path, base).toString();
  } catch {
    return path;
  }
}

export function renderSlider(container: HTMLElement, puzzle: SliderPuzzle, assetBase: string): Promise<PuzzleAnswer> {
  injectStyles();
  return new Promise((resolve) => {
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
    const cleanup = (): void => {
      for (const el of [piece, thumb]) {
        el.removeEventListener('pointerdown', onDown as EventListener);
        el.removeEventListener('pointermove', onMove as EventListener);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
      }
      thumb.removeEventListener('keydown', onKey);
      thumb.removeEventListener('keydown', onEnter);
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
  });
}

/** 点字。按提示的顺序依次点击汉字。返回的是点击的图片编号序列；这些编号看不出对应哪个字，答案在服务端。 */
export function renderClickText(container: HTMLElement, puzzle: ClickTextPuzzle, assetBase: string): Promise<PuzzleAnswer> {
  injectStyles();
  return new Promise((resolve) => {
    const displayWidth = Math.max(240, Math.min(container.clientWidth || 320, puzzle.width));
    const scale = displayWidth / puzzle.width;
    const grid = h('div', { class: 'ms-grid' });
    grid.style.width = `${displayWidth}px`;
    grid.style.height = `${Math.round(puzzle.height * scale)}px`;
    const prompt = h('div', { class: 'ms-prompt' }, h('span', { style: 'background:none;color:#666;font-weight:400' }, '请依次点击'), ...puzzle.prompt.map((c: string) => h('span', {}, c)));
    const undo = h('button', { type: 'button', 'aria-label': '撤销上一个' }, '撤销');
    const head = h('div', { class: 'ms-pop-head' }, h('b', {}, '点字验证'), undo);
    const hint = h('div', { class: 'ms-hint', 'aria-live': 'polite' }, `按顺序点击 ${puzzle.prompt.length} 个字`);
    container.replaceChildren(h('div', {}, head, prompt, grid, hint));
    const picked: string[] = [];

    const redraw = (): void => {
      for (const cell of grid.children) {
        const id = (cell as HTMLElement).dataset.id!;
        const index = picked.indexOf(id);
        cell.classList.toggle('is-picked', index >= 0);
        if (index >= 0) cell.setAttribute('data-n', String(index + 1));
      }
      hint.textContent = picked.length === 0 ? `按顺序点击 ${puzzle.prompt.length} 个字` : `已点击 ${picked.length} / ${puzzle.prompt.length}`;
    };
    for (const cell of puzzle.cells) {
      const el = h('div', { class: 'ms-cell', 'data-id': cell.id, role: 'button', tabindex: '0', 'aria-label': '一个字' });
      const size = puzzle.cell * scale;
      el.style.width = `${Math.round(size)}px`;
      el.style.height = `${Math.round(size)}px`;
      el.style.left = `${Math.round(cell.x * scale)}px`;
      el.style.top = `${Math.round(cell.y * scale)}px`;
      el.style.transform = `rotate(${cell.r}deg)`;
      const src = assetUrl(cell.img, assetBase);
      if (cell.ow && cell.oh && cell.sw && cell.sh) {
        // 图集里的一块：按显示大小和这个字的原始大小之比缩放整张图集，再用背景位置挪到这个字。
        const k = size / cell.ow;
        el.style.backgroundImage = `url("${src}")`;
        el.style.backgroundSize = `${(cell.sw * k).toFixed(3)}px ${(cell.sh * k).toFixed(3)}px`;
        el.style.backgroundPosition = `${(-(cell.ox ?? 0) * k).toFixed(3)}px ${(-(cell.oy ?? 0) * k).toFixed(3)}px`;
      } else {
        el.append(h('img', { src, alt: '', draggable: 'false' }));
      }
      el.addEventListener('click', () => pick(cell.id));
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pick(cell.id);
        }
      });
      grid.append(el);
    }
    undo.addEventListener('click', () => {
      picked.pop();
      redraw();
    });
    const pick = (id: string): void => {
      if (picked.includes(id) || picked.length >= puzzle.prompt.length) return;
      picked.push(id);
      redraw();
      if (picked.length === puzzle.prompt.length) {
        // 让最后一下选中的样式先画出来。
        setTimeout(() => resolve({ answer: [...picked] }), 160);
      }
    };
    redraw();
  });
}
