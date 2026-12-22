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

export const CaptchaKindSchema = Type.Union([Type.Literal('slider'), Type.Literal('click-text')]);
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
  },
  { additionalProperties: false },
);
export type CaptchaChallenge = Static<typeof CaptchaChallengeSchema>;

/** 请求一道人机验证题。 */
export const CaptchaChallengeBody = Type.Object(
  {
    sitekey: SiteKey,
    /** auto：按站点策略；也可以指定 slider 或 click-text。 */
    kind: Type.Optional(ChallengeKindParam),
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
  },
  { additionalProperties: false },
);

export const CaptchaErrorCodeSchema = Type.Union([
  Type.Literal('invalid'),
  Type.Literal('expired'),
  Type.Literal('wrong-answer'),
  Type.Literal('unhuman'),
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
    /** 还剩几次机会。 */
    attemptsLeft: Type.Optional(Type.Integer()),
    /** 被拒绝或限速时：多少秒之后可以再来。界面据此显示倒计时。 */
    retryAfterSec: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type CaptchaVerifyResult = Static<typeof CaptchaVerifyResultSchema>;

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
