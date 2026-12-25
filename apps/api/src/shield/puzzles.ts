import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptchaChallenge, HoldPuzzle } from '@mshield/protocol';
import {
  CHAIN_STEP_AVOID_PX,
  CHAIN_STEPS,
  CHAIN_TTL_MS,
  FLASH_HINT_MS,
  FLASH_MAX_REVEALS,
  FLASH_TARGETS,
  flashDeadline,
  HOLD_MIN_HOLD_MS,
  HOLD_ROUNDS,
  holdWindowMs,
  layoutClickGlyphs,
  newHoldTrack,
  randomId,
  seal,
  unseal,
  type ClickGlyphBox,
  type HoldTrackParams,
} from '@mshield/shield-core';
import { cutCell, decodeAlpha, maskDataUrl, warpGlyph, type AlphaImage, type WarpProfile } from './glyphwarp';

/**
 * 交互题的素材包。图片是离线做好、跟着部署包一起发布的：
 * 滑块题从现成的背景和拼块里挑一组，服务端在出题时不做任何图像处理；
 * 点字题从现成的字形里挑几个摆一摆，但每个字在出题时会做一次随机变形（见 glyphwarp.ts），客户端每次拿到的都是不一样的图。
 *
 * 题目的答案封在 challengeId 里（AES-GCM），客户端拿不到；一个 challengeId 只能提交一次。
 */

/**
 * 题目素材的索引项。
 * file 指向的可能是单独的图片，也可能是图集（sprite sheet）：图集里每一块的位置由 sx、sy 给出，宽高是 w、h。
 * 平台限制部署包里最多 200 个图片文件，所以正式素材的拼块和字形都是合在图集里的；测试素材是单独的小图，sx、sy 为 0。
 */
export interface PuzzlePiece {
  id: string;
  /** 图片或图集的文件名。 */
  file: string;
  /** 拼块在背景图里的正确位置，单位像素，按背景图的原始尺寸计。 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 在图集里的左上角。单独图片时为 0。 */
  sx?: number;
  sy?: number;
}

export interface PuzzleBackground {
  id: string;
  file: string;
  w: number;
  h: number;
  /** 这张背景配套的拼块。 */
  pieces: PuzzlePiece[];
}

export interface GlyphItem {
  id: string;
  /** 图片或图集的文件名。 */
  file: string;
  char: string;
  /**
   * 这个字形是用哪种字体渲染的（构建期记下来的，只做排查和统计用）。
   * 2026-12 起每个字随机挑一种中文字体，攻击者的模板库要按字体 ×4。
   */
  font?: string;
  /** 在图集里的左上角和尺寸。单独图片时偏移为 0。 */
  sx?: number;
  sy?: number;
  w?: number;
  h?: number;
}

/** 一张图片（或图集）的原始尺寸。客户端按显示比例缩放整张图时要用。 */
export interface SheetSize {
  w: number;
  h: number;
}

interface PuzzlesIndex {
  version: string;
  /** 图片文件的原始尺寸。文件名 → 宽高。 */
  sheets?: Record<string, { w: number; h: number }>;
  backgrounds: PuzzleBackground[];
  /** 挖坑之前的干净背景，点字题用它当底色（不然会出现「图片里有个拼图坑」）。 */
  clean?: PuzzleBackground[];
}

interface GlyphsIndex {
  version: string;
  sheets?: Record<string, { w: number; h: number }>;
  glyphs: GlyphItem[];
}

export const PUZZLE_ASSET_PATH = '/shield/assets';

export class AssetPack {
  readonly version: string;
  readonly backgrounds: PuzzleBackground[];
  /** 挖坑之前的干净背景（点字题用）。老素材目录里没有这一项时为空。 */
  readonly cleanBackgrounds: PuzzleBackground[];
  readonly glyphs: GlyphItem[];
  /** 每个图片文件的原始尺寸。 */
  readonly sheets: ReadonlyMap<string, SheetSize>;
  private readonly glyphsByChar = new Map<string, GlyphItem[]>();
  /**
   * 每个字形从图集里切出来的像素（透明度图），按字形编号。加载素材时解码一次，之后出题只从这里取。
   * 解码不了的字形不在这里：出题时不会选中它，免得发出没法变形的固定图。
   */
  private readonly glyphCells = new Map<string, AlphaImage>();
  /**
   * 出题时用哪一套字形变形。默认 hard（线上）。
   * 只有模板匹配基线脚本会把它改成 legacy：要在同一台机器、同一套匹配代码上比「改造前 / 改造后」，
   * 否则数字没法解释（见 scripts/ocr-baseline.ts）。
   */
  warpProfile: WarpProfile = 'hard';

  constructor(version: string, backgrounds: PuzzleBackground[], glyphs: GlyphItem[], sheets: Record<string, { w: number; h: number }> = {}, cleanBackgrounds: PuzzleBackground[] = []) {
    this.version = version;
    this.backgrounds = backgrounds;
    this.cleanBackgrounds = cleanBackgrounds;
    this.glyphs = glyphs;
    this.sheets = new Map(Object.entries(sheets));
    for (const g of glyphs) {
      const list = this.glyphsByChar.get(g.char) ?? [];
      list.push(g);
      this.glyphsByChar.set(g.char, list);
    }
  }

  /** 从目录读素材索引，并把字形图集解码、按格子切好。目录结构：<dir>/puzzles/index.json、<dir>/glyphs/index.json，图片在各自的子目录里。 */
  static async load(dir: string): Promise<AssetPack> {
    const [puzzlesRaw, glyphsRaw] = await Promise.all([readFile(join(dir, 'puzzles', 'index.json'), 'utf8'), readFile(join(dir, 'glyphs', 'index.json'), 'utf8')]);
    const puzzles = JSON.parse(puzzlesRaw) as PuzzlesIndex;
    const glyphs = JSON.parse(glyphsRaw) as GlyphsIndex;
    const backgrounds = (Array.isArray(puzzles.backgrounds) ? puzzles.backgrounds : []).filter((b) => b && Array.isArray(b.pieces) && b.pieces.length > 0);
    const clean = (Array.isArray(puzzles.clean) ? puzzles.clean : []).filter((b) => b && typeof b.file === 'string');
    const pack = new AssetPack(`${puzzles.version ?? '0'}/${glyphs.version ?? '0'}`, backgrounds, Array.isArray(glyphs.glyphs) ? glyphs.glyphs : [], { ...puzzles.sheets, ...glyphs.sheets }, clean);
    await pack.loadGlyphCells(join(dir, 'glyphs'));
    return pack;
  }

  /**
   * 解码字形图集，把每个字从图集里切出来留着。出题时的变形是同步的纯计算，所以像素要事先备好。
   * 一张图集解码失败只影响它上面的字（这些字不出题），别的素材照常用。
   */
  private async loadGlyphCells(dir: string): Promise<void> {
    const files = [...new Set(this.glyphs.map((g) => g.file))];
    await Promise.all(
      files.map(async (file) => {
        let sheet: AlphaImage;
        try {
          sheet = decodeAlpha(await readFile(join(dir, file)));
        } catch (err) {
          console.warn(JSON.stringify({ level: 'warn', msg: 'glyph sheet not decoded, its glyphs are skipped from click-text puzzles', file, err: err instanceof Error ? err.message : String(err) }));
          return;
        }
        for (const g of this.glyphs) {
          if (g.file !== file) continue;
          this.glyphCells.set(g.id, cutCell(sheet, g.sx ?? 0, g.sy ?? 0, g.w ?? sheet.width, g.h ?? sheet.height));
        }
      }),
    );
  }

  /** 没有素材时的空包。出题会返回「暂时不可用」，但服务不会崩。 */
  static empty(): AssetPack {
    return new AssetPack('none', [], []);
  }

  /** 一张图片（或图集）的原始尺寸。索引里没记的，按图片本身就是那一块来算。 */
  sheetOf(file: string, fallbackW: number, fallbackH: number): SheetSize {
    return this.sheets.get(file) ?? { w: fallbackW, h: fallbackH };
  }

  get sliderReady(): boolean {
    return this.backgrounds.some((b) => b.pieces.length > 0);
  }

  get clickTextReady(): boolean {
    // 点字题要有字（能变形的），也要有当背景的壁纸。
    let chars = 0;
    for (const list of this.glyphsByChar.values()) if (list.some((g) => this.glyphCells.has(g.id))) chars += 1;
    return chars >= 6 && this.backgrounds.some((b) => b.pieces.length > 0);
  }

  get ready(): boolean {
    return this.sliderReady || this.clickTextReady;
  }

  randomBackground(): PuzzleBackground | null {
    const ready = this.backgrounds.filter((b) => b.pieces.length > 0);
    return ready[Math.floor(Math.random() * ready.length)] ?? null;
  }

  /**
   * 点字题用的背景：挖坑之前的干净图。
   * 用滑块题那批带坑的背景时，题面上会多出一个拼图坑和白框，看起来像两张图叠在一起（2026-12-22 用户反馈）。
   * 老素材目录里没有干净背景时退回带坑的那批（不至于出不了题）。
   */
  randomCleanBackground(): PuzzleBackground | null {
    const pool = this.cleanBackgrounds.length > 0 ? this.cleanBackgrounds : this.backgrounds;
    return pool[Math.floor(Math.random() * pool.length)] ?? null;
  }

  /** 随机取若干个互不相同的字。exclude 里的字不会被取到（比如已经当过目标字的）。 */
  randomChars(count: number, exclude: readonly string[] = []): string[] {
    const chars = [...this.glyphsByChar.keys()].filter((c) => !exclude.includes(c) && (this.glyphsByChar.get(c) ?? []).some((g) => this.glyphCells.has(g.id)));
    const out: string[] = [];
    while (out.length < count && chars.length > 0) {
      const c = chars.splice(Math.floor(Math.random() * chars.length), 1)[0];
      if (c) out.push(c);
    }
    return out;
  }

  randomGlyph(char: string): GlyphItem | null {
    // 只在切得出像素的字形里挑：发不出去的字形选了也白选。
    const list = (this.glyphsByChar.get(char) ?? []).filter((g) => this.glyphCells.has(g.id));
    return list[Math.floor(Math.random() * list.length)] ?? null;
  }

  /** 一个字形从图集里切出来的像素。没有（图集解码失败）时为 null。 */
  glyphPixels(glyph: GlyphItem): AlphaImage | null {
    return this.glyphCells.get(glyph.id) ?? null;
  }
}

// ---------- 封在 challengeId 里的答案 ----------

interface SealedCommon {
  /** 挑战编号，防重放时记它。 */
  n: string;
  /** 过期时间，Unix 秒。 */
  exp: number;
  /**
   * 出题时刻，服务端毫秒。交卷请求到达得太早（不到 150 毫秒）就说明题目根本没被看，
   * 一律判不过（见 engine.ts 的 MIN_ANSWER_GAP_MS）。客户端报的时间也拿它对照。
   */
  iat: number;
  /** 绑定值，和管理工作量证明的绑定值一样：换了网段或 UA 就对不上。 */
  bind: string;
  /**
   * 这次验证是为哪个动作做的（登录、下单……）。客户端取题时带上，封在这里、下发不到客户端，
   * 验证通过时写进凭证的 act，后端校验时要求传同一个值。
   */
  a?: string;
}

export interface SealedSlider extends SealedCommon {
  k: 'slider';
  /** 背景图的原始宽度，用来算容差。 */
  w: number;
  /** 拼块的正确落点。 */
  x: number;
  y: number;
}

export interface SealedClickText extends SealedCommon {
  k: 'click';
  /** 必须按这个顺序点击的图片编号（旧式答案用它比）。 */
  order: string[];
  /** 目标字所占的范围，按要点击的顺序，坐标是题面的逻辑像素。新式答案（点击坐标）逐个和它比。 */
  targets: ClickGlyphBox[];
  /** 题面的逻辑尺寸。 */
  width: number;
  height: number;
}

/**
 * 蓄力题（S3）一轮的两个阶段共用的封印。按下和松开各来一次请求，各用一个一次性的编号：
 *   ready → 按下 → armed（服务端把按下时刻记在 iat 里签发）→ 松开 → 判分。
 * 「服务端记下 T_down」不需要额外的存储：armed 这一份封印的 iat 就是按下请求的到达时刻，改不了、也没法伪造。
 */
export interface SealedHold extends SealedCommon {
  k: 'hold';
  /** 这一轮的编号，按下、松开两个阶段相同。 */
  rid: string;
  step: number;
  rounds: number;
  phase: 'ready' | 'armed';
  /** 下一件该到的事件序号：ready 是 1（按下），armed 是 2（松开）。对不上就是「还没轮到的步骤提前到达」。 */
  seq: number;
  /** 整条链的出题时刻（毫秒）。客户端报的时间不能早于它。 */
  cstart: number;
  /** 按下请求里客户端报的时间（毫秒），只用来估计上行延迟、放宽窗口。 */
  dat?: number;
  /** 第 3 轮通过时签发的令牌等不需要它；指针参数必须每一阶段都一样，否则客户端画的和服务端判的不一致。 */
  track: HoldTrackParams;
}

export type SealedPuzzle = SealedSlider | SealedClickText | SealedHold | SealedChain | SealedFlash;

/**
 * 接力题（S6）一步的封印。每一步一份、各有自己的编号（一次性消费），但整条链共用一个起点和截止时刻。
 * 序号、整链时刻都封在里面：客户端改不了「这是第几步」，也没法把过期的时间往后挪。
 */
export interface SealedChain extends SealedCommon {
  k: 'chain';
  /** 这一条链的编号。三步都一样，客户端靠它认出「还是同一条链」。 */
  rid: string;
  /** 第几步（从 1 开始）、一共几步。 */
  step: number;
  steps: number;
  /** 整条链的出题时刻和截止时刻（服务端毫秒）。 */
  cstart: number;
  deadline: number;
  width: number;
  height: number;
  /** 这一步要点的那个字（就一个）。 */
  targets: ClickGlyphBox[];
  /** 顺序还是按字形的编号记（旧式答案用它比）。 */
  order: string[];
}

/**
 * 闪现题（S4）的封印。提示显示多久、什么时候截止、答案是哪三个字，全在服务端。
 * 「再看一次」不重签这份封印：次数记在数据库里（见 engine.ts），截止时刻不会因为重看而变。
 */
export interface SealedFlash extends SealedCommon {
  k: 'flash';
  /** 这一道题的编号，「再看一次」前后不变。 */
  rid: string;
  /** 提示显示多久（毫秒）。时间预算按它算：提示隐藏后再给 6 秒。 */
  hintMs: number;
  /** 交卷截止时刻（服务端毫秒）= 出题时刻 + 提示显示时长 + 6 秒。 */
  deadline: number;
  width: number;
  height: number;
  targets: ClickGlyphBox[];
  order: string[];
}

/** 滑块、点字这类一眼能看完的题有效期。设计文档给限时题写的是 10–20 秒，这里只对蓄力题收紧到 20 秒；
 *  滑块和点字保留 60 秒：点字要看图、点三下，慢网络和老人被卡在 20 秒里会误伤（原来是 180 秒，顺手收紧）。 */
export const CHALLENGE_TTL_SEC = 60;
/** 蓄力题整条链（三轮）的有效期。按下、松开都在链内发生，中途过期就换一道新题，不算失败。 */
export const HOLD_CHAIN_TTL_SEC = 20;
/**
 * 接力题封印的有效期在整链截止时刻之后再多几秒：这几秒里交卷会被判成「过期」（换新链，不算失败），
 * 而不是先被通用有效期拦掉。再往后的请求就直接按「题目过期」处理。
 */
const CHAIN_EXP_SLACK_SEC = 3;
/** 闪现题同理：截止之后留几秒，让「提示消失 6 秒后才交卷」这条规则先说清楚原因。 */
const FLASH_EXP_SLACK_SEC = 5;

export interface SliderClientView {
  bgUrl: string;
  pieceUrl: string;
  bw: number;
  bh: number;
  pw: number;
  ph: number;
  pieceY: number;
  /** 拼块所在图片（或图集）的原始尺寸和拼块在其中的左上角。客户端据此按比例裁出拼块。 */
  pieceSheetW: number;
  pieceSheetH: number;
  pieceSx: number;
  pieceSy: number;
}

const slugOf = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);

/** 出一道滑块题。正确位置只留在 sealed 里。 */
export function issueSlider(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedSlider } | null {
  const bg = pack.randomBackground();
  if (!bg) return null;
  const piece = bg.pieces[Math.floor(Math.random() * bg.pieces.length)];
  if (!piece) return null;
  const sealed: SealedSlider = { k: 'slider', n: randomId(12), exp: Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SEC, iat: now.getTime(), bind: binding, w: bg.w, x: piece.x, y: piece.y };
  const sheet = pack.sheetOf(piece.file, piece.w, piece.h);
  const view: SliderClientView = {
    bgUrl: `${PUZZLE_ASSET_PATH}/puzzles/${bg.file}`,
    pieceUrl: `${PUZZLE_ASSET_PATH}/puzzles/${piece.file}`,
    bw: bg.w,
    bh: bg.h,
    pw: piece.w,
    ph: piece.h,
    pieceY: piece.y,
    pieceSheetW: sheet.w,
    pieceSheetH: sheet.h,
    pieceSx: piece.sx ?? 0,
    pieceSy: piece.sy ?? 0,
  };
  return { sealed, challenge: { challengeId: seal(sealed, puzzleKey), kind: 'slider', slider: view } };
}

export function openSlider(token: string, puzzleKey: Buffer): SealedSlider | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'slider' ? opened : null;
}

// ---------- 点字类题面的摆字 ----------

const CLICK_WIDTH = 320;
const CLICK_HEIGHT = 200;
/** 题面上每个字大约占这么大的一个框（题面的逻辑像素）。 */
const CLICK_GLYPH = 54;
const CLICK_TARGETS = 3;
const CLICK_DECOYS = 3;
/** 字的颜色。字形图是纯白的遮罩，出题时随机指定一个，客户端染色。都是亮色，压在照片上配描边才看得清。 */
const CLICK_COLORS = ['#ffd23f', '#ff6b6b', '#4fd1ff', '#7dfc9b', '#ffa94d', '#c79bff', '#ff8fce', '#b3f461', '#ffffff'] as const;

/** #rrggbb → [r, g, b]。 */
function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** [r, g, b]（0–255）→ #rrggbb。 */
function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

/**
 * 在调色板的基础上抖一点色相和亮度（±10° / ±8%）。为什么：
 * 以前同一种颜色在每一道题里都一模一样，攻击者可以把「这个字是这个颜色」当成额外线索；
 * 抖动之后颜色只在「亮的、能看清的」这一档里变，人眼完全看不出差别，但按颜色聚类就没那么准了。
 * 亮度夹在 50–78%：再暗压在照片上就看不清，再亮描边会吃掉字迹。
 */
function jitterColor(hex: string, random: () => number = Math.random): string {
  const [r, g, b] = hexToRgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2 / 255;
  let h = 0;
  let s = 0;
  const delta = max - min;
  if (delta > 0) {
    s = delta / 255 / (1 - Math.abs(2 * l - 1) || 1);
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const hue = (h + (random() - 0.5) * 20 + 360) % 360;
  const sat = Math.max(0.25, Math.min(1, s + (random() - 0.5) * 0.2));
  const light = Math.max(0.5, Math.min(0.78, l + (random() - 0.5) * 0.16));
  // HSL → RGB。
  const k = (n: number): number => {
    const a = sat * Math.min(light, 1 - light);
    return (light - a * Math.max(-1, Math.min(n - 1, Math.min(n * 6 - 3, 9 - n * 6)))) * 255;
  };
  return rgbToHex(k(hue / 60 + 2), k(hue / 60), k(hue / 60 - 4));
}

/**
 * 把变形后的字迹缩成 32×32 的墨迹遮罩：一格一位，有足够多不透明像素的格子算「笔画」。
 * 判分从「点在字框里」改成「点在笔画附近」——原来点在框的空角上也能过（2026-12-23 用户反馈）。
 * 只封在答案里，不下发给客户端。
 *
 * 导出给构建脚本用：字形素材构建完要按同一套算法确认「这个字的可点区域够不够大」
 * （见 apps/api/scripts/build-assets.ts 的 MIN_CLICK_PX 检查），所以两边必须用同一份实现。
 */
export function inkMaskBase64(img: AlphaImage): string {
  const grid = 32;
  const bits = new Uint8Array((grid * grid) / 8);
  for (let gy = 0; gy < grid; gy += 1) {
    for (let gx = 0; gx < grid; gx += 1) {
      const x0 = Math.floor((gx * img.width) / grid);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * img.width) / grid));
      const y0 = Math.floor((gy * img.height) / grid);
      const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * img.height) / grid));
      let hit = 0;
      for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) if (img.data[y * img.width + x]! > 128) hit += 1;
      if (hit >= Math.max(1, Math.round((x1 - x0) * (y1 - y0) * 0.12))) {
        const i = gy * grid + gx;
        bits[i >> 3] = bits[i >> 3]! | (1 << (i & 7));
      }
    }
  }
  return Buffer.from(bits).toString('base64');
}

interface ClickGlyphView {
  img: string;
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  color: string;
}

/** 一次摆字的结果。点字、接力每一步、闪现都用这一套：目标字若干个 + 干扰字若干个，摆在干净壁纸上。 */
interface ClickLayout {
  background: PuzzleBackground;
  /** 给客户端的字形，顺序已打乱（免得前几个就是目标字）。 */
  glyphs: ClickGlyphView[];
  /** 目标字，按要点的顺序。 */
  targets: GlyphItem[];
  /** 目标字的范围（旋转后的框 + 笔画遮罩），和 targets 一一对应。 */
  targetBoxes: ClickGlyphBox[];
}

/**
 * 摆一道「点字类」题面：目标字 targetCount 个、干扰字 decoyCount 个。
 * 每个字现场做一次随机变形，图片直接放进题目；不再发图集地址和格子坐标——那样同一个字每次都是同一张图，按图查表就能解。
 * 变形只动像素、不动字的位置和大小（x、y、w、h、r）：判分用的是封存的字框，和题面上画的位置必须一致。
 */
function buildClickLayout(pack: AssetPack, targetCount: number, decoyCount: number): ClickLayout | null {
  const targets = pack.randomChars(targetCount);
  if (targets.length < Math.min(2, targetCount)) return null;
  // 干扰字不能和目标字相同，否则题面里会出现两个一样的字。
  const decoys = pack.randomChars(decoyCount, targets);
  const background = pack.randomCleanBackground();
  if (!background) return null;
  const targetsPicked: GlyphItem[] = [];
  for (const char of targets) {
    const glyph = pack.randomGlyph(char);
    if (!glyph) return null;
    targetsPicked.push(glyph);
  }
  const decoysPicked: GlyphItem[] = decoys.map((char) => pack.randomGlyph(char)).filter((g): g is GlyphItem => g !== null);
  if (decoysPicked.length < Math.min(2, decoyCount)) return null;
  const picked = [...targetsPicked, ...decoysPicked];
  const boxes = layoutClickGlyphs(picked.length, { width: CLICK_WIDTH, height: CLICK_HEIGHT, size: CLICK_GLYPH, random: Math.random });
  const order = picked.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const images = new Map<GlyphItem, string>();
  const inks = new Map<GlyphItem, string>();
  for (const g of picked) {
    const cell = pack.glyphPixels(g);
    if (!cell) return null;
    const warped = warpGlyph(cell, Math.random, pack.warpProfile);
    images.set(g, maskDataUrl(warped));
    inks.set(g, inkMaskBase64(warped));
  }
  const glyphs = order.map((i) => {
    const g = picked[i]!;
    const box = boxes[i]!;
    return { img: images.get(g)!, x: box.x, y: box.y, w: box.w, h: box.h, r: box.r, color: jitterColor(CLICK_COLORS[Math.floor(Math.random() * CLICK_COLORS.length)]!) };
  });
  return {
    background,
    glyphs,
    targets: targetsPicked,
    // 每个要点的字：范围（旋转后的框）加上 32×32 的墨迹遮罩。交卷时点必须落在笔画附近，点在框的空角上不算。
    targetBoxes: targetsPicked.map((g, i) => ({ ...boxes[i]!, ink: inks.get(g)! })),
  };
}

/** 点字类题面的背景地址。 */
function clickBackgroundView(background: PuzzleBackground): { url: string; w: number; h: number } {
  return { url: `${PUZZLE_ASSET_PATH}/puzzles/${background.file}`, w: background.w, h: background.h };
}

/** 出一道点字题：几个目标字加几个干扰字，摆放在一张壁纸背景上。客户端只拿到每个字的位置、颜色和变形后的字形图，答案封在 sealed 里。 */
export function issueClickText(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedClickText } | null {
  const layout = buildClickLayout(pack, CLICK_TARGETS, CLICK_DECOYS);
  if (!layout) return null;
  const sealed: SealedClickText = {
    k: 'click',
    n: randomId(12),
    exp: Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SEC,
    iat: now.getTime(),
    bind: binding,
    order: layout.targets.map((g) => g.id),
    // 目标字的范围，按要点击的顺序。客户端上报的点击坐标逐个和它比。
    targets: layout.targetBoxes,
    width: CLICK_WIDTH,
    height: CLICK_HEIGHT,
  };
  return {
    sealed,
    challenge: {
      challengeId: seal(sealed, puzzleKey),
      kind: 'click-text',
      clickText: { prompt: layout.targets.map((g) => g.char), width: CLICK_WIDTH, height: CLICK_HEIGHT, background: clickBackgroundView(layout.background), glyphs: layout.glyphs },
    },
  };
}

export function openClickText(token: string, puzzleKey: Buffer): SealedClickText | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'click' ? opened : null;
}

// ---------- 接力题（三步链式点字） ----------

/** 每一步几个干扰字。目标 1 个 + 干扰 3 个 = 每步四个字。 */
const CHAIN_DECOYS = 3;
/** 闪现题：3 个目标 + 3 个干扰 = 六个字。 */
const FLASH_DECOYS = 3;

/**
 * 出接力题的一步。每步都重新摆字、重新变形：位置和字形全换，所以「上一屏的坐标」在这一步基本点不空才怪，
 * 这正是它比一道点字难的地方（代理每步都要重新感知一次）。
 * avoid 是上一步目标字的中心：新目标字不摆在它附近（见 CHAIN_STEP_AVOID_PX），
 * 让「按 1 秒前的画面点」的代理必定点空，而不是偶尔白捡一次。
 */
function chainStep(
  pack: AssetPack,
  puzzleKey: Buffer,
  binding: string,
  chain: { rid: string; step: number; cstart: number; deadline: number; a?: string },
  now: Date,
  avoid: { x: number; y: number } | null = null,
): { challenge: CaptchaChallenge; sealed: SealedChain } | null {
  const targetCenter = (layout: ClickLayout): { x: number; y: number } => {
    const box = layout.targetBoxes[0]!;
    return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  };
  let layout = buildClickLayout(pack, 1, CHAIN_DECOYS);
  if (!layout) return null;
  for (let attempt = 0; avoid && attempt < 8; attempt += 1) {
    const center = targetCenter(layout);
    if (Math.hypot(center.x - avoid.x, center.y - avoid.y) >= CHAIN_STEP_AVOID_PX) break;
    const next = buildClickLayout(pack, 1, CHAIN_DECOYS);
    if (!next) break;
    layout = next;
  }
  const sealed: SealedChain = {
    k: 'chain',
    n: randomId(12),
    // 有效期比整链截止再多几秒：截止之后的那一下要能说清是「过期」，而不是笼统的「题目过期」。
    exp: Math.floor(chain.deadline / 1000) + CHAIN_EXP_SLACK_SEC,
    iat: now.getTime(),
    bind: binding,
    rid: chain.rid,
    step: chain.step,
    steps: CHAIN_STEPS,
    cstart: chain.cstart,
    deadline: chain.deadline,
    width: CLICK_WIDTH,
    height: CLICK_HEIGHT,
    targets: layout.targetBoxes,
    order: layout.targets.map((g) => g.id),
    ...(chain.a ? { a: chain.a } : {}),
  };
  return {
    sealed,
    challenge: {
      challengeId: seal(sealed, puzzleKey),
      kind: 'chain',
      chain: {
        roundId: sealed.rid,
        step: sealed.step,
        steps: sealed.steps,
        deadline: sealed.deadline,
        serverNow: Date.now(),
        prompt: layout.targets.map((g) => g.char),
        width: CLICK_WIDTH,
        height: CLICK_HEIGHT,
        background: clickBackgroundView(layout.background),
        // 协议里的 chain.glyphs 不允许别的数量：四字一目标。
        glyphs: layout.glyphs,
      },
    },
  };
}

/** 出一道接力题（第 1 步）。整条链的 15 秒从这里开始算。 */
export function issueChain(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedChain } | null {
  const cstart = now.getTime();
  return chainStep(pack, puzzleKey, binding, { rid: randomId(9), step: 1, cstart, deadline: cstart + CHAIN_TTL_MS }, now);
}

/** 这一步答对了：接着出下一步。链编号、起点、截止时刻都不变，只换一套字和一张新的一次性编号。 */
export function nextChainStep(sealed: SealedChain, pack: AssetPack, puzzleKey: Buffer, now: Date): { challenge: CaptchaChallenge; sealed: SealedChain } | null {
  const previous = sealed.targets[0];
  const avoid = previous ? { x: previous.x + previous.w / 2, y: previous.y + previous.h / 2 } : null;
  return chainStep(pack, puzzleKey, sealed.bind, { rid: sealed.rid, step: sealed.step + 1, cstart: sealed.cstart, deadline: sealed.deadline, ...(sealed.a ? { a: sealed.a } : {}) }, now, avoid);
}

export function openChain(token: string, puzzleKey: Buffer): SealedChain | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'chain' ? opened : null;
}

// ---------- 闪现题（提示只显示一小会儿） ----------

/**
 * 出一道闪现题。题面六个字、其中三个按顺序点。提示显示多久、什么时候截止都封在 sealed 里，
 * 客户端只是照着画：它报什么时间都不影响判定。
 * hintMs 由站点策略给（默认 1.2 秒）：提示时长只影响「看不看得清」，截止时刻才是判定依据。
 */
export function issueFlash(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date, hintMs: number = FLASH_HINT_MS): { challenge: CaptchaChallenge; sealed: SealedFlash } | null {
  const layout = buildClickLayout(pack, FLASH_TARGETS, FLASH_DECOYS);
  if (!layout) return null;
  const issuedAt = now.getTime();
  const deadline = flashDeadline(issuedAt, hintMs);
  const sealed: SealedFlash = {
    k: 'flash',
    n: randomId(12),
    exp: Math.floor(deadline / 1000) + FLASH_EXP_SLACK_SEC,
    iat: issuedAt,
    bind: binding,
    rid: randomId(9),
    hintMs,
    deadline,
    width: CLICK_WIDTH,
    height: CLICK_HEIGHT,
    targets: layout.targetBoxes,
    order: layout.targets.map((g) => g.id),
  };
  return {
    sealed,
    challenge: {
      challengeId: seal(sealed, puzzleKey),
      kind: 'flash',
      flash: {
        roundId: sealed.rid,
        width: CLICK_WIDTH,
        height: CLICK_HEIGHT,
        background: clickBackgroundView(layout.background),
        glyphs: layout.glyphs,
        prompt: layout.targets.map((g) => g.char),
        hintMs: sealed.hintMs,
        deadline,
        // 和蓄力题一样：serverNow 取响应发出前的「现在」，客户端拿它估计时差，只影响倒计时的起点。
        serverNow: Date.now(),
        revealsMax: FLASH_MAX_REVEALS,
      },
    },
  };
}

export function openFlash(token: string, puzzleKey: Buffer): SealedFlash | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'flash' ? opened : null;
}

// ---------- 蓄力题（按住，指针进入高亮区时松手） ----------

/**
 * 客户端看到的题面。指针的位置由 track 算出来（和服务端同一个公式），高亮区的范围也在里面，
 * 但「这一轮算不算过」只有服务端知道：它拿自己的到达时刻去套指针的位置。
 *
 * serverNow 在这里取「现在」而不是调用方传进来的请求时刻：出题前要先查库（冷启动时可能几百毫秒），
 * 请求时刻和响应发出时刻能差半秒。客户端拿「请求往返的一半」当初次对时的话，服务器处理的时间会被算成网络延迟，
 * 画出来的指针就会跑在服务端时间前面（实测冷启动时差 277 毫秒，会把真人的松手判成没进区）。
 */
function holdView(sealed: SealedHold): HoldPuzzle {
  return {
    roundId: sealed.rid,
    step: sealed.step,
    rounds: sealed.rounds,
    phase: sealed.phase,
    serverNow: Date.now(),
    track: {
      track: sealed.track.track,
      zoneFrom: sealed.track.zoneFrom,
      zoneWidth: sealed.track.zoneWidth,
      ref: sealed.track.ref,
      origin: sealed.track.origin,
      dir: sealed.track.dir,
      speed: { ...sealed.track.speed },
    },
    // 界面上只说「进入高亮区就松手」，用不到这两个数；真判的时候服务端按会话再放宽（见 holdWindowMs）。
    windowMs: holdWindowMs(),
    minHoldMs: HOLD_MIN_HOLD_MS,
  };
}

function holdChallenge(sealed: SealedHold, puzzleKey: Buffer): CaptchaChallenge {
  return { challengeId: seal(sealed, puzzleKey), kind: 'hold', hold: holdView(sealed) };
}

/** 出一道蓄力题（第 1 轮）。蓄力题不需要素材，素材包空了也能出。 */
export function issueHold(puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedHold } {
  const chainStart = now.getTime();
  return issueHoldRound(puzzleKey, binding, { rid: randomId(9), step: 1, rounds: HOLD_ROUNDS, cstart: chainStart, exp: Math.floor(chainStart / 1000) + HOLD_CHAIN_TTL_SEC }, now);
}

/** 出其中一轮（新一轮或重来的一道题）。每轮换一套指针参数，高亮区的位置也跟着变。 */
export function issueHoldRound(puzzleKey: Buffer, binding: string, round: { rid: string; step: number; rounds: number; cstart: number; exp: number; a?: string }, now: Date): { challenge: CaptchaChallenge; sealed: SealedHold } {
  const sealed: SealedHold = {
    k: 'hold',
    n: randomId(12),
    exp: round.exp,
    iat: now.getTime(),
    bind: binding,
    rid: round.rid,
    step: round.step,
    rounds: round.rounds,
    phase: 'ready',
    seq: 1,
    cstart: round.cstart,
    ...(round.a ? { a: round.a } : {}),
    track: newHoldTrack(now.getTime()),
  };
  return { sealed, challenge: holdChallenge(sealed, puzzleKey) };
}

/**
 * 按下已经记下：换一份封印进入 armed 阶段。iat 就是这一份封印的签发时刻，
 * 也就是按下请求的**服务端到达时刻**（T_down）——客户端改不了它，所以「按住多久」不依赖客户端的时间。
 */
export function armHold(sealed: SealedHold, puzzleKey: Buffer, at: Date, clientDownAt: number): { challenge: CaptchaChallenge; sealed: SealedHold } {
  const armed: SealedHold = { ...sealed, n: randomId(12), iat: at.getTime(), phase: 'armed', seq: 2, dat: clientDownAt };
  return { sealed: armed, challenge: holdChallenge(armed, puzzleKey) };
}

/** 通过之后再给下一轮：同一套链参数，新的指针参数和高亮区。 */
export function nextHoldRound(sealed: SealedHold, puzzleKey: Buffer, now: Date): { challenge: CaptchaChallenge; sealed: SealedHold } {
  return issueHoldRound(puzzleKey, sealed.bind, { rid: randomId(9), step: sealed.step + 1, rounds: sealed.rounds, cstart: sealed.cstart, exp: sealed.exp, ...(sealed.a ? { a: sealed.a } : {}) }, now);
}

export function openHold(token: string, puzzleKey: Buffer): SealedHold | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'hold' ? opened : null;
}

/** 解开一道题。各题型都试。 */
export function openPuzzle(token: string, puzzleKey: Buffer): SealedPuzzle | null {
  return openSlider(token, puzzleKey) ?? openClickText(token, puzzleKey) ?? openHold(token, puzzleKey) ?? openChain(token, puzzleKey) ?? openFlash(token, puzzleKey);
}

/**
 * 把「这次验证是为哪个动作做的」（登录、下单……）写进封印，并重新签一次 challengeId。
 * 放在出题之后统一处理：五种题型不用各自加这个参数。接力/蓄力的后续步骤从上一份封印里继承。
 */
export function withAction<T extends SealedPuzzle>(issued: { challenge: CaptchaChallenge; sealed: T }, action: string | undefined, puzzleKey: Buffer): { challenge: CaptchaChallenge; sealed: T } {
  if (!action) return issued;
  const sealed = { ...issued.sealed, a: action } as T;
  return { sealed, challenge: { ...issued.challenge, challengeId: seal(sealed, puzzleKey) } };
}

/** 供离线素材脚本生成稳定的文件名。 */
export function assetSlug(value: string): string {
  return slugOf(value) || randomId(4).toLowerCase();
}
