import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptchaChallenge, ClickCell } from '@mshield/protocol';
import { layoutClickCells, randomId, seal, unseal } from '@mshield/shield-core';

/**
 * 交互题的素材包。图片是离线做好、跟着部署包一起发布的，服务端在出题时不做任何图像处理：
 * 滑块题从现成的背景和拼块里挑一组，点字题从现成的字形里挑几个摆一摆。
 *
 * 题目的答案封在 challengeId 里（AES-GCM），客户端拿不到；一个 challengeId 只能提交一次。
 */

export interface PuzzlePiece {
  id: string;
  file: string;
  /** 拼块在背景图里的正确位置和尺寸，单位像素，按背景图的原始尺寸计。 */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PuzzleBackground {
  id: string;
  file: string;
  w: number;
  h: number;
  /** 这张背景配套的拼块。每块的位置和形状都不一样。 */
  pieces: PuzzlePiece[];
}

export interface GlyphItem {
  id: string;
  file: string;
  char: string;
}

interface PuzzlesIndex {
  version: string;
  backgrounds: PuzzleBackground[];
}

interface GlyphsIndex {
  version: string;
  glyphs: GlyphItem[];
}

export const PUZZLE_ASSET_PATH = '/shield/assets';

export class AssetPack {
  readonly version: string;
  readonly backgrounds: PuzzleBackground[];
  readonly glyphs: GlyphItem[];
  private readonly glyphsByChar = new Map<string, GlyphItem[]>();

  constructor(version: string, backgrounds: PuzzleBackground[], glyphs: GlyphItem[]) {
    this.version = version;
    this.backgrounds = backgrounds;
    this.glyphs = glyphs;
    for (const g of glyphs) {
      const list = this.glyphsByChar.get(g.char) ?? [];
      list.push(g);
      this.glyphsByChar.set(g.char, list);
    }
  }

  /** 从目录读素材索引。目录结构：<dir>/puzzles/index.json、<dir>/glyphs/index.json，图片在各自的子目录里。 */
  static async load(dir: string): Promise<AssetPack> {
    const [puzzlesRaw, glyphsRaw] = await Promise.all([readFile(join(dir, 'puzzles', 'index.json'), 'utf8'), readFile(join(dir, 'glyphs', 'index.json'), 'utf8')]);
    const puzzles = JSON.parse(puzzlesRaw) as PuzzlesIndex;
    const glyphs = JSON.parse(glyphsRaw) as GlyphsIndex;
    const backgrounds = (Array.isArray(puzzles.backgrounds) ? puzzles.backgrounds : []).filter((b) => b && Array.isArray(b.pieces) && b.pieces.length > 0);
    return new AssetPack(`${puzzles.version ?? '0'}/${glyphs.version ?? '0'}`, backgrounds, Array.isArray(glyphs.glyphs) ? glyphs.glyphs : []);
  }

  /** 没有素材时的空包。出题会返回「暂时不可用」，但服务不会崩。 */
  static empty(): AssetPack {
    return new AssetPack('none', [], []);
  }

  get sliderReady(): boolean {
    return this.backgrounds.some((b) => b.pieces.length > 0);
  }

  get clickTextReady(): boolean {
    return this.glyphsByChar.size >= 6;
  }

  get ready(): boolean {
    return this.sliderReady || this.clickTextReady;
  }

  randomBackground(): PuzzleBackground | null {
    const ready = this.backgrounds.filter((b) => b.pieces.length > 0);
    return ready[Math.floor(Math.random() * ready.length)] ?? null;
  }

  /** 随机取若干个互不相同的字。 */
  randomChars(count: number): string[] {
    const chars = [...this.glyphsByChar.keys()];
    const out: string[] = [];
    while (out.length < count && chars.length > 0) {
      const c = chars.splice(Math.floor(Math.random() * chars.length), 1)[0];
      if (c) out.push(c);
    }
    return out;
  }

  randomGlyph(char: string): GlyphItem | null {
    const list = this.glyphsByChar.get(char);
    return list?.[Math.floor(Math.random() * list.length)] ?? null;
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
  /** 必须按这个顺序点击的图片编号。 */
  order: string[];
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
}

const slugOf = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);

/** 出一道滑块题。正确位置只留在 sealed 里。 */
export function issueSlider(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedSlider } | null {
  const bg = pack.randomBackground();
  if (!bg) return null;
  const piece = bg.pieces[Math.floor(Math.random() * bg.pieces.length)];
  if (!piece) return null;
  const sealed: SealedSlider = { k: 'slider', n: randomId(12), exp: Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SEC, bind: binding, w: bg.w, x: piece.x, y: piece.y };
  const view: SliderClientView = {
    bgUrl: `${PUZZLE_ASSET_PATH}/puzzles/${bg.file}`,
    pieceUrl: `${PUZZLE_ASSET_PATH}/puzzles/${piece.file}`,
    bw: bg.w,
    bh: bg.h,
    pw: piece.w,
    ph: piece.h,
    pieceY: piece.y,
  };
  return { sealed, challenge: { challengeId: seal(sealed, puzzleKey), kind: 'slider', slider: view } };
}

export function openSlider(token: string, puzzleKey: Buffer): SealedSlider | null {
  const opened = unseal<SealedPuzzle>(token, puzzleKey);
  return opened && opened.k === 'slider' ? opened : null;
}

const CLICK_WIDTH = 320;
const CLICK_HEIGHT = 200;
const CLICK_CELL = 72;
const CLICK_TARGETS = 3;
const CLICK_DECOYS = 3;

/** 出一道点字题：几个目标字加几个干扰字，打乱摆放。 */
export function issueClickText(pack: AssetPack, puzzleKey: Buffer, binding: string, now: Date): { challenge: CaptchaChallenge; sealed: SealedClickText } | null {
  const targets = pack.randomChars(CLICK_TARGETS);
  if (targets.length < Math.min(2, CLICK_TARGETS)) return null;
  const decoys = pack.randomChars(CLICK_DECOYS);
  const items: { id: string; img: string }[] = [];
  const order: string[] = [];
  for (const char of targets) {
    const glyph = pack.randomGlyph(char);
    if (!glyph) return null;
    items.push({ id: glyph.id, img: `${PUZZLE_ASSET_PATH}/glyphs/${glyph.file}` });
    order.push(glyph.id);
  }
  for (const char of decoys) {
    const glyph = pack.randomGlyph(char);
    if (glyph) items.push({ id: glyph.id, img: `${PUZZLE_ASSET_PATH}/glyphs/${glyph.file}` });
  }
  if (items.length < order.length + 2) return null;
  const cells: ClickCell[] = layoutClickCells(items, { width: CLICK_WIDTH, height: CLICK_HEIGHT, cell: CLICK_CELL, cols: 3, random: Math.random });
  const sealed: SealedClickText = { k: 'click', n: randomId(12), exp: Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SEC, bind: binding, order };
  return {
    sealed,
    challenge: {
      challengeId: seal(sealed, puzzleKey),
      kind: 'click-text',
      clickText: { prompt: targets, cells, width: CLICK_WIDTH, height: CLICK_HEIGHT, cell: CLICK_CELL },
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
