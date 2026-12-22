import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * 很小的静态文件服务。只做三件事：不许路径穿越、按后缀给类型、按目录给缓存策略。
 *   /shield/cdn/v/<版本>/…  脚本，内容不变，缓存一年
 *   /shield/cdn/stable/…    始终是最新版本的脚本，缓存 5 分钟（接入代码默认用它）
 *   /shield/cdn/…           不带任何前缀的地址，每次都向服务器确认有没有新版本
 *   /shield/assets/…        题目素材，文件名带内容哈希，缓存 30 天
 */

const MIME: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** 题目素材目录只对外提供图片。索引文件（index.json）记着每个字形是哪个字、每张背景的缺口在哪，绝不能对外提供。 */
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** 把请求里的相对路径变成磁盘上的绝对路径。越界、含控制字符、后缀不认识的一律返回 null。传了 only 就再按它过滤后缀。 */
export function safeFilePath(root: string, requestPath: string, only?: Set<string>): { abs: string; ext: string } | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (!decoded || /[\u0000-\u001f\\]/.test(decoded) || decoded.split('/').some((seg) => seg === '..')) return null;
  const ext = extname(decoded).toLowerCase();
  if (!MIME[ext] || (only && !only.has(ext))) return null;
  const base = resolve(root);
  const abs = resolve(base, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  return { abs, ext };
}

export async function sendStatic(root: string, requestPath: string, req: FastifyRequest, reply: FastifyReply, cacheControl: string, only?: Set<string>): Promise<void> {
  const safe = safeFilePath(root, requestPath, only);
  if (!safe) {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: '没有这个文件' } });
    return;
  }
  let size: number;
  let mtime: number;
  try {
    const s = await stat(safe.abs);
    if (!s.isFile()) throw new Error('not a file');
    size = s.size;
    mtime = Math.floor(s.mtimeMs);
  } catch {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: '没有这个文件' } });
    return;
  }
  const etag = `"${size.toString(36)}-${mtime.toString(36)}"}`;
  reply.header('content-type', MIME[safe.ext]).header('cache-control', cacheControl).header('etag', etag).header('x-content-type-options', 'nosniff');
  if (req.headers['if-none-match'] === etag) {
    reply.code(304).send();
    return;
  }
  reply.header('content-length', size);
  await reply.code(200).send(createReadStream(safe.abs));
}
