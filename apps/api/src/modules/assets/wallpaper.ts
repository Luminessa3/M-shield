import { AppError } from '../../lib/errors';
import { detectImage, type ImageInfo } from '../../lib/image';

/**
 * 壁纸图片来源：小小API（xxapi.cn）的随机壁纸接口。
 *
 *   GET https://v2.xxapi.cn/api/wallpaper             → JSON：{ code, msg, data: 图片地址 }
 *   GET https://v2.xxapi.cn/api/wallpaper?return=302  → 302，Location 指向图片
 *
 * 不需要密钥。官方文档标注的频率限制是 100 次/秒（2026-12-20 核对，https://xxapi.cn/doc/wallpaper）。
 * 实测每次返回不同的图片，图片在 images.xxapi.cn 上，是 1600×900 的 JPEG，83–283 KB。
 *
 * 用法：拿 data 里的地址，下载后转存到自己的存储，再裁成题型需要的尺寸。
 * 不建议在用户请求的路径上现取：那是第三方接口，延迟和可用性都不由我们控制。
 * 图片是随机壁纸，没有类别标签，所以适合做滑块拼图的背景，做不了「选出所有猫」这种需要语义的题。
 */
export interface WallpaperSourceConfig {
  apiUrl: string;
  /** 允许下载图片的主机。接口返回的地址来自第三方，不能它说下什么就下什么。 */
  allowedImageHosts: readonly string[];
  /** 单张图片的字节上限。 */
  maxImageBytes: number;
  /** 只允许 https。本地用明文服务做测试时才关掉。 */
  requireHttps: boolean;
  timeoutMs: number;
}

export const DEFAULT_WALLPAPER_SOURCE: WallpaperSourceConfig = {
  apiUrl: 'https://v2.xxapi.cn/api/wallpaper',
  allowedImageHosts: ['images.xxapi.cn'],
  maxImageBytes: 8 * 1024 * 1024,
  requireHttps: true,
  timeoutMs: 15_000,
};

/** 响应体最多读这么多字节。正常情况下这段 JSON 只有 118 字节。 */
const MAX_JSON_BYTES = 64 * 1024;

const USER_AGENT = 'M-Shield-AssetFetcher/0.1 (+local asset pipeline)';

export interface WallpaperRef {
  url: string;
}

interface UpstreamJson {
  code?: unknown;
  msg?: unknown;
  data?: unknown;
}

function upstreamError(detail: string): AppError {
  return new AppError(502, 'WALLPAPER_UPSTREAM_ERROR', `壁纸接口不可用：${detail}`);
}

/**
 * 校验一个图片地址是否允许下载：协议和主机都要在白名单里。
 * 这一步在发任何网络请求之前做，防止第三方接口返回内网地址把我们变成探测内网的跳板。
 */
export function assertDownloadableUrl(rawUrl: string, config: WallpaperSourceConfig): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError(502, 'WALLPAPER_URL_REJECTED', '壁纸接口返回的图片地址不是合法的 URL');
  }
  const protocolOk = config.requireHttps ? url.protocol === 'https:' : url.protocol === 'https:' || url.protocol === 'http:';
  if (!protocolOk) {
    throw new AppError(502, 'WALLPAPER_URL_REJECTED', `壁纸接口返回的图片地址协议不对：${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new AppError(502, 'WALLPAPER_URL_REJECTED', '壁纸接口返回的图片地址不该带用户名或密码');
  }
  if (!config.allowedImageHosts.includes(url.hostname.toLowerCase())) {
    throw new AppError(502, 'WALLPAPER_URL_REJECTED', `壁纸接口返回的图片地址不在允许的主机名单里：${url.hostname}`);
  }
  return url.toString();
}

async function readWithLimit(res: Response, limit: number, tooLarge: () => AppError): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/** 请求一次接口，拿到一张随机壁纸的地址（JSON 方式）。 */
export async function fetchWallpaper(config: WallpaperSourceConfig = DEFAULT_WALLPAPER_SOURCE): Promise<WallpaperRef> {
  let res: Response;
  try {
    res = await fetch(config.apiUrl, { headers: { accept: 'application/json', 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(config.timeoutMs) });
  } catch (err) {
    throw upstreamError(err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) throw upstreamError(`HTTP ${res.status}`);
  const body = await readWithLimit(res, MAX_JSON_BYTES, () => upstreamError('返回的内容大得不像正常响应'));

  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw upstreamError('返回的不是 JSON');
  }
  if (typeof json !== 'object' || json === null) throw upstreamError('返回的不是对象');
  const { code, msg, data } = json as UpstreamJson;
  if (code !== 200) {
    throw upstreamError(`code=${String(code)} msg=${typeof msg === 'string' ? msg : ''}`.trim());
  }
  if (typeof data !== 'string' || !data) {
    throw upstreamError('返回里没有图片地址');
  }
  return { url: assertDownloadableUrl(data, config) };
}

/** 请求一次接口，从 302 的 Location 里拿图片地址。少一次往返，但拿不到 msg。 */
export async function fetchWallpaperRedirect(config: WallpaperSourceConfig = DEFAULT_WALLPAPER_SOURCE): Promise<WallpaperRef> {
  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}?return=302`, { redirect: 'manual', headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(config.timeoutMs) });
  } catch (err) {
    throw upstreamError(err instanceof Error ? err.message : String(err));
  }
  if (res.status < 300 || res.status > 308) throw upstreamError(`本该返回跳转，实际是 HTTP ${res.status}`);
  const location = res.headers.get('location');
  if (!location) throw upstreamError('跳转响应里没有 Location');
  return { url: assertDownloadableUrl(location, config) };
}

export interface DownloadedImage {
  url: string;
  bytes: Buffer;
  info: ImageInfo;
}

/** 下载图片。先过地址白名单，再限大小，最后按文件头确认它真是图片。 */
export async function downloadImage(rawUrl: string, config: WallpaperSourceConfig = DEFAULT_WALLPAPER_SOURCE): Promise<DownloadedImage> {
  const url = assertDownloadableUrl(rawUrl, config);
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'error', headers: { 'user-agent': USER_AGENT, accept: 'image/*' }, signal: AbortSignal.timeout(config.timeoutMs) });
  } catch (err) {
    throw upstreamError(err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) throw upstreamError(`图片 HTTP ${res.status}`);

  const bytes = await readWithLimit(res, config.maxImageBytes, () => new AppError(502, 'IMAGE_TOO_LARGE', `图片超过 ${config.maxImageBytes} 字节的上限`));
  const info = detectImage(bytes);
  if (!info) {
    // 限流或鉴权失败时，有的接口会返回一段 HTML 报错页。按文件头识别，不让它混进素材库。
    throw new AppError(502, 'IMAGE_NOT_IMAGE', '下载到的内容不是图片（可能是一段报错页）');
  }
  return { url, bytes, info };
}
