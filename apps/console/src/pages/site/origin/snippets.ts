/** 源站校验网关签名的代码片段。keyId 来自控制台，密钥只出现在用户手里。 */

const COMMON_HEAD = (keyId: string) => [
  "const crypto = require('node:crypto');",
  '',
  '// 密钥编号在 M-Shield 控制台「源站」页；密钥本身只在创建或轮换时显示一次。',
  `const MSHIELD_KEY_ID = '${keyId || 'key_xxxxxxxxxxxx'}';`,
  "const MSHIELD_SECRET = process.env.MSHIELD_ORIGIN_SECRET; // 不要把密钥写进代码",
  "const HEADER = 'x-mshield-signature';",
  'const PATTERN = /^v1=([A-Za-z0-9_-]{1,64}):(\\d{1,12}):([0-9a-f]{64})$/;',
  '',
  '// 签名输入：HTTP 方法、请求路径（含查询串）、签名时间，三行，用换行分隔。',
  'function expectedSignature(method, pathWithQuery, ts) {',
  '  return crypto',
  "    .createHmac('sha256', MSHIELD_SECRET)",
  "    .update(`${method.toUpperCase()}\\n${pathWithQuery}\\n${ts}`)",
  "    .digest('hex');",
  '}',
  '',
  '// 返回 null 表示签名有效；否则返回拒绝原因。',
  'function checkSignature(header, method, pathWithQuery) {',
  '  const m = PATTERN.exec(header || "");',
  '  if (!m || m[1] !== MSHIELD_KEY_ID) return "bad key";',
  '  const ts = Number(m[2]);',
  '  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return "expired";',
  '  const expected = expectedSignature(method, pathWithQuery, ts);',
  '  const ok = expected.length === m[3].length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[3]));',
  '  return ok ? null : "mismatch";',
  '}',
];

export function expressSnippet(keyId: string): string {
  return [
    '// M-Shield 源站签名校验（Express 4 / 5）。放在所有路由之前。',
    ...COMMON_HEAD(keyId),
    '',
    'function mshieldSignatureGuard(req, res, next) {',
    '  // Express 里 req.originalUrl 是带查询串的路径。',
    '  const why = checkSignature(req.headers[HEADER], req.method, req.originalUrl);',
    "  if (why) return res.status(403).send('forbidden');",
    '  next();',
    '}',
    '',
    'app.use(mshieldSignatureGuard);',
  ].join('\n');
}

/**
 * Fastify 的源站签名校验。
 * 导出的是一个普通函数，不是插件：必须在根实例上直接调用（mshieldSignatureGuard(app)），钩子才对之后注册的所有路由生效。
 * 写成插件再 app.register() 的话，钩子只作用于插件自己作用域里的路由，根上的业务路由不受保护（实测过）。
 */
export function fastifySnippet(keyId: string): string {
  return [
    '// M-Shield 源站签名校验（Fastify 5）。',
    '// 用法：在注册任何业务路由之前，对根实例直接调用一次：',
    '//   const mshieldSignatureGuard = require(\'./mshield-signature-guard\');',
    '//   mshieldSignatureGuard(app);',
    '// 不要用 app.register()：那样钩子只作用于插件自己作用域里的路由，根上的路由不受保护。',
    ...COMMON_HEAD(keyId),
    '',
    'function mshieldSignatureGuard(app) {',
    "  app.addHook('onRequest', async (req, reply) => {",
    '    // Fastify 里 req.url 是带查询串的路径。',
    '    const why = checkSignature(req.headers[HEADER], req.method, req.url);',
    "    if (why) return reply.code(403).send('forbidden');",
    '  });',
    '}',
    '',
    'module.exports = mshieldSignatureGuard;',
  ].join('\n');
}

/** 其它语言照着这几条规则实现即可。 */
export const SIGNATURE_RULES: { title: string; body: string }[] = [
  { title: '请求头', body: 'x-mshield-signature: v1=<密钥编号>:<Unix 秒>:<HMAC 的十六进制>' },
  { title: '签名输入', body: '三行文本，用换行符 \\n 连接：HTTP 方法（大写）、请求路径（含查询串，不含域名）、签名时间（Unix 秒）。' },
  { title: '算法', body: 'HMAC-SHA256，密钥是控制台给的源站密钥，结果转小写十六进制（64 位）。' },
  { title: '时间窗', body: '签名时间与当前时间相差不能超过 300 秒。' },
  { title: '拒绝', body: '格式不对、密钥编号不符、过期、签名不匹配，任一情况都返回 403。' },
];
