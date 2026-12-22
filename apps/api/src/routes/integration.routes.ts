import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { IntegrationInfo } from '@mshield/protocol';
import { CLEARANCE_COOKIE, RETURN_TOKEN_PARAM } from '@mshield/protocol';
import { requireAuth } from '../plugins/auth';
import { PUZZLE_ASSET_PATH } from '../shield/puzzles';

export const integrationRoutes: FastifyPluginAsyncTypebox = async (app) => {
  // 接入指引要用的地址。对外地址优先取配置里的 MESHIELD_PUBLIC_URL；没配就按这次请求的协议和主机名推算
  // （本地开发时是 http://127.0.0.1:端口）。
  app.get('/api/v1/integration', { preHandler: requireAuth, schema: { response: { 200: IntegrationInfo } } }, async (req) => {
    const { settings, deps } = app.shield;
    const host = String(req.headers.host ?? '').trim();
    const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0]?.trim() || 'http';
    const baseUrl = settings.publicUrl ?? (host ? `${proto}://${host}` : '');
    // 接入代码默认用「稳定版」地址（始终是最新脚本，缓存 5 分钟），不要用带版本号的：那样更新脚本后，
    // 别人网页里缓存的旧脚本要等他们改代码才会换。版本号仍然给出来，想固定版本的人可以自己拼 /shield/cdn/v/<版本>/。
    const stable = (name: string): string => `${baseUrl}/shield/cdn/stable/${name}`;
    const sample = deps.pack.randomBackground();
    return {
      baseUrl,
      build: settings.build,
      captchaScript: stable('captcha.js'),
      shieldScript: stable('shield.js'),
      cookieName: CLEARANCE_COOKIE,
      returnParam: RETURN_TOKEN_PARAM,
      sampleBackground: sample ? `${baseUrl}${PUZZLE_ASSET_PATH}/puzzles/${sample.file}` : null,
    };
  });
};
