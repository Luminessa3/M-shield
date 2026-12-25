import { Type, type Static } from '@sinclair/typebox';
import { SiteKey } from './sites';

/**
 * 人机验证组件和嵌入式防护盾对外的接口约定。
 * 这些接口由访客的浏览器直接调用，跨域，不带 Cookie，靠 siteKey 识别站点，靠限速和防重放防滥用。
 */

export const TrailPointSchema = Type.Array(Type.Number(), { minItems: 2, maxItems: 4 });
/** 轨迹：[[毫秒, x, y], …]。 */
export const TrailSchema = Type.Array(TrailPointSchema, { maxItems: 600 });

/** 点字题的一次点击：题目开始渲染之后的毫秒数，以及点击的位置（题面逻辑坐标）。 */
export const ClickSampleSchema = Type.Object({ t: Type.Number({ minimum: 0 }), x: Type.Number(), y: Type.Number() }, { additionalProperties: false });
export type ClickSample = Static<typeof ClickSampleSchema>;
/** 点字题的点击记录，按点击顺序。 */
export const ClickSamplesSchema = Type.Array(ClickSampleSchema, { maxItems: 12 });

/** 滑块题在客户端需要的素材。缺口的位置不在里面，封在 challengeId 对应的服务端记录里。 */
export const SliderPuzzleSchema = Type.Object(
  {
    bgUrl: Type.String(),
    pieceUrl: Type.String(),
    /** 背景图的原始尺寸和拼块尺寸，单位像素。客户端按显示宽度等比缩放。 */
    bw: Type.Integer(),
    bh: Type.Integer(),
    pw: Type.Integer(),
    ph: Type.Integer(),
    pieceY: Type.Integer(),
    /** 拼块所在图片（或图集）的原始尺寸，以及拼块在其中的左上角。客户端按显示比例缩放整张图，再按偏移裁出拼块。 */
    pieceSheetW: Type.Integer({ minimum: 1 }),
    pieceSheetH: Type.Integer({ minimum: 1 }),
    pieceSx: Type.Integer({ minimum: 0 }),
    pieceSy: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type SliderPuzzle = Static<typeof SliderPuzzleSchema>;

/** 点字题里的一个字或符号。不告诉客户端它是哪个字：题面上是哪个字只能看图认。 */
export const ClickGlyphSchema = Type.Object(
  {
    /**
     * 字形的图片。现在是 data URL（image/png）：服务端出题时把这个字从图集里切出来做了一次随机变形，
     * 每道题的图都不一样，按图查表查不出是哪个字。旧的服务端给的是图集地址，配下面的 ox…sh。
     */
    img: Type.String(),
    /** 在题面坐标系里的左上角和尺寸。坐标系见题面的 width / height，点击坐标也按它上报。 */
    x: Type.Integer(),
    y: Type.Integer(),
    w: Type.Integer({ minimum: 1 }),
    h: Type.Integer({ minimum: 1 }),
    /** 旋转角度（度）。 */
    r: Type.Integer(),
    /** 颜色，#rrggbb。字形图是白色的遮罩，客户端按这个颜色染。 */
    color: Type.String({ pattern: '^#[0-9a-fA-F]{6}$' }),
    /** 字形在图片（或图集）里的左上角和尺寸，以及整张图片的原始尺寸。没有表示整张图片就是这个字。 */
    ox: Type.Optional(Type.Integer({ minimum: 0 })),
    oy: Type.Optional(Type.Integer({ minimum: 0 })),
    ow: Type.Optional(Type.Integer({ minimum: 1 })),
    oh: Type.Optional(Type.Integer({ minimum: 1 })),
    sw: Type.Optional(Type.Integer({ minimum: 1 })),
    sh: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);
export type ClickGlyph = Static<typeof ClickGlyphSchema>;

export const ClickTextPuzzleSchema = Type.Object(
  {
    /** 要按顺序点击的字或符号，直接以文字给出。 */
    prompt: Type.Array(Type.String({ minLength: 1, maxLength: 8 }), { minItems: 2, maxItems: 5 }),
    /** 题面的逻辑尺寸（像素）。点击坐标以左上角为原点、按这个坐标系上报。 */
    width: Type.Integer({ minimum: 1 }),
    height: Type.Integer({ minimum: 1 }),
    /** 背景图。 */
    background: Type.Object({ url: Type.String(), w: Type.Integer({ minimum: 1 }), h: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
    /** 题面上的所有字（目标字和干扰字混在一起，顺序是打乱的）。 */
    glyphs: Type.Array(ClickGlyphSchema, { minItems: 3, maxItems: 12 }),
  },
  { additionalProperties: false },
);
export type ClickTextPuzzle = Static<typeof ClickTextPuzzleSchema>;

/**
 * 蓄力题（S3）的指针运动参数。指针在轨道上往返，位置是「服务端时间」的函数：
 * 两端用同一个公式算（服务端判、客户端画），所以参数放在协议里。
 * 速度 = base + amp × (0.6·sin(2πt/t1 + phase1) + 0.4·sin(2πt/t2 + phase2))，单位像素每秒；
 * 两项的权重加起来是 1，所以速度一定落在 base ± amp 之间（生成时取 base 170、amp 50，即 120–220）。
 */
export const HoldSpeedSchema = Type.Object(
  {
    base: Type.Number(),
    amp: Type.Number(),
    /** 两路速度波动的周期（毫秒）与相位。 */
    t1: Type.Number({ minimum: 1 }),
    t2: Type.Number({ minimum: 1 }),
    phase1: Type.Number(),
    phase2: Type.Number(),
  },
  { additionalProperties: false },
);
export type HoldSpeed = Static<typeof HoldSpeedSchema>;

/** 一条轨道：长度、高亮区、以及指针的运动参数（可见部分；答案只在服务端）。 */
export const HoldTrackSchema = Type.Object(
  {
    /** 轨道长度，逻辑像素。指针的位置在 [0, track] 之间往返。 */
    track: Type.Integer({ minimum: 1 }),
    /** 高亮区的左边缘和宽度。 */
    zoneFrom: Type.Integer({ minimum: 0 }),
    zoneWidth: Type.Integer({ minimum: 1 }),
    /** ref（服务端毫秒）这一刻指针在 origin，朝 dir 走。 */
    ref: Type.Number(),
    origin: Type.Number(),
    dir: Type.Union([Type.Literal(1), Type.Literal(-1)]),
    speed: HoldSpeedSchema,
  },
  { additionalProperties: false },
);
export type HoldTrack = Static<typeof HoldTrackSchema>;

/**
 * 蓄力题的题面。一轮里有两个阶段：ready（等按下）和 armed（按下已经由服务端记下，等松开）。
 * 按下、松开各上报一次（见 HoldEventSchema），服务端只用自己的到达时刻判。
 */
export const HoldPuzzleSchema = Type.Object(
  {
    /** 这一轮的编号。按下和松开两个阶段相同，客户端靠它认出「还是这一轮」，不要把动画和按住状态从头再来。 */
    roundId: Type.String({ minLength: 4, maxLength: 64 }),
    /** 第几轮（从 1 开始）和一共几轮。 */
    step: Type.Integer({ minimum: 1 }),
    rounds: Type.Integer({ minimum: 1 }),
    phase: Type.Union([Type.Literal('ready'), Type.Literal('armed')]),
    /** 出题时刻（服务端毫秒）。客户端据此估计和服务端的时差，只影响画面，不影响判定。 */
    serverNow: Type.Integer(),
    track: HoldTrackSchema,
    /** 服务端接受多宽的松手窗口（毫秒）：松手前这么久之内指针到过高亮区就算对。 */
    windowMs: Type.Integer({ minimum: 1 }),
    /** 一轮最少要按住多久（毫秒）。太短的一按一松不算「按住」。 */
    minHoldMs: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type HoldPuzzle = Static<typeof HoldPuzzleSchema>;

/**
 * 蓄力题的一次上报：按下、松开各一条。seq 严格递增（按下 1、松开 2），step 是第几轮。
 * at 是客户端估计的「这件事发生在服务端时间轴上的哪一刻」，down 是松开时对按下时刻的估计。
 * 这两个时间只做一致性核对（不早于出题、不晚于到达），通过与否只看服务端的到达时刻。
 */
export const HoldEventSchema = Type.Object(
  {
    step: Type.Integer({ minimum: 1 }),
    seq: Type.Integer({ minimum: 1 }),
    at: Type.Integer(),
    down: Type.Optional(Type.Integer()),
  },
  { additionalProperties: false },
);
export type HoldEvent = Static<typeof HoldEventSchema>;

/**
 * 接力题（S6）的一步。玩法是「四个变形字点一个」，答对才由服务端下发下一步；
 * 判分复用点字题那一套（坐标 + 笔画遮罩 + 点击轨迹），只是每步只剩一个目标字。
 * 整条链只有一个截止时刻（deadline），客户端照它显示倒计时。
 */
export const ChainPuzzleSchema = Type.Object(
  {
    /** 这一条链的编号，三步都一样。 */
    roundId: Type.String({ minLength: 4, maxLength: 64 }),
    /** 第几步（从 1 开始）和一共几步。 */
    step: Type.Integer({ minimum: 1 }),
    steps: Type.Integer({ minimum: 1 }),
    /** 整条链的截止时刻（服务端毫秒）。到点还没交完就换一条新链，不算失败。 */
    deadline: Type.Integer(),
    /** 出题时刻（服务端毫秒）。客户端据此估计时差，只影响画面上的倒计时。 */
    serverNow: Type.Integer(),
    /** 这一步要点的那个字。就一个，和点字题的 prompt 同一种写法。 */
    prompt: Type.Array(Type.String({ minLength: 1, maxLength: 8 }), { minItems: 1, maxItems: 1 }),
    width: Type.Integer({ minimum: 1 }),
    height: Type.Integer({ minimum: 1 }),
    background: Type.Object({ url: Type.String(), w: Type.Integer({ minimum: 1 }), h: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
    /** 这一步题面上的四个字（一个目标 + 三个干扰，顺序打乱）。 */
    glyphs: Type.Array(ClickGlyphSchema, { minItems: 4, maxItems: 4 }),
  },
  { additionalProperties: false },
);
export type ChainPuzzle = Static<typeof ChainPuzzleSchema>;

/**
 * 闪现题（S4）：题面上六个变形字，「按顺序点这三个字」的提示只显示 hintMs（默认 1.2 秒，站点可配）就消失，
 * 凭记忆点完。可以「再看一次」，次数由服务端记（revealsMax）；每次重看都不延长 deadline：
 * 截止时刻 = 出题时刻 + hintMs + 4 秒，交卷到达晚于它直接拒。
 * 提示文字本身由客户端在 hintMs 之后从 DOM 里移除，所以「不显示提示时」界面上没有答案。
 */
export const FlashPuzzleSchema = Type.Object(
  {
    /** 这一道题的编号，「再看一次」前后不变（重看不会重新出题）。 */
    roundId: Type.String({ minLength: 4, maxLength: 64 }),
    width: Type.Integer({ minimum: 1 }),
    height: Type.Integer({ minimum: 1 }),
    background: Type.Object({ url: Type.String(), w: Type.Integer({ minimum: 1 }), h: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
    glyphs: Type.Array(ClickGlyphSchema, { minItems: 6, maxItems: 6 }),
    /** 要按顺序点的三个字。只在提示显示的那一小会儿里出现在界面上。 */
    prompt: Type.Array(Type.String({ minLength: 1, maxLength: 8 }), { minItems: 2, maxItems: 3 }),
    /** 提示显示多久（毫秒）。 */
    hintMs: Type.Integer({ minimum: 1 }),
    /** 交卷截止时刻（服务端毫秒）。 */
    deadline: Type.Integer(),
    serverNow: Type.Integer(),
    /** 「再看一次」最多几次。 */
    revealsMax: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type FlashPuzzle = Static<typeof FlashPuzzleSchema>;

export const CaptchaKindSchema = Type.Union([Type.Literal('slider'), Type.Literal('click-text'), Type.Literal('hold'), Type.Literal('chain'), Type.Literal('flash')]);
export type CaptchaKind = Static<typeof CaptchaKindSchema>;

export const ChallengeKindParam = Type.Union([Type.Literal('auto'), CaptchaKindSchema]);
export type ChallengeKindParam = Static<typeof ChallengeKindParam>;

/** 一道交互题。challengeId 是服务端封好的不透明串，带着题目的答案和有效期。 */
export const CaptchaChallengeSchema = Type.Object(
  {
    challengeId: Type.String(),
    kind: CaptchaKindSchema,
    slider: Type.Optional(SliderPuzzleSchema),
    clickText: Type.Optional(ClickTextPuzzleSchema),
    hold: Type.Optional(HoldPuzzleSchema),
    chain: Type.Optional(ChainPuzzleSchema),
    flash: Type.Optional(FlashPuzzleSchema),
  },
  { additionalProperties: false },
);
export type CaptchaChallenge = Static<typeof CaptchaChallengeSchema>;

/** 请求一道人机验证题。 */
export const CaptchaChallengeBody = Type.Object(
  {
    sitekey: SiteKey,
    /** auto：按站点策略；也可以指定 slider、click-text、hold、chain 或 flash。 */
    kind: Type.Optional(ChallengeKindParam),
    /**
     * 这次验证是为哪个动作做的（登录、注册、下单、发帖……）。会写进凭证的 act，
     * 网站后端校验时传同一个值。这样「在 A 表单上解的题」不能拿去当 B 表单的凭证。
     */
    action: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$' })),
    env: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

/** 提交答案。trail 在滑块题里是拖动轨迹，在点字题里是指针移动的采样。env 和 behavior 是脚本采集的环境和行为记录。 */
export const CaptchaVerifyBody = Type.Object(
  {
    sitekey: SiteKey,
    challengeId: Type.String({ minLength: 8, maxLength: 4096 }),
    /** 滑块题：落点的 x（按背景图原始宽度）。点字题：{ points: [[x, y], …] }（题面的逻辑坐标）；很旧的脚本上报的是图片编号。 */
    answer: Type.Unknown(),
    trail: Type.Optional(TrailSchema),
    /** 点字题：每次点击的时刻和位置，按点击顺序。服务端用它看点击的节奏和移动像不像人。 */
    clicks: Type.Optional(ClickSamplesSchema),
    /** 点字题：题目画好的时刻（题目开始渲染之后的毫秒数）。服务端据此算反应时间。 */
    readyAt: Type.Optional(Type.Number({ minimum: 0 })),
    env: Type.Optional(Type.Unknown()),
    behavior: Type.Optional(Type.Unknown()),
    /** 滑块是用鼠标还是手指拖的；点字是用鼠标还是手指点的。 */
    touch: Type.Optional(Type.Boolean()),
    /** 是用键盘完成的（滑块用方向键移、点字用方向键选、回车落点）。这时轨迹查不了。 */
    keyboard: Type.Optional(Type.Boolean()),
    /** 蓄力题：这一次上报的是按下还是松开，以及客户端对时估计（只做一致性核对）。 */
    hold: Type.Optional(HoldEventSchema),
    /**
     * 接力题：这一步是第几步。服务端要求它和封在 challengeId 里的序号一致，
     * 对不上就是「还没轮到的步骤提前到达」或者步骤乱序，整条链作废。
     */
    step: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

/**
 * 逐击上报（可选）：页面每点一下就报一次，服务端只记下到达时刻。
 * 交卷时把「服务端记下的到达间隔」和客户端上报的 clicks 对照（见 shield-core 的 clickarrivals.ts），
 * 用来发现「时间轴是编的」的 bot。不报也不影响任何判定——老版本 SDK 不用改。
 */
export const CaptchaTapBody = Type.Object(
  {
    sitekey: SiteKey,
    challengeId: Type.String({ minLength: 8, maxLength: 4096 }),
    /** 第几次点击，从 1 开始，和交卷时 clicks 的下标 + 1 对应。 */
    seq: Type.Integer({ minimum: 1, maximum: 12 }),
    /** 点击位置（题面逻辑坐标）。现在只做记录，判定仍然用交卷时的 answer。 */
    x: Type.Number(),
    y: Type.Number(),
  },
  { additionalProperties: false },
);
export type CaptchaTapBody = Static<typeof CaptchaTapBody>;

export const CaptchaTapResultSchema = Type.Object(
  {
    ok: Type.Boolean(),
    /** 这个 seq 之前已经记过（客户端重试）：这次的到达时刻不采用。 */
    duplicate: Type.Optional(Type.Boolean()),
    error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
export type CaptchaTapResult = Static<typeof CaptchaTapResultSchema>;

export const CaptchaErrorCodeSchema = Type.Union([
  Type.Literal('invalid'),
  Type.Literal('expired'),
  Type.Literal('wrong-answer'),
  Type.Literal('unhuman'),
  /** 限时题（闪现）交卷太晚：提示消失之后超过 6 秒才送来。和「答错」「不像人」分开，界面能说清楚。 */
  Type.Literal('too-slow'),
  Type.Literal('rate-limited'),
  Type.Literal('blocked'),
  Type.Literal('site-disabled'),
]);

export const CaptchaVerifyResultSchema = Type.Object(
  {
    success: Type.Boolean(),
    /** 验证通过后的凭证，放进表单，网站后端校验它。 */
    token: Type.Optional(Type.String()),
    expiresAt: Type.Optional(Type.Integer()),
    error: Type.Optional(CaptchaErrorCodeSchema),
    /** 没通过时给下一道题，客户端直接换题重做。 */
    retry: Type.Optional(CaptchaChallengeSchema),
    /**
     * 这道题还没做完（多步题，比如蓄力题的第 1、2 轮通过了）：带着下一阶段接着做，不算失败。
     * 和 retry 的区别是它不影响尝试次数，界面也不该提示「没通过」。
     */
    next: Type.Optional(CaptchaChallengeSchema),
    /** 还剩几次机会。 */
    attemptsLeft: Type.Optional(Type.Integer()),
    /** 被拒绝或限速时：多少秒之后可以再来。界面据此显示倒计时。 */
    retryAfterSec: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type CaptchaVerifyResult = Static<typeof CaptchaVerifyResultSchema>;

/**
 * 闪现题「再看一次」：一个单独的接口动作，不是交卷。
 * 每题最多几次由服务端记（名额存在数据库里、跟着题目一起过期），每次看都算一次；
 * seq 从 1 开始逐个递增，重复提交同一个 seq 不会再消耗名额。
 */
export const FlashRevealBody = Type.Object(
  {
    sitekey: SiteKey,
    challengeId: Type.String({ minLength: 8, maxLength: 4096 }),
    /** 第几次重看，从 1 开始。 */
    seq: Type.Integer({ minimum: 1, maximum: 8 }),
    env: Type.Optional(Type.Unknown()),
    behavior: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

export const FlashRevealResultSchema = Type.Object(
  {
    /** 还剩几次可以重看。 */
    revealsLeft: Type.Optional(Type.Integer({ minimum: 0 })),
    revealsMax: Type.Optional(Type.Integer({ minimum: 0 })),
    /** 交卷截止时刻（服务端毫秒）。重看不延长它。 */
    deadline: Type.Optional(Type.Integer()),
    error: Type.Optional(CaptchaErrorCodeSchema),
    retryAfterSec: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type FlashRevealResult = Static<typeof FlashRevealResultSchema>;

/**
 * 网站后端校验凭证：调这个接口。也可以不调，拿站点密钥离线校验 JWT（HS256）。
 * 请求可以用 JSON，也可以用表单编码（和 Turnstile、hCaptcha 的用法一样）。
 */
export const SiteverifyBody = Type.Object(
  {
    secret: Type.String({ maxLength: 256 }),
    /** 组件返回的 token，或嵌入式防护盾的通行令牌。 */
    response: Type.String({ maxLength: 4096 }),
    /** 访客 IP，可选。传了就核对网段。 */
    remoteip: Type.Optional(Type.String({ maxLength: 64 })),
    /**
     * 这次校验对应哪个动作。取题时带了 action 的凭证必须传同一个值，否则回 action-mismatch。
     * 建议每个会改数据的接口用自己的动作名（login、order-create……）。
     */
    action: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$' })),
  },
  { additionalProperties: false },
);

/** 错误码沿用同类产品的叫法，接入过别家的人不用重新学。 */
export const SITEVERIFY_ERRORS = [
  'missing-input-secret',
  'invalid-input-secret',
  'missing-input-response',
  'invalid-input-response',
  'expired-input-response',
  'timeout-or-duplicate',
  'ip-mismatch',
  'action-mismatch',
  'bad-request',
] as const;
export type SiteverifyError = (typeof SITEVERIFY_ERRORS)[number];

export const SiteverifyResultSchema = Type.Object(
  {
    success: Type.Boolean(),
    /** 通过验证的时间，ISO 字符串。字段名和同类产品一致。 */
    challenge_ts: Type.Optional(Type.String()),
    /** 令牌属于哪个站点。 */
    sitekey: Type.Optional(Type.String()),
    /** 通过的是哪一级验证：silent、light、interactive。 */
    level: Type.Optional(Type.String()),
    /** 题型，只做记录。 */
    kind: Type.Optional(Type.String()),
    error_codes: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);
export type SiteverifyResult = Static<typeof SiteverifyResultSchema>;

// ---------- 嵌入式防护盾（「5 秒盾」脚本） ----------

export const ShieldStartBody = Type.Object(
  {
    sitekey: SiteKey,
    /** 访客当前所在的页面，只做记录。 */
    page: Type.Optional(Type.String({ maxLength: 2048 })),
    env: Type.Optional(Type.Unknown()),
    /** 手上已有的通行令牌。还有效的话直接换一个新的，不用再算。 */
    token: Type.Optional(Type.String({ minLength: 8, maxLength: 4096 })),
  },
  { additionalProperties: false },
);

export const ShieldPowSchema = Type.Object({ token: Type.String(), bits: Type.Integer() }, { additionalProperties: false });

/** 服务端告诉脚本下一步做什么。 */
export const ShieldStepSchema = Type.Union([
  Type.Object({ status: Type.Literal('pass'), token: Type.String(), expiresAt: Type.Integer(), level: Type.Optional(Type.String()) }, { additionalProperties: false }),
  Type.Object({ status: Type.Literal('pow'), pow: ShieldPowSchema, level: Type.Optional(Type.String()) }, { additionalProperties: false }),
  Type.Object({ status: Type.Literal('interactive'), challenge: CaptchaChallengeSchema }, { additionalProperties: false }),
  Type.Object({ status: Type.Literal('blocked'), message: Type.String(), retryAfterSec: Type.Optional(Type.Integer()) }, { additionalProperties: false }),
]);
export type ShieldStep = Static<typeof ShieldStepSchema>;

export const ShieldVerifyBody = Type.Object(
  {
    sitekey: SiteKey,
    /** 工作量证明的解。 */
    pow: Type.Optional(Type.Object({ token: Type.String({ maxLength: 2048 }), counter: Type.String({ minLength: 1, maxLength: 40 }) }, { additionalProperties: false })),
    /** 交互题。 */
    challengeId: Type.Optional(Type.String({ minLength: 8, maxLength: 4096 })),
    answer: Type.Optional(Type.Unknown()),
    /** 滑块题：拖动轨迹。点字题：指针在题面上的移动采样。 */
    trail: Type.Optional(TrailSchema),
    /** 点字题：每次点击的时刻和位置，按点击顺序。服务端用它看点击的节奏和移动像不像人。 */
    clicks: Type.Optional(ClickSamplesSchema),
    /** 点字题：题目画好的时刻（题目开始渲染之后的毫秒数）。服务端据此算反应时间。 */
    readyAt: Type.Optional(Type.Number({ minimum: 0 })),
    /** 滑块是用鼠标还是手指拖的；点字是用鼠标还是手指点的。 */
    touch: Type.Optional(Type.Boolean()),
    keyboard: Type.Optional(Type.Boolean()),
    /** 蓄力题：这一次上报的是按下还是松开，以及客户端对时估计（只做一致性核对）。 */
    hold: Type.Optional(HoldEventSchema),
    /** 接力题：这一步是第几步（要和封在 challengeId 里的序号一致）。 */
    step: Type.Optional(Type.Integer({ minimum: 1 })),
    env: Type.Optional(Type.Unknown()),
    behavior: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
export type ShieldVerifyBody = Static<typeof ShieldVerifyBody>;
export type ShieldStartBody = Static<typeof ShieldStartBody>;

/** 取到通行令牌后跳回网站时带的参数名。 */
export { RETURN_TOKEN_PARAM, CLEARANCE_COOKIE, RETURN_TOKEN_MODES } from './constants';

/**
 * 控制台「接入指引」页需要的信息：防护盾对外的地址、脚本的完整地址等。
 * 站长照着这些地址和代码片段接入，不用自己拼。
 */
export const IntegrationInfo = Type.Object(
  {
    /** 防护盾对外的访问地址，例如 https://m-shield.traesite.cn。 */
    baseUrl: Type.String(),
    /** 脚本的版本号。 */
    build: Type.String(),
    /** 人机验证组件脚本的完整地址（带版本号，可以长缓存）。 */
    captchaScript: Type.String(),
    /** 嵌入式防护盾脚本的完整地址。 */
    shieldScript: Type.String(),
    /** 通行令牌的 Cookie 名。 */
    cookieName: Type.String(),
    /** 跳回网站时带令牌的参数名。 */
    returnParam: Type.String(),
    /** 一张滑块背景图的地址，控制台预览外观时用。没有素材时为 null。 */
    sampleBackground: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);
export type IntegrationInfo = Static<typeof IntegrationInfo>;
