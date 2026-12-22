import { PNG } from 'pngjs';

/**
 * 点字题的字形逐题变形。
 *
 * 字形素材是固定的：同一个字永远是图集里的同一块像素。以前客户端拿到的是图集地址和格子坐标，
 * 只要把图集认一遍、建一张「图 → 字」的对照表，之后不看题面就能按表点。
 * 现在出题时把每个字从图集里切出来，做一次随机的非线性变形，编码成 PNG 直接发给客户端：
 * 每道题里同一个字的像素都不一样，按图查表失效，只能逐题重新认字。
 *
 * 边界：这挡不住 OCR 或视觉模型逐题认字，只是把成本从「查一次表」抬到「每道题都要认图」。
 * 变形幅度刻意很小（见下面各个常量的范围），前提是字形必须人眼好认。
 */

/**
 * 只含透明度的图。字形是纯白的遮罩，客户端染色时只看每个像素透不透明，颜色是客户端铺上去的。
 * 图集解码后只留透明度通道：内存是 RGBA 的四分之一，采样时也少读三个字节。
 */
export interface AlphaImage {
  width: number;
  height: number;
  /** 每个像素一个字节：0 全透明，255 不透明。 */
  data: Uint8Array;
}

/** 把 PNG 解码成透明度图。 */
export function decodeAlpha(bytes: Buffer): AlphaImage {
  const png = PNG.sync.read(bytes);
  // 没有透明度通道的图整张都是不透明的，当遮罩用会画出一块实心的方块。这种图集宁可不用。
  if (!png.alpha) throw new Error('字形图集没有透明度通道');
  const data = new Uint8Array(png.width * png.height);
  for (let i = 0, p = 3; i < data.length; i += 1, p += 4) data[i] = png.data[p]!;
  return { width: png.width, height: png.height, data };
}

/**
 * 从图集里切出一块。超出图集范围的部分按透明处理。
 * 索引里记的格子坐标偶尔会比图大（素材重新生成过、索引没更新），这时不至于出错。
 */
export function cutCell(sheet: AlphaImage, left: number, top: number, width: number, height: number): AlphaImage {
  const w = Math.max(1, Math.min(Math.round(width), sheet.width));
  const h = Math.max(1, Math.min(Math.round(height), sheet.height));
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.round(top) + y;
    if (sy < 0 || sy >= sheet.height) continue;
    for (let x = 0; x < w; x += 1) {
      const sx = Math.round(left) + x;
      if (sx < 0 || sx >= sheet.width) continue;
      data[y * w + x] = sheet.data[sy * sheet.width + sx]!;
    }
  }
  return { width: w, height: h, data };
}

// ---------- 变形 ----------

/** 横条数的范围。 */
const STRIPS_MIN = 6;
const STRIPS_MAX = 10;
/** 每条横条最多横向挪动多少像素。 */
const STRIP_SHIFT = 4;
/** 整体斜切：离中心每远一个像素，横向最多挪多少（0.12 即上下边缘各错开约 6 像素）。 */
const MAX_SHEAR = 0.12;
/** 横向、纵向拉伸的范围。 */
const SCALE_MIN = 0.9;
const SCALE_MAX = 1.1;
/**
 * 字形四周至少留的透明边（原图的边距之上再加这么多）。条带错位、斜切、加粗都会把字迹往边上推，
 * 不留边的话字迹会被画布边缘切掉。实际留多少按字迹离中心多远、这次变形推得多狠来算，只会比这个大。
 */
const MIN_PAD = 8;

/** 一次变形的参数。 */
export interface WarpParams {
  strips: number;
  /** 每条横条的横向偏移（像素）。 */
  offsets: number[];
  /** 斜切量：横向偏移 = shear × （到中心的纵向距离）。 */
  shear: number;
  scaleX: number;
  scaleY: number;
  /** 笔画粗细的变化：-1 变细一个像素，0 不变，1 加粗一个像素。 */
  stroke: -1 | 0 | 1;
  /** 整个字在画布上的亚像素偏移。肉眼看不见，但让抗锯齿边缘的每个像素都带上这次随机的痕迹。 */
  shiftX: number;
  shiftY: number;
}

/** 随机抽一组变形参数。 */
export function drawWarpParams(random: () => number = Math.random): WarpParams {
  const between = (lo: number, hi: number): number => lo + random() * (hi - lo);
  const strips = STRIPS_MIN + Math.min(STRIPS_MAX - STRIPS_MIN, Math.floor(random() * (STRIPS_MAX - STRIPS_MIN + 1)));
  const stroke = Math.min(2, Math.floor(random() * 3)) - 1;
  return {
    strips,
    offsets: Array.from({ length: strips }, () => between(-STRIP_SHIFT, STRIP_SHIFT)),
    shear: between(-MAX_SHEAR, MAX_SHEAR),
    scaleX: between(SCALE_MIN, SCALE_MAX),
    scaleY: between(SCALE_MIN, SCALE_MAX),
    stroke: stroke === -1 || stroke === 1 ? stroke : 0,
    shiftX: between(-0.5, 0.5),
    shiftY: between(-0.5, 0.5),
  };
}

/** 字迹（透明度大于 0 的像素）的范围：[左, 上, 右, 下]，右和下是开区间。整张透明时返回 null。 */
function inkBox(img: AlphaImage): [number, number, number, number] | null {
  let left = img.width;
  let top = img.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < img.height; y += 1) {
    const row = y * img.width;
    for (let x = 0; x < img.width; x += 1) {
      if (img.data[row + x] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  return right < 0 ? null : [left, top, right + 1, bottom + 1];
}

/**
 * 把高度切成 strips 条横条，返回每条的起始行（长度 strips + 1，最后一项是高度）。
 * 每条的份额至少是 0.3、至多 1.3，所以不会有的条宽到占满、有的条窄到一行都没有。
 */
function stripBounds(height: number, strips: number, random: () => number): number[] {
  const weights = Array.from({ length: strips }, () => 0.3 + random());
  const total = weights.reduce((s, v) => s + v, 0);
  const bounds = [0];
  let acc = 0;
  for (let i = 0; i < strips - 1; i += 1) {
    acc += weights[i]!;
    bounds.push(Math.round((acc / total) * height));
  }
  bounds.push(height);
  return bounds;
}

/** 行号属于第几条横条。 */
function stripIndex(bounds: number[], row: number): number {
  let i = 0;
  while (i + 2 < bounds.length && row >= bounds[i + 1]!) i += 1;
  return i;
}

/** 笔画加粗或变细一个像素：对透明度做 3×3 的膨胀（取邻域里最大的）或腐蚀（取最小的）。行、列各扫一遍，和 3×3 邻域等价。 */
function morph(data: Uint8Array, width: number, height: number, stroke: -1 | 1): Uint8Array {
  const pick = stroke > 0 ? Math.max : Math.min;
  const mid = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      mid[i] = pick(data[i - (x > 0 ? 1 : 0)]!, data[i]!, data[i + (x < width - 1 ? 1 : 0)]!);
    }
  }
  const out = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    const up = y > 0 ? width : 0;
    const down = y < height - 1 ? width : 0;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      out[i] = pick(mid[i - up]!, mid[i]!, mid[i + down]!);
    }
  }
  return out;
}

/**
 * 给一个字形做随机变形，返回变形后的透明度图（比原图大一圈，多出来的是透明边）。
 *
 * 做法是对输出图的每个像素反推它在原图里的位置，按双线性插值取透明度。反推的顺序和变形正着来的顺序相反：
 *   输出坐标 → 去掉这条横条的错位 → 去掉斜切 → 去掉拉伸 → 原图坐标。
 * 横条错位只看行号，所以每一行里只有「去掉拉伸」这一步逐像素计算。
 *
 * 变形是「分段常量的位移 + 斜切 + 缩放」：横条错位让整体不再是一个仿射变换，没法用一次配准还原回原图。
 */
export function warpGlyph(cell: AlphaImage, random: () => number = Math.random): AlphaImage {
  const params = drawWarpParams(random);
  const w = cell.width;
  const h = cell.height;
  const cx = w / 2;
  const cy = h / 2;

  // 按字迹离中心多远、这次变形推得多狠，算出四周要留多少边，保证字迹不会被切掉。
  const ink = inkBox(cell);
  const halfW = ink ? Math.max(cx - ink[0], ink[2] - cx) : cx;
  const halfH = ink ? Math.max(cy - ink[1], ink[3] - cy) : cy;
  const reachX = halfW * params.scaleX + Math.abs(params.shear) * halfH * params.scaleY + STRIP_SHIFT + (params.stroke > 0 ? 1 : 0);
  const reachY = halfH * params.scaleY + (params.stroke > 0 ? 1 : 0);
  const padX = Math.max(MIN_PAD, Math.ceil(reachX - cx));
  const padY = Math.max(MIN_PAD, Math.ceil(reachY - cy));
  const ow = w + padX * 2;
  const oh = h + padY * 2;
  const bounds = stripBounds(oh, params.strips, random);

  const warped = new Uint8Array(ow * oh);
  for (let oy = 0; oy < oh; oy += 1) {
    // 这一行在「纵向上的位置」：没拉伸之前它落在原图的哪两行之间。
    const v1 = oy - padY - params.shiftY;
    const v = (v1 - cy) / params.scaleY + cy;
    const v0 = Math.floor(v);
    const fv = v - v0;
    const row0 = v0 >= 0 && v0 < h ? v0 * w : -1;
    const row1 = v0 + 1 >= 0 && v0 + 1 < h ? (v0 + 1) * w : -1;
    // 横条是按拉伸之后的行号切的。亚像素偏移会让行号差出 1，夹回画布范围内。
    const strip = stripIndex(bounds, Math.min(oh - 1, Math.max(0, Math.floor(v1))));
    const rowShift = (params.offsets[strip] ?? 0) + params.shear * (v1 - cy);
    const src = cell.data;
    for (let ox = 0; ox < ow; ox += 1) {
      const u = (ox - padX - params.shiftX - rowShift - cx) / params.scaleX + cx;
      const u0 = Math.floor(u);
      const fu = u - u0;
      const c0 = u0 >= 0 && u0 < w ? u0 : -1;
      const c1 = u0 + 1 >= 0 && u0 + 1 < w ? u0 + 1 : -1;
      // 四个邻点的透明度；落在原图外面的按透明。
      const a00 = row0 >= 0 && c0 >= 0 ? src[row0 + c0]! : 0;
      const a10 = row0 >= 0 && c1 >= 0 ? src[row0 + c1]! : 0;
      const a01 = row1 >= 0 && c0 >= 0 ? src[row1 + c0]! : 0;
      const a11 = row1 >= 0 && c1 >= 0 ? src[row1 + c1]! : 0;
      const top = a00 + (a10 - a00) * fu;
      const bottom = a01 + (a11 - a01) * fu;
      warped[oy * ow + ox] = top + (bottom - top) * fv;
    }
  }

  return { width: ow, height: oh, data: params.stroke === 0 ? warped : morph(warped, ow, oh, params.stroke) };
}

// ---------- 编码 ----------

/**
 * PNG 的压缩级别。默认的 9 在出题路径上没有必要：这些图只有一百多像素见方、大部分是透明的，
 * 2026-12-22 实测 3 和 9 压出来一样大（平均 2.8 KB），耗时也差不多，按低的来。
 */
const DEFLATE_LEVEL = 3;

/**
 * 透明度图编码成 PNG：白色 + 透明度（灰度加透明度通道那种 PNG），和图集里的字形素材是同一种形态，客户端照旧染色。
 * 只带透明度而不是完整的 RGBA：客户端染色时只看透明度，体积小一成多（实测 2.8 KB 对 3.3 KB），编码也快一半以上。
 */
export function encodeMaskPng(img: AlphaImage): Buffer {
  const png = new PNG({ width: img.width, height: img.height });
  for (let i = 0, p = 0; i < img.data.length; i += 1, p += 2) {
    png.data[p] = 255;
    png.data[p + 1] = Math.max(0, Math.min(255, Math.round(img.data[i]!)));
  }
  // 固定用 Paeth 滤波：pngjs 默认每行把五种滤波都试一遍再挑最小的，多花的时间占编码耗时的一大半，体积只差不到 1%。
  return PNG.sync.write(png, { deflateLevel: DEFLATE_LEVEL, colorType: 4, inputColorType: 4, inputHasAlpha: true, filterType: 4 });
}

/** 变形后的字形直接放进题目 JSON：data URL，客户端不用再发请求取图集。 */
export function maskDataUrl(img: AlphaImage): string {
  return `data:image/png;base64,${encodeMaskPng(img).toString('base64')}`;
}
