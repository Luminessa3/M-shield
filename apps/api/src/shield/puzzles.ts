import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptchaChallenge } from '@mshield/protocol';
import { layoutClickGlyphs, randomId, seal, unseal, type ClickGlyphBox } from '@mshield/shield-core';
import { cutCell, decodeAlpha, maskDataUrl, warpGlyph, type AlphaImage } from './glyphwarp';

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
  readonly glyphs: GlyphItem[];
  /** 每个图片文件的原始尺寸。 */
  readonly sheets: ReadonlyMap<string, SheetSize>;
  private readonly glyphsByChar = new Map<string, GlyphItem[]>();
  /**
   * 每个字形从图集里切出来的像素（透明度图），按字形编号。加载素材时解码一次，之后出题只从这里取。
   * 解码不了的字形不在这里：出题时不会选中它，免得发出没法变形的固定图。
   */
  private readonly glyphCells = new Map<string, AlphaImage>();

  constructor(version: string, backgrounds: PuzzleBackground[], glyphs: GlyphItem[], sheets: Record<string, { w: number; h: number }> = {}) {
    this.version = version;
    this.backgrounds = backgrounds;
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
    const pack = new AssetPack(`${puzzles.version ?? '0'}/${glyphs.version ?? '0'}`, backgrounds, Array.isArray(glyphs.glyphs) ? glyphs.glyphs : [], { ...puzzles.sheets, ...glyphs.sheets });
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
  /** 绑定值，和管理工作量证明的绑定值一样：换了网段或 UA 就对不上。 */
  bind: string;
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

export type SealedPuzzle = SealedSlider | SealedClickText;

/** 一道题从出到交的有效期。 */
export const CHALLENGE_TTL_SEC = 180;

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
  const sealed: SealedSlider = { k: 'slider', n: randomId(12), exp: Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SEC, bind: binding, w: bg.w, x: piece.x, y: piece.y };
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

// ---------- 点字题 ----------

const CLICK_WIDTH = 320;
const CLICK_HEIGHT = 200;
/** 题面上每个字大约占这么大的一个框（题面的逻辑像素）。 */
const CLICK_GLYPH = 54;
const CLICK_TARGETS = 3;
const CLICK_DECOYS = 3;
/** 字的颜色。字形图是纯白的遮罩，出题时随机指定一个，客户端染色。都是亮色，压在照片上配描边才看得清。 */
const CLICK_COLORS = ['#ffd23f', '#ff6b6b', '#4fd1ff', '#7dfc9b', '#ffa94d', '#c79bff', '#ff8fce', '#b3f461', '#ffffff'] as const;

/** 出一道点字题：几个目标字加几个干扰字，摆放在一张壁纸背景上。客户端只拿到每个字的位置、颜色和变形后的字形图，答案封在 sealed 里。 */
export function issueClickText(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedClickText } | null {
  const targets = pack.randomChars(CLICK_TARGETS);
  if (targets.length < Math.min(2, CLICK_TARGETS)) return null;
  // 干扰字不能和目标字相同，否则题面里会出现两个一样的字。
  const decoys = pack.randomChars(CLICK_DECOYS, targets);
  const background = pack.randomBackground();
  if (!background) return null;
  const targetsPicked: GlyphItem[] = [];
  for (const char of targets) {
    const glyph = pack.randomGlyph(char);
    if (!glyph) return null;
    targetsPicked.push(glyph);
  }
  const decoysPicked: GlyphItem[] = decoys.map((char) => pack.randomGlyph(char)).filter((g): g is GlyphItem => g !== null);
  if (decoysPicked.length < Math.min(2, CLICK_DECOYS)) return null;
  const picked = [...targetsPicked, ...decoysPicked];
  const boxes = layoutClickGlyphs(picked.length, { width: CLICK_WIDTH, height: CLICK_HEIGHT, size: CLICK_GLYPH, random: Math.random });
  // 输出给客户端的顺序打乱，免得前几个就是目标字。
  const order = picked.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  // 每个字都现场做一次随机变形，图片直接放进题目。不再发图集地址和格子坐标：那样同一个字每次都是同一张图，按图查表就能解。
  // 变形只动像素，不动字的位置和大小（x、y、w、h、r）：判分用的是封存的字框，和题面上画的位置必须一致。
  const images = new Map<GlyphItem, string>();
  for (const g of picked) {
    const cell = pack.glyphPixels(g);
    if (!cell) return null;
    images.set(g, maskDataUrl(warpGlyph(cell, Math.random)));
  }
  const glyphs = order.map((i) => {
    const g = picked[i]!;
    const box = boxes[i]!;
    return {
      img: images.get(g)!,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      r: box.r,
      color: CLICK_COLORS[Math.floor(Math.random() * CLICK_COLORS.length)]!,
    };
  });
  const sealed: SealedClickText = {
    k: 'click',
    n: randomId(12),
    exp: Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SEC,
    bind: binding,
    order: targetsPicked.map((g) => g.id),
    // 目标字的范围，按要点击的顺序。客户端上报的点击坐标逐个和它比。
    targets: targetsPicked.map((_, i) => boxes[i]!),
    width: CLICK_WIDTH,
    height: CLICK_HEIGHT,
  };
  return {
    sealed,
    challenge: {
      challengeId: seal(sealed, puzzleKey),
      kind: 'click-text',
      clickText: { prompt: targets, width: CLICK_WIDTH, height: CLICK_HEIGHT, background: { url: `${PUZZLE_ASSET_PATH}/puzzles/${background.file}`, w: background.w, h: background.h }, glyphs },
    },
  };
}

export function openClickText(token: string, puzzleKey: Buffer): SealedClickText | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'click' ? opened : null;
}

/** 解开一道题。两种题型都试。 */
export function openPuzzle(token: string, puzzleKey: Buffer): SealedPuzzle | null {
  return openSlider(token, puzzleKey) ?? openClickText(token, puzzleKey);
}

/** 供离线素材脚本生成稳定的文件名。 */
export function assetSlug(value: string): string {
  return slugOf(value) || randomId(4).toLowerCase();
}
