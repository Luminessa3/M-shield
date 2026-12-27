import type { CaptchaChallenge, CaptchaKind, CaptchaVerifyResult, ChallengeKindParam, FlashRevealResult, ListEntryDto, PathRule, PathRuleAction, ShieldStep, ShieldStartBody, ShieldVerifyBody, SiteMode, SiteverifyError, SiteverifyResult } from '@mshield/protocol';
import {
  analyzeClickTrail,
  analyzeSliderTrail,
  answerFloorMs,
  CHAIN_STEP_MAX_MS,
  checkClickOrder,
  checkSlider,
  clickTrailFeatures,
  compareClickArrivals,
  clickArrivalsSuspect,
  CLICK_SERVER_GAP_TOLERANCE_MS,
  createPowChallenge,
  decide,
  DEFAULT_TOOL_JA3,
  describeClickArrivals,
  evaluateBehaviorSignals,
  evaluateEnvSignals,
  evaluateServerSignals,
  firstClickMiss,
  firstMatchingRule,
  FLASH_ANSWER_MS,
  FLASH_MAX_REVEALS,
  HOLD_MIN_HOLD_MS,
  holdWindowMs,
  headerOrderSignals,
  ipInCidr,
  ipPrefix,
  isPrivateIp,
  issueToken,
  judgeAnswerFloor,
  judgeChainStepTiming,
  judgeFlashTiming,
  judgeHold,
  MIN_ANSWER_GAP_MS,
  networkIntelSignals,
  NO_CLICK_RECORD,
  normalizeBehavior,
  normalizeClickTrail,
  normalizeEnvReport,
  normalizeIp,
  normalizeTrail,
  powBinding,
  reasonsFor,
  REP_REQUEST_THRESHOLD,
  reputationKey,
  reputationSignals,
  signal,
  verifyPowSolution,
  verifyToken,
  type Action,
  type ClearanceLevel,
  type ClickPoint,
  type ReputationCounts,
  type RuleMatch,
  type RuleRequest,
  type Signal,
  type TokenVerifyResult,
  type VisitorReputation,
} from '@mshield/shield-core';
import type { Db } from '../db/db';
import { recordClickTrailSample } from '../modules/clickTrailStats';
import { blockUntil, blockedFor, bumpRates, clearRates, consumeChallenge, readRates, usedChallenges } from './rate';
import { armHold, issueChain, issueClickText, issueFlash, issueHold, issueSlider, nextChainStep, nextHoldRound, openPuzzle, withAction, type AssetPack, type SealedChain, type SealedFlash, type SealedPuzzle } from './puzzles';
import type { SiteRuntime } from './store';
import type { TapStore } from './taps';
import type { Visitor } from './visitor';

/** 交卷时间下限的常量从 shield-core 转出去：测试和别的调用方一直从这里取。 */
export { MIN_ANSWER_GAP_MS };

/**
 * 验证引擎。整站代理、嵌入式防护盾、人机验证组件三种入口共用这一套逻辑：
 *   看请求本身 → 看速率 → 让浏览器做工作量证明 → 还不够就出交互题 → 通过后发令牌。
 * 每一步的结论都记成事件，控制台能看到原因。
 *
 * 这个文件不碰 Fastify，只依赖数据库、素材包和两个回调，方便单独测试。
 */

export type StageVerdict = 'pass' | 'fail' | 'challenge' | 'block' | 'skip';

export interface Stage {
  stage: string;
  verdict: StageVerdict;
  summary?: string;
}

export interface TraceSignal {
  key: string;
  label: string;
  weight: number;
  hit: boolean;
  detail: string | null;
}

/** 记进事件的判定过程。控制台的「判定详情」抽屉按这个结构展示。 */
export interface Trace {
  stages: Stage[];
  signals: TraceSignal[];
}

/** 信号的中文短名。控制台用它代替内部的 key。 */
export const SIGNAL_LABELS: Record<string, string> = {
  honeypot: '蜜罐路径',
  scanner: '扫描器特征',
  'ua.tool': '程序库 UA',
  'ua.fake_searchbot': '冒充搜索引擎',
  'ja3.tool': '程序 TLS 指纹',
  'headers.implausible': '请求头不合理',
  no_token: '没有令牌',
  'rate.ip': 'IP 速率',
  'rate.prefix': '网段速率',
  'rate.token': '令牌预算',
  'token.invalid': '令牌签名不对',
  'env.webdriver': 'webdriver 标记',
  'env.cdp': '调试协议',
  'env.headless_ua': '无头浏览器 UA',
  'env.software_webgl': '软件渲染',
  'env.platform_mismatch': '平台矛盾',
  'env.chrome_missing': '缺少 chrome 对象',
  'env.no_plugins_no_languages': '无插件无语言',
  'env.no_languages': '语言列表为空',
  'env.zero_screen': '窗口尺寸为 0',
  'env.mobile_without_touch': '手机无触摸',
  'env.weird_dpr': '像素比异常',
  'env.ua_mismatch': 'UA 不一致',
  'env.missing': '缺环境信息',
  'env.hdr': '请求头顺序可疑',
  'net.hosting': '数据中心/云厂商 IP',
  'net.tor': 'Tor 出口',
  'ua.scan': '已知扫描器',
  'rep.farm': '跨站反复失败',
  'rep.rate': '跨站取题过快',
  'rate.take': '取题过快',
  'click.serverGap': '点击时间对不上',
  'behavior.synthetic': '合成事件',
  'behavior.none': '没有操作',
  'behavior.missing': '缺行为记录',
  'pow.invalid': '工作量证明无效',
  'pow.expired': '工作量证明过期',
  'pow.binding': '工作量证明绑定不符',
  'pow.format': '工作量证明格式不对',
  'pow.replay': '工作量证明重放',
  'slider.miss': '滑块落点不对',
  'trail.bot': '轨迹不像人',
  'click.wrong': '点击位置或顺序不对',
  'click.trail': '点击方式不像人',
  'puzzle.early': '题刚出就答',
  'hold.early': '题刚出就按下/松开',
  'hold.seq': '事件序号不对',
  'hold.clock': '上报的时间对不上',
  'hold.short': '按住的时间太短',
  'hold.miss': '松手时指针没进过高亮区',
  'chain.step': '接力的步骤不对',
  'chain.slow': '接力这一步太慢',
  'flash.late': '提示消失后磨蹭太久',
  'flash.reveal': '看了提示',
  'list.block': '命中封禁名单',
  path: '路径规则',
  rule: '自定义规则',
  'rate.path': '路径限速',
  'min.level': '需要更高级别验证',
  emergency: '紧急模式',
  'score.block': '风险分过高',
};

export function makeTrace(stages: Stage[], signals: Signal[]): Trace {
  return {
    stages,
    signals: signals.map((s) => ({ key: s.key, label: SIGNAL_LABELS[s.key] ?? s.key, weight: s.weight, hit: s.hit, detail: s.detail ?? null })),
  };
}

/** 给人看的一句话消息。拒绝页和脚本的提示都用这里的。 */
export const MESSAGES = {
  rateLimited: '请求过于频繁，请稍后再试。',
  blocklisted: '您的访问被网站管理员限制了。',
  automation: '检测到自动化访问，已拒绝。',
  policy: '请求被网站的安全策略拒绝。',
  exhausted: '验证多次未通过，请稍后重试。',
  replay: '验证已失效，请重新访问页面。',
  binding: '验证环境发生变化，请重新访问页面。',
  unavailable: '验证服务暂时不可用，请稍后重试。',
  disabled: '这个站点没有开启防护。',
} as const;

export const ACTION_LABEL: Record<Action, string> = { pass: '放行', allow: '放行', silent: '无感验证', light: '轻量挑战', interactive: '交互验证', block: '拒绝' };
export const LEVEL_LABEL: Record<ClearanceLevel, string> = { silent: '无感', light: '轻量', interactive: '交互' };

const POW_REASON_LABEL: Record<string, string> = { invalid: '签名不对', expired: '过期了', binding: '不属于这次验证', difficulty: '难度不够', format: '格式不对', replay: '重复使用' };

/** 表单凭证（人机验证组件的 token）的有效期。后端收到表单后应当立刻校验。 */
export const CAPTCHA_TTL_SEC = 300;

export interface EngineDeps {
  db: Db;
  pack: AssetPack;
  /** 最近一分钟这个站点被挑战或拒绝的请求占比，0–1。被打的时候提高工作量证明的难度。 */
  attackRatio: (siteId: string) => number;
  /** 反向 DNS 验证搜索引擎蜘蛛。 */
  searchBotVerified: (ip: string, ua: string) => Promise<boolean>;
  /** 跨站点的访客信誉（单进程内存，进程重启就丢）。见 shield-core 的 reputation.ts。 */
  reputation: VisitorReputation;
  /** 逐击上报的到达时刻（单进程内存，同上）。见 taps.ts。 */
  taps: TapStore;
}

/** 要记的事件。时间戳、IP、UA 由记录器补。 */
export interface EventInput {
  mode: SiteMode;
  kind: 'request' | 'challenge';
  action: 'pass' | 'silent' | 'light' | 'interactive' | 'block' | 'allow' | 'challenge';
  wouldAction?: 'pass' | 'silent' | 'light' | 'interactive' | 'block' | null;
  reasons: string[];
  score: number;
  method?: string;
  path?: string;
  status?: number;
  hasToken?: boolean;
  bytes?: number;
  challenge?: { type: 'silent' | 'light' | 'interactive'; outcome: 'passed' | 'failed' | 'timeout'; ms?: number; attempts?: number };
  trace?: Trace;
}

/** 一次验证调用的结果：下一步做什么，以及要记的事件。 */
export interface Outcome {
  step: ShieldStep;
  event?: EventInput;
  /** 没通过的原因分类，人机验证组件据此给出错误码。 */
  why?: PuzzleFailure;
  /** 多步题还没做完：step 里带着下一阶段，客户端接着做，不算失败。 */
  continued?: boolean;
}

export type PuzzleFailure = 'invalid' | 'expired' | 'wrong' | 'unhuman' | 'too-slow' | 'blocked';

/**
 * 客户端时间的一致性核对容差（毫秒）：对时估计里有几毫秒到几十毫秒的误差，
 * 冷启动时服务端处理耗时也会被算进去（实测最多 277 毫秒），所以给 300 毫秒的余量。
 * 这里只核对「时间是不是落在这道题的范围内」，通过与否只看服务端到达时刻。
 */
export const CLOCK_SLACK_MS = 300;

// ---------- 跨站点信誉 / 取题速率 / 逐击上报 ----------

/**
 * 信誉键：UA 哈希 + 网段。
 *
 * 为什么私有地址不参与：127.0.0.1、10/8、192.168/16 这些地址是「我们看不到真实访客」的情形
 * （本机、容器内网、反代没透传）。在这种地址上做跨站信誉没有意义（整栋楼甚至整个集群共用一个键），
 * 只会把测试环境、内网部署全部打成高风险。所以这类地址一律不记不信。
 */
export function reputationActive(visitor: Visitor): boolean {
  const host = (visitor.prefix ?? '').split('/')[0] ?? '';
  return host !== '' && host !== 'unknown' && !isPrivateIp(host);
}

export function reputationKeyOf(visitor: Visitor): string {
  return reputationKey(visitor.prefix, visitor.uaHash);
}

/** 读这个访客的跨站信誉（私有地址、认不出 IP 时一律按 0 处理）。 */
function reputationOf(deps: Pick<EngineDeps, 'reputation'>, visitor: Visitor, now: Date): ReputationCounts {
  if (!reputationActive(visitor)) return { fails: 0, requests: 0 };
  return deps.reputation.count(reputationKeyOf(visitor), now.getTime());
}

/** 记一次跨站失败（任意站点的验证失败都算）。 */
function noteReputationFailure(deps: Pick<EngineDeps, 'reputation'>, visitor: Visitor, now: Date): void {
  if (!reputationActive(visitor)) return;
  deps.reputation.noteFailure(reputationKeyOf(visitor), now.getTime());
}

/** 公开名单 + 网络层指纹：两项都是「便宜的加分项」，跟请求本身走，不看验证结果。 */
function networkSignals(visitor: Visitor): Signal[] {
  return [...networkIntelSignals(visitor.ip, visitor.ua, visitor.asnOrg), ...headerOrderSignals(visitor.hdr)];
}

export interface TakeRateInfo {
  /** 10 分钟内取题次数（含这一次）。 */
  count: number;
  limit: number;
  /** 超过阈值：加难度（加 30 分，够把无感验证抬成轻量挑战）。 */
  escalate: boolean;
  /** 超过两倍阈值：直接拒绝。 */
  block: boolean;
}

/**
 * 取题速率（10 分钟窗口，按访客 = UA 哈希 + 网段，跨站点累计）。
 *
 * 为什么和「本分钟上限」并存：本分钟上限挡的是瞬时洪水（每分钟 30 道），但打码平台 / 真人代打的节奏
 * 是「每分钟十几道、连续刷一小时」——每分钟都不过线，总量却很吓人。10 分钟窗口就是给这种节奏准备的。
 * 两级处置：先加分（分数够了自然会升到轻量挑战 / 交互验证），再翻倍就拒绝。
 *
 * 阈值来自策略 challenge.takePer10Min（默认 20，老策略里没有这个字段时用默认值）。
 */
export function takeRateInfo(rt: SiteRuntime, deps: Pick<EngineDeps, 'reputation'>, visitor: Visitor, now: Date): TakeRateInfo {
  const limit = Math.max(1, rt.policy.challenge.takePer10Min ?? 20);
  if (!reputationActive(visitor)) return { count: 0, limit, escalate: false, block: false };
  const count = deps.reputation.noteRequest(reputationKeyOf(visitor), now.getTime());
  return { count, limit, escalate: count > limit, block: count > limit * 2 };
}

// ---------- 名单与规则 ----------

/** 名单匹配。封禁优先于加白。 */
export function matchList(rt: SiteRuntime, visitor: Visitor): ListEntryDto | null {
  let allow: ListEntryDto | null = null;
  for (const entry of rt.lists) {
    const v = entry.selectorValue;
    const hit =
      entry.selectorType === 'ip'
        ? visitor.ip === v
        : entry.selectorType === 'cidr'
          ? visitor.ip !== null && ipInCidr(visitor.ip, v)
          : entry.selectorType === 'ja3'
            ? visitor.ja3 === v.toLowerCase()
            : entry.selectorType === 'asn'
              ? // 名单里存的是大写「AS4134」，访客的 ASN 是数字。访客 ASN 来自边缘透传的头或离线 IP 库（素材目录 geo/）；
                // 两处都没有时为 null，这里不命中——和其它「不知道就不误伤」的条件一致。
                visitor.asn !== null && v === `AS${visitor.asn}`
              : false;
    if (!hit) continue;
    if (entry.action === 'block') return entry;
    allow ??= entry;
  }
  return allow;
}

function listReason(entry: ListEntryDto): string {
  return entry.selectorType === 'asn' ? 'R_ASN_BLOCKLIST' : entry.selectorType === 'ja3' ? 'R_JA3_TOOL' : 'R_IP_BLOCKLIST';
}

function regexIsRisky(pattern: string): boolean {
  // 嵌套量词是灾难性回溯的典型写法。不能全防，但能挡住最常见的误填。
  return pattern.length > 500 || /(\(|\[)[^)\]]*[+*][^)\]]*(\)|\])[+*{]/.test(pattern);
}

function safeRegexTest(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

/** 命中的路径规则和它在 policy.pathRules 里的下标。下标用来给分时限速分桶。 */
export interface PathRuleHit {
  rule: PathRule;
  index: number;
}

/**
 * 路径规则匹配。原始路径和解码后的路径都试一遍，免得用 %61dmin 这种写法绕过 /admin 的规则。
 * 返回第一条命中的规则。pathOverride 给嵌入式防护盾用：那里要按「页面地址」判，而不是按接口地址。
 */
export function matchPathRule(rt: SiteRuntime, visitor: Visitor, pathOverride?: string): PathRuleHit | null {
  const rules = rt.policy.pathRules;
  if (rules.length === 0) return null;
  const path = pathOverride ?? visitor.path;
  const rawPath = pathOverride ?? visitor.rawPath;
  const candidates = path === rawPath ? [rawPath] : [rawPath, path];
  for (const [index, rule] of rules.entries()) {
    const { type, value } = rule.match;
    if (type === 'regex' && regexIsRisky(value)) continue;
    for (const p of candidates) {
      if (type === 'prefix' ? p.startsWith(value) : type === 'exact' ? p === value : safeRegexTest(value, p)) return { rule, index };
    }
  }
  return null;
}

/**
 * 路径规则自带的「每分钟每个 IP 上限」。计数键是 path:<规则下标>:<ip>，和别的限速分开。
 * 返回 null 表示这条规则没带上限。超过之后按它自己的动作处置，没写动作就当拒绝。
 */
export async function checkPathRuleRate(db: Db, siteId: string, visitor: Visitor, hit: PathRuleHit, now: Date): Promise<{ key: string; count: number; limit: number; exceeded: boolean; action: PathRuleAction } | null> {
  const rate = hit.rule.rate;
  if (!rate) return null;
  const key = `path:${hit.index}:${visitor.ip ?? visitor.prefix ?? 'unknown'}`.slice(0, 200);
  const count = (await bumpRates(db, siteId, [key], now))[key] ?? 0;
  return { key, count, limit: rate.limit, exceeded: count > rate.limit, action: rate.action ?? 'block' };
}

/**
 * 把访客整理成自定义规则的输入。path 只在嵌入式防护盾里传：那边要按页面地址判。
 * 注意 method 用请求本身的方法，UA 用完整的 UA。
 */
export function ruleRequestOf(visitor: Visitor, path?: string): RuleRequest {
  return {
    path: path ?? visitor.path,
    rawPath: path ?? visitor.rawPath,
    method: visitor.method,
    ua: visitor.ua,
    ip: visitor.ip,
    country: visitor.country,
    asn: visitor.asn,
  };
}

/** 这个（页面）地址命中了哪条自定义规则。命中第一条就停。 */
export function matchSiteRules(rt: SiteRuntime, visitor: Visitor, path?: string): RuleMatch | null {
  return firstMatchingRule(rt.policy.rules, ruleRequestOf(visitor, path));
}

/** 自定义规则动作的中文说明，写进事件。 */
const RULE_ACTION_LABEL: Record<RuleMatch['action'], string> = {
  block: '拒绝',
  challenge: '至少交互验证',
  pass: '直接放行（不再看后续规则和阈值）',
  skip: '完全跳过（不要求令牌）',
};

/** 事件里怎么描述一次规则命中：规则 id + 命中的条件。 */
export function describeRuleHit(hit: RuleMatch): string {
  return `规则 ${hit.id}：${hit.details.length > 0 ? hit.details.join('、') : '无条件'}`;
}

// ---------- 令牌 ----------

export interface TokenCheck {
  token: string;
  result: TokenVerifyResult;
}

export type ClearanceClaims = { lvl: ClearanceLevel; jti: string; iat: number; exp: number; orig?: number };

export function checkClearance(rt: SiteRuntime, visitor: Visitor, token: string | undefined, now: number): TokenCheck | null {
  if (!token) return null;
  const trimmed = token.trim();
  if (trimmed.length < 16 || trimmed.length > 4096) return null;
  return { token: trimmed, result: verifyToken({ token: trimmed, secret: rt.secret, type: 'clearance', siteKey: rt.site.site_key, ipPrefix: visitor.prefix, uaHash: visitor.uaHash, now }) };
}

/** 续期窗口：剩余有效期不到有效期的四分之一（至少 60 秒）时换新令牌。 */
export function shouldRenew(claims: { exp: number }, now: number, ttlSec: number): boolean {
  return claims.exp - now <= Math.max(60, Math.floor(ttlSec / 4));
}

/**
 * 签发通行令牌。传了 from 就在它的基础上续期：身份（jti）和这一轮通行的起点（orig）不变，
 * 过期时间不超过「起点 + 最长小时数」。
 */
export function issueClearance(rt: SiteRuntime, visitor: Visitor, level: ClearanceLevel, nowSec: number, from?: { jti: string; orig: number }): { token: string; expiresAt: number } {
  const policy = rt.policy;
  const orig = from?.orig ?? nowSec;
  const latest = orig + policy.token.maxHours * 3600;
  const expiresAt = Math.min(nowSec + policy.token.ttlMinutes * 60, latest);
  return issueToken({ secret: rt.secret, type: 'clearance', siteKey: rt.site.site_key, level, ipPrefix: visitor.prefix, uaHash: visitor.uaHash, ttlSec: Math.max(1, expiresAt - nowSec), now: nowSec, jti: from?.jti, orig });
}

// ---------- 速率键 ----------

export interface RateKeys {
  ip: string;
  prefix: string;
  /** 按令牌计的预算。没有令牌时为 null。 */
  token: string | null;
  api: string;
  fail: string;
  challenge: string;
}

export function rateKeys(visitor: Visitor, jti?: string | null): RateKeys {
  const ip = visitor.ip ?? 'unknown';
  return { ip: `ip:${ip}`, prefix: `prefix:${visitor.prefix ?? 'unknown'}`, token: jti ? `token:${jti}` : null, api: `api:${ip}`, fail: `fail:${ip}`, challenge: `challenge:${ip}` };
}

/** 连错到上限之后，这个访客多少分钟内不能再验证。0 表示不另外计时，只看计数窗。 */
function failBlockMinutes(rt: SiteRuntime): number {
  return Math.max(0, rt.policy.challenge.failBlockMinutes ?? 0);
}

/**
 * 失败计数的时间窗：和限流时长一样长（至少一分钟），窗的起点是这个长度的整数倍。
 * 这样「连错三次」能跨分钟累计，不会因为过了一分钟就清零。
 */
function failWindowStart(now: Date, minutes: number): Date {
  const ms = Math.max(1, minutes) * 60_000;
  return new Date(Math.floor(now.getTime() / ms) * ms);
}

/** 拦截标记的编号：按访客的 IP（认不出时按网段）和浏览器。 */
function failBlockKey(visitor: Visitor): string {
  return `failblock:${visitor.ip ?? visitor.prefix ?? 'unknown'}:${visitor.uaHash}`;
}

/** 连错到上限时给访客看的话。wait 是还要等的秒数。 */
function exhaustedMessage(wait: number): string {
  return wait > 90 ? `验证多次没有通过，请 ${Math.ceil(wait / 60)} 分钟后再试。` : MESSAGES.exhausted;
}

/** 封印里的题目类型 → 出题接口用的题型名。换题时要保持同一种题型（蓄力题没过就还是蓄力题）。 */
function kindOf(sealed: SealedPuzzle): ChallengeKindParam {
  return sealed.k === 'click' ? 'click-text' : sealed.k;
}

/** 点字类题的答案：新式是点击的坐标，旧式（旧版脚本）是格子的编号。点字、接力、闪现三种题共用。 */
function normalizeClickAnswer(raw: unknown): { kind: 'points'; points: ClickPoint[] } | { kind: 'ids'; ids: string[] } {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Array.isArray((raw as { points?: unknown }).points)) {
    const points = (raw as { points: unknown[] }).points.slice(0, 12).map((p): ClickPoint => {
      const pair = Array.isArray(p) ? p : [];
      const x = Number(pair[0]);
      const y = Number(pair[1]);
      return [Number.isFinite(x) ? x : Number.NaN, Number.isFinite(y) ? y : Number.NaN];
    });
    return { kind: 'points', points };
  }
  return { kind: 'ids', ids: Array.isArray(raw) ? raw.slice(0, 12).map((v) => String(v)) : [] };
}

/** 还剩几次验证机会。用尽后拒绝，避免死循环。 */
function attemptsLeft(fails: number, rt: SiteRuntime): number {
  return Math.max(0, rt.policy.challenge.maxAttempts - fails);
}

function secondsLeftInMinute(now: Date): number {
  return 61 - now.getUTCSeconds();
}

// ---------- 工作量证明与出题 ----------

function powBits(policy: SiteRuntime['policy'], visitor: Visitor, level: 'silent' | 'light', ratio: number): number {
  let bits = level === 'light' ? policy.pow.baseBits + 2 : policy.pow.baseBits;
  // 被打的时候加难度：比例过半加到放大倍数对应的那一档，两成到一半加 1。
  if (ratio >= 0.5) bits += Math.min(4, Math.round(Math.log2(Math.max(2, policy.pow.attackMultiplier))));
  else if (ratio >= 0.2) bits += 1;
  if (visitor.mobile) bits = Math.min(bits, policy.pow.maxBitsMobile);
  return Math.max(8, Math.min(26, bits));
}

function powStep(rt: SiteRuntime, visitor: Visitor, level: 'silent' | 'light', ratio: number): ShieldStep {
  const bits = powBits(rt.policy, visitor, level, ratio);
  const binding = powBinding(rt.powKey, visitor.prefix, visitor.uaHash);
  return { status: 'pow', level, pow: { token: createPowChallenge({ key: rt.powKey, siteKey: rt.site.site_key, kind: level, binding, bits, ttlSec: 180 }), bits } };
}

export type IssuedPuzzle = { challenge: CaptchaChallenge; sealed: SealedPuzzle };

/**
 * auto 时的分配比例：滑块 30%、点字 30%、蓄力 20%、接力 10%、闪现 10%。
 * 理由：
 *   - 滑块和点字是基线，各留三成，保证绝大多数访客看到的还是熟悉的两道题；
 *   - 蓄力题是唯一完全不依赖客户端时钟的题，但触屏和慢网络更吃时间精度，维持两成；
 *   - 接力题每步都要重新看图、错误相乘，对 1 秒档代理更贵，但它每题要两三次往返，慢网络体验差一些，先给一成；
 *   - 闪现题要凭记忆、读屏用户做不了，是最容易误伤的一类，给一成就够收集数据，站长可以关掉。
 * 这一组数字要和测试里的分布对上（见 test/shield.test.ts 的「自动出题」用例）。
 */
const AUTO_SHARE: Record<CaptchaKind, number> = { slider: 0.3, 'click-text': 0.3, hold: 0.2, chain: 0.1, flash: 0.1 };

/** 按权重随机排一个不重复的顺序（不放回抽样）。 */
function weightedOrder(shares: Record<CaptchaKind, number>, random: () => number = Math.random): CaptchaKind[] {
  const left = (Object.entries(shares) as Array<[CaptchaKind, number]>).filter(([, w]) => w > 0);
  const out: CaptchaKind[] = [];
  while (left.length > 0) {
    const total = left.reduce((sum, [, w]) => sum + w, 0);
    let pick = random() * total;
    let index = left.length - 1;
    for (const [i, [, w]] of left.entries()) {
      pick -= w;
      if (pick <= 0) {
        index = i;
        break;
      }
    }
    out.push(left[index]![0]);
    left.splice(index, 1);
  }
  return out;
}

/** 出一道交互题。想出的那种题素材不够、或者站点关掉了那种题时，换另一种。都没有就返回 null。 */
export function issueInteractive(rt: SiteRuntime, deps: EngineDeps, visitor: Visitor, now: Date, requested?: ChallengeKindParam, action?: string): IssuedPuzzle | null {
  const binding = powBinding(rt.powKey, visitor.prefix, visitor.uaHash);
  // 蓄力、接力、闪现都不需要素材；滑块和点字素材不够时会返回 null，走 fallback。
  const makers: Record<CaptchaKind, () => IssuedPuzzle | null> = {
    slider: () => issueSlider(deps.pack, rt.puzzleKey, binding, now),
    'click-text': () => issueClickText(deps.pack, rt.puzzleKey, binding, now),
    hold: () => issueHold(rt.puzzleKey, binding, now),
    chain: () => issueChain(deps.pack, rt.puzzleKey, binding, now),
    flash: () => issueFlash(deps.pack, rt.puzzleKey, binding, now, rt.policy.challenge.flashHintMs),
  };
  // 三个开关默认都开（老策略里没有这几个字段时也当成开）。
  const allowed = (kind: CaptchaKind): boolean =>
    kind === 'hold' ? rt.policy.challenge.allowHold !== false : kind === 'chain' ? rt.policy.challenge.allowChain !== false : kind === 'flash' ? rt.policy.challenge.allowFlash !== false : true;
  const want = requested && requested !== 'auto' ? requested : rt.policy.challenge.interactiveType;
  // 站点关掉某种题时，就算客户端点名要它也回到自动分配（别让它变成一个绕开关的入口）。
  const effective = want !== 'auto' && !allowed(want) ? 'auto' : want;
  const order = effective === 'auto' ? weightedOrder(AUTO_SHARE) : [effective, ...weightedOrder(AUTO_SHARE)];
  for (const kind of order) {
    if (!allowed(kind)) continue;
    const made = makers[kind]();
    if (made) return withAction(made, action, rt.puzzleKey);
  }
  return null;
}

/** 蓄力题事件的上报值。字段是客户端给的，全部要重新校验。 */
interface HoldEventInput {
  step: number;
  seq: number;
  at: number;
  down: number | null;
}

function normalizeHoldEvent(raw: unknown): HoldEventInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as { step?: unknown; seq?: unknown; at?: unknown; down?: unknown };
  const positiveInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10 ? v : null);
  const step = positiveInt(o.step);
  const seq = positiveInt(o.seq);
  if (step === null || seq === null) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at)) return null;
  const down = typeof o.down === 'number' && Number.isFinite(o.down) ? Math.round(o.down) : null;
  return { step, seq, at: Math.round(o.at), down };
}

export interface BlockedStep {
  status: 'blocked';
  message: string;
  retryAfterSec?: number;
}

export function blockedStep(message: string, now: Date, retryAfterSec = secondsLeftInMinute(now)): BlockedStep {
  return { status: 'blocked', message, retryAfterSec };
}

function interactiveStep(issued: IssuedPuzzle | null, now: Date): ShieldStep {
  return issued ? { status: 'interactive', challenge: issued.challenge } : blockedStep(MESSAGES.unavailable, now);
}

function blockMessage(reasons: string[]): string {
  if (reasons.includes('R_IP_BLOCKLIST') || reasons.includes('R_ASN_BLOCKLIST') || reasons.includes('R_RULE_MATCH')) return MESSAGES.blocklisted;
  if (reasons.includes('R_RATE_IP') || reasons.includes('R_RATE_PREFIX') || reasons.includes('R_RATE_PATH')) return MESSAGES.rateLimited;
  if (reasons.includes('R_CHALLENGE_EXHAUSTED')) return MESSAGES.exhausted;
  if (reasons.includes('R_POW_REPLAY')) return MESSAGES.replay;
  if (reasons.includes('R_SCORE_BLOCK')) return MESSAGES.automation;
  return MESSAGES.policy;
}

// ---------- 客户端上报的信号 ----------

function clientSignals(visitor: Visitor, body: { env?: unknown; behavior?: unknown; touch?: boolean }, interactive: boolean, opts: { withBehavior: boolean }): Signal[] {
  const env = evaluateEnvSignals(body.env === undefined ? null : normalizeEnvReport(body.env), visitor.ua).signals;
  if (!opts.withBehavior) return env;
  const touch = body.touch === true || visitor.mobile;
  const behavior = evaluateBehaviorSignals(body.behavior === undefined ? null : normalizeBehavior(body.behavior), { touchDevice: touch, interactive });
  return [...env, ...behavior];
}

export function scoreOfSignals(signals: Signal[]): number {
  return Math.max(0, Math.min(100, signals.reduce((sum, s) => sum + (s.hit ? s.weight : 0), 0)));
}

// ---------- 请求本身的评分 ----------

export interface Judgment {
  action: Action;
  score: number;
  reasons: string[];
  level: ClearanceLevel | null;
  signals: Signal[];
  stages: Stage[];
  listHit: ListEntryDto | null;
  rule: PathRule | null;
  /** 命中的自定义规则（没有就是 null）。命中哪条、命中哪些条件都记在事件里。 */
  customRule: RuleMatch | null;
  token: TokenCheck | null;
  tokenClaims: ClearanceClaims | null;
  searchBotVerified: boolean;
}

export interface JudgeOptions {
  /** 本分钟已经发生的次数。不传表示不查速率。 */
  rate?: { ip: number; prefix: number; token: number | null };
  token?: TokenCheck | null;
  rule?: PathRule | null;
  /** 调用方已经匹配好的自定义规则（嵌入式防护盾按页面地址判，和接口地址不同）。不传就按访客路径现算。 */
  customRule?: RuleMatch | null;
  mode: SiteMode;
  /** 调用方已经算好的其它信号（比如客户端上报的环境信息），一起折算进风险分。 */
  extraSignals?: Signal[];
  /** 判定用的「现在」。不传就取当前时间。跨站信誉的窗口按它算。 */
  now?: Date;
}

/**
 * 给一个请求下结论。顺序：名单 → 自定义规则 → 路径规则 → 令牌 → 请求头与速率的信号 → 折算成处置。
 * 名单和规则的「拒绝」是硬性结论，不看评分；「放行」也是。
 * 自定义规则命中第一条就定下来，后面的规则不看；pass/skip 直接放行，challenge 至少交互验证。
 */
export async function judge(rt: SiteRuntime, visitor: Visitor, opts: JudgeOptions, deps: Pick<EngineDeps, 'searchBotVerified' | 'reputation'>): Promise<Judgment> {
  const stages: Stage[] = [];
  const signals: Signal[] = [...(opts.extraSignals ?? [])];
  const hardBlock = (reason: string, stage: Stage, extra: Signal[], listHit: ListEntryDto | null, rule: PathRule | null, customRule: RuleMatch | null = null): Judgment => {
    stages.push(stage);
    return { action: 'block', score: 100, reasons: [reason], level: null, signals: [...signals, ...extra], stages, listHit, rule, customRule, token: null, tokenClaims: null, searchBotVerified: false };
  };

  stages.push({ stage: 'identity', verdict: 'pass', summary: [visitor.ip ?? '认不出访客 IP', visitor.ja3 ? `TLS 指纹 ${visitor.ja3.slice(0, 12)}` : '没有 TLS 指纹'].join(' · ') });

  const list = matchList(rt, visitor);
  if (list?.action === 'block') {
    const detail = `${list.selectorType} ${list.selectorValue}`;
    return hardBlock(listReason(list), { stage: 'lists', verdict: 'block', summary: `命中封禁名单：${detail}` }, [signal('list.block', 100, true, detail)], list, null);
  }
  stages.push({ stage: 'lists', verdict: list ? 'pass' : 'skip', summary: list ? `命中白名单：${list.selectorType} ${list.selectorValue}` : undefined });

  // 自定义规则：排在名单之后（名单的封禁优先）、阈值评分之前。命中第一条就不再往下看。
  const customRule = opts.customRule !== undefined ? opts.customRule : matchSiteRules(rt, visitor);
  if (customRule?.action === 'block') {
    const detail = describeRuleHit(customRule);
    return hardBlock('R_RULE_MATCH', { stage: 'rules', verdict: 'block', summary: `命中自定义规则：${detail}` }, [signal('rule', 100, true, detail)], list, null, customRule);
  }
  if (customRule) {
    const detail = describeRuleHit(customRule);
    // pass 和 skip 在这里都已经按「放行」处理：skip 的「连令牌都不要求」由入口直接回源/发令牌，判定层面同样是放行。
    stages.push({ stage: 'rules', verdict: customRule.action === 'challenge' ? 'challenge' : 'pass', summary: `命中自定义规则：${detail}，处置：${RULE_ACTION_LABEL[customRule.action]}` });
    signals.push(signal('rule', 0, false, detail));
  } else {
    stages.push({ stage: 'rules', verdict: 'skip', summary: '没有命中自定义规则' });
  }

  const rule = opts.rule ?? null;
  if (rule?.action === 'block') {
    const detail = `${rule.match.type} ${rule.match.value}`;
    return hardBlock('R_PATH_RULE_BLOCK', { stage: 'rules', verdict: 'block', summary: `命中拒绝规则：${detail}` }, [signal('path', 100, true, detail)], list, rule, customRule);
  }
  stages.push({ stage: 'rules', verdict: rule && rule.action !== 'allow' ? 'challenge' : rule ? 'pass' : 'skip', summary: rule ? `路径规则 ${rule.match.type} ${rule.match.value}：${rule.action === 'allow' ? '放行' : rule.action === 'light' || rule.action === 'interactive' ? `至少 ${LEVEL_LABEL[rule.action]}级验证` : rule.action}` : undefined });

  let tokenClaims: ClearanceClaims | null = null;
  const token = opts.token ?? null;
  if (token) {
    if (token.result.ok) {
      const c = token.result.claims;
      tokenClaims = { lvl: c.lvl, jti: c.jti, iat: c.iat, exp: c.exp, orig: c.orig };
      stages.push({ stage: 'token', verdict: 'pass', summary: `通行令牌有效，验证等级 ${c.lvl}` });
    } else {
      stages.push({ stage: 'token', verdict: 'fail', summary: token.result.reason === 'expired' ? '通行令牌已过期' : token.result.reason === 'binding' ? '网段或浏览器变了，令牌不再适用' : '令牌签名不对' });
      // 过期、换网段都是正常现象，不扣分；签名不对说明令牌是伪造的。
      if (token.result.reason === 'invalid') signals.push(signal('token.invalid', 25, true, '令牌签名不对'));
    }
  } else {
    stages.push({ stage: 'token', verdict: 'skip', summary: '没有通行令牌' });
  }

  let searchBotVerified = false;
  if (/bot|spider|slurp/i.test(visitor.ua) && rt.policy.searchEngineBots === 'allow-verified' && visitor.ip) {
    searchBotVerified = await deps.searchBotVerified(visitor.ip, visitor.ua);
    if (searchBotVerified) stages.push({ stage: 'identity', verdict: 'pass', summary: '反向 DNS 验证通过，是搜索引擎蜘蛛' });
  }

  signals.push(
    ...evaluateServerSignals(
      { path: visitor.path, query: visitor.query, ua: visitor.ua, ja3: visitor.ja3, accept: visitor.accept, acceptLanguage: visitor.acceptLanguage, secChUa: visitor.secChUa, secFetchMode: visitor.secFetchMode },
      {
        honeypotPaths: rt.policy.waf.honeypotPaths,
        ja3Blocked: [...DEFAULT_TOOL_JA3, ...rt.lists.filter((l) => l.action === 'block' && l.selectorType === 'ja3').map((l) => l.selectorValue.toLowerCase())],
        rate: opts.rate,
        limits: { perIpPerMinute: rt.policy.rateLimits.perIpPerMinute, perTokenPerMinute: rt.policy.rateLimits.perTokenPerMinute },
        hasClearance: tokenClaims !== null,
        searchBotVerified,
      },
    ),
    // 公开名单（数据中心/云厂商、Tor 出口、扫描器 UA）和网络层请求头指纹（顺序 + 缺头）。
    // 两项都是只加分的便宜信号：单独到不了拒绝阈值，和其它信号叠起来才有处置。
    ...networkSignals(visitor),
    ...reputationSignals(reputationOf(deps, visitor, opts.now ?? new Date()), { requestThreshold: rt.policy.challenge.takePer10Min ?? REP_REQUEST_THRESHOLD }),
  );

  // 自定义规则的 challenge 至少要求交互验证；pass / skip 直接放行，不再看阈值分。
  const minLevel: ClearanceLevel | null =
    opts.mode === 'emergency'
      ? 'interactive'
      : customRule?.action === 'challenge'
        ? 'interactive'
        : rule && (rule.action === 'light' || rule.action === 'interactive')
          ? rule.action
          : null;
  const d = decide({
    signals,
    thresholds: rt.policy.thresholds,
    minLevel,
    clearance: tokenClaims ? { level: tokenClaims.lvl } : null,
    hard:
      list?.action === 'allow'
        ? { action: 'allow', reason: 'R_ALLOW_LISTED' }
        : customRule && (customRule.action === 'pass' || customRule.action === 'skip')
          ? { action: 'allow', reason: 'R_RULE_MATCH' }
          : rule?.action === 'allow'
            ? { action: 'allow', reason: 'R_PATH_RULE_ALLOW' }
            : null,
  });
  let action = d.action;
  let reasons = d.reasons;
  let level = d.level;
  // 命中自定义规则就要能从事件里看出来，不管是拒绝、要求验证还是放行：原因码统一是 R_RULE_MATCH，
  // 具体是哪条规则、命中哪些条件在同一次判定详情的 rule 信号里。
  if (customRule && !reasons.includes('R_RULE_MATCH')) reasons = ['R_RULE_MATCH', ...reasons];
  if (searchBotVerified && action !== 'block') {
    action = 'allow';
    reasons = ['R_SEARCH_BOT_VERIFIED'];
    level = null;
  }
  stages.push({ stage: 'scoring', verdict: action === 'block' ? 'block' : action === 'pass' || action === 'allow' ? 'pass' : 'challenge', summary: `风险分 ${d.score}，处置：${ACTION_LABEL[action]}` });
  if (level) stages.push({ stage: 'challenge', verdict: 'challenge', summary: `需要${LEVEL_LABEL[level]}验证` });
  return { action, score: d.score, reasons, level, signals, stages, listHit: list, rule, customRule, token, tokenClaims, searchBotVerified };
}

// ---------- 把处置变成下一步 ----------

/** 根据结论发给脚本下一步。通过就发令牌，要验证就出题，拒绝就给一句说明。 */
export function stepFromAction(rt: SiteRuntime, deps: EngineDeps, visitor: Visitor, j: Judgment, now: Date): { step: ShieldStep; issued?: IssuedPuzzle } {
  const nowSec = Math.floor(now.getTime() / 1000);
  switch (j.action) {
    case 'allow':
    case 'pass': {
      const level: ClearanceLevel = j.action === 'allow' ? 'interactive' : j.tokenClaims?.lvl ?? 'silent';
      const issued = issueClearance(rt, visitor, level, nowSec, j.tokenClaims ? { jti: j.tokenClaims.jti, orig: j.tokenClaims.orig ?? j.tokenClaims.iat } : undefined);
      return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level } };
    }
    case 'silent':
    case 'light':
      return { step: powStep(rt, visitor, j.action, deps.attackRatio(rt.site.id)) };
    case 'interactive': {
      const issued = issueInteractive(rt, deps, visitor, now);
      return issued ? { step: interactiveStep(issued, now), issued } : { step: interactiveStep(null, now) };
    }
    default:
      return { step: blockedStep(blockMessage(j.reasons), now) };
  }
}

// ---------- 接口类入口的前置检查 ----------

interface Precheck {
  step: ShieldStep;
  reasons: string[];
  signals: Signal[];
  stages: Stage[];
}

/**
 * 接口类入口（嵌入式脚本、人机验证组件）共用的前置检查：封禁名单 + 接口速率 + 取题速率。
 * issue 为 true 表示这次调用会出一道题（取题数另外计）。返回 null 表示可以继续。
 */
async function precheck(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, now: Date, opts: { issue: boolean }): Promise<Precheck | null> {
  const stages: Stage[] = [];
  const list = matchList(rt, visitor);
  if (list?.action === 'block') {
    const detail = `${list.selectorType} ${list.selectorValue}`;
    stages.push({ stage: 'lists', verdict: 'block', summary: `命中封禁名单：${detail}` });
    return { step: blockedStep(MESSAGES.blocklisted, now), reasons: [listReason(list)], signals: [signal('list.block', 100, true, detail)], stages };
  }
  stages.push({ stage: 'lists', verdict: list ? 'pass' : 'skip', summary: list ? '命中白名单' : undefined });
  // 白名单是「完全信任」：不参与连错拦截、限流，也不再看后面的评分（站长把某个 IP/网段加白，就是不想让它被验证挡）。
  // 以前这里只是记一句「命中白名单」就往下走，结果加白的 IP 连错几次照样被 10 分钟拦掉。
  if (list?.action === 'allow') return null;

  const keys = rateKeys(visitor);
  const blockMinutes = failBlockMinutes(rt);
  const failAt = failWindowStart(now, blockMinutes);
  const [counts, priorFails] = await Promise.all([bumpRates(deps.db, rt.site.id, [keys.api, keys.prefix, ...(opts.issue ? [keys.challenge] : [])], now), readRates(deps.db, rt.site.id, [keys.fail], failAt)]);
  const limits = rt.policy.rateLimits;
  const apiCount = counts[keys.api] ?? 0;
  const prefixCount = counts[keys.prefix] ?? 0;
  const challengeCount = counts[keys.challenge] ?? 0;
  // 连错到上限的访客，在限流时长之内不再给题。拦截标记带着到期时间；没设限流时长的话，只看计数窗。
  const fails = priorFails[keys.fail] ?? 0;
  const blockedSec = await blockedFor(deps.db, failBlockKey(visitor), now);
  if (blockedSec > 0 || attemptsLeft(fails, rt) === 0) {
    let wait = blockedSec;
    if (wait === 0 && blockMinutes > 0) {
      await blockUntil(deps.db, failBlockKey(visitor), rt.site.id, new Date(now.getTime() + blockMinutes * 60_000));
      wait = blockMinutes * 60;
    }
    if (wait === 0) wait = secondsLeftInMinute(now);
    stages.push({ stage: 'rate', verdict: 'block', summary: `连错到上限（${fails} 次），${wait > 90 ? `${Math.ceil(wait / 60)} 分钟` : `${wait} 秒`}内不能再验证` });
    return { step: blockedStep(exhaustedMessage(wait), now, wait), reasons: ['R_CHALLENGE_EXHAUSTED'], signals: [], stages };
  }
  const signals = [
    signal('rate.ip', 45, apiCount > limits.perIpPerMinute, `验证接口本分钟 ${apiCount} 次，上限 ${limits.perIpPerMinute}`),
    signal('rate.prefix', 25, prefixCount > limits.perIpPerMinute * 5, `这个网段本分钟 ${prefixCount} 次`),
    // 公开名单和网络层指纹：这里只在被拒绝的事件里带上（给事后排查看），不参与这里的判定。
    ...networkSignals(visitor),
  ];
  if (apiCount > limits.perIpPerMinute || prefixCount > limits.perIpPerMinute * 5) {
    stages.push({ stage: 'rate', verdict: 'block', summary: signals.find((s) => s.hit)?.detail });
    return { step: blockedStep(MESSAGES.rateLimited, now), reasons: ['R_RATE_IP'], signals, stages };
  }
  if (challengeCount > limits.challengePerIpPerMinute) {
    const detail = `取题本分钟 ${challengeCount} 次，上限 ${limits.challengePerIpPerMinute}`;
    stages.push({ stage: 'rate', verdict: 'block', summary: detail });
    return { step: blockedStep(MESSAGES.rateLimited, now), reasons: ['R_RATE_IP'], signals: [signal('rate.ip', 45, true, detail)], stages };
  }
  stages.push({ stage: 'rate', verdict: 'pass' });
  return null;
}

// ---------- 嵌入式防护盾 ----------

/** 脚本一加载就调这个。返回下一步要做什么。 */
export async function beginShield(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: { env?: unknown; page?: string; token?: string }, now = new Date()): Promise<Outcome> {
  const policy = rt.policy;
  const page = body.page?.slice(0, 2048) || '/';
  const nowSec = Math.floor(now.getTime() / 1000);

  // 站点关了防护：不验证，直接发令牌，网站那边的中间件照样能校验通过。
  if (policy.mode === 'off') {
    const issued = issueClearance(rt, visitor, 'silent', nowSec);
    return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level: 'silent' }, event: { mode: 'off', kind: 'request', action: 'allow', reasons: ['R_LOW_RISK'], score: 0, path: page, hasToken: false, trace: makeTrace([{ stage: 'bypass', verdict: 'skip', summary: '站点防护已关闭' }], []) } };
  }

  // 自定义规则按「页面地址」判（接口地址对站长没有意义）。skip 直接放行：不验证、不记录、连令牌都不要求，
  // 和整站代理里的 bypass 一致，所以这里也不写事件。
  // 观察模式不套规则：那里只记录不处置，规则命中就没有意义（整站代理的观察模式会把「本来会怎样」记进事件）。
  const enforcing = policy.mode === 'protect' || policy.mode === 'emergency';
  const siteRule = enforcing ? matchSiteRules(rt, visitor, page) : null;
  if (siteRule?.action === 'skip') {
    const issued = issueClearance(rt, visitor, 'silent', nowSec);
    return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level: 'silent' } };
  }

  const pre = await precheck(deps, rt, visitor, now, { issue: true });
  if (pre) return { step: pre.step, why: 'blocked', event: { mode: policy.mode, kind: 'request', action: 'block', reasons: pre.reasons, score: 100, path: page, hasToken: false, trace: makeTrace(pre.stages, pre.signals) } };

  // 路径规则（以及它自带的每分钟每 IP 上限）也按页面地址判。
  const pathHit = enforcing ? matchPathRule(rt, visitor, page) : null;
  if (pathHit?.rule.action === 'bypass') {
    const issued = issueClearance(rt, visitor, 'silent', nowSec);
    return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level: 'silent' } };
  }
  let pathRule = pathHit?.rule ?? null;
  if (pathHit) {
    const limited = await checkPathRuleRate(deps.db, rt.site.id, visitor, pathHit, now);
    if (limited?.exceeded) {
      if (limited.action === 'bypass') {
        const issued = issueClearance(rt, visitor, 'silent', nowSec);
        return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level: 'silent' } };
      }
      if (limited.action === 'block') {
        const detail = `${pathHit.rule.match.type} ${pathHit.rule.match.value} 本分钟 ${limited.count} 次，上限 ${limited.limit}`;
        return {
          step: blockedStep(MESSAGES.rateLimited, now),
          why: 'blocked',
          event: { mode: policy.mode, kind: 'request', action: 'block', reasons: ['R_RATE_PATH'], score: 100, path: page, hasToken: false, trace: makeTrace([{ stage: 'rate', verdict: 'block', summary: detail }], [signal('rate.path', 100, true, detail)]) },
        };
      }
      // 其余动作（light / interactive / allow）当作这条路径规则本身的动作来处理，后面照常判分。
      pathRule = { ...pathHit.rule, action: limited.action };
    }
  }

  const token = checkClearance(rt, visitor, body.token, nowSec);
  let rate: JudgeOptions['rate'];
  if (token?.result.ok) {
    const withToken = rateKeys(visitor, token.result.claims.jti);
    const count = (await bumpRates(deps.db, rt.site.id, [withToken.token!], now))[withToken.token!];
    rate = { ip: 0, prefix: 0, token: count ?? 0 };
  }
  // 取题速率（10 分钟窗口，跨站点）：先加分再拒绝。见 takeRateInfo 的注释。
  const takeRate = takeRateInfo(rt, deps, visitor, now);
  if (takeRate.block) {
    const detail = `10 分钟内已经取了 ${takeRate.count} 道题，超过上限 ${takeRate.limit} 的两倍`;
    return {
      step: blockedStep(MESSAGES.rateLimited, now),
      why: 'blocked',
      event: { mode: policy.mode, kind: 'request', action: 'block', reasons: ['R_RATE_IP'], score: 100, path: page, hasToken: false, trace: makeTrace([{ stage: 'rate', verdict: 'block', summary: detail }], [signal('rate.take', 30, true, detail)]) },
    };
  }
  const takeSignal = takeRate.escalate ? [signal('rate.take', 30, true, `10 分钟内已经取了 ${takeRate.count} 道题（上限 ${takeRate.limit}），提高验证难度`)] : [];
  const j = await judge(rt, visitor, { rate, token, rule: pathRule, customRule: siteRule, mode: policy.mode, now, extraSignals: [...clientSignals(visitor, { env: body.env }, false, { withBehavior: false }), ...takeSignal] }, deps);
  const { step } = stepFromAction(rt, deps, visitor, j, now);
  return {
    step,
    event: { mode: policy.mode, kind: 'request', action: j.action, reasons: j.reasons, score: j.score, path: page, hasToken: token?.result.ok === true, trace: makeTrace(j.stages, j.signals) },
  };
}

/** 脚本交卷：工作量的解，或交互题的答案。 */
export async function verifyShield(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: ShieldVerifyBody, now = new Date()): Promise<Outcome> {
  const policy = rt.policy;
  const nowSec = Math.floor(now.getTime() / 1000);
  const pre = await precheck(deps, rt, visitor, now, { issue: false });
  if (pre) return { step: pre.step, why: 'blocked', event: { mode: policy.mode, kind: 'request', action: 'block', reasons: pre.reasons, score: 100, hasToken: false, trace: makeTrace(pre.stages, pre.signals) } };

  if (body.challengeId) {
    return verifyPuzzle(deps, rt, visitor, { challengeId: body.challengeId, answer: body.answer, trail: body.trail, clicks: body.clicks, readyAt: body.readyAt, touch: body.touch, keyboard: body.keyboard, hold: body.hold, step: body.step, env: body.env, behavior: body.behavior }, { now, nowSec, captcha: false });
  }

  // ---- 工作量证明 ----
  if (!body.pow) return { step: powStep(rt, visitor, 'silent', deps.attackRatio(rt.site.id)) };
  const binding = powBinding(rt.powKey, visitor.prefix, visitor.uaHash);
  const result = verifyPowSolution({ token: body.pow.token, counter: body.pow.counter, key: rt.powKey, binding, now: nowSec });
  const kind: 'silent' | 'light' = result.ok && result.challenge.k === 'light' ? 'light' : 'silent';
  const ms = normalizeBehavior(body.behavior).durationMs;
  const keys = rateKeys(visitor);

  if (!result.ok) {
    const fails = (await bumpRates(deps.db, rt.site.id, [keys.fail], now))[keys.fail] ?? 0;
    noteReputationFailure(deps, visitor, now);
    const sig = [signal(`pow.${result.reason}`, 50, true, `工作量证明没通过：${POW_REASON_LABEL[result.reason] ?? result.reason}`)];
    const stages: Stage[] = [{ stage: 'challenge', verdict: 'fail', summary: sig[0]!.detail }];
    const base: EventInput = { mode: policy.mode, kind: 'challenge', action: 'challenge', reasons: ['R_POW_INVALID'], score: 30, hasToken: false, challenge: { type: kind, outcome: 'failed', ms, attempts: fails }, trace: makeTrace(stages, sig) };
    if (attemptsLeft(fails, rt) === 0) return { step: blockedStep(MESSAGES.exhausted, now), why: 'blocked', event: { ...base, reasons: ['R_CHALLENGE_EXHAUSTED'], score: 60 } };
    // 过期、难度不够、绑定不符都重新出一题，让脚本接着做。
    return { step: powStep(rt, visitor, kind, deps.attackRatio(rt.site.id)), why: 'expired', event: { ...base, challenge: { ...base.challenge!, outcome: result.reason === 'expired' ? 'timeout' : 'failed' } } };
  }
  if (!(await consumeChallenge(deps.db, `pow:${result.challenge.n}`, rt.site.id, new Date(result.challenge.e * 1000)))) {
    return { step: blockedStep(MESSAGES.replay, now), why: 'blocked', event: { mode: policy.mode, kind: 'challenge', action: 'challenge', reasons: ['R_POW_REPLAY'], score: 70, hasToken: false, challenge: { type: kind, outcome: 'failed', ms }, trace: makeTrace([{ stage: 'challenge', verdict: 'fail', summary: '这个解已经用过一次' }], [signal('pow.replay', 50, true, '重复提交')]) } };
  }

  const client = clientSignals(visitor, body, false, { withBehavior: true });
  const score = scoreOfSignals(client);
  const reasons = reasonsFor(client);
  const t = policy.thresholds;
  const passed: EventInput = { mode: policy.mode, kind: 'challenge', action: 'challenge', reasons, score, hasToken: false, challenge: { type: kind, outcome: 'passed', ms }, trace: makeTrace([{ stage: 'challenge', verdict: 'pass', summary: `工作量证明通过（${result.bits} 位），客户端信号风险分 ${score}` }], client) };
  if (score >= t.block) return { step: blockedStep(MESSAGES.automation, now), why: 'blocked', event: { ...passed, reasons: reasonsFor(client, ['R_SCORE_BLOCK']), challenge: { type: kind, outcome: 'failed', ms } } };
  if (score >= t.interactive) {
    const issued = issueInteractive(rt, deps, visitor, now);
    return { step: interactiveStep(issued, now), event: passed };
  }
  if (score >= t.light && kind === 'silent') return { step: powStep(rt, visitor, 'light', deps.attackRatio(rt.site.id)), event: passed };
  const issuedToken = issueClearance(rt, visitor, kind, nowSec);
  return { step: { status: 'pass', token: issuedToken.token, expiresAt: issuedToken.expiresAt, level: kind }, event: passed };
}

// ---------- 交互题的判分 ----------

interface PuzzleContext {
  now: Date;
  nowSec: number;
  /** true：人机验证组件，发的是表单凭证；false：防护盾，发的是通行令牌。 */
  captcha: boolean;
}

/** 交互题交卷时客户端上报的字段。防护盾和人机验证组件共用。 */
export interface PuzzleAnswerBody {
  challengeId: string;
  answer: unknown;
  /** 滑块题：拖动的轨迹。点字题：指针在题面上的移动采样。 */
  trail?: unknown;
  /** 点字题：每次点击的时刻和位置（按点击顺序）、题目画好的时刻。 */
  clicks?: unknown;
  readyAt?: unknown;
  /** 用手指（防护盾和人机验证组件）或者键盘（组件）操作的。 */
  touch?: boolean;
  keyboard?: boolean;
  /** 蓄力题：这一次上报的是按下还是松开，以及客户端对时估计。 */
  hold?: unknown;
  /** 接力题：这一步是第几步。 */
  step?: unknown;
  env?: unknown;
  behavior?: unknown;
}

/**
 * 交互题的判分：先验题目的封印（没被改、没过期、没交过），再看答案和轨迹，
 * 最后合上客户端信号决定发令牌、换题还是拒绝。
 */
async function verifyPuzzle(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: PuzzleAnswerBody, ctx: PuzzleContext): Promise<Outcome> {
  const { now, nowSec, captcha } = ctx;
  const policy = rt.policy;
  const ms = normalizeBehavior(body.behavior).durationMs;
  const eventOf = (outcome: 'passed' | 'failed', reasons: string[], score: number, attempts: number, stages: Stage[], signals: Signal[]): EventInput => ({
    mode: policy.mode,
    kind: 'challenge',
    action: 'challenge',
    reasons,
    score,
    hasToken: false,
    challenge: { type: 'interactive', outcome, ms, attempts },
    trace: makeTrace(stages, signals),
  });
  const keys = rateKeys(visitor);
  // 失败计数按「限流时长」那样长的窗口累计；窗口的起点和计数清理的粒度（分钟）对得上。
  const failAt = failWindowStart(now, failBlockMinutes(rt));
  const noteFail = async (): Promise<number> => {
    // 跨站的信誉也记一笔：同一个访客在别的站点失败过，这里也算（见 reputation.ts）。
    noteReputationFailure(deps, visitor, now);
    return (await bumpRates(deps.db, rt.site.id, [keys.fail], failAt))[keys.fail] ?? 0;
  };
  const currentFails = async (): Promise<number> => (await readRates(deps.db, rt.site.id, [keys.fail], failAt))[keys.fail] ?? 0;
  /** 验证通过了：之前的失败不再累计，拦截标记也清掉。 */
  const forgive = async (): Promise<void> => {
    await clearRates(deps.db, rt.site.id, [keys.fail], failAt);
    // 信誉里的失败记录也清掉：一次连错不该让这个访客长期背标签。
    deps.reputation.forgive(reputationKeyOf(visitor));
  };
  const consumedKey = (n: string): string => (captcha ? 'cap:' : 'pz:') + n;

  const sealed = openPuzzle(body.challengeId, rt.puzzleKey);
  if (!sealed) {
    const fails = await noteFail();
    return puzzleFailure(deps, rt, visitor, now, { fails, reasons: ['R_INTERACTIVE_FAIL'], score: 40, stages: [{ stage: 'challenge', verdict: 'fail', summary: '题目无法识别或已被改动' }], signals: [], eventOf, why: 'invalid', captcha });
  }
  if (sealed.exp <= nowSec) {
    // 题目过期不算访客的失败，换一道就行。
    return puzzleFailure(deps, rt, visitor, now, { fails: await currentFails(), reasons: ['R_POW_INVALID'], score: 20, stages: [{ stage: 'challenge', verdict: 'fail', summary: '题目过期了' }], signals: [], eventOf, why: 'expired', captcha, kind: kindOf(sealed) });
  }
  if (sealed.bind !== powBinding(rt.powKey, visitor.prefix, visitor.uaHash)) {
    return { step: blockedStep(MESSAGES.binding, now), why: 'blocked', event: eventOf('failed', ['R_POW_INVALID'], 60, 0, [{ stage: 'challenge', verdict: 'fail', summary: '题目的绑定值和当前访客对不上' }], []) };
  }
  if (!(await consumeChallenge(deps.db, consumedKey(sealed.n), rt.site.id, new Date(sealed.exp * 1000)))) {
    return { step: blockedStep(MESSAGES.replay, now), why: 'blocked', event: eventOf('failed', ['R_POW_REPLAY'], 70, 0, [{ stage: 'challenge', verdict: 'fail', summary: '这道题已经交过卷了' }], [signal('pow.replay', 50, true, '重复提交')]) };
  }

  // 题刚出就到：题目不可能被看到，更不可能做对。按设计直接判这一次失败（不是「过期」，过期是不算失败的）。
  // 下限按题型分开（见 shield-core 的 answerTiming.ts）：滑块 150 毫秒，点字 900 毫秒，闪现 提示时长 + 400 毫秒。
  // 蓄力题、接力题在下面的分支里逐个事件查（它们的「出题时刻」每一阶段都不一样）。
  const arrival = now.getTime();
  if (sealed.k !== 'hold' && sealed.k !== 'chain') {
    const floor = judgeAnswerFloor({ kind: sealed.k, issuedAt: sealed.iat, arrivedAt: arrival, ...(sealed.k === 'flash' ? { hintMs: sealed.hintMs } : {}) });
    if (!floor.ok) {
      const fails = await noteFail();
      return puzzleFailure(deps, rt, visitor, now, {
        fails,
        reasons: ['R_INTERACTIVE_FAIL'],
        score: 40,
        stages: [{ stage: 'challenge', verdict: 'fail', summary: `题刚出 ${floor.gapMs} 毫秒就交卷了（这种题至少要 ${floor.floorMs} 毫秒），题目还没有被人看过` }],
        signals: [signal('puzzle.early', 50, true, `出题后 ${floor.gapMs} 毫秒就交卷（这种题至少要 ${floor.floorMs} 毫秒）`)],
        eventOf,
        why: 'unhuman',
        captcha,
        kind: kindOf(sealed),
      });
    }
  }

  // 失败计数只在真失败时才加。这里先读出来，用来记「这是第几次尝试」。
  const priorFails = await currentFails();
  const client = clientSignals(visitor, body, true, { withBehavior: true });
  const extra: Signal[] = [];
  /**
   * 逐击上报的到达时刻和服务端记录的点击间隔对照（可选的证据，SDK 不上报就没有）。
   * 累计偏差超过容忍值记信号；超过两倍就按「点击时间对不上」直接判不像人——那是编出来的时间轴，不是网络抖动。
   */
  const tapEvidence = (clicks: readonly { t: number }[]): Signal | null => {
    const taps = deps.taps.take(sealed.n);
    if (taps.length === 0 || sealed.k === 'hold') return null;
    const cmp = compareClickArrivals(clicks, taps);
    if (!clickArrivalsSuspect(cmp, CLICK_SERVER_GAP_TOLERANCE_MS)) return null;
    const fake = cmp.deviationMs > CLICK_SERVER_GAP_TOLERANCE_MS * 2;
    if (fake) human = false;
    return signal('click.serverGap', 50, true, `${describeClickArrivals(cmp)}${fake ? '；偏差超过两倍容忍值，按「时间轴是编的」处理' : ''}`);
  };
  let ok = false;
  let human = true;
  let summary = '';
  if (sealed.k === 'hold') {
    const event = normalizeHoldEvent(body.hold);
    /** 蓄力题的失败：都算一次失败，换一道新的蓄力题（重新从头做三轮）。 */
    const failHold = async (key: string, text: string, why: PuzzleFailure): Promise<Outcome> => {
      const fails = await noteFail();
      return puzzleFailure(deps, rt, visitor, now, { fails, reasons: ['R_INTERACTIVE_FAIL'], score: 40, stages: [{ stage: 'challenge', verdict: 'fail', summary: text }], signals: [signal(key, 50, true, text)], eventOf, why, captcha, kind: 'hold' });
    };
    if (!event) return failHold('hold.seq', '没有上报按下/松开的事件', 'invalid');
    // 序号和轮次必须和封好的对上：还没轮到的事件（比如松开先到）直接拒。
    if (event.step !== sealed.step || event.seq !== sealed.seq) {
      const expect = sealed.phase === 'ready' ? '按下' : '松开';
      return failHold('hold.seq', `第 ${sealed.step} 轮应该先收到${expect}（第 ${sealed.seq} 个事件），收到的是第 ${event.step} 轮的第 ${event.seq} 个`, 'wrong');
    }
    // 客户端时间只做一致性核对：必须落在出题之后、到达之前。不用于判定。
    // 「按下的时刻」和「松开的时刻」都来自客户端同一个时钟，两者之间的先后不受对时误差影响，所以这里不给容差。
    const tooEarly = event.at < sealed.cstart - CLOCK_SLACK_MS;
    const fromFuture = event.at > arrival + CLOCK_SLACK_MS;
    const downBad = event.down !== null && (event.down < sealed.cstart - CLOCK_SLACK_MS || event.down > event.at + 1);
    if (tooEarly || fromFuture || downBad) {
      return failHold('hold.clock', `上报的时间对不上：${tooEarly ? '早于出题' : fromFuture ? '晚于到达' : '按下的时刻晚于松开'}（出题 ${sealed.cstart}，报的 ${event.at}${event.down === null ? '' : `/${event.down}`}，到达 ${arrival}）`, 'wrong');
    }
    if (arrival - sealed.iat < MIN_ANSWER_GAP_MS) {
      const what = sealed.phase === 'ready' ? '按下' : '松开';
      const since = sealed.phase === 'ready' ? '题刚出' : '刚按下';
      return failHold('hold.early', `${since} ${arrival - sealed.iat} 毫秒就${what}了（第 ${sealed.step} 轮）`, 'unhuman');
    }
    if (sealed.phase === 'ready') {
      // 按下记下了：换一份封印进入 armed 阶段，iat 就是这次请求的到达时刻（T_down）。
      // 不记事件：这一轮还没有结论，按「没通过」记会把通过率算错。
      const armed = armHold(sealed, rt.puzzleKey, now, event.at);
      return { step: { status: 'interactive', challenge: armed.challenge }, continued: true };
    }
    // armed：松开。只看两个服务端到达时刻，以及封好的运动参数。
    const lagMs = arrival - sealed.iat - (event.at - (sealed.dat ?? event.at));
    const windowMs = holdWindowMs({ mobile: visitor.mobile, touch: body.touch === true, lagMs });
    const judged = judgeHold({ track: sealed.track, downAt: sealed.iat, upAt: arrival, windowMs, minHoldMs: HOLD_MIN_HOLD_MS });
    const detail = `第 ${sealed.step}/${sealed.rounds} 轮：按住 ${Math.round(arrival - sealed.iat)} 毫秒，松手时指针${judged.offset >= 0 ? `在区内，离边 ${Math.round(judged.offset)} 像素` : `在区外 ${Math.round(-judged.offset)} 像素`}，观察窗口 ${windowMs} 毫秒`;
    if (!judged.ok) {
      const text = judged.why === 'short' ? `${detail}；按住不到 ${HOLD_MIN_HOLD_MS} 毫秒就松开了` : `${detail}；窗口里指针没有到过高亮区`;
      return failHold(judged.why === 'short' ? 'hold.short' : 'hold.miss', text, 'wrong');
    }
    if (sealed.step < sealed.rounds) {
      // 这一轮过了，还有下一轮：接着出下一轮的题，不算失败、也不记通过（三轮都过才有一次通过）。
      const next = nextHoldRound(sealed, rt.puzzleKey, now);
      return { step: { status: 'interactive', challenge: next.challenge }, continued: true };
    }
    // 三轮都过。后面的发令牌流程和别的题一样，这里只把结论填好。
    ok = true;
    human = true;
    summary = `${detail}；三轮都过`;
  } else if (sealed.k === 'chain') {
    // 接力：一步一个目标字。分三层判——有没有点击记录、是不是该答的那一步、时间对不对；
    // 三层都过了才轮到「点没点中」和「点得像不像人」。
    const normalized = normalizeClickTrail({ clicks: body.clicks, trail: body.trail, readyAt: body.readyAt });
    /** 接力的失败：都算一次失败，换一条新链（从第一步重新开始）。 */
    const failChain = async (key: string, text: string, why: PuzzleFailure): Promise<Outcome> => {
      const fails = await noteFail();
      return puzzleFailure(deps, rt, visitor, now, { fails, reasons: ['R_INTERACTIVE_FAIL'], score: 40, stages: [{ stage: 'challenge', verdict: 'fail', summary: text }], signals: [signal(key, 50, true, text)], eventOf, why, captcha, kind: 'chain' });
    };
    // 没有点击记录先判：和点字题一样按不像人处理。旧版脚本连 step 都没有，也走这一条，
    // 免得「少发一个字段」变成绕过整项检查的办法。
    if (!normalized) return failChain('click.trail', `${NO_CLICK_RECORD}（第 ${sealed.step} 步）`, 'unhuman');
    // 步骤必须和服务端下发的那一步对上：还没轮到的步骤提前到达、步骤乱序都直接拒，整条链作废。
    const step = typeof body.step === 'number' && Number.isFinite(body.step) ? Math.round(body.step) : null;
    if (step !== sealed.step) {
      return failChain('chain.step', `这一步应该是第 ${sealed.step} 步（共 ${sealed.steps} 步），收到的是${step === null ? '没报步骤' : `第 ${step} 步`}`, 'wrong');
    }
    const timing = judgeChainStepTiming({ issuedAt: sealed.iat, arrivedAt: arrival, deadline: sealed.deadline, step: sealed.step });
    if (timing.why === 'expired') {
      // 整条链超时：不算访客的失败，换一条新链（和蓄力题整链过期一样）。
      return puzzleFailure(deps, rt, visitor, now, { fails: await currentFails(), reasons: ['R_POW_INVALID'], score: 20, stages: [{ stage: 'challenge', verdict: 'fail', summary: `整条链超过 15 秒（第 ${sealed.step} 步到达时已经晚了 ${-timing.chainLeftMs} 毫秒）` }], signals: [], eventOf, why: 'expired', captcha, kind: 'chain' });
    }
    if (!timing.ok) {
      const text = `第 ${sealed.step}/${sealed.steps} 步：${timing.why === 'early' ? `题刚出 ${timing.stepMs} 毫秒就交卷了（第 ${sealed.step} 步至少要 ${answerFloorMs('chain', { step: sealed.step })} 毫秒）` : `这一步用了 ${timing.stepMs} 毫秒，超过 ${CHAIN_STEP_MAX_MS} 毫秒`}`;
      return failChain(timing.why === 'early' ? 'puzzle.early' : 'chain.slow', text, timing.why === 'early' ? 'unhuman' : 'too-slow');
    }
    const answer = normalizeClickAnswer(body.answer);
    if (answer.kind === 'points') {
      ok = firstClickMiss(answer.points, sealed.targets) === null;
      summary = ok ? `第 ${sealed.step}/${sealed.steps} 步点对了（到达用了 ${timing.stepMs} 毫秒）` : `第 ${sealed.step}/${sealed.steps} 步没有点在这个字上（点了 ${answer.points.length} 次）`;
    } else {
      // 旧版脚本上报的是格子的编号。
      ok = checkClickOrder(answer.ids, sealed.order);
      summary = ok ? `第 ${sealed.step}/${sealed.steps} 步点击正确` : `第 ${sealed.step}/${sealed.steps} 步点的不是这个字`;
    }
    if (!ok) extra.push(signal('click.wrong', 60, true, summary));
    // 怎么点的：和点字题同一套检查。每步只点一下，所以能查的只有反应时间（触屏连移动都不查）。
    const keyboard = body.keyboard === true && normalizeBehavior(body.behavior).key > 0;
    const touch = body.touch === true && (visitor.mobile || normalizeEnvReport(body.env).touch > 0);
    const trail = analyzeClickTrail(normalized, { touch, expected: answer.kind === 'points' ? answer.points.length : undefined });
    human = keyboard || trail.human;
    void recordClickTrailSample(deps.db, rt.site.id, {
      human,
      outcome: ok && human ? 'passed' : 'failed',
      ...clickTrailFeatures(normalized),
      touch,
      keyboard,
      reasons: [...trail.reasons, ...trail.notes],
    }).catch(() => undefined);
    if (!human) {
      extra.push(signal('click.trail', 50, true, trail.reasons.join('；')));
      summary += `；${trail.reasons.join('；')}`;
    }
    // 逐击上报的服务端到达时刻（SDK 不上报就没有）。
    const taps = tapEvidence(normalized.clicks);
    if (taps) {
      extra.push(taps);
      summary += `；${taps.detail ?? ''}`;
    }
    if (ok && human && sealed.step < sealed.steps) {
      // 这一步过了、还有下一步：由服务端下发下一步（换一套字、换一个新的一次性编号），不算失败、也不记通过。
      const next = nextChainStep(sealed, deps.pack, rt.puzzleKey, now);
      if (!next) return { step: blockedStep(MESSAGES.unavailable, now), why: 'blocked' };
      return { step: { status: 'interactive', challenge: next.challenge }, continued: true };
    }
  } else if (sealed.k === 'slider') {
    const x = typeof body.answer === 'number' ? body.answer : Number.NaN;
    ok = checkSlider(x, sealed.x, sealed.w);
    const trail = analyzeSliderTrail(normalizeTrail(body.trail), { touch: body.touch === true || visitor.mobile, moved: Number.isFinite(x) ? Math.abs(x) : 0 });
    // 用键盘（方向键）移过去的没有轨迹可查。这是给不方便用鼠标的人留的路。但「我用的是键盘」不能只凭客户端的一句话：
    // 要真有按键记录才认，否则程序带上这个标记就能跳过整项轨迹检查（点字题也是这么判的）。
    const keyboard = body.keyboard === true && normalizeBehavior(body.behavior).key > 0;
    human = keyboard || trail.human;
    const offset = Number.isFinite(x) ? Math.round(x - sealed.x) : null;
    summary = `落点偏差 ${offset ?? '?'} 像素，${ok ? '在容差内' : '超出容差'}`;
    if (!ok) extra.push(signal('slider.miss', 60, true, summary));
    if (!human) {
      extra.push(signal('trail.bot', 50, true, trail.reasons.join('；')));
      summary += `；${trail.reasons.join('；')}`;
    }
  } else {
    // 点字、闪现：都是「按顺序点在要的字上」+ 看点击方式。闪现多一条：提示消失 6 秒之后才交卷的直接拒。
    if (sealed.k === 'flash') {
      const late = judgeFlashTiming({ deadline: sealed.deadline, arrivedAt: arrival });
      if (!late.ok) {
        const fails = await noteFail();
        const text = `提示消失 ${late.lateMs} 毫秒之后才交卷（限 ${FLASH_ANSWER_MS / 1000} 秒）`;
        return puzzleFailure(deps, rt, visitor, now, { fails, reasons: ['R_INTERACTIVE_FAIL'], score: 40, stages: [{ stage: 'challenge', verdict: 'fail', summary: text }], signals: [signal('flash.late', 50, true, text)], eventOf, why: 'too-slow', captcha, kind: 'flash' });
      }
    }
    const answer = normalizeClickAnswer(body.answer);
    if (answer.kind === 'points') {
      // 新式答案：点击的坐标（题面的逻辑坐标）。逐个判断第 i 次点击有没有落在第 i 个要点的字上。
      const miss = Array.isArray(sealed.targets) ? firstClickMiss(answer.points, sealed.targets) : { index: -1, why: 'count' as const };
      ok = miss === null;
      summary = ok
        ? `每次点击都落在了要点的字上`
        : miss?.why === 'count'
          ? `点了 ${answer.points.length} 次，应该点 ${sealed.targets?.length ?? '?'} 次`
          : `第 ${(miss?.index ?? 0) + 1} 次点击没有落在要点的字上`;
    } else {
      // 旧版脚本上报的是格子的编号。
      ok = checkClickOrder(answer.ids, sealed.order);
      summary = ok ? '点击顺序正确' : '点击顺序不对';
    }
    if (!ok) extra.push(signal('click.wrong', 60, true, summary));
    // 怎么点的。答案靠看图认字就能拿到，光点对不够，还要看点得像不像人：反应时间、点击之间的移动、节奏。
    // 「用键盘点的」会跳过这项检查，「用手指点的」只查其中一部分，所以不能只凭客户端的一句话：
    // 键盘要有按键记录佐证，触屏要 UA 是手机、或者上报的触摸点数大于 0，否则程序只要带上这两个标记就能绕过去。
    const keyboard = body.keyboard === true && normalizeBehavior(body.behavior).key > 0;
    const touch = body.touch === true && (visitor.mobile || normalizeEnvReport(body.env).touch > 0);
    const normalized = normalizeClickTrail({ clicks: body.clicks, trail: body.trail, readyAt: body.readyAt });
    const trail = analyzeClickTrail(normalized, { touch, expected: answer.kind === 'points' ? answer.points.length : undefined });
    human = keyboard || trail.human;
    // 真人数据的采样：只记数值和结论（不记坐标、不记是哪个字），用来之后校准阈值。
    // 写失败不影响判定，所以吞掉错误。
    void recordClickTrailSample(deps.db, rt.site.id, {
      human,
      outcome: ok && human ? 'passed' : 'failed',
      ...clickTrailFeatures(normalized),
      touch,
      keyboard,
      reasons: [...trail.reasons, ...trail.notes],
    }).catch(() => undefined);
    const notes = [...trail.reasons, ...trail.notes].join('；');
    if (!human) {
      extra.push(signal('click.trail', 50, true, notes));
      summary += `；${notes}`;
    } else if (trail.notes.length > 0) {
      // 判定通过，但「点击间隔几乎一样」这类观察照记进事件，方便事后回看。
      extra.push(signal('click.trail', 0, false, trail.notes.join('；')));
    }
    // 逐击上报的服务端到达时刻（SDK 不上报就没有）：这是唯一一条服务端自己观测到的点击节奏。
    const taps = tapEvidence(normalized?.clicks ?? []);
    if (taps) {
      extra.push(taps);
      summary += `；${taps.detail ?? ''}`;
    }
    if (sealed.k === 'flash') {
      // 「再看一次」记在数据库里（每次一个一次性名额），这里把用了几次写进交卷事件：
      // 事件表的结果只有 passed/failed/timeout，没有「看了提示」这种中间状态，硬塞进任何一档都会把通过率算歪。
      const used = await revealSlotsUsed(deps, rt, sealed);
      if (used > 0) extra.push(signal('flash.reveal', 0, false, `提示看了 ${used} 次（每题最多 ${FLASH_MAX_REVEALS} 次）`));
    }
  }
  const signals = [...client, ...extra];
  const score = scoreOfSignals(signals);
  const stages: Stage[] = [{ stage: 'challenge', verdict: ok && human && score < policy.thresholds.block ? 'pass' : 'fail', summary: `${summary}；客户端信号风险分 ${score}` }];

  if (ok && human && score < policy.thresholds.block) {
    await forgive();
    const attempts = priorFails;
    if (captcha) {
      const issued = issueToken({ secret: rt.secret, type: 'captcha', siteKey: rt.site.site_key, level: 'interactive', ipPrefix: visitor.prefix, uaHash: visitor.uaHash, ttlSec: CAPTCHA_TTL_SEC, now: nowSec, kind: sealed.k, ...(sealed.a ? { act: sealed.a } : {}) });
      return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level: 'interactive' }, event: eventOf('passed', reasonsFor(client), score, attempts, stages, signals) };
    }
    const issued = issueClearance(rt, visitor, 'interactive', nowSec);
    return { step: { status: 'pass', token: issued.token, expiresAt: issued.expiresAt, level: 'interactive' }, event: eventOf('passed', reasonsFor(client), score, attempts, stages, signals) };
  }
  const why: PuzzleFailure = score >= policy.thresholds.block ? 'blocked' : ok ? 'unhuman' : 'wrong';
  const reasons = reasonsFor(signals, why === 'blocked' ? ['R_SCORE_BLOCK'] : ['R_INTERACTIVE_FAIL']);
  const fails = await noteFail();
  if (why === 'blocked') return { step: blockedStep(MESSAGES.automation, now), why, event: eventOf('failed', reasons, score, fails, stages, signals) };
  return puzzleFailure(deps, rt, visitor, now, { fails, reasons, score: 40, stages, signals, eventOf, why, captcha, kind: kindOf(sealed) });
}

/** 没通过：次数用尽就拒绝，否则换一道题再来。换的题和没过的那道是同一种（组件配置了点字就一直是点字）。 */
async function puzzleFailure(
  deps: EngineDeps,
  rt: SiteRuntime,
  visitor: Visitor,
  now: Date,
  input: { fails: number; reasons: string[]; score: number; stages: Stage[]; signals: Signal[]; eventOf: (outcome: 'passed' | 'failed', reasons: string[], score: number, attempts: number, stages: Stage[], signals: Signal[]) => EventInput; why: PuzzleFailure; captcha: boolean; kind?: ChallengeKindParam },
): Promise<Outcome> {
  const fails = Math.max(0, input.fails);
  const event = input.eventOf('failed', input.reasons, input.score, fails, input.stages, input.signals);
  if (attemptsLeft(fails, rt) === 0) {
    const reasons = ['R_CHALLENGE_EXHAUSTED'];
    // 连错到上限：记下这个访客到什么时候之前不能再验证。没设限流时长的话，只拒到当前这一分钟结束。
    const minutes = failBlockMinutes(rt);
    let wait = secondsLeftInMinute(now);
    if (minutes > 0) {
      await blockUntil(deps.db, failBlockKey(visitor), rt.site.id, new Date(now.getTime() + minutes * 60_000));
      wait = minutes * 60;
    }
    return { step: blockedStep(exhaustedMessage(wait), now, wait), why: 'blocked', event: { ...event, reasons } };
  }
  const issued = issueInteractive(rt, deps, visitor, now, input.kind);
  if (!issued) return { step: blockedStep(MESSAGES.unavailable, now), why: 'blocked', event };
  return { step: interactiveStep(issued, now), why: input.why, event };
}

/**
 * 「再看一次」的名额标记。每个名额一个一次性标记（键里带着题目编号和序号），
 * 存在 used_challenges 表里，跟着题目一起过期——不用另外建表和清理。
 */
function revealSlotKey(n: string, seq: number): string {
  return `rv:${n}:${seq}`;
}

/** 这道闪现题已经用掉几个「再看一次」名额。 */
async function revealSlotsUsed(deps: EngineDeps, rt: SiteRuntime, sealed: SealedFlash): Promise<number> {
  const ids = Array.from({ length: FLASH_MAX_REVEALS }, (_, i) => revealSlotKey(sealed.n, i + 1));
  return (await usedChallenges(deps.db, ids)).size;
}

/**
 * 闪现题「再看一次」。这不是交卷：只把「又看了一次提示」记在服务端，并回还剩几次。
 * 它不改 deadline（总时间预算不变），也不发凭证；客户端拿到回应之后自己再把提示显示 hintMs。
 *
 * seq 从 1 开始逐个递增：同一个 seq 重复发（网络重试）不再消耗名额；跳号（还没轮到）直接拒。
 * 这样「每题最多两次」既挡得住反复重看，又不会因为一次网络抖动把两次机会用光。
 */
export async function revealFlash(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: { challengeId: string; seq: number; env?: unknown; behavior?: unknown }, now = new Date()): Promise<{ result: FlashRevealResult }> {
  const pre = await precheck(deps, rt, visitor, now, { issue: false });
  if (pre) {
    const blocked = pre.reasons.some((r) => r === 'R_IP_BLOCKLIST' || r === 'R_ASN_BLOCKLIST' || r === 'R_JA3_TOOL' || r === 'R_CHALLENGE_EXHAUSTED' || r === 'R_SCORE_BLOCK');
    return { result: { error: blocked ? 'blocked' : 'rate-limited', ...(pre.step.status === 'blocked' && pre.step.retryAfterSec !== undefined ? { retryAfterSec: pre.step.retryAfterSec } : {}) } };
  }
  const sealed = openPuzzle(body.challengeId, rt.puzzleKey);
  if (!sealed || sealed.k !== 'flash') return { result: { error: 'invalid' } };
  const nowSec = Math.floor(now.getTime() / 1000);
  if (sealed.exp <= nowSec) return { result: { error: 'expired' } };
  if (sealed.bind !== powBinding(rt.powKey, visitor.prefix, visitor.uaHash)) return { result: { error: 'expired' } };
  const state = { revealsMax: FLASH_MAX_REVEALS, deadline: sealed.deadline };
  if (!judgeFlashTiming({ deadline: sealed.deadline, arrivedAt: now.getTime() }).ok) {
    return { result: { ...state, revealsLeft: 0, error: 'too-slow' } };
  }
  const used = await revealSlotsUsed(deps, rt, sealed);
  const left = Math.max(0, FLASH_MAX_REVEALS - used);
  const seq = Math.round(body.seq);
  if (!Number.isFinite(seq) || seq < 1 || seq > FLASH_MAX_REVEALS) return { result: { ...state, revealsLeft: left, error: 'invalid' } };
  // 同一个 seq 又来一次：不消耗名额，按当前状态回（幂等）。
  if (seq <= used) return { result: { ...state, revealsLeft: left } };
  // 跳号：还没轮到这一次。
  if (seq > used + 1) return { result: { ...state, revealsLeft: left, error: 'invalid' } };
  const claimed = await consumeChallenge(deps.db, revealSlotKey(sealed.n, seq), rt.site.id, new Date(sealed.exp * 1000));
  return { result: { ...state, revealsLeft: Math.max(0, FLASH_MAX_REVEALS - (claimed ? used + 1 : used)) } };
}

/** 把下一步翻译成人机验证组件的结果形态。 */
export function captchaResult(out: Outcome, maxAttempts: number): CaptchaVerifyResult {
  const { step, why, event } = out;
  if (step.status === 'pass') return { success: true, token: step.token, expiresAt: step.expiresAt };
  if (step.status === 'pow') return { success: false, error: 'invalid', attemptsLeft: 0 };
  const attempts = event?.challenge?.attempts;
  const left = attempts === undefined ? undefined : Math.max(0, maxAttempts - attempts);
  if (step.status === 'interactive') {
    // 多步题还没做完（蓄力题的第 1、2 轮、接力的下一步）：接着做下一阶段，不报错误码、不扣次数。
    if (out.continued) return { success: false, next: step.challenge, ...(left !== undefined ? { attemptsLeft: left } : {}) };
    const error: CaptchaVerifyResult['error'] = why === 'expired' || why === 'invalid' ? 'expired' : why === 'unhuman' ? 'unhuman' : why === 'too-slow' ? 'too-slow' : 'wrong-answer';
    return { success: false, error, retry: step.challenge, ...(left !== undefined ? { attemptsLeft: left } : {}) };
  }
  // 连错到上限的提示语里带着分钟数，不能只靠比对提示语来认；同时看事件里的原因码。
  const reasons = event?.reasons ?? [];
  const error: CaptchaVerifyResult['error'] =
    step.message === MESSAGES.blocklisted || step.message === MESSAGES.automation || step.message === MESSAGES.exhausted || reasons.includes('R_CHALLENGE_EXHAUSTED')
      ? 'blocked'
      : step.message === MESSAGES.rateLimited
        ? 'rate-limited'
        : step.message === MESSAGES.disabled
          ? 'site-disabled'
          : step.message === MESSAGES.replay || step.message === MESSAGES.binding
            ? 'expired'
            : 'invalid';
  return { success: false, error, attemptsLeft: 0, ...(step.retryAfterSec !== undefined ? { retryAfterSec: step.retryAfterSec } : {}) };
}

// ---------- 人机验证组件 ----------

export async function beginCaptcha(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: { kind?: ChallengeKindParam; env?: unknown; action?: string }, now = new Date()): Promise<{ issued: IssuedPuzzle | null; passed?: { token: string; expiresAt: number }; error?: CaptchaVerifyResult['error']; retryAfterSec?: number; message?: string; event?: EventInput }> {
  const page = '/captcha';
  // 站点切到「关闭」= 不做任何识别：和防护盾一样直接发令牌（level 为 silent），不再出题。
  // 以前这里回 site-disabled，组件就显示「验证未完成 / 出现错误，点击重试」，等于把站长的开关变成了访客的报错。
  if (rt.policy.mode === 'off') {
    const nowSec = Math.floor(now.getTime() / 1000);
    const issued = issueToken({ secret: rt.secret, type: 'captcha', siteKey: rt.site.site_key, level: 'silent', ipPrefix: visitor.prefix, uaHash: visitor.uaHash, ttlSec: CAPTCHA_TTL_SEC, now: nowSec });
    return {
      issued: null,
      passed: { token: issued.token, expiresAt: issued.expiresAt },
      event: { mode: 'off', kind: 'request', action: 'allow', reasons: ['R_OBSERVE'], score: 0, path: page, hasToken: false },
    };
  }

  // 白名单：同样不发题，直接给一张凭证（站长把某个 IP/网段加白，就是不想让它被验证挡）。
  const listedAllow = matchList(rt, visitor);
  if (listedAllow?.action === 'allow') {
    const nowSec = Math.floor(now.getTime() / 1000);
    const issued = issueToken({ secret: rt.secret, type: 'captcha', siteKey: rt.site.site_key, level: 'interactive', ipPrefix: visitor.prefix, uaHash: visitor.uaHash, ttlSec: CAPTCHA_TTL_SEC, now: nowSec });
    return {
      issued: null,
      passed: { token: issued.token, expiresAt: issued.expiresAt },
      event: { mode: rt.policy.mode, kind: 'request', action: 'allow', reasons: ['R_ALLOW_LISTED'], score: 0, path: page, hasToken: false },
    };
  }
  const pre = await precheck(deps, rt, visitor, now, { issue: true });
  if (pre) {
    const blocked = pre.reasons.some((r) => r === 'R_IP_BLOCKLIST' || r === 'R_ASN_BLOCKLIST' || r === 'R_JA3_TOOL' || r === 'R_CHALLENGE_EXHAUSTED' || r === 'R_SCORE_BLOCK');
    return {
      issued: null,
      error: blocked ? 'blocked' : 'rate-limited',
      ...(pre.step.status === 'blocked' && pre.step.retryAfterSec !== undefined ? { retryAfterSec: pre.step.retryAfterSec } : {}),
      // 连错到上限：把要等多久说清楚，访客自己能处理。别的拒绝原因用接口层的笼统说法，不透露判定依据。
      ...(pre.step.status === 'blocked' && pre.reasons.includes('R_CHALLENGE_EXHAUSTED') ? { message: pre.step.message } : {}),
      event: { mode: rt.policy.mode, kind: 'request', action: 'block', reasons: pre.reasons, score: 100, path: page, hasToken: false, trace: makeTrace(pre.stages, pre.signals) },
    };
  }
  // 环境里已经有自动化工具的明显痕迹时，不给题，直接按拒绝处理。省下出题和下载图片的流量。
  const env = evaluateEnvSignals(body.env === undefined ? null : normalizeEnvReport(body.env), visitor.ua).signals;
  // 取题速率（10 分钟窗口，跨站点）：先加分，翻倍就拒绝。见 takeRateInfo 的注释。
  const takeRate = takeRateInfo(rt, deps, visitor, now);
  if (takeRate.block) {
    const detail = `10 分钟内已经取了 ${takeRate.count} 道题，超过上限 ${takeRate.limit} 的两倍`;
    return {
      issued: null,
      error: 'rate-limited',
      retryAfterSec: secondsLeftInMinute(now),
      event: { mode: rt.policy.mode, kind: 'request', action: 'block', reasons: ['R_RATE_IP'], score: 100, path: page, hasToken: false, trace: makeTrace([{ stage: 'rate', verdict: 'block', summary: detail }], [signal('rate.take', 30, true, detail)]) },
    };
  }
  const signals = takeRate.escalate ? [...env, signal('rate.take', 30, true, `10 分钟内已经取了 ${takeRate.count} 道题（上限 ${takeRate.limit}），提高验证难度`)] : env;
  const score = scoreOfSignals(signals);
  if (score >= rt.policy.thresholds.block) {
    return { issued: null, error: 'blocked', event: { mode: rt.policy.mode, kind: 'request', action: 'block', reasons: reasonsFor(signals, ['R_SCORE_BLOCK']), score, path: page, hasToken: false, trace: makeTrace([{ stage: 'scoring', verdict: 'block', summary: '取题请求的环境里有明显的自动化痕迹' }], signals) } };
  }
  const issued = issueInteractive(rt, deps, visitor, now, body.kind, body.action);
  return { issued, error: issued ? undefined : 'invalid' };
}

export async function verifyCaptcha(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: PuzzleAnswerBody, now = new Date()): Promise<{ result: CaptchaVerifyResult; event?: EventInput }> {
  const pre = await precheck(deps, rt, visitor, now, { issue: false });
  if (pre) {
    const blocked = pre.reasons.some((r) => r === 'R_IP_BLOCKLIST' || r === 'R_ASN_BLOCKLIST' || r === 'R_JA3_TOOL' || r === 'R_CHALLENGE_EXHAUSTED' || r === 'R_SCORE_BLOCK');
    return {
      result: { success: false, error: blocked ? 'blocked' : 'rate-limited', attemptsLeft: 0, ...(pre.step.status === 'blocked' && pre.step.retryAfterSec !== undefined ? { retryAfterSec: pre.step.retryAfterSec } : {}) },
      event: { mode: rt.policy.mode, kind: 'request', action: 'block', reasons: pre.reasons, score: 100, path: '/captcha', hasToken: false, trace: makeTrace(pre.stages, pre.signals) },
    };
  }
  const out = await verifyPuzzle(deps, rt, visitor, body, { now, nowSec: Math.floor(now.getTime() / 1000), captcha: true });
  return { result: captchaResult(out, rt.policy.challenge.maxAttempts), event: out.event };
}

// ---------- 逐击上报（可选的点击到达时刻） ----------

/** 每分钟每个 IP 最多上报多少次点击。一次点字题最多 12 下、每题最多 3 次尝试，正常访客远到不了这个数。 */
export const TAP_PER_IP_PER_MINUTE = 120;

export interface TapOutcome {
  ok: boolean;
  /** 这个 seq 之前已经记过（重试），这次的到达时刻不采用。 */
  duplicate?: boolean;
  status: number;
  code?: 'rate-limited' | 'invalid';
  retryAfterSec?: number;
}

/**
 * 记一次点击的到达时刻。不是交卷：它不改动题目的状态、不算一次尝试、不发令牌。
 *
 * 防滥用：
 *   - 按 IP 限速（每分钟 120 次）；
 *   - challengeId 必须能解开、没过期、绑定值和当前访客一致（否则谁都能往内存表里灌垃圾）；
 *   - 同一道题的同一个 seq 只认第一次到达（客户端重试不会算成两次点击）。
 *
 * 客户端不上报这条路照样能用：没有记录时交卷不做这项判定（见 verifyPuzzle 的 tapEvidence）。
 */
export async function verifyTap(deps: EngineDeps, rt: SiteRuntime, visitor: Visitor, body: { challengeId: string; seq: number; x: number; y: number }, now = new Date()): Promise<TapOutcome> {
  const keys = rateKeys(visitor);
  const tapKey = `tap:${keys.ip}`;
  const count = (await bumpRates(deps.db, rt.site.id, [tapKey], now))[tapKey] ?? 0;
  if (count > TAP_PER_IP_PER_MINUTE) return { ok: false, status: 429, code: 'rate-limited', retryAfterSec: secondsLeftInMinute(now) };

  const sealed = openPuzzle(body.challengeId, rt.puzzleKey);
  // 只有「按顺序点字」这类题才有逐击上报：滑块是拖动、蓄力题是按住，都没有「第 seq 次点击」这回事。
  if (!sealed || sealed.k === 'hold' || sealed.k === 'slider' || sealed.exp <= Math.floor(now.getTime() / 1000)) return { ok: false, status: 400, code: 'invalid' };
  if (sealed.bind !== powBinding(rt.powKey, visitor.prefix, visitor.uaHash)) return { ok: false, status: 400, code: 'invalid' };

  const seq = Math.round(body.seq);
  if (!Number.isInteger(seq) || seq < 1) return { ok: false, status: 400, code: 'invalid' };
  // 记录活到题目过期为止（再留 5 秒，让最后一击和交卷之间的先后不至于被裁掉）。
  const result = deps.taps.record(sealed.n, seq, now.getTime(), sealed.exp * 1000 + 5_000);
  if (result === 'full') return { ok: false, status: 400, code: 'invalid' };
  return { ok: true, status: 200, ...(result === 'duplicate' ? { duplicate: true } : {}) };
}

// ---------- 网站后端校验凭证 ----------

export type SiteverifyDeps = { db: Db; store: { bySiteKey(siteKey: string): Promise<SiteRuntime | null> } };

/**
 * 网站后端拿着 secret 和凭证来校验。凭证是 HS256 的 JWT，先用调用方给的 secret 验签；
 * 验过了再确认这把 secret 就是这个站点现在用的那把（密钥轮换后旧密钥立刻作废）。
 * 失败时为了分清「密钥错了」还是「凭证错了」，按凭证里声称的站点去查一次真正的密钥。
 */
export async function siteverify(deps: SiteverifyDeps, secret: string, response: string, remoteip?: string, action?: string): Promise<SiteverifyResult> {
  const fail = (code: SiteverifyError): SiteverifyResult => ({ success: false, error_codes: [code] });
  if (!secret) return fail('missing-input-secret');
  if (!response) return fail('missing-input-response');
  if (response.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(response)) return fail('invalid-input-response');

  let ipPrefixValue: string | null | undefined;
  if (remoteip) {
    const ip = normalizeIp(remoteip);
    if (!ip) return fail('bad-request');
    ipPrefixValue = ipPrefix(ip);
  }
  // 先按表单凭证验，再按通行令牌验。两种凭证只是 typ 不同。
  const asCaptcha = verifyToken({ token: response, secret, type: 'captcha', siteKey: null, ipPrefix: ipPrefixValue, uaHash: undefined });
  let verified = asCaptcha;
  if (!verified.ok && verified.reason !== 'expired' && verified.reason !== 'binding') {
    verified = verifyToken({ token: response, secret, type: 'clearance', siteKey: null, ipPrefix: ipPrefixValue, uaHash: undefined });
  }

  if (!verified.ok) {
    if (verified.reason === 'expired') return fail('expired-input-response');
    if (verified.reason === 'binding') return fail('ip-mismatch');
    // 分不清是密钥错还是凭证错：看看凭证里说的站点真正用的密钥是不是调用方给的这把。
    const site = await deps.store.bySiteKey(siteKeyOf(response) ?? '');
    if (!site || site.secret !== secret) return fail('invalid-input-secret');
    return fail('invalid-input-response');
  }

  const c = verified.claims;
  // 签名对，还要是当前的密钥。轮换过的旧密钥签出来的凭证不再认。
  const site = await deps.store.bySiteKey(c.sub);
  if (!site || site.secret !== secret) return fail('invalid-input-secret');
  // 表单凭证只能用一次。通行令牌在一次通行里会被后端反复校验，不做一次性。
  // 动作绑定先查：取题时带了 action 的凭证，只能用在同一个动作上；对不上不消耗它，免得一次调用错误把凭证烧掉。
  if (c.typ === 'captcha' && c.act && c.act !== action) return fail('action-mismatch');
  if (c.typ === 'captcha' && !(await consumeChallenge(deps.db, `cap:${c.jti}`, c.sub, new Date(c.exp * 1000)))) return fail('timeout-or-duplicate');
  return { success: true, challenge_ts: new Date(c.iat * 1000).toISOString(), sitekey: c.sub, level: c.lvl, ...(c.kind ? { kind: c.kind } : {}) };
}

/** 从没验签的凭证里读站点标识，只为失败时查密钥用。读不到就当没有。 */
function siteKeyOf(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub.length <= 64 ? payload.sub : null;
  } catch {
    return null;
  }
}
