/**
 * 生成题目素材（离线跑，不在用户请求的路径上做）：
 *   pnpm --filter @mshield/api exec tsx scripts/build-assets.ts
 *
 *   滑块拼图：从小小API 的随机壁纸接口取图，裁成 520×260，在随机位置抠一块带缺口的拼块，
 *             背景上留下一个暗色的洞。一组 = 一张背景 + 一块拼块，洞和拼块形状严丝合缝。
 *   点字：     用浏览器把常用汉字和符号画成纯白的遮罩小图（只有形状）。每个字的墨迹会被量出来、居中、放大到统一大小。
 *             这些图只是「母版」：出题时服务端会把每个字随机变形（切条错位、斜切、拉伸、笔画粗细），
 *             再以 data URL 放进题目（见 src/shield/glyphwarp.ts），所以同一个字每次出的图都不一样，
 *             别人没法建「图 → 字」的对照表。旋转和颜色在出题时由客户端处理。
 *
 * 输出到 apps/api/assets/：puzzles/、glyphs/ 各有一个 index.json，文件名带内容哈希。
 * 服务端启动时把字形图集解码进内存，出题时逐题变形；两个 index.json 和字形图集都不对外提供。
 * 依赖：sharp（裁图、合成）、pngjs（出题时切条、编码）、playwright-core + 本机的 Edge（渲染字形）。
 * 壁纸接口是第三方服务，取不到图时这个脚本报错退出；已经生成过的素材不受影响。
 * 环境变量 ASSET_BACKGROUNDS 控制取多少张壁纸（默认 48）。
 * 加 --glyphs-only 只重新生成字形，不去壁纸接口取图（改了字表或渲染方式时用）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { INK_SLACK } from '@mshield/shield-core';
import { downloadImage, fetchWallpaper } from '../src/modules/assets/wallpaper';
import { decodeAlpha, type AlphaImage } from '../src/shield/glyphwarp';
import { inkMaskBase64 } from '../src/shield/puzzles';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', 'assets');
const BACKGROUNDS = Number(process.env.ASSET_BACKGROUNDS ?? 48);
const VARIANTS_PER_BG = 2;
const BG_W = 520;
const BG_H = 260;
const PIECE = 62;
/** 形状的凸起会超出 62×62，所以拼块图上下各多留 10 像素。 */
const PIECE_PAD = 10;
/**
 * 字形图的边长（像素）。出题时每个字会在这个尺寸上再变形（见 src/shield/glyphwarp.ts），
 * 所以这里只决定「母版多清晰」：112 在题面上缩到 54 像素后仍然锐利，再大就只是多占内存。
 */
const GLYPH_SIZE = 112;

/**
 * 点字用的字表。前一大段是常用汉字（千字文里的那批 + 日常词汇用字），后面是符号。
 * 2026-12 从 144 字扩到 ~680 字：字少的时候，攻击者只要把图集里的每个字形认一遍，
 * 建一张「图 → 字」的对照表，之后不看题面也能点（虽然每道题都变形，但候选集只有 144 个）。
 * 候选集大 5 倍，那张表就要大 5 倍，而且每认一次还得在 680 个字里挑。
 * 只收常用字（GB2312 一级字为主），生僻字、异体字一个都不收：字体里缺字会渲染成空白，等于给题目加噪声。
 *
 * 字表同时也是「字形渲染」的输入：每个字随机挑一种字体（见 GLYPH_FONTS），所以同一个字在不同构建里
 * 可能是黑体、宋体、楷体或雅黑——攻击者的模板库要 ×4。
 */
const HANZI = `
天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光果珍李柰菜重芥姜海咸河淡鳞潜羽翔龙师火帝鸟官人皇始制文字乃服衣裳推位让国有虞陶唐吊民伐罪周发殷汤坐朝问道垂拱平章爱育黎首臣伏戎羌遐迩一体率宾归王鸣凤在竹白驹食场化被草木赖及万方
一二三四五六七八九十百千万亿零两双半几多少每个只些全部共总第次遍份套件张条块片堆群批
人男女老少父母爸妈兄弟姐妹夫妻儿女孙祖家亲朋友同学师生员工兵军民官干部群众伙伴侣宾客主顾客
身体头脸眼耳鼻口牙齿舌手手臂手指腿脚背腰肚心肺肝肠胃血管骨肉皮肤毛发汗水血液病痛疼药医院治疗保健康强壮弱瘦胖高矮
风雨雪雷电云雾霜露冰火水土石山河水海江湖池塘森林树木花草叶根枝果瓜豆米麦稻谷棉麻丝毛皮革金铜铁银钢铝锡煤油气电光声热冷温暖凉炎热干湿潮晴朗阴空星月明暗影沙空气污染
年日时分秒周星期春夏季早晨午夜今晚明昨前后来去上下左右中内外边旁边间最近远旧新古今始终初末时期刻瞬间长期短期永久暂时
走跑跳站坐躺睡醒吃喝吞咽咬嚼说讲谈读写看听闻问回答叫喊笑哭唱玩学习教考试书知道白解记忘想考虑决定选择希望愿意需应该可以让给送拿取放找买卖借还换修做干办事情工作劳动生产制造建设创造发明研究调查分析讨论解决处理帮助支持反同拒绝接受提供使用保存删除添加修改点击输入输出上传下载发送接
大小多少长短宽窄厚薄粗细轻重快慢高低深浅难易好坏美丑真假对错清楚模糊净脏整齐乱安静吵闹亮黑复杂简单重普通特别相类似完全几乎大约
省县区村镇街道社区广场公学校银行商店超市饭店宾馆酒店车机场码头港口路口桥梁道路房屋楼层房间门窗墙板屋顶梯电梯
网络机脑软件硬系统数据信息安全密码账号登录注册验证服务户订单支付价格费用金额优惠折扣快递物流仓储库存销售市场广告
米饭面包馒头饺子条汤菜肉鱼虾蛋奶糖盐油酱醋茶咖啡汁啤酒水果苹果香蕉葡萄西瓜
红黄蓝绿灰紫粉橙棕金银颜衣服裤裙子鞋袜帽手围巾衬衣外套
世界地球中国北京上海广州深圳新闻报纸电视广播电影音乐歌舞蹈艺术文学历史地理数学物理化学英语言汉词语句文章段落标题内容息消息通知提醒
`.replace(/\s+/g, '');
/**
 * 符号。2026-12 二次调整：把「点状 / 极窄」的符号去掉，换成轮廓大的几何形状。
 *
 * 为什么：`，。、；：°` 这类符号在构建时按字迹归一化之后，54px 的题面上只有一两个点大小
 * （实测笔画遮罩的可点区域只有 10–16px，扣掉判分容差就剩几像素），真人根本点不准。
 * 用户的原话是「真人根本点不准」，所以这一版一个都不留。
 * `－`（U+FF0D）也换成了 `≡`：全角减号在宋体里只有 3px 高，虽然横向 40px 好点，
 * 但看起来就是一条头发丝，和「轮廓大」的要求不搭。
 *
 * ○◇□△ 早先因为「画出来像一个空的选择框，访客分不清是题面还是界面」被排除过（2026-12-21 看截图）。
 * 这次按用户的要求加回来：点得准比好不好看更要紧，而且它们和 ★☆●◆■▲▼ 摆在一起、有深色描边和颜色，
 * 不会被误认成界面控件。
 *
 * 构建时会逐个字形检查可点区域（见下面 MIN_CLICK_PX 的断言），不够大的直接构建失败。
 */
const SYMBOLS = '！？（）【】《》「」＋≡×÷＝≠≈≤≥∞√π℃‰※●◎◆■▲▼★☆○◇□△⊕⊗→←↑↓￥＄￡＃＆＠±§¶№①②③♂♀☀☎✈✉✂✔';
const CHARS = [...new Set((HANZI + SYMBOLS).split(''))];
/** 汉字部分（不含符号）的个数。用来核对「字表确实扩到了 600–900 字」。 */
const HANZI_COUNT = new Set(HANZI.split('')).size;
const SYMBOL_COUNT = new Set(SYMBOLS.split('')).size;

/**
 * 渲染字形用的字体。每个字随机挑一种（见 buildGlyphs）。
 * 为什么混着用：攻击者的模板库是按字体建的。只有一种字体时，他渲染 680 个字就是 680 个模板；
 * 四种字体就是 2720 个模板，而且他不知道自己拿到的那张图是哪一种（同一个字在别的站点、别的构建里可能换一种）。
 * 这四种是 Windows 上自带的中文字体，覆盖 GB2312 全部汉字；缺字体时构建脚本会跳过并打印出来。
 */
const GLYPH_FONTS = ['Microsoft YaHei', 'SimHei', 'SimSun', 'KaiTi'] as const;
type GlyphFont = (typeof GLYPH_FONTS)[number];

/**
 * 题面上一个字的字框最小边长（逻辑像素）：`CLICK_GLYPH` 是 54，出题时会缩放 0.92–1.08，
 * 所以最小是 54 × 0.92 ≈ 50（见 apps/api/src/shield/puzzles.ts）。
 * 可点区域的检查按最小字号算，等于给所有题面留了余量。
 */
const TYPO_MIN_BOX_PX = 50;
/**
 * 可点区域的最短边下限（逻辑像素）。用户给的验收标准：54px 显示尺寸下，
 * 笔画遮罩外扩 10%（判分里的 INK_SLACK）之后，至少要有一边 ≥ 10px，否则真人点不准。
 * 不满足的字形直接构建失败——不然它会一直躺在素材里，直到有人在题面上点不中。
 */
const MIN_CLICK_PX = 10;

/**
 * 一个字形在题面上的可点区域（逻辑像素）：笔画遮罩的范围外扩 INK_SLACK 格，再按字框换算。
 * 和判分用的是同一份实现（puzzles.ts 的 inkMaskBase64）+ 同一个容差（shield-core 的 INK_SLACK），
 * 所以「构建时说够大」和「判定时认这个区域」永远是一回事。
 *
 * 注意：这里量的是**素材**（没变形的母版）。出题时的变形会缩放 0.88–1.12、旋转 ±18°，
 * 可点区域跟着变 10% 上下，所以下面按最小的字框（50px）算，把这点余量吃进去。
 */
function clickableSizePx(cell: AlphaImage): { w: number; h: number } {
  const bits = Buffer.from(inkMaskBase64(cell), 'base64');
  let minX = 32;
  let minY = 32;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < 32; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      const i = y * 32 + x;
      if ((bits[i >> 3]! & (1 << (i & 7))) === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  // 一个笔画格都没有：这个字形在题面上等于看不见，按「不可点」处理。
  if (maxX < 0) return { w: 0, h: 0 };
  const cellsW = maxX - minX + 1 + INK_SLACK * 2;
  const cellsH = maxY - minY + 1 + INK_SLACK * 2;
  return { w: (cellsW / 32) * TYPO_MIN_BOX_PX, h: (cellsH / 32) * TYPO_MIN_BOX_PX };
}

const BROWSERS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sha = (bytes: Buffer | string, len = 12): string => createHash('sha256').update(bytes).digest('hex').slice(0, len);

function hashName(prefix: string, bytes: Buffer, ext: string): string {
  return `${prefix}-${sha(bytes)}.${ext}`;
}

/** 可重复的随机数：同一个小黑子得到同一串数。 */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 拼块的形状：圆角方块，四条边上随机凸出或凹进几个半圆。
 * 返回 SVG 的 path。同一个 path 既用来裁拼块，也画背景上的洞，所以两者一定对得上。
 */
function piecePath(size: number, rng: () => number): string {
  const r = 10;
  const bumps: string[] = [];
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    if (rng() < 0.6) {
      const t = 0.3 + rng() * 0.4;
      const br = 9 + rng() * 5;
      const sweep = rng() < 0.5 ? 0 : 1;
      const a = (br * 2).toFixed(1);
      if (edge === 'top') bumps.push(`M${(size * t - br).toFixed(1)},0 a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} ${a},0`);
      if (edge === 'right') bumps.push(`M${size},${(size * t - br).toFixed(1)} a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} 0,${a}`);
      if (edge === 'bottom') bumps.push(`M${(size * t + br).toFixed(1)},${size} a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} -${a},0`);
      if (edge === 'left') bumps.push(`M0,${(size * t + br).toFixed(1)} a${br.toFixed(1)},${br.toFixed(1)} 0 1 ${sweep} 0,-${a}`);
    }
  }
  const base = `M${r},0 H${size - r} a${r},${r} 0 0 1 ${r},${r} V${size - r} a${r},${r} 0 0 1 -${r},${r} H${r} a${r},${r} 0 0 1 -${r},-${r} V${r} a${r},${r} 0 0 1 ${r},-${r} Z`;
  return `${base} ${bumps.join(' ')}`;
}

function svg(width: number, height: number, inner: string): Buffer {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${inner}</svg>`);
}

async function buildPuzzles(): Promise<void> {
  const dir = join(OUT, 'puzzles');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  type Piece = { id: string; x: number; y: number; w: number; h: number; buf: Buffer };
  const pieces: Piece[] = [];
  const backgrounds: Array<{ id: string; file: string; w: number; h: number; pieces: Array<{ id: string }> }> = [];
  /** 挖坑之前的干净背景，给点字题当底色。 */
  const cleanBackgrounds: Array<{ id: string; file: string; w: number; h: number }> = [];
  const seen = new Set<string>();
  let ok = 0;
  let attempts = 0;
  const failures: string[] = [];
  const pieceH = PIECE + PIECE_PAD * 2;
  while (ok < BACKGROUNDS && attempts < BACKGROUNDS * 4) {
    attempts += 1;
    try {
      const url = (await fetchWallpaper()).url;
      if (seen.has(url)) continue;
      seen.add(url);
      const img = await downloadImage(url);
      const base = sharp(img.bytes).rotate().resize(BG_W, BG_H, { fit: 'cover', position: 'centre' });
      const plain = await base.clone().jpeg({ quality: 82 }).toBuffer();
      const stats = await sharp(plain).stats();
      // 太单调的图（纯色、渐变）做拼图没有意义，跳过。
      if (stats.channels.slice(0, 3).every((c) => c.stdev < 18)) continue;
      const bgHash = sha(plain);
      // 干净背景：挖坑之前的原图，点字题用它当底色（否则点字题图片里会带着滑块的拼图坑）。
      const cleanBuf = await base.clone().jpeg({ quality: 82 }).toBuffer();
      const cleanFile = hashName(`${bgHash}-clean`, cleanBuf, 'jpg');
      writeFileSync(join(dir, cleanFile), cleanBuf);
      cleanBackgrounds.push({ id: `${bgHash}-clean`, file: cleanFile, w: BG_W, h: BG_H });
      const rng = seeded(parseInt(bgHash.slice(0, 8), 16));
      // 拼块要放在「有纹理」的地方：随机落在天空、雾、纯色墙面上时，拼块和缺口的图案几乎一样平，
      // 访客会觉得「图案和原图对不上」，也没法判断该拖到哪里（2026-12-22 用户反馈）。
      // 做法：先把整张图转成灰度原始像素，随机取若干候选位置，算窗口里的边缘强度，挑最清晰的那个。
      const gray = await base.clone().greyscale().raw().toBuffer({ resolveWithObject: true });
      const gw = gray.info.width;
      const gh = gray.info.height;
      const edgeScore = (cx: number, cy: number): number => {
        let score = 0;
        for (let py = cy; py < Math.min(cy + PIECE, gh - 1); py += 2) {
          for (let px = cx; px < Math.min(cx + PIECE, gw - 1); px += 2) {
            const i = py * gw + px;
            score += Math.abs(gray.data[i + 1]! - gray.data[i]!) + Math.abs(gray.data[i + gw]! - gray.data[i]!);
          }
        }
        return score;
      };
      for (let v = 0; v < VARIANTS_PER_BG; v += 1) {
        let best = { x: 0, y: 0, score: -1 };
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const cx = Math.round(70 + rng() * (BG_W - PIECE - 140));
          const cy = Math.round(24 + rng() * (BG_H - PIECE - 48));
          const score = edgeScore(cx, cy);
          if (score > best.score) best = { x: cx, y: cy, score };
        }
        const x = best.x;
        const y = best.y;
        const path = piecePath(PIECE, rng);
        const mask = await sharp(svg(PIECE, pieceH, `<path d="${path}" transform="translate(0,${PIECE_PAD})" fill="#fff"/>`), { density: 144 }).resize(PIECE, pieceH).png().toBuffer();
        const region = await base.clone().extract({ left: x, top: y - PIECE_PAD, width: PIECE, height: pieceH }).ensureAlpha().png().toBuffer();
        const pieceBuf = await sharp(region).composite([{ input: mask, blend: 'dest-in' }]).png({ compressionLevel: 9 }).toBuffer();
        const id = `${bgHash}-p${v}`;
        pieces.push({ id, x, y: y - PIECE_PAD, w: PIECE, h: pieceH, buf: pieceBuf });

        // 缺口：把这一块内容「模糊 + 压暗」，再按拼块的形状贴回去，最后补一圈白边。
        // 原来是叠一层半透明黑：缺口里还看得清原图，拼块放回去时一明一暗，看起来像两张图（2026-12-22 用户反馈）。
        // 模糊压暗之后，缺口就是「这里少了一块」的样子，拼块放回去时边缘和纹理自然衔接。
        const margin = 14;
        const patchW = PIECE + margin * 2;
        const patchH = pieceH + margin * 2;
        const blurred = await sharp(await base.clone().extract({ left: x - margin, top: y - PIECE_PAD - margin, width: patchW, height: patchH }).png().toBuffer())
          .blur(6)
          .modulate({ brightness: 0.62, saturation: 0.9 })
          .ensureAlpha()
          .png()
          .toBuffer();
        const patchMask = await sharp(svg(patchW, patchH, `<path d="${path}" transform="translate(${margin},${PIECE_PAD + margin})" fill="#fff"/>`), { density: 144 }).resize(patchW, patchH).png().toBuffer();
        const holeShape = await sharp(blurred).composite([{ input: patchMask, blend: 'dest-in' }]).png().toBuffer();
        const outline = await sharp(svg(BG_W, BG_H, `<path d="${path}" transform="translate(${x},${y})" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="2"/>`), { density: 144 }).resize(BG_W, BG_H).png().toBuffer();
        const bgBuf = await base
          .clone()
          .composite([
            { input: holeShape, left: x - margin, top: y - PIECE_PAD - margin },
            { input: outline, blend: 'over' },
          ])
          .jpeg({ quality: 82 })
          .toBuffer();
        const bgFile = hashName(`${bgHash}-v${v}`, bgBuf, 'jpg');
        writeFileSync(join(dir, bgFile), bgBuf);
        backgrounds.push({ id: `${bgHash}-v${v}`, file: bgFile, w: BG_W, h: BG_H, pieces: [{ id }] });
      }
      ok += 1;
      process.stdout.write(`  滑块背景 ${ok}/${BACKGROUNDS}\r`);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
      await sleep(500);
    }
  }
  if (backgrounds.length === 0) throw new Error('一张滑块素材都没生成，检查壁纸接口是否可用');

  // 所有拼块合成一张图集。平台限制部署包里最多 200 个图片文件，拼块和字形都靠图集来省文件数；
  // 浏览器端用 CSS 背景图按偏移裁出每一块（见 apps/sdk/src/common/puzzle.ts）。
  const cols = 10;
  const rows = Math.ceil(pieces.length / cols);
  const sheet = sharp({ create: { width: cols * PIECE, height: rows * pieceH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(
    pieces.map((p, i) => ({ input: p.buf, left: (i % cols) * PIECE, top: Math.floor(i / cols) * pieceH })),
  );
  const sheetBuf = await sheet.png({ compressionLevel: 9 }).toBuffer();
  const sheetFile = hashName('pieces', sheetBuf, 'png');
  writeFileSync(join(dir, sheetFile), sheetBuf);
  const byId = new Map(pieces.map((p, i) => [p.id, { ...p, sx: (i % cols) * PIECE, sy: Math.floor(i / cols) * pieceH }]));
  for (const bg of backgrounds) {
    const p = byId.get(bg.pieces[0]!.id)!;
    bg.pieces = [{ id: p.id, file: sheetFile, sx: p.sx, sy: p.sy, w: p.w, h: p.h, x: p.x, y: p.y }];
  }
  const imageCount = backgrounds.length + 1;
  const sheets = { [sheetFile]: { w: cols * PIECE, h: rows * pieceH } };
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: sha(`${backgrounds.map((b) => b.file).join(',')},${sheetFile},${cleanBackgrounds.map((b) => b.file).join(',')}`, 10), sheets, backgrounds, clean: cleanBackgrounds }, null, 0));
  console.log(`\n滑块素材：${backgrounds.length} 组，${pieces.length} 块拼块合成 1 张图集（${(sheetBuf.length / 1024).toFixed(0)} KB）；图片文件共 ${imageCount} 个`);
}

async function buildGlyphs(): Promise<void> {
  const dir = join(OUT, 'glyphs');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error('没有找到 Edge 或 Chrome，无法渲染字形');
  if (HANZI_COUNT < 600 || HANZI_COUNT > 900) throw new Error(`汉字表要 600–900 个（现在 ${HANZI_COUNT} 个）：字太少挡不住按图查表，太多会让图集文件和内存都失控`);
  if (SYMBOL_COUNT < 48 || SYMBOL_COUNT > 64) throw new Error(`符号表要 48–64 个（现在 ${SYMBOL_COUNT} 个）`);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<html><body></body></html>');

    /**
     * 探测字体：把同一个字用每种候选字体渲染成像素，按**渲染结果**分组。
     *
     * 为什么不是「查这个字体在不在」：Windows 上 Chromium 的默认中文字体就是微软雅黑，
     * 拿一个不存在的字体名渲染出来的像素和「Microsoft YaHei」一模一样（2026-12 实测：两者数据 URL 完全相同），
     * 所以「像不像默认字体」判不出雅黑在不在。而 document.fonts.check() 对本机字体一律回 true，也没用。
     *
     * 真正要回答的问题是「有几种视觉上不同的字体可用」：缺字体的候选会退回默认字体，和默认字体渲染成一类。
     * 所以按像素聚类，一类只算一种字体。多字体混合的防线靠的是「视觉上不同」，不是「名字不同」。
     */
    const renderProbe = async (family: string): Promise<string> => {
      const script = `((family) => {
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 48;
        const ctx = canvas.getContext('2d');
        ctx.font = '32px "' + family + '", "__definitely_missing_font__"';
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('永国龍A', 48, 24);
        return canvas.toDataURL('image/png');
      })(${JSON.stringify(family)})`;
      return (await page.evaluate(script)) as string;
    };
    const defaultLook = await renderProbe('__definitely_missing_font__');
    const clusters: Array<{ sig: string; members: GlyphFont[] }> = [];
    for (const font of GLYPH_FONTS) {
      const sig = await renderProbe(font);
      const same = clusters.find((c) => c.sig === sig);
      if (same) same.members.push(font);
      else clusters.push({ sig, members: [font] });
    }
    const available: GlyphFont[] = clusters.map((c) => c.members[0]!);
    for (const c of clusters) {
      if (c.members.length > 1) console.warn(`  这些字体渲染出来是同一个样子，按一种算：${c.members.join('、')}${c.sig === defaultLook ? '（等于系统默认字体，多半是没装）' : ''}`);
    }
    if (available.length < 2) throw new Error(`视觉上可用的中文字体只有 ${available.length} 种（${available.join('、')}）：多字体混合是这一版的主要防线，至少要两种`);
    console.log(`  可用字体 ${available.length}/${GLYPH_FONTS.length}（按渲染结果去重）：${available.join('、')}`);

    // 每个字挑哪种字体：用同一个种子（字在表里的位置）推出来，构建可重复；四个字体都会被用到。
    const fontOf = (index: number, char: string): GlyphFont => {
      const rng = seeded(index * 7919 + char.codePointAt(0)! * 31 + 13);
      return available[Math.floor(rng() * available.length)] ?? available[0]!;
    };
    const rendered: Array<{ id: string; char: string; font: GlyphFont; buf: Buffer }> = [];
    const fontCount = new Map<GlyphFont, number>();
    /** 某个字体渲染出来是空的（字体里没有这个字）：跳过这个字，别让题面出现空白格。 */
    const skipped: string[] = [];
    /** 可点区域不够大的字：这些必须改字表，不能放过去。 */
    const tooSmall: Array<{ char: string; w: number; h: number }> = [];
    /** 可点区域最小的几个，构建日志里打出来，方便发现「下一个要被换掉的符号」。 */
    const smallest: Array<{ char: string; w: number; h: number }> = [];
    let index = 0;
    for (const char of CHARS) {
      const font = fontOf(index, char);
      // 这段代码要在浏览器里跑。写成字符串而不是直接传函数：tsx 会给函数注入 __name 之类的辅助代码，浏览器里没有定义。
      const dataUrl = (await page.evaluate(
        `(([ch, seed, size, family]) => {
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          let s = seed >>> 0;
          const rnd = () => {
            s = (s + 0x6d2b79f5) >>> 0;
            let t = s;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
          };
          ctx.translate(size / 2, size / 2);
          // 纯白的遮罩，不画旋转、不画干扰线：旋转和颜色都留到出题时由客户端做，同一张图可以任意角度、任意颜色地用。
          const fontSize = size * (0.68 + rnd() * 0.08);
          // 字体只用挑中的那一种：后面跟的通用族只是兜底，正常情况下不会用到。
          ctx.font = (rnd() < 0.35 ? '700 ' : '600 ') + fontSize + 'px "' + family + '", "Segoe UI Symbol", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(ch, 0, 2);
          // 量一下字迹的范围，把它挪到正中、放大到差不多占满格子。标点和符号的高低胖瘦差别很大，
          // 不归一化的话有的会贴着边，题面上很难点中。
          const data = ctx.getImageData(0, 0, size, size).data;
          let minX = size, maxX = -1, minY = size, maxY = -1;
          for (let y = 0; y < size; y += 1) {
            for (let x = 0; x < size; x += 1) {
              if (data[(y * size + x) * 4 + 3] > 24) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }
          if (maxX < 0) return '';
          const inkW = maxX - minX + 1;
          const inkH = maxY - minY + 1;
          const k = Math.min((size * 0.8) / inkW, (size * 0.8) / inkH, 1.4);
          const off = document.createElement('canvas');
          off.width = size;
          off.height = size;
          const octx = off.getContext('2d');
          octx.translate(size / 2 - ((minX + maxX + 1) / 2) * k, size / 2 - ((minY + maxY + 1) / 2) * k);
          octx.scale(k, k);
          octx.drawImage(canvas, 0, 0);
          return off.toDataURL('image/png');
        })(${JSON.stringify([char, index * 7919 + 13, GLYPH_SIZE, font])})`,
      )) as string;
      if (!dataUrl) {
        skipped.push(`${char}(U+${char.codePointAt(0)!.toString(16)},${font})`);
        index += 1;
        continue;
      }
      const bytes = Buffer.from(dataUrl.split(',')[1]!, 'base64');
      // 可点区域检查：题面上这个字到底点不点得中。点不中的字不许进素材（用户反馈过小标点点不准）。
      const click = clickableSizePx(decodeAlpha(bytes));
      if (Math.max(click.w, click.h) < MIN_CLICK_PX) tooSmall.push({ char, w: click.w, h: click.h });
      smallest.push({ char, w: Math.round(click.w), h: Math.round(click.h) });
      rendered.push({ id: `g${index}`, char, font, buf: bytes });
      fontCount.set(font, (fontCount.get(font) ?? 0) + 1);
      index += 1;
    }
    if (skipped.length > 0) console.warn(`  跳过 ${skipped.length} 个字（字体里渲染不出来）：${skipped.slice(0, 12).join('、')}${skipped.length > 12 ? ' 等' : ''}`);
    const unused = available.filter((f) => (fontCount.get(f) ?? 0) === 0);
    if (unused.length > 0) throw new Error(`这些字体一次都没被选中：${unused.join('、')}（多字体混合要靠每个字随机挑，全都用到才有意义）`);
    // 可点区域最小的 6 个，写进日志：下次有人想加符号时，先看看手上这批的底线在哪。
    smallest.sort((a, b) => Math.max(a.w, a.h) - Math.max(b.w, b.h));
    console.log(`  可点区域最小的 6 个（逻辑像素，外扩 ${INK_SLACK} 格 / 字框 ${TYPO_MIN_BOX_PX}px）：${smallest.slice(0, 6).map((s) => `${s.char} ${s.w}×${s.h}`).join('，')}`);
    if (tooSmall.length > 0) {
      const list = tooSmall.map((s) => `${s.char}(U+${s.char.codePointAt(0)!.toString(16).toUpperCase()}，${s.w}×${s.h}px)`).join('、');
      throw new Error(`这些字在题面上点不准（可点区域的最长边不到 ${MIN_CLICK_PX}px）：${list}。把它们从字表里去掉，或换成轮廓更大的符号`);
    }

    /**
     * 每 64 个字形（8×8）合成一张图集。图集张数要省着用：平台限制部署包里最多 200 个图片文件，
     * 而滑块背景已经占了 144 张。字从 144 扩到 ~680 之后按 36 张一图要 19 张图集，按 64 张一图只要 11 张。
     * 单张图集变大没有代价：服务端启动时一次性解码进内存，出题只按格子切。
     */
    const PER_SHEET = 64;
    const GRID = 8;
    const glyphs: Array<{ id: string; file: string; char: string; font: string; sx: number; sy: number; w: number; h: number }> = [];
    const sheetFiles: string[] = [];
    const sheets: Record<string, { w: number; h: number }> = {};
    for (let s = 0; s * PER_SHEET < rendered.length; s += 1) {
      const part = rendered.slice(s * PER_SHEET, (s + 1) * PER_SHEET);
      const sheetBuf = await sharp({ create: { width: GRID * GLYPH_SIZE, height: GRID * GLYPH_SIZE, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite(part.map((g, i) => ({ input: g.buf, left: (i % GRID) * GLYPH_SIZE, top: Math.floor(i / GRID) * GLYPH_SIZE })))
        .png({ compressionLevel: 9 })
        .toBuffer();
      const file = hashName(`glyphs-${s}`, sheetBuf, 'png');
      writeFileSync(join(dir, file), sheetBuf);
      sheetFiles.push(file);
      sheets[file] = { w: GRID * GLYPH_SIZE, h: GRID * GLYPH_SIZE };
      part.forEach((g, i) => glyphs.push({ id: g.id, file, char: g.char, font: g.font, sx: (i % GRID) * GLYPH_SIZE, sy: Math.floor(i / GRID) * GLYPH_SIZE, w: GLYPH_SIZE, h: GLYPH_SIZE }));
    }
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: sha(sheetFiles.join(','), 10), sheets, glyphs }, null, 0));
    const perFont = available.map((f) => `${f} ${fontCount.get(f) ?? 0}`).join('，');
    console.log(`点字素材：${HANZI_COUNT} 个汉字 + ${SYMBOL_COUNT} 个符号，实际出图 ${glyphs.length} 张（白色遮罩），合成 ${sheetFiles.length} 张图集；字体分布：${perFont}`);
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const glyphsOnly = process.argv.includes('--glyphs-only');
  if (glyphsOnly) console.log('只重新生成字形（--glyphs-only），滑块素材保持不变');
  else await buildPuzzles();
  await buildGlyphs();
  const images = readdirSync(OUT, { recursive: true }).filter((f) => /\.(png|jpe?g|gif|webp|svg)$/i.test(f));
  console.log(`素材已写入 ${OUT}（图片文件 ${images.length} 个）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
