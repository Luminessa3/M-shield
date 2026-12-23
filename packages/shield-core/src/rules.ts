import { ipInCidr, normalizeCidr, normalizeIp } from './ip';

/**
 * 自定义规则（对标雷池 WAF 的「自定义规则」）。一张有序表：命中第一条匹配的规则就按它的动作处理，
 * 后面的不再看。所以在编辑界面上调整顺序就是调整优先级。
 *
 * 这个文件只做「这条规则匹配不匹配」的判断，纯函数、不碰数据库、不认识站点。
 * 条件全部满足才算命中；某个条件因为取不到值（比如访客没有国家信息）而无法判断时，算不匹配——
 * 宁可漏掉一条规则，也不要把「不知道」当成「符合」而误伤整站流量。
 *
 * 类型是结构化的：和 @mshield/protocol 里的 SiteRule 同形，但这里不 import 它——shield-core 是纯计算包，
 * 不依赖协议包（协议包给浏览器用，带 TypeBox），两边的形状由 apps/api 的集成测试对齐。
 */

export type RuleActionKind = 'block' | 'challenge' | 'pass' | 'skip';

export interface RulePathCondition {
  /** prefix：前缀匹配；regex：正则匹配（保存时校验能否编译）。 */
  type: 'prefix' | 'regex';
  value: string;
}

export interface RuleUaCondition {
  /** include：UA 里包含这段文字；exclude：不包含。子串比较，忽略大小写。 */
  mode: 'include' | 'exclude';
  value: string;
}

export interface RuleConditions {
  path?: RulePathCondition;
  /** 只在这些方法上命中。空数组等于不限制。 */
  methods?: string[];
  ua?: RuleUaCondition;
  /** 单个 IP 或 CIDR。 */
  ip?: string;
  /** 两位国家码，例如 CN。访客国家取不到时不命中。 */
  country?: string;
  /** 自治域号（纯数字，不带 AS 前缀）。取不到时不命中。 */
  asn?: number;
}

export interface RuleLike {
  id: string;
  action: RuleActionKind;
  /** false 表示暂时停用：保留配置但不参与匹配。缺省视为启用。 */
  enabled?: boolean;
  conditions: RuleConditions;
  note?: string;
}

/** 判定一条规则时要用到的请求信息。由调用方从 Visitor 整理过来。 */
export interface RuleRequest {
  /** 解码后的路径。 */
  path: string;
  /** 未解码的原始路径。前缀和正则都试一遍，避免 %61dmin 这种写法绕过规则。 */
  rawPath?: string;
  method: string;
  ua: string;
  ip: string | null;
  country: string | null;
  asn: number | null;
}

/** 命中结果。details 是给人看的一串条件说明，写进事件，方便站长知道是哪条规则的哪个条件把它拦下来的。 */
export interface RuleMatch {
  id: string;
  action: RuleActionKind;
  details: string[];
}

const MAX_CACHED_REGEX = 256;

/** 编译过的正则。同一个模式每个请求都要用，不缓存的话每次判定都要重新编译。 */
const regexCache = new Map<string, RegExp | null>();

function compileRegex(pattern: string): RegExp | null {
  const cached = regexCache.get(pattern);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null;
  try {
    compiled = new RegExp(pattern);
  } catch {
    // 编译不了就不匹配。保存策略时会先拦住这种写法，能走到这里说明是早先存进去的脏数据。
    compiled = null;
  }
  if (regexCache.size >= MAX_CACHED_REGEX) {
    const oldest = regexCache.keys().next();
    if (!oldest.done) regexCache.delete(oldest.value);
  }
  regexCache.set(pattern, compiled);
  return compiled;
}

/**
 * 嵌套量词是灾难性回溯的典型写法。不能全防，但能挡住最常见的误填：
 * 一条写错的正则不应该把判定线程拖死，宁可让它不匹配。
 */
export function regexIsRisky(pattern: string): boolean {
  return pattern.length > 512 || /(\(|\[)[^)\]]*[+*][^)\]]*(\)|\])[+*{]/.test(pattern);
}

function pathMatches(condition: RulePathCondition, request: RuleRequest): boolean {
  const candidates = request.rawPath && request.rawPath !== request.path ? [request.rawPath, request.path] : [request.path];
  if (condition.type === 'prefix') return candidates.some((p) => p.startsWith(condition.value));
  if (regexIsRisky(condition.value)) return false;
  const re = compileRegex(condition.value);
  return re !== null && candidates.some((p) => re.test(p));
}

function ipMatches(condition: string, ip: string | null): boolean {
  if (!ip) return false;
  const single = normalizeIp(condition);
  if (single) return normalizeIp(ip) === single;
  const cidr = normalizeCidr(condition);
  if (!cidr) return false;
  const visitorIp = normalizeIp(ip);
  return visitorIp !== null && ipInCidr(visitorIp, cidr);
}

/**
 * 判断一条规则是否命中。返回 null 表示不命中。
 * 一条规则里写了的条件必须全部满足；没写的条件不参与判断。
 */
export function matchRule(rule: RuleLike, request: RuleRequest): RuleMatch | null {
  if (rule.enabled === false) return null;
  // 早先存进库里的脏数据可能没有 conditions：按「没有条件」处理（下面任何条件都不判），不至于把判定线程打挂。
  const c = rule.conditions ?? {};
  const details: string[] = [];

  if (c.path) {
    if (!pathMatches(c.path, request)) return null;
    details.push(`路径${c.path.type === 'prefix' ? '前缀' : '正则'} ${c.path.value}`);
  }
  if (c.methods && c.methods.length > 0) {
    const method = request.method.toUpperCase();
    if (!c.methods.some((m) => m.toUpperCase() === method)) return null;
    details.push(`方法 ${method}`);
  }
  if (c.ua) {
    // 忽略大小写的子串比较：UA 的写法在各家浏览器、脚本之间差别很大。
    const ua = request.ua.toLowerCase();
    const value = c.ua.value.toLowerCase();
    const has = ua.includes(value);
    if (c.ua.mode === 'include' ? !has : has) return null;
    details.push(`UA ${c.ua.mode === 'include' ? '包含' : '不包含'} ${c.ua.value}`);
  }
  if (c.ip !== undefined) {
    if (!ipMatches(c.ip, request.ip)) return null;
    details.push(`IP ${c.ip}`);
  }
  if (c.country !== undefined) {
    // 访客国家取不到（边缘没给这个头）时算不匹配：不知道就不命中。
    if (!request.country) return null;
    if (request.country.toUpperCase() !== c.country.toUpperCase()) return null;
    details.push(`国家 ${c.country.toUpperCase()}`);
  }
  if (c.asn !== undefined) {
    if (request.asn === null || request.asn === undefined) return null;
    if (request.asn !== c.asn) return null;
    details.push(`ASN ${c.asn}`);
  }
  return { id: rule.id, action: rule.action, details };
}

/** 按顺序找出第一条命中的规则。没有命中返回 null。 */
export function firstMatchingRule(rules: readonly RuleLike[], request: RuleRequest): RuleMatch | null {
  for (const rule of rules) {
    const hit = matchRule(rule, request);
    if (hit) return hit;
  }
  return null;
}
