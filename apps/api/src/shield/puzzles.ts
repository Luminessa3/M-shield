import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptchaChallenge, HoldPuzzle } from '@mshield/protocol';
import {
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

export type SealedPuzzle = SealedSlider | SealedClickText | SealedHold;

/**
 * 滑块、点字这类一眼能看完的题有效期。设计文档给限时题写的是 10–20 秒，这里只对蓄力题收紧到 20 秒；
 * 滑块和点字保留 60 秒：点字要看图、点三下，慢网络和老人被卡在 20 秒里会误伤（原来是 180 秒，顺手收紧）。
 */
export const CHALLENGE_TTL_SEC = 60;
/** 蓄力题整条链（三轮）的有效期。按下、松开都在链内发生，中途过期就换一道新题，不算失败。 */
export const HOLD_CHAIN_TTL_SEC = 20;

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
/**
 * 把变形后的字迹缩成 32×32 的墨迹遮罩：一格一位，有足够多不透明像素的格子算「笔画」。
 * 判分从「点在字框里」改成「点在笔画附近」——原来点在框的空角上也能过（2026-12-23 用户反馈）。
 * 只封在答案里，不下发给客户端。
 */
function inkMaskBase64(img: AlphaImage): string {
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

export function issueClickText(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedClickText } | null {
  const targets = pack.randomChars(CLICK_TARGETS);
  if (targets.length < Math.min(2, CLICK_TARGETS)) return null;
  // 干扰字不能和目标字相同，否则题面里会出现两个一样的字。
  const decoys = pack.randomChars(CLICK_DECOYS, targets);
  const background = pack.randomCleanBackground();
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
  const inks = new Map<GlyphItem, string>();
  for (const g of picked) {
    const cell = pack.glyphPixels(g);
    if (!cell) return null;
    const warped = warpGlyph(cell, Math.random);
    images.set(g, maskDataUrl(warped));
    inks.set(g, inkMaskBase64(warped));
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
    iat: now.getTime(),
    bind: binding,
    order: targetsPicked.map((g) => g.id),
    // 目标字的范围，按要点击的顺序。客户端上报的点击坐标逐个和它比。
    // 每个要点的字：范围（旋转后的框）加上 32×32 的墨迹遮罩。交卷时点必须落在笔画附近，点在框的空角上不算。
    targets: targetsPicked.map((g, i) => ({ ...boxes[i]!, ink: inks.get(g)! })),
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
export function issueHoldRound(puzzleKey: Buffer, binding: string, round: { rid: string; step: number; rounds: number; cstart: number; exp: number }, now: Date): { challenge: CaptchaChallenge; sealed: SealedHold } {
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
  return issueHoldRound(puzzleKey, sealed.bind, { rid: randomId(9), step: sealed.step + 1, rounds: sealed.rounds, cstart: sealed.cstart, exp: sealed.exp }, now);
}

export function openHold(token: string, puzzleKey: Buffer): SealedHold | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'hold' ? opened : null;
}

/** 解开一道题。三种题型都试。 */
export function openPuzzle(token: string, puzzleKey: Buffer): SealedPuzzle | null {
  return openSlider(token, puzzleKey) ?? openClickText(token, puzzleKey) ?? openHold(token, puzzleKey);
}

/** 供离线素材脚本生成稳定的文件名。 */
export function assetSlug(value: string): string {
  return slugOf(value) || randomId(4).toLowerCase();
}
