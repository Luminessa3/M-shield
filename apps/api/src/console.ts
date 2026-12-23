import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config';
import { sendStatic } from './shield/static';

/**
 * 控制台（React 单页应用）的静态文件。部署时控制台和接口在同一个站点里，这里把构建产物发出去。
 * 本地开发时控制台走 Vite 的开发服务器（5173），这个目录不存在就什么都不做。
 *
 * 路由的分工：
 *   /assets/*            控制台的脚本和样式，文件名带内容哈希，缓存一年
 *   /                    控制台首页
 *   其它 GET 且浏览器想要网页的地址  也给控制台首页，由前端路由接管（/sites/xxx、/ips 等）
 *   /api、/internal、/shield/api、/s 下的未知地址  还是按接口处理，返回 JSON 的 404
 */
export function registerConsole(app: FastifyInstance, config: Pick<Config, 'consoleDir'>): boolean {
  const dir = config.consoleDir;
  const index = join(dir, 'index.html');
  if (!existsSync(index)) return false;

  const sendIndex = (_req: FastifyRequest, reply: FastifyReply): FastifyReply =>
    reply.header('cache-control', 'no-cache').header('x-content-type-options', 'nosniff').type('text/html; charset=utf-8').send(readFileSync(index, 'utf8'));

  app.get('/assets/*', async (req, reply) => sendStatic(dir, `assets/${(req.params as { '*': string })['*']}`, req, reply, 'public, max-age=31536000, immutable'));
  app.get('/', sendIndex);
  app.get('/index.html', sendIndex);
  app.setNotFoundHandler((req, reply) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    const wantsHtml = /\btext\/html\b/i.test(String(req.headers.accept ?? ''));
    const apiLike = path === '/api' || path.startsWith('/api/') || path.startsWith('/internal') || path.startsWith('/shield/api/') || path.startsWith('/s/') || path.startsWith('/shield/') || path.startsWith('/cdn-cgi');
    if (apiLike) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: `没有这个接口：${req.method} ${req.url}` } });
    // 构建时被复制到 dist 根的静态文件（public/logo.svg 这类）：没有内容哈希，缓存一小时。
    // 只按「像文件名」的地址试，否则 /privacy 这种前端路由会被这里吃掉。
    const rel = path.replace(/^\/+/, '');
    if (req.method === 'GET' && /\.[a-z0-9]{1,8}$/i.test(rel)) {
      return sendStatic(dir, rel, req, reply, 'public, max-age=3600');
    }
    if (req.method === 'GET' && wantsHtml) return sendIndex(req, reply);
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: `没有这个接口：${req.method} ${req.url}` } });
  });
  return true;
}
