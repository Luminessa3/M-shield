import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { REASON_CODES } from '@mshield/protocol';
import { requireAuth } from '../plugins/auth';

const ReasonCodeSchema = Type.Object({
  code: Type.String(),
  category: Type.Union([
    Type.Literal('allow'),
    Type.Literal('challenge'),
    Type.Literal('block'),
    Type.Literal('info'),
  ]),
  title: Type.String(),
  explanation: Type.String(),
});

export const metaRoutes: FastifyPluginAsyncTypebox = async (app) => {
  app.get('/healthz', async () => ({ ok: true as const }));

  // 存活不等于可用：这里顺手查一次数据库。
  app.get('/readyz', async (_req, reply) => {
    try {
      await app.db.query('SELECT 1');
      // geo：离线 IP 库有没有带上（带上了自定义规则里的国家/ASN 才可靠）。
      return { ok: true as const, database: app.db.mode, geo: app.shield.geo.size > 0 };
    } catch (err) {
      app.log.error({ err }, 'readiness check failed');
      return reply.code(503).send({ ok: false as const, database: app.db.mode });
    }
  });

  // 原因码目录。控制台用它把 code 翻译成大白话。
  app.get(
    '/api/v1/reason-codes',
    { preHandler: requireAuth, schema: { response: { 200: Type.Array(ReasonCodeSchema) } } },
    async () => REASON_CODES.map((r) => ({ ...r })),
  );
};
