/** 交互题目的判分。题目的答案封在服务端签发的不透明令牌里，客户端拿不到。 */

/** 滑块落点的容差：图片宽度的 2.5%，至少 6 像素。 */
export function sliderTolerance(width: number): number {
  return Math.max(6, Math.round(width * 0.025));
}

export function checkSlider(answerX: number, expectedX: number, width: number): boolean {
  return Number.isFinite(answerX) && Math.abs(answerX - expectedX) <= sliderTolerance(width);
}

export function checkClickOrder(submitted: readonly string[], expected: readonly string[]): boolean {
  return submitted.length === expected.length && submitted.every((id, i) => id === expected[i]);
}

export interface ClickCell {
  /** 字形图片的不透明编号。客户端看不出它对应哪个字。 */
  id: string;
  /** 图片地址。 */
  img: string;
  /** 摆放位置和旋转角度。 */
  x: number;
  y: number;
  r: number;
}

/** 生成点字题目的摆法：格子随机打乱位置并带一点偏移和旋转。 */
export function layoutClickCells(items: { id: string; img: string }[], opts: { width: number; height: number; cell: number; cols: number; random: () => number }): ClickCell[] {
  const rows = Math.ceil(items.length / opts.cols);
  const cells = items.map((item, i) => {
    const col = i % opts.cols;
    const row = Math.floor(i / opts.cols);
    const gapX = (opts.width - opts.cols * opts.cell) / Math.max(1, opts.cols);
    const gapY = (opts.height - rows * opts.cell) / Math.max(1, rows + 1);
    return {
      ...item,
      x: Math.round(gapX + col * (opts.cell + gapX) + (opts.random() - 0.5) * gapX * 0.8),
      y: Math.round(gapY + row * (opts.cell + gapY) + (opts.random() - 0.5) * gapY * 0.8),
      r: Math.round((opts.random() - 0.5) * 50),
    };
  });
  // 打乱顺序，免得位置顺序和题目顺序一致。
  for (let i = cells.length - 1; i > 0; i -= 1) {
    const j = Math.floor(opts.random() * (i + 1));
    const tmp = cells[i]!;
    cells[i] = cells[j]!;
    cells[j] = tmp;
  }
  return cells;
}
