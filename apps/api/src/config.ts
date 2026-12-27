import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_WALLPAPER_SOURCE } from './modules/assets/wallpaper';

export type AppEnv = 'development' | 'production' | 'test';
export type DatabaseMode = 'pglite' | 'postgres';

export interface Config {
  env: AppEnv;
  host: string;
  port: number;
  logLevel: string;
  database: { mode: DatabaseMode; url?: string; pgliteDir: string };
  /** 32 字节，用来加密各站点的密钥。 */
  masterKey: Buffer;
  /** true 表示主密钥是开发用的固定值，不能用于生产。 */
  masterKeyIsDevFallback: boolean;
  /** 网关调用内部接口用的令牌。 */
  ingestToken: string;
  corsOrigins: string[];
  cookieSecure: boolean;
  /** false：不信任转发头；true：信任上一跳；也可以是具体的上游 IP 列表。 */
  trustProxy: boolean | string | string[];
  sessionTtlHours: number;
  bootstrap: { email?: string; password?: string };
  egressDailyLimitBytes: number;
  allowPrivateOrigins: boolean;
  /** 壁纸图片来源。人机验证的滑块背景从这里取图，转存后使用。 */
  wallpaper: { apiUrl: string; allowedImageHosts: string[]; maxImageBytes: number };
  /** 防护盾 */
  shield: {
    /** 反向代理在访客真实 IP 右边固定追加的跳数。trae-deploy 的边缘是 2（2026-12-20 实测）。直连部署填 0。 */
    trustedHops: number;
    /** 对外的访问地址，例如 https://m-shield.traesite.cn。控制台生成接入代码时用。不填就按请求里的 Host 推算。 */
    publicUrl: string | null;
    /** 构建好的脚本目录。 */
    clientDir: string;
    /** 题目素材目录。 */
    assetsDir: string;
    /**
     * 离线 IP 库目录（DB-IP Lite 的 ASN 库和国家库，CC BY 4.0）。不填就是素材目录下的 geo/。
     * 单独给一个变量是为了自托管时能把库放在数据卷上，每月用 scripts/fetch-geoip.ts 更新而不用重新构建应用。
     * 目录不存在或没有文件时不报错，只是 ASN/国家规则和机房识别退化成「只认边缘透传的头」。
     */
    geoDir: string | null;
    /** 回源时等源站响应头的最长时间。边缘 30 秒会断开，默认 25 秒。 */
    originHeadersTimeoutMs: number;
    /** 回源时响应体两个数据块之间的最长空闲时间。 */
    originBodyIdleMs: number;
    /** 额外信任的 CA 证书文件（PEM）。源站用私有 CA 签的证书时配置。 */
    originCaFile: string | null;
    /** 定时清理过期的计数、挑战编号，并刷新站点缓存的间隔。0 表示不做。 */
    maintenanceIntervalMs: number;
  };
  /**
   * 原始事件和分钟聚合的保留。报表读的是分钟聚合；原始事件只用于事件列表、排行榜和 IP 查询。
   * 存储额度小的托管数据库（比如免费档）靠这几项把体积守住。
   */
  events: {
    /** 原始事件保留多少天。策略的影响预览会回看 7 天，所以别低于 8。0 表示不按时间删。 */
    retentionDays: number;
    /** 每个站点最多留多少条原始事件，超了从最旧的删起。0 表示不限制。 */
    maxPerSite: number;
    /** 分钟聚合保留多少天。 */
    rollupRetentionDays: number;
  };
  /** 控制台构建产物的目录。部署时和接口同站点；本地开发走 Vite，目录不存在就不发。 */
  consoleDir: string;
  /** 邮件（EmailThing）。注册验证码和找回密码的邮件从这里发。令牌和发信地址都有才算配置好，见 isEmailConfigured。 */
  email: EmailConfig;
}

export interface EmailConfig {
  /** 发信接口的完整地址。 */
  apiUrl: string;
  /** EmailThing 的 API 令牌（Bearer）。 */
  apiToken: string;
  /** 发信地址。必须是这个令牌所属邮箱里已经添加的别名，否则对方会回 400 invalid alias。 */
  from: string;
}

type Env = Record<string, string | undefined>;

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return TRUE_VALUES.has(value.trim().toLowerCase());
}

function parseIntOpt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`${name} 必须是整数，收到：${value}`);
  return n;
}

/** MESHIELD_TRUST_PROXY：true / false，或逗号分隔的可信上游 IP。 */
function parseTrustProxy(value: string | undefined): boolean | string[] {
  const raw = value?.trim();
  if (!raw) return false;
  if (TRUE_VALUES.has(raw.toLowerCase())) return true;
  if (raw.toLowerCase() === 'false' || raw === '0') return false;
  const ips = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return ips.length > 0 ? ips : false;
}

/** 读取 KEY=VALUE 文件。已存在的环境变量优先，不会被文件覆盖。 */
export function loadDotEnv(file: string, env: Env): boolean {
  if (!existsSync(file)) return false;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    if (env[key] === undefined) env[key] = value;
  }
  return true;
}

function decodeKey(raw: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  const buf = Buffer.from(raw, 'base64');
  if (buf.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) {
    throw new Error('MESHIELD_MASTER_KEY 既不是 64 位十六进制，也不是合法的 base64');
  }
  return buf;
}

function loadMasterKey(raw: string | undefined, env: AppEnv): Pick<Config, 'masterKey' | 'masterKeyIsDevFallback'> {
  if (raw && raw.trim()) {
    const key = decodeKey(raw.trim());
    if (key.length !== 32) throw new Error('MESHIELD_MASTER_KEY 解码后必须是 32 字节');
    return { masterKey: key, masterKeyIsDevFallback: false };
  }
  if (env === 'production') throw new Error('生产环境必须设置 MESHIELD_MASTER_KEY');
  return { masterKey: createHash('sha256').update('mshield-dev-master-key').digest(), masterKeyIsDevFallback: true };
}

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): Config {
  if (env.MESHIELD_SKIP_DOTENV !== '1') {
    loadDotEnv(resolve(cwd, '.env'), env);
  }
  const nodeEnv = env.NODE_ENV ?? 'development';
  const appEnv: AppEnv = nodeEnv === 'production' || nodeEnv === 'test' ? nodeEnv : 'development';

  const databaseUrl = env.MESHIELD_DATABASE_URL?.trim() || undefined;
  // 先查主密钥，再查内部令牌：前者更根本，报错时先说它。
  const master = loadMasterKey(env.MESHIELD_MASTER_KEY, appEnv);
  let ingestToken = env.MESHIELD_INGEST_TOKEN?.trim() || '';
  if (!ingestToken) {
    if (appEnv === 'production') throw new Error('生产环境必须设置 MESHIELD_INGEST_TOKEN');
    ingestToken = randomBytes(24).toString('hex');
  }

  return {
    env: appEnv,
    host: env.HOST?.trim() || (appEnv === 'production' ? '0.0.0.0' : '127.0.0.1'),
    // 本地开发的默认端口。Windows 上 Hyper-V/WSL 会动态保留一些端口段（用
    // `netsh interface ipv4 show excludedportrange protocol=tcp` 查看），撞上了会报 EACCES，届时用 PORT 换一个。
    port: parseIntOpt(env.PORT, 4787, 'PORT'),
    logLevel: env.LOG_LEVEL?.trim() || 'info',
    database: {
      mode: databaseUrl ? 'postgres' : 'pglite',
      url: databaseUrl,
      pgliteDir: env.MESHIELD_PGLITE_DIR?.trim() || '.data/pglite',
    },
    ...master,
    ingestToken,
    corsOrigins: (env.MESHIELD_CORS_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    cookieSecure: parseBool(env.MESHIELD_COOKIE_SECURE, appEnv === 'production'),
    trustProxy: parseTrustProxy(env.MESHIELD_TRUST_PROXY),
    sessionTtlHours: parseIntOpt(env.MESHIELD_SESSION_TTL_HOURS, 72, 'MESHIELD_SESSION_TTL_HOURS'),
    bootstrap: {
      email: env.MESHIELD_BOOTSTRAP_EMAIL?.trim() || undefined,
      password: env.MESHIELD_BOOTSTRAP_PASSWORD?.trim() || undefined,
    },
    egressDailyLimitBytes: parseIntOpt(env.MESHIELD_EGRESS_DAILY_LIMIT_BYTES, 10_737_418_240, 'MESHIELD_EGRESS_DAILY_LIMIT_BYTES'),
    allowPrivateOrigins: parseBool(env.MESHIELD_ALLOW_PRIVATE_ORIGINS, false),
    wallpaper: {
      apiUrl: env.MESHIELD_WALLPAPER_API_URL?.trim() || DEFAULT_WALLPAPER_SOURCE.apiUrl,
      allowedImageHosts: splitList(env.MESHIELD_IMAGE_HOST_ALLOWLIST) ?? [...DEFAULT_WALLPAPER_SOURCE.allowedImageHosts],
      maxImageBytes: parseIntOpt(env.MESHIELD_IMAGE_MAX_BYTES, DEFAULT_WALLPAPER_SOURCE.maxImageBytes, 'MESHIELD_IMAGE_MAX_BYTES'),
    },
    shield: {
      trustedHops: parseIntOpt(env.MESHIELD_TRUSTED_HOPS, 2, 'MESHIELD_TRUSTED_HOPS'),
      publicUrl: normalizePublicUrl(env.MESHIELD_PUBLIC_URL),
      clientDir: env.MESHIELD_CLIENT_DIR?.trim() || firstExisting(cwd, ['client', 'apps/sdk/dist', '../../apps/sdk/dist'], 'client'),
      assetsDir: env.MESHIELD_ASSETS_DIR?.trim() || firstExisting(cwd, ['assets', 'apps/api/assets', '../../apps/api/assets'], 'assets'),
      geoDir: env.MESHIELD_GEO_DIR?.trim() || null,
      originHeadersTimeoutMs: parseIntOpt(env.MESHIELD_ORIGIN_HEADERS_TIMEOUT_MS, 25_000, 'MESHIELD_ORIGIN_HEADERS_TIMEOUT_MS'),
      originBodyIdleMs: parseIntOpt(env.MESHIELD_ORIGIN_BODY_IDLE_MS, 60_000, 'MESHIELD_ORIGIN_BODY_IDLE_MS'),
      originCaFile: env.MESHIELD_ORIGIN_CA_FILE?.trim() || null,
      maintenanceIntervalMs: parseIntOpt(env.MESHIELD_MAINTENANCE_INTERVAL_MS, 300_000, 'MESHIELD_MAINTENANCE_INTERVAL_MS'),
    },
    events: {
      retentionDays: parseIntOpt(env.MESHIELD_EVENT_RETENTION_DAYS, 30, 'MESHIELD_EVENT_RETENTION_DAYS'),
      maxPerSite: parseIntOpt(env.MESHIELD_EVENT_MAX_PER_SITE, 200_000, 'MESHIELD_EVENT_MAX_PER_SITE'),
      rollupRetentionDays: parseIntOpt(env.MESHIELD_ROLLUP_RETENTION_DAYS, 400, 'MESHIELD_ROLLUP_RETENTION_DAYS'),
    },
    consoleDir: env.MESHIELD_CONSOLE_DIR?.trim() || firstExisting(cwd, ['console', 'apps/console/dist', '../../apps/console/dist'], 'console'),
    email: {
      apiUrl: env.MESHIELD_EMAIL_API_URL?.trim() || DEFAULT_EMAIL_API_URL,
      apiToken: env.MESHIELD_EMAIL_API_TOKEN?.trim() || '',
      from: env.MESHIELD_EMAIL_FROM?.trim() || '',
    },
  };
}

/**
 * EmailThing 发信接口的地址。2026-12-22 对照官方来源核对过：
 *   https://github.com/RiskyMH/EmailThing  apps/api/src/routes/v0/README.md（接口地址、请求头、字段）
 *   npm 包 emailthing@0.0.10 的 src/api.ts（baseURL = https://api.emailthing.app/api/v0，send → POST /send）
 * 任务里给的文档路径 apps/web/app/api/v0/README.md 已经搬走了，以仓库现在的位置为准。
 */
export const DEFAULT_EMAIL_API_URL = 'https://api.emailthing.app/api/v0/send';

/** 对外地址只认 http(s)，去掉末尾的斜杠。填错了启动时就报，别等到控制台里生成出错误的接入代码。 */
function normalizePublicUrl(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('MESHIELD_PUBLIC_URL 只支持 http 和 https');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('MESHIELD_PUBLIC_URL 只填协议和域名，不要带路径');
  return url.origin;
}

/** 依次找第一个存在的目录；都没有时用最后一个作为兜底。 */
function firstExisting(cwd: string, candidates: string[], fallback: string): string {
  for (const c of candidates) {
    const abs = resolve(cwd, c);
    if (existsSync(abs)) return abs;
  }
  return resolve(cwd, fallback);
}

/** 逗号分隔的列表，去空项。没填时返回 undefined，好让调用方用自己的默认值。 */
function splitList(value: string | undefined): string[] | undefined {
  const items = (value ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}
