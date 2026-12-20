/**
 * 原因码目录。
 * 防护网关在每个决策里引用这里的 code；控制台用 title 和 explanation 给出大白话解释。
 * 新增原因码时三处要同步：这里、网关的判定逻辑、控制台的颜色映射。
 */
export type ReasonCategory = 'allow' | 'challenge' | 'block' | 'info';

export interface ReasonCode {
  code: string;
  category: ReasonCategory;
  /** 一句话标题。 */
  title: string;
  /** 给非技术运营人员的解释。 */
  explanation: string;
}

export const REASON_CODES: readonly ReasonCode[] = [
  // 放行
  { code: 'R_LOW_RISK', category: 'allow', title: '风险分低于阈值', explanation: '各项信号都没有异常，评分低于挑战门槛。' },
  { code: 'R_TOKEN_VALID', category: 'allow', title: '持有有效令牌', explanation: '之前已经通过验证，令牌仍然有效。' },
  { code: 'R_ALLOW_LISTED', category: 'allow', title: '命中白名单', explanation: '这个 IP、网段或 ASN 在站点的白名单里。' },
  { code: 'R_SEARCH_BOT_VERIFIED', category: 'allow', title: '已验证的搜索引擎蜘蛛', explanation: '反向 DNS 验证通过，确认是搜索引擎的抓取。' },
  { code: 'R_PATH_RULE_ALLOW', category: 'allow', title: '路径规则放行', explanation: '命中了一条设为「放行」的路径规则。' },
  { code: 'R_MANUAL_ALLOW', category: 'allow', title: '人工放行', explanation: '在安全事件里被手动加白。' },

  // 挑战
  { code: 'R_NO_TOKEN', category: 'challenge', title: '没有令牌', explanation: '首次访问，或者令牌已经过期。' },
  { code: 'R_NEW_DEVICE', category: 'challenge', title: '新设备', explanation: '这个设备指纹第一次出现，需要先验证一次。' },
  { code: 'R_RATE_IP', category: 'challenge', title: 'IP 请求过快', explanation: '这个 IP 的请求频率超过了阈值。' },
  { code: 'R_RATE_TOKEN', category: 'challenge', title: '令牌请求过快', explanation: '同一个令牌单位时间内的请求数超过了预算。' },
  { code: 'R_SENSITIVE_PATH', category: 'challenge', title: '敏感路径', explanation: '这个路径被设置为至少需要某种级别的验证。' },
  { code: 'R_NOJS_TIMEOUT', category: 'challenge', title: '页面脚本没有执行', explanation: '等不到验证结果。常见于不执行 JS 的脚本，或者浏览器拦截了脚本。' },
  { code: 'R_POW_INVALID', category: 'challenge', title: '工作量证明无效', explanation: '提交的解不满足难度要求，或者不属于本次挑战。' },
  { code: 'R_POW_REPLAY', category: 'challenge', title: '工作量证明被重复使用', explanation: '同一个解被提交了不止一次。' },
  { code: 'R_HEADLESS', category: 'challenge', title: '无头浏览器特征', explanation: '浏览器带有无头模式的特征。' },
  { code: 'R_AUTOMATION_ARTIFACT', category: 'challenge', title: '自动化工具痕迹', explanation: '检测到 webdriver 或调试协议留下的痕迹。' },
  { code: 'R_ENV_INCONSISTENT', category: 'challenge', title: '环境信息自相矛盾', explanation: '浏览器上报的信息与服务端看到的请求头对不上。' },
  { code: 'R_HEADERS_IMPLAUSIBLE', category: 'challenge', title: '请求头不合理', explanation: '声称是浏览器，却缺少浏览器一定会带的请求头。' },
  { code: 'R_UA_KNOWN_LIB', category: 'challenge', title: '已知的程序库标识', explanation: 'User-Agent 是 curl、python-requests 这类 HTTP 库，或者冒充搜索引擎却通不过验证。' },
  { code: 'R_JA3_TOOL', category: 'block', title: 'TLS 指纹是已知的程序', explanation: '建立加密连接的方式和某个已知的脚本或工具一模一样，浏览器不会这样连接。' },
  { code: 'R_RATE_PREFIX', category: 'challenge', title: '网段请求异常', explanation: '同一个网段的请求量突然升高，常见于一批机器一起刷。' },
  { code: 'R_BEHAVIOR_LOW', category: 'challenge', title: '行为不像真人', explanation: '鼠标轨迹、键盘节奏或触控缺少真人特征。' },
  { code: 'R_NO_BEHAVIOR', category: 'challenge', title: '没有任何操作行为', explanation: '验证期间没有任何鼠标、键盘或触控事件。' },
  { code: 'R_INTERACTIVE_FAIL', category: 'challenge', title: '交互验证未通过', explanation: '滑块或点字没有通过，或者操作轨迹不像真人。' },
  { code: 'R_FP_MISMATCH', category: 'challenge', title: '设备指纹不一致', explanation: '指纹与令牌签发的时候不一致。' },
  { code: 'R_EMERGENCY_MODE', category: 'challenge', title: '紧急模式', explanation: '站点处于紧急模式，所有访客都要验证。' },

  // 拒绝
  { code: 'R_IP_BLOCKLIST', category: 'block', title: 'IP 在黑名单', explanation: '这个 IP 被手动或自动封禁。' },
  { code: 'R_ASN_BLOCKLIST', category: 'block', title: '网段在黑名单', explanation: '这个 ASN 或网段被封禁。' },
  { code: 'R_HONEYPOT', category: 'block', title: '访问了蜜罐路径', explanation: '请求了只有爬虫才会访问的隐藏地址。' },
  { code: 'R_SCANNER', category: 'block', title: '扫描器特征', explanation: '请求的路径或参数带有扫描器的特征。' },
  { code: 'R_SCORE_BLOCK', category: 'block', title: '风险分过高', explanation: '多项信号叠加，评分超过了拒绝阈值。' },
  { code: 'R_TOKEN_INVALID', category: 'block', title: '令牌无效', explanation: '令牌的签名、格式或有效期有问题。' },
  { code: 'R_TOKEN_REVOKED', category: 'block', title: '令牌已被吊销', explanation: '令牌因异常行为被吊销，或者签名密钥已经轮换。' },
  { code: 'R_TOKEN_BUDGET', category: 'block', title: '令牌预算耗尽', explanation: '这个令牌的请求预算已经用完。' },
  { code: 'R_PATH_RULE_BLOCK', category: 'block', title: '路径规则拒绝', explanation: '命中了一条设为「拒绝」的路径规则。' },
  { code: 'R_MANUAL_BLOCK', category: 'block', title: '人工封禁', explanation: '在安全事件里被手动封禁。' },
  { code: 'R_CHALLENGE_EXHAUSTED', category: 'block', title: '验证次数用尽', explanation: '连续多次验证失败，暂时拒绝。' },

  // 仅记录
  { code: 'R_OBSERVE', category: 'info', title: '观察模式，未处置', explanation: '站点在观察模式，这里只记录本来会怎么处置。' },
];

export const REASON_CODE_MAP: ReadonlyMap<string, ReasonCode> = new Map(REASON_CODES.map((r) => [r.code, r]));

/** 原因码列表（去重、去空），供校验和展示使用。 */
export function normalizeReasons(reasons: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of reasons) {
    const code = r.trim();
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}
