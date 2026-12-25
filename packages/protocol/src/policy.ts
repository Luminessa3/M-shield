import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';
import { SiteMode } from './sites';

/** 挑战的三个级别。silent：无感验证；light：轻量挑战页；interactive：滑块、点字等交互题型。 */
export const ChallengeLevel = Type.Union([
  Type.Literal('silent'),
  Type.Literal('light'),
  Type.Literal('interactive'),
]);
export type ChallengeLevel = Static<typeof ChallengeLevel>;

/**
 * 风险分阈值（0–100）。评分落在哪个区间就做哪种处置：
 * 低于 silent 放行；silent 到 light 之间无感验证；light 到 interactive 之间轻量挑战；
 * interactive 到 block 之间交互验证；不低于 block 拒绝。四个值必须不减。
 */
export const Thresholds = Type.Object(
  {
    silent: Type.Integer({ minimum: 0, maximum: 100, default: 20 }),
    light: Type.Integer({ minimum: 0, maximum: 100, default: 40 }),
    interactive: Type.Integer({ minimum: 0, maximum: 100, default: 65 }),
    block: Type.Integer({ minimum: 0, maximum: 100, default: 90 }),
  },
  { additionalProperties: false },
);
export type Thresholds = Static<typeof Thresholds>;

export const PathMatch = Type.Union([
  Type.Object({ type: Type.Literal('prefix'), value: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('exact'), value: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('regex'), value: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
]);
export type PathMatch = Static<typeof PathMatch>;

/**
 * allow：不挑战也不拒绝，但仍计入速率；
 * light / interactive：至少做这个级别的验证；
 * block：直接拒绝；
 * bypass：完全跳过识别、限速与记录，用于健康检查或回调地址。
 */
export const PathRuleAction = Type.Union([
  Type.Literal('allow'),
  Type.Literal('light'),
  Type.Literal('interactive'),
  Type.Literal('block'),
  Type.Literal('bypass'),
]);
export type PathRuleAction = Static<typeof PathRuleAction>;

/**
 * 路径规则自带的分时限速：每分钟每个 IP 最多 limit 次。超出之后按 action 处置，不写就按拒绝处理。
 * 计数按「规则序号 + IP」分开，一条路径的限速不会影响另一条。
 */
export const PathRuleRate = Type.Object(
  {
    limit: Type.Integer({ minimum: 1, maximum: 100000 }),
    action: Type.Optional(PathRuleAction),
  },
  { additionalProperties: false },
);
export type PathRuleRate = Static<typeof PathRuleRate>;

export const PathRule = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    match: PathMatch,
    action: PathRuleAction,
    /** 可选的每分钟每 IP 上限。只对命中这条规则的请求计数。 */
    rate: Type.Optional(PathRuleRate),
    note: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);
export type PathRule = Static<typeof PathRule>;

/**
 * 自定义规则的动作：
 *   block     直接拒绝（名单之后、评分之前就下结论）；
 *   challenge 至少做交互验证，不做无感/轻量就放行；
 *   pass      跳过后续规则和阈值评分，直接按「放行」处理（名单仍然生效，因为名单先判）；
 *   skip      完全跳过：不要求令牌、不记录、不限速，直接当「没有开启防护」处理。
 */
export const RuleAction = Type.Union([
  Type.Literal('block'),
  Type.Literal('challenge'),
  Type.Literal('pass'),
  Type.Literal('skip'),
]);
export type RuleAction = Static<typeof RuleAction>;

/** 自定义规则的路径条件：前缀和正则二选一。 */
export const RulePathCondition = Type.Union([
  Type.Object({ type: Type.Literal('prefix'), value: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal('regex'), value: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
]);
export type RulePathCondition = Static<typeof RulePathCondition>;

/** UA 条件：包含 / 不包含，子串比较，忽略大小写。 */
export const RuleUaCondition = Type.Object(
  {
    mode: Type.Union([Type.Literal('include'), Type.Literal('exclude')]),
    value: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);
export type RuleUaCondition = Static<typeof RuleUaCondition>;

export const RuleMethods = Type.Union([
  Type.Literal('GET'),
  Type.Literal('HEAD'),
  Type.Literal('POST'),
  Type.Literal('PUT'),
  Type.Literal('PATCH'),
  Type.Literal('DELETE'),
  Type.Literal('OPTIONS'),
]);
export type RuleMethods = Static<typeof RuleMethods>;

/**
 * 一条自定义规则的条件。同一规则里写的条件必须全部满足才算命中；
 * 没写的条件不参与判断。country / asn 取不到访客的真实值时算不匹配（不知道就不命中）。
 */
export const RuleConditions = Type.Object(
  {
    path: Type.Optional(RulePathCondition),
    /** 只在这些方法上命中。 */
    methods: Type.Optional(Type.Array(RuleMethods, { minItems: 1, maxItems: 7 })),
    ua: Type.Optional(RuleUaCondition),
    /** 单个 IP 或 CIDR。 */
    ip: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    /** 两位国家码（大小写都收，存的时候统一大写）。 */
    country: Type.Optional(Type.String({ minLength: 2, maxLength: 2 })),
    /** 自治域号。纯数字，不带 AS 前缀。 */
    asn: Type.Optional(Type.Integer({ minimum: 0, maximum: 4294967295 })),
  },
  { additionalProperties: false },
);
export type RuleConditions = Static<typeof RuleConditions>;

/** 每个站点最多这么多条自定义规则。接口和编辑界面都用它。 */
export const MAX_SITE_RULES = 50;

export const SiteRule = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    action: RuleAction,
    /** false 表示暂时停用：配置留着但不参与匹配。 */
    enabled: Type.Optional(Type.Boolean()),
    conditions: RuleConditions,
    note: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);
export type SiteRule = Static<typeof SiteRule>;

/** 挑战页的外观。 */
export const ChallengeAppearance = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 60, default: '正在验证您的访问' }),
    description: Type.String({ maxLength: 160, default: '为了保护网站安全，请稍等片刻，完成验证后自动进入。' }),
    brandColor: Type.String({ pattern: '^#[0-9a-fA-F]{6}$', default: '#3b6cf6' }),
  },
  { additionalProperties: false },
);
export type ChallengeAppearance = Static<typeof ChallengeAppearance>;

/**
 * 蜜罐路径。正常访客不会访问它们，访问了直接拒绝，并且把来源 IP 记下来。
 * 每一项是以 / 开头的前缀，不区分大小写。
 */
export const DEFAULT_HONEYPOT_PATHS: readonly string[] = [
  '/.env', '/.git', '/.svn', '/.hg/', '/.ds_store', '/.aws/', '/.ssh/', '/id_rsa', '/wp-config', '/xmlrpc.php',
  '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', '/eval.php', '/shell.php', '/wso.php', '/actuator/', '/etc/passwd', '/cgi-bin/',
];

export const PolicyDocument = Type.Object(
  {
    mode: SiteMode,
    thresholds: Thresholds,
    rateLimits: Type.Object(
      {
        /** 每个 IP 每分钟最多请求数。页面引用的图片、脚本也算，所以默认值给得宽。 */
        perIpPerMinute: Type.Integer({ minimum: 1, maximum: 100000, default: 600 }),
        /** 每个通行令牌每分钟最多请求数。对付「解一次、刷万次」。 */
        perTokenPerMinute: Type.Integer({ minimum: 1, maximum: 100000, default: 600 }),
        challengePerIpPerMinute: Type.Integer({ minimum: 1, maximum: 1000, default: 30 }),
      },
      { additionalProperties: false },
    ),
    token: Type.Object(
      {
        ttlMinutes: Type.Integer({ minimum: 1, maximum: 1440, default: 30 }),
        maxHours: Type.Integer({ minimum: 1, maximum: 72, default: 12 }),
      },
      { additionalProperties: false },
    ),
    pow: Type.Object(
      {
        /** 无感验证的基础难度：哈希前导零位数。手机上做无感验证大约要 1 秒。 */
        baseBits: Type.Integer({ minimum: 8, maximum: 24, default: 16 }),
        /** 低端手机上的难度上限。 */
        maxBitsMobile: Type.Integer({ minimum: 8, maximum: 26, default: 20 }),
        /** 攻击时的难度放大倍数上限。被攻击时难度自动上调。 */
        attackMultiplier: Type.Integer({ minimum: 1, maximum: 16, default: 4 }),
      },
      { additionalProperties: false },
    ),
    challenge: Type.Object(
      {
        /**
         * auto：按下面的开关和默认比例出题（滑块 30%、点字 30%、蓄力 20%、接力 10%、闪现 10%）；
         * 也可以指定只用某一种。
         */
        interactiveType: Type.Union([Type.Literal('auto'), Type.Literal('slider'), Type.Literal('click-text'), Type.Literal('hold'), Type.Literal('chain'), Type.Literal('flash')], { default: 'auto' }),
        /**
         * auto 时是否把蓄力题（按住、指针进入高亮区时松手）算进去。默认开。
         * 关掉它等于只用滑块和点字：蓄力题对慢网络更敏感，站长想先观察时可以先关。
         */
        allowHold: Type.Boolean({ default: true }),
        /**
         * auto 时是否把接力题（三步链式点字，每步服务端解锁）算进去。默认开。
         * 它对无障碍的风险最低（和点字一样），但对慢网络的多轮往返更敏感，可以先关。
         */
        allowChain: Type.Boolean({ default: true }),
        /**
         * auto 时是否把闪现题（提示只显示一小会儿）算进去。默认开。
         * 它要凭记忆，读屏用户和记性不好的老人做不了，可以把比例让给点字。
         */
        allowFlash: Type.Boolean({ default: true }),
        /**
         * 闪现题里提示显示多久（毫秒）。默认 1200：比最早的 700 好读，又不至于让人盯着抄。
         * 放宽它几乎不削弱它——答案本来就在下发的数据里，藏起来只对「看屏幕」的代理有意义；
         * 真正管住时间的是截止时刻（提示隐藏后再给 6 秒）。
         */
        flashHintMs: Type.Integer({ minimum: 500, maximum: 3000, default: 1200 }),
        /** 同一个访客最多验证几次。用尽后拒绝，避免死循环。 */
        maxAttempts: Type.Integer({ minimum: 1, maximum: 10, default: 3 }),
        /** 连错到上限之后，这个访客多少分钟内不能再验证。0 表示只到当前计数窗结束。 */
        failBlockMinutes: Type.Integer({ minimum: 0, maximum: 1440, default: 10 }),
        /**
         * 同一个访客 10 分钟内最多取多少道题（跨站点累计，按 UA 哈希 + 网段认人）。
         * 超过它先加 30 分（相当于把无感抬成轻量挑战），超过两倍直接拒绝。
         * 默认 20：正常访客一小时内也就取一两道；打码平台 / 真人代打是每分钟十几道地刷。
         * 可选字段：老策略里没有它时按默认值处理（normalizePolicyDocument 会补上）。
         */
        takePer10Min: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 20 })),
        appearance: ChallengeAppearance,
      },
      { additionalProperties: false },
    ),
    /** allow-verified：反向 DNS 验证通过的搜索蜘蛛放行；treat-as-normal：按普通流量处理。 */
    searchEngineBots: Type.Union([Type.Literal('allow-verified'), Type.Literal('treat-as-normal')], { default: 'allow-verified' }),
    waf: Type.Object(
      {
        honeypotPaths: Type.Array(Type.String({ minLength: 2, maxLength: 120 }), { maxItems: 60, default: [...DEFAULT_HONEYPOT_PATHS] }),
      },
      { additionalProperties: false },
    ),
    pathRules: Type.Array(PathRule, { maxItems: 200, default: [] }),
    /** 自定义规则。有序：命中第一条就不再往下看。 */
    rules: Type.Array(SiteRule, { maxItems: MAX_SITE_RULES, default: [] }),
  },
  { additionalProperties: false },
);
export type PolicyDocument = Static<typeof PolicyDocument>;

/** 与 PolicyDocument 里的 default 保持一致的默认值。 */
export function defaultPolicyDocument(mode: SiteMode = 'observe'): PolicyDocument {
  return {
    mode,
    thresholds: { silent: 20, light: 40, interactive: 65, block: 90 },
    rateLimits: { perIpPerMinute: 600, perTokenPerMinute: 600, challengePerIpPerMinute: 30 },
    token: { ttlMinutes: 30, maxHours: 12 },
    pow: { baseBits: 16, maxBitsMobile: 20, attackMultiplier: 4 },
    challenge: {
      interactiveType: 'auto',
      allowHold: true,
      allowChain: true,
      allowFlash: true,
      flashHintMs: 1200,
      maxAttempts: 3,
      failBlockMinutes: 10,
      takePer10Min: 20,
      appearance: { title: '正在验证您的访问', description: '为了保护网站安全，请稍等片刻，完成验证后自动进入。', brandColor: '#3b6cf6' },
    },
    searchEngineBots: 'allow-verified',
    waf: { honeypotPaths: [...DEFAULT_HONEYPOT_PATHS] },
    pathRules: [],
    rules: [],
  };
}

/**
 * 把一份可能缺字段的策略补全。数据库里早先保存的版本没有后来加的字段（比如外观、蜜罐名单），
 * 读出来和拿去用之前都过一遍这里，缺的用默认值填上。
 */
export function normalizePolicyDocument(doc: Partial<PolicyDocument> | null | undefined): PolicyDocument {
  const d = defaultPolicyDocument();
  if (!doc || typeof doc !== 'object') return d;
  const src = doc as Partial<PolicyDocument>;
  const base = d as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(base)) {
    const defaultValue = base[key];
    const value = (src as Record<string, unknown>)[key];
    if (value === undefined) out[key] = defaultValue;
    else if (defaultValue !== null && typeof defaultValue === 'object' && !Array.isArray(defaultValue) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      // 嵌套对象只合并默认值里认识的键，不让未知键混进来。
      const merged: Record<string, unknown> = { ...(defaultValue as Record<string, unknown>) };
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (k in merged && v !== undefined) merged[k] = v;
      out[key] = merged;
    } else out[key] = value;
  }
  const result = out as unknown as PolicyDocument;
  const t = result.thresholds;
  if (![t.silent, t.light, t.interactive, t.block].every((n) => Number.isInteger(n) && n >= 0 && n <= 100) || !(t.silent <= t.light && t.light <= t.interactive && t.interactive <= t.block)) {
    result.thresholds = d.thresholds;
  }
  if (!['off', 'observe', 'protect', 'emergency'].includes(result.mode)) result.mode = 'observe';
  if (!Array.isArray(result.pathRules)) result.pathRules = [];
  if (!Array.isArray(result.rules)) result.rules = [];
  if (!Array.isArray(result.waf.honeypotPaths)) result.waf.honeypotPaths = [...DEFAULT_HONEYPOT_PATHS];
  return result;
}

/** 结构校验之后才能做的跨字段检查。返回错误列表，空数组表示通过。 */
export function validatePolicyDocument(doc: PolicyDocument): string[] {
  const errors: string[] = [];
  const t = doc.thresholds;
  if (!(t.silent <= t.light && t.light <= t.interactive && t.interactive <= t.block)) {
    errors.push('阈值必须从小到大：无感验证 ≤ 轻量挑战 ≤ 交互验证 ≤ 拒绝');
  }
  if (doc.pow.maxBitsMobile < doc.pow.baseBits) {
    errors.push('手机难度上限不能低于基础难度');
  }
  const ids = new Set<string>();
  for (const rule of doc.pathRules) {
    if (ids.has(rule.id)) errors.push(`路径规则 id 重复：${rule.id}`);
    ids.add(rule.id);
    if (rule.match.type === 'regex') {
      try {
        // 只检查能否编译。网关与服务端都跑在 V8 上，行为一致。
        new RegExp(rule.match.value);
      } catch {
        errors.push(`路径规则 ${rule.id} 的正则无法编译`);
      }
    }
    if (rule.rate && (!Number.isInteger(rule.rate.limit) || rule.rate.limit < 1)) {
      errors.push(`路径规则 ${rule.id} 的限速必须是正整数`);
    }
  }
  errors.push(...validateRules(doc.rules));
  for (const p of doc.waf.honeypotPaths) {
    if (!p.startsWith('/')) errors.push(`蜜罐路径要以 / 开头：${p}`);
    if (p.length < 3) errors.push(`蜜罐路径太短，会误伤正常请求：${p}`);
  }
  return errors;
}

const IPV4_SHAPE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** 单个 IP 的形状检查。协议包给浏览器也用，所以不用 node:net；真正的匹配在 shield-core 里做。 */
function looksLikeIp(value: string): boolean {
  if (IPV4_SHAPE.test(value)) return true;
  if (!value.includes(':')) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(value) || value.includes(':::')) return false;
  // IPv4 映射的写法已在上面按点分处理；剩下的按「至少两段十六进制 + 冒号」算 IPv6。
  return value.split(':').length >= 2 && value.length <= 45;
}

/** 单个 IP 或 CIDR。 */
function looksLikeIpOrCidr(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  const slash = text.lastIndexOf('/');
  if (slash < 0) return looksLikeIp(text);
  const base = text.slice(0, slash);
  const len = Number(text.slice(slash + 1));
  if (!looksLikeIp(base) || !Number.isInteger(len)) return false;
  return len >= 0 && len <= (base.includes(':') ? 128 : 32);
}

const RULE_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * 自定义规则的校验：数量上限、id 唯一、正则能编译、IP/CIDR 形状、国家码、方法名。
 * 顺序也在这里提醒：规则是从上往下匹配的，重复的 id 会让「停用/编辑某一条」变得说不清。
 */
export function validateRules(rules: readonly SiteRule[]): string[] {
  const errors: string[] = [];
  if (rules.length > MAX_SITE_RULES) errors.push(`自定义规则最多 ${MAX_SITE_RULES} 条，现在有 ${rules.length} 条`);
  const ids = new Set<string>();
  for (const rule of rules) {
    const label = rule.id || '(没有 id)';
    if (ids.has(rule.id)) errors.push(`自定义规则 id 重复：${label}`);
    ids.add(rule.id);
    const c = rule.conditions;
    if (!c.path && !c.methods?.length && !c.ua && c.ip === undefined && c.country === undefined && c.asn === undefined) {
      // 空条件的规则会命中所有请求。写在最上面等于整站停摆，必须让站长明确知道。
      errors.push(`自定义规则 ${label} 没有任何条件，会匹配所有请求`);
    }
    if (c.path?.type === 'regex') {
      try {
        new RegExp(c.path.value);
      } catch {
        errors.push(`自定义规则 ${label} 的正则无法编译`);
      }
    }
    if (c.methods) {
      for (const m of c.methods) if (!RULE_METHODS.includes(m)) errors.push(`自定义规则 ${label} 的方法不认识：${m}`);
    }
    if (c.ip !== undefined && !looksLikeIpOrCidr(c.ip)) errors.push(`自定义规则 ${label} 的 IP 不是合法的单个地址或网段：${c.ip}`);
    if (c.country !== undefined && !/^[A-Za-z]{2}$/.test(c.country)) errors.push(`自定义规则 ${label} 的国家码应是两位字母：${c.country}`);
    if (c.asn !== undefined && (!Number.isInteger(c.asn) || c.asn < 0)) errors.push(`自定义规则 ${label} 的 ASN 必须是数字：${c.asn}`);
  }
  return errors;
}

export const PolicyVersionDto = Type.Object({
  version: Type.Integer(),
  note: Type.Union([Type.String(), Type.Null()]),
  createdAt: IsoDateTime,
  createdByEmail: Type.Union([Type.String(), Type.Null()]),
  document: PolicyDocument,
  temporary: Type.Boolean(),
  expiresAt: Type.Union([IsoDateTime, Type.Null()]),
});
export type PolicyVersionDto = Static<typeof PolicyVersionDto>;

export const PolicyStateDto = Type.Object({
  siteId: Type.String(),
  activeVersion: Type.Integer(),
  /** 临时策略到期后回到的版本。没有临时策略时为 null。 */
  revertToVersion: Type.Union([Type.Integer(), Type.Null()]),
  expiresAt: Type.Union([IsoDateTime, Type.Null()]),
  /** 当前实际生效的文档。临时策略到期后这里是回退后的版本。 */
  effective: PolicyDocument,
  current: PolicyVersionDto,
});
export type PolicyStateDto = Static<typeof PolicyStateDto>;

export const SavePolicyBody = Type.Object({
  document: PolicyDocument,
  /**
   * 不直接放 document 时改放它：策略文档的 JSON 经 base64 编码，服务端解开后当作 document 处理（两者只能给一个）。
   * 控制台默认用它：托管平台边缘的防火墙会检查请求体，里面有「敏感路径」就当成攻击拦掉，而策略里的蜜罐路径正是这类字符串
   * （2026-12-22 之前线上一直存不了策略，返回空响应体的 403）。编码之后边缘看不到内容。
   */
  documentBase64: Type.Optional(Type.String({ minLength: 2, maxLength: 400_000 })),
  note: Type.Optional(Type.String({ maxLength: 200 })),
  /** 传入将来时间表示临时生效，到期自动回到上一个版本；传 null 表示长期生效。 */
  expiresAt: Type.Optional(Type.Union([IsoDateTime, Type.Null()])),
});
export type SavePolicyBody = Static<typeof SavePolicyBody>;

export const RollbackBody = Type.Object({
  note: Type.Optional(Type.String({ maxLength: 200 })),
});

/** 观察模式的影响预览：如果现在开启防护，过去一段时间的流量会被怎么处置。 */
export const ImpactDto = Type.Object({
  windowHours: Type.Integer(),
  totalRequests: Type.Integer(),
  wouldSilent: Type.Integer(),
  wouldLight: Type.Integer(),
  wouldInteractive: Type.Integer(),
  wouldBlock: Type.Integer(),
  /** 会受影响、且最近通过过交互验证的 IP 数。作为「疑似误伤」的估计。 */
  knownHumanAffected: Type.Integer(),
});
export type ImpactDto = Static<typeof ImpactDto>;
