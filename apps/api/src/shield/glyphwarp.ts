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

/**
 * 两套变形参数。
 *   hard   现在线上用的：横条错位 + 斜切 + 缩放 + **旋转 ±18°** + **正弦弹性位移** + 细线/噪点遮挡 + 字色亮度抖动。
 *   legacy 改造之前的那一套（切条错位 ±4 像素、斜切 ±0.12、拉伸 0.9–1.1、笔画 ±1 像素，没有旋转和遮挡）。
 * legacy 留着只有一个用途：跑模板匹配基线时能复现「改造前」的难度，旧数据和新数据在同一台机器、同一套
 * 匹配代码上比才有意义（见 scripts/ocr-baseline.ts）。线上只用 hard。
 */
export type WarpProfile = 'legacy' | 'hard';

/** 横条数的范围。 */
const STRIPS_MIN = 6;
const STRIPS_MAX = 10;
/** 每条横条最多横向挪动多少像素。 */
const STRIP_SHIFT = 4;
/** 整体斜切：离中心每远一个像素，横向/纵向最多挪多少（0.15 即上下边缘各错开约 8 像素）。 */
const MAX_SHEAR = 0.15;
/** 横向、纵向拉伸的范围。 */
const SCALE_MIN = 0.88;
const SCALE_MAX = 1.12;
/** 整字旋转的最大角度（度）。18° 是「人一眼还能认出」的上限：再大就要靠上下文猜字了。 */
const MAX_ROTATION_DEG = 18;
/** 正弦弹性位移的幅度（像素）。低频 → 笔画整体像被轻轻推弯，而不是锯齿。 */
const WAVE_AMP_MIN = 1.0;
const WAVE_AMP_MAX = 3.0;
/**
 * 第二条正弦的幅度（像素）与周期比例。它比第一条频率高：低频波只会让整个字「歪一点」，
 * 刚性比对稍微配一下就对上了；叠一条高频的，笔画的局部走向被来回推，模板匹配就没法用一次刚性配准吃掉。
 */
const WAVE2_AMP_MIN = 0.5;
const WAVE2_AMP_MAX = 1.4;
/**
 * 字形四周至少留的透明边（原图的边距之上再加这么多）。条带错位、斜切、旋转、加粗都会把字迹往边上推，
 * 不留边的话字迹会被画布边缘切掉。实际留多少按字迹离中心多远、这次变形推得多狠来算，只会比这个大。
 */
const MIN_PAD = 8;

/** 一条遮挡用的细线：过字心、随机角度的无限长直线，宽度 3–5 像素（半宽 1.5–2.5）。 */
export interface WarpLine {
  /** 线的方向（弧度）。 */
  angle: number;
  /** 线离字心的垂直偏移（像素）。 */
  offset: number;
  /** 半宽（像素）。 */
  halfWidth: number;
}

/** 一个噪点：擦掉一小块（或者补一点墨）。 */
export interface WarpSpeck {
  x: number;
  y: number;
  r: number;
  /** 加墨的强度（0 表示擦除）。 */
  add: number;
}

/** 一次变形的参数。 */
export interface WarpParams {
  profile: WarpProfile;
  strips: number;
  /** 每条横条的横向偏移（像素）。 */
  offsets: number[];
  /** 斜切量：横向偏移 = shear × （到中心的纵向距离）。 */
  shear: number;
  /** 纵向斜切（和 shear 一起构成轻微的透视感）。 */
  skewY: number;
  scaleX: number;
  scaleY: number;
  /** 旋转（弧度）。 */
  rot: number;
  /** 正弦弹性位移：横向幅度、相位，以及纵向的幅度。 */
  waveAmpX: number;
  waveAmpY: number;
  wavePhase: number;
  wavePhaseY: number;
  /** 第二条（高频）正弦：再叠一层局部弯曲。 */
  wave2Amp: number;
  wave2Phase: number;
  /** 每条横条自己的纵向缩放（0.94–1.06）：让相邻条带之间的笔画疏密不一样，刚性比对吃不下。 */
  stripScale: number[];
  /** 笔画粗细的变化：-1 变细一个像素，0 不变，1 加粗一个像素。 */
  stroke: -1 | 0 | 1;
  /** 整个字在画布上的亚像素偏移。肉眼看不见，但让抗锯齿边缘的每个像素都带上这次随机的痕迹。 */
  shiftX: number;
  shiftY: number;
  /** 1–2 条遮挡细线（hard）。 */
  lines: WarpLine[];
  /** 噪点（hard）：擦除和加墨各若干。 */
  specks: WarpSpeck[];
  /** 整体透明度（0.86–1）：字色亮度抖动的一半。 */
  alpha: number;
  /** 一个偏暗的斑（字的一部分更淡）：亮度抖动的另一半。 */
  dim: { x: number; y: number; r: number; strength: number } | null;
}

/** 随机抽一组变形参数。 */
export function drawWarpParams(random: () => number = Math.random, profile: WarpProfile = 'hard'): WarpParams {
  const between = (lo: number, hi: number): number => lo + random() * (hi - lo);
  const strips = STRIPS_MIN + Math.min(STRIPS_MAX - STRIPS_MIN, Math.floor(random() * (STRIPS_MAX - STRIPS_MIN + 1)));
  const stroke = Math.min(2, Math.floor(random() * 3)) - 1;
  const base: WarpParams = {
    profile,
    strips,
    offsets: Array.from({ length: strips }, () => between(-STRIP_SHIFT, STRIP_SHIFT)),
    shear: between(-MAX_SHEAR, MAX_SHEAR),
    skewY: 0,
    scaleX: between(SCALE_MIN, SCALE_MAX),
    scaleY: between(SCALE_MIN, SCALE_MAX),
    rot: 0,
    waveAmpX: 0,
    waveAmpY: 0,
    wavePhase: 0,
    wavePhaseY: 0,
    wave2Amp: 0,
    wave2Phase: 0,
    stripScale: Array.from({ length: strips }, () => 1),
    stroke: stroke === -1 || stroke === 1 ? stroke : 0,
    shiftX: between(-0.5, 0.5),
    shiftY: between(-0.5, 0.5),
    lines: [],
    specks: [],
    alpha: 1,
    dim: null,
  };
  if (profile === 'legacy') return base;
  const lineCount = random() < 0.55 ? 1 : 2;
  return {
    ...base,
    skewY: between(-MAX_SHEAR, MAX_SHEAR),
    rot: (between(-MAX_ROTATION_DEG, MAX_ROTATION_DEG) * Math.PI) / 180,
    waveAmpX: between(WAVE_AMP_MIN, WAVE_AMP_MAX),
    waveAmpY: between(0, WAVE_AMP_MAX * 0.6),
    wavePhase: between(0, Math.PI * 2),
    wavePhaseY: between(0, Math.PI * 2),
    wave2Amp: between(WAVE2_AMP_MIN, WAVE2_AMP_MAX),
    wave2Phase: between(0, Math.PI * 2),
    stripScale: Array.from({ length: strips }, () => between(0.96, 1.04)),
    lines: Array.from({ length: lineCount }, () => ({
      angle: between(0, Math.PI),
      // 偏移限制在半幅以内：线一定能穿到字上，但不会每道题都正好切在中间。
      offset: between(-22, 22),
      halfWidth: between(1.4, 2.2),
    })),
    specks: Array.from({ length: 3 + Math.floor(random() * 4) }, () => ({
      x: between(-46, 46),
      y: between(-46, 46),
      r: between(0.9, 1.9),
      // 只做「擦掉一小块」：往空白处补墨会变成一个个孤立的色点，既容易被当成字的一部分，也最费 PNG 压缩。
      add: 0,
    })),
    alpha: between(0.86, 1),
    dim: { x: between(-34, 34), y: between(-34, 34), r: between(18, 34), strength: between(0.15, 0.4) },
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
 * 在已经变形好的字形上叠加「遮挡」和「亮度抖动」。
 *
 * 为什么要遮挡：模板匹配最怕的不是整体位移，而是**局部信息丢失**。一条 3 像素宽的细线横穿字迹，
 * 会把它切掉一小段笔画，归一化相关匹配时这一段就成了「模板里有、图上没有」的噪声；
 * 要消除它，攻击者得先检测出线在哪、再把它从模板里剔掉，成本从「写一个循环」变成「做一个分割任务」。
 * 幅度刻意很小：线只占字迹面积的一小部分，真人一眼还能认出这个字（e2e 的点击用例每次都真点）。
 */
function occlude(img: AlphaImage, params: WarpParams): void {
  const { width, height, data } = img;
  const cx = width / 2;
  const cy = height / 2;
  // 1. 整体透明度 + 一个暗斑：字色亮度抖动。字形图只有透明度，染色在客户端做，所以「颜色抖动」只能落在透明度上。
  if (params.alpha < 1 || params.dim) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = y * width + x;
        const a = data[i]!;
        if (a === 0) continue;
        let k = params.alpha;
        if (params.dim) {
          const d = Math.hypot(x - cx - params.dim.x, y - cy - params.dim.y);
          if (d < params.dim.r) k *= 1 - params.dim.strength * (1 - d / params.dim.r);
        }
        data[i] = a * k;
      }
    }
  }
  // 2. 噪点：一半擦除、一半补墨。补墨的点只加一点点透明度，看起来像没上匀的墨。
  for (const speck of params.specks) {
    const px = cx + speck.x;
    const py = cy + speck.y;
    const span = Math.ceil(speck.r);
    for (let y = Math.floor(py - span); y <= Math.ceil(py + span); y += 1) {
      if (y < 0 || y >= height) continue;
      for (let x = Math.floor(px - span); x <= Math.ceil(px + span); x += 1) {
        if (x < 0 || x >= width) continue;
        const d = Math.hypot(x - px, y - py);
        if (d > speck.r) continue;
        const cover = 1 - d / speck.r;
        const i = y * width + x;
        if (speck.add > 0) data[i] = Math.max(data[i]!, 255 * speck.add * cover);
        else data[i] = data[i]! * (1 - cover);
      }
    }
  }
  // 3. 细线：过字心附近的无限长直线，按到线的距离把透明度压掉（边缘一个像素做过渡，不出锯齿）。
  for (const line of params.lines) {
    const nx = Math.sin(line.angle);
    const ny = -Math.cos(line.angle);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = y * width + x;
        const a = data[i]!;
        if (a === 0) continue;
        const d = Math.abs((x - cx) * nx + (y - cy) * ny - line.offset);
        if (d > line.halfWidth) continue;
        // 线心完全遮掉，边缘按距离线性过渡：看起来像划了一道，不是锯齿。
        const cover = Math.min(1, line.halfWidth - d + 0.5);
        data[i] = a * (1 - cover);
      }
    }
  }
}

/**
 * 给一个字形做随机变形，返回变形后的透明度图（比原图大一圈，多出来的是透明边）。
 *
 * 做法是对输出图的每个像素反推它在原图里的位置，按双线性插值取透明度。反推的顺序和变形正着来的顺序相反：
 *   输出坐标 → 去掉这个像素受到的横向位移（横条错位 + 正弦波）→ 逆线性变换（旋转、斜切、拉伸）→ 原图坐标。
 *
 * 线性部分是 2×2 矩阵（旋转 ∘ 斜切 ∘ 缩放），可以解析求逆；横条错位和正弦位移是「按位置查到的位移量」，
 * 逆变换时在输出坐标上算一次位移减掉即可（正弦用输出行的相位近似，位移量本身只有几个像素，差别看不出来）。
 *
 * 这一套组合的意义：**没有一个全局仿射变换能把它还原回原图**（横条是分段常量、正弦是低频弯曲），
 * 所以模板匹配只能靠多尺度/多旋转的暴力搜索 + 容忍遮挡，成本随「字体数 × 角度数」线性上涨。
 */
export function warpGlyph(cell: AlphaImage, random: () => number = Math.random, profile: WarpProfile = 'hard'): AlphaImage {
  // 退化输入（测试里的 1×1 占位图、异常素材）：只走旧逻辑，别在 1 像素上算旋转。
  const degenerate = cell.width < 8 || cell.height < 8;
  const params = drawWarpParams(random, degenerate ? 'legacy' : profile);
  const w = cell.width;
  const h = cell.height;
  const cx = w / 2;
  const cy = h / 2;

  // 线性变换 M = R(rot) · Shear(shear, skewY) · Scale(scaleX, scaleY)，以及它的逆。
  const cos = Math.cos(params.rot);
  const sin = Math.sin(params.rot);
  const shx = params.shear;
  const shy = params.skewY;
  const sx = params.scaleX;
  const sy = params.scaleY;
  const a = cos * sx - sin * shy * sx;
  const b = -sin * sy + cos * shx * sy;
  const c = sin * sx + cos * shy * sx;
  const d = sin * shx * sy + cos * sy;
  const det = a * d - b * c;
  const inv = Math.abs(det) < 1e-6 ? { ia: 1, ib: 0, ic: 0, id: 1 } : { ia: d / det, ib: -b / det, ic: -c / det, id: a / det };

  // 按字迹离中心多远、这次变形推得多狠，算出四周要留多少边，保证字迹不会被切掉，也留得下遮挡线。
  const ink = inkBox(cell);
  const halfW = ink ? Math.max(cx - ink[0], ink[2] - cx) : cx;
  const halfH = ink ? Math.max(cy - ink[1], ink[3] - cy) : cy;
  const reachX = Math.abs(a) * halfW + Math.abs(b) * halfH + STRIP_SHIFT + params.waveAmpX + params.wave2Amp + params.stroke + 3;
  const reachY = Math.abs(c) * halfW + Math.abs(d) * halfH + params.waveAmpY + params.stroke + 3;
  const padX = Math.max(MIN_PAD, Math.ceil(reachX - cx));
  const padY = Math.max(MIN_PAD, Math.ceil(reachY - cy));
  const ow = w + padX * 2;
  const oh = h + padY * 2;
  const bounds = stripBounds(oh, params.strips, random);
  // 正弦的周期按变形后的高度定：低频（0.7–1.4 个周期），保证是「整体轻轻弯」而不是波纹。
  const periodY = Math.max(24, oh * (0.7 + random() * 0.7));
  const periodX = Math.max(24, ow * (0.7 + random() * 0.7));
  // 第二条正弦的频率更高（0.28–0.44 个整幅内 1 个周期，也就是 2–3 个起伏），管局部走向。
  const periodY2 = Math.max(18, oh * (0.28 + random() * 0.16));
  const twoPi = Math.PI * 2;

  const warped = new Uint8Array(ow * oh);
  for (let oy = 0; oy < oh; oy += 1) {
    // 这一行在「纵向上的位置」：没拉伸之前它落在原图的哪两行之间。
    const v1 = oy - padY - params.shiftY;
    const vc = v1 - cy;
    // 反向线性变换里的纵向分量只依赖 oy（横向分量在下面逐像素算）。
    const strip = stripIndex(bounds, Math.min(oh - 1, Math.max(0, Math.floor(v1))));
    const rowShift = (params.offsets[strip] ?? 0) + params.shear * vc;
    const stripScale = params.stripScale[strip] ?? 1;
    const src = cell.data;
    for (let ox = 0; ox < ow; ox += 1) {
      const uc = ox - padX - params.shiftX - cx;
      // 逆线性变换：输出（相对中心）→ 源（相对中心）。
      let u = inv.ia * uc + inv.ib * vc;
      let v = inv.ic * uc + inv.id * vc;
      // 这条横条自己的纵向缩放：相邻条带的疏密不同，等于给字加了一层「分段拉伸」。
      v /= stripScale;
      // 再去掉正弦弹性位移：横向按源坐标的纵向位置弯，纵向按源坐标的横向位置弯。
      u -= params.waveAmpX * Math.sin((twoPi * v) / periodY + params.wavePhase);
      u -= params.wave2Amp * Math.sin((twoPi * v) / periodY2 + params.wave2Phase);
      v -= params.waveAmpY * Math.sin((twoPi * u) / periodX + params.wavePhaseY);
      // 最后去掉这条横条的错位。
      u -= rowShift;
      const su = u + cx;
      const sv = v + cy;
      const u0 = Math.floor(su);
      const fU = su - u0;
      const v0 = Math.floor(sv);
      const fV = sv - v0;
      const c0 = u0 >= 0 && u0 < w ? u0 : -1;
      const c1 = u0 + 1 >= 0 && u0 + 1 < w ? u0 + 1 : -1;
      const row0 = v0 >= 0 && v0 < h ? v0 * w : -1;
      const row1 = v0 + 1 >= 0 && v0 + 1 < h ? (v0 + 1) * w : -1;
      // 四个邻点的透明度；落在原图外面的按透明。
      const a00 = row0 >= 0 && c0 >= 0 ? src[row0 + c0]! : 0;
      const a10 = row0 >= 0 && c1 >= 0 ? src[row0 + c1]! : 0;
      const a01 = row1 >= 0 && c0 >= 0 ? src[row1 + c0]! : 0;
      const a11 = row1 >= 0 && c1 >= 0 ? src[row1 + c1]! : 0;
      const top = a00 + (a10 - a00) * fU;
      const bottom = a01 + (a11 - a01) * fU;
      warped[oy * ow + ox] = top + (bottom - top) * fV;
    }
  }

  const out: AlphaImage = { width: ow, height: oh, data: params.stroke === 0 ? warped : morph(warped, ow, oh, params.stroke) };
  // 遮挡和亮度抖动放在最后：它们必须作用在「最终那张图」上，否则会被后面的插值糊掉。
  if (params.profile === 'hard') occlude(out, params);
  return out;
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
