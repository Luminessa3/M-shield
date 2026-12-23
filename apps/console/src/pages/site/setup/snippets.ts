/**
 * 接入代码片段。密钥一律用环境变量，不写进代码；siteKey 是公开的，可以直接写。
 * 这些片段是给站长复制粘贴的，改之前要确认和防护盾的实际行为一致。
 */

/** 托管的挑战页地址。return 必须是站点登记过的主机名之一。 */
export function hostedChallengeUrl(baseUrl: string, siteKey: string, backUrl: string): string {
  return `${baseUrl}/shield/challenge?sitekey=${encodeURIComponent(siteKey)}&return=${encodeURIComponent(backUrl)}`;
}

// ---------- 人机验证组件 ----------

export function captchaHtml(siteKey: string, scriptUrl: string): string {
  return [
    '<!-- 放在表单里。验证通过后，令牌会自动写进名字为 mshield-captcha-response 的隐藏字段。 -->',
    '<!-- data-action 写这个表单是干什么的（登录、注册、下单……）。后端校验时传同一个值，',
    '     这一题就不能被拿到别的表单上去用。 -->',
    `<div class="mshield-captcha" data-sitekey="${siteKey}" data-action="login"></div>`,
    '',
    '<!-- 放在页面末尾，或者带 async defer 放在 head 里。 -->',
    `<script src="${scriptUrl}" async defer><\/script>`,
  ].join('\n');
}

export function captchaJsRender(siteKey: string, scriptUrl: string): string {
  return [
    `<script src="${scriptUrl}" async defer><\/script>`,
    '<script>',
    "  // 脚本加载完成后会自动渲染页面上所有 .mshield-captcha。也可以自己指定位置：",
    '  window.mshieldCaptcha.render("#my-widget", {',
    `    sitekey: "${siteKey}",`,
    '    action: "login", // 这个验证是给哪个动作做的，和下面的后端校验对上',
    '    callback: (token) => {',
    '      // 验证通过。把 token 随表单提交，或者放进请求头。',
    '    },',
    '    "expired-callback": () => {',
    '      // 令牌 5 分钟后过期，组件会自动复位，用户需要重新验证。',
    '    },',
    '  });',
    '<\/script>',
    '<div id="my-widget"></div>',
  ].join('\n');
}

/**
 * 网站后端校验凭证：调防护盾的接口。
 * 会改数据的接口都建议走这里：只有这个接口会拒「同一个凭证用第二次」，也能核对 action。
 */
export function siteverifyNode(baseUrl: string): string {
  return [
    '// 表单处理里，拿到用户提交的令牌后校验。密钥放在环境变量 MSHIELD_SECRET。',
    'async function verifyCaptcha(token, remoteIp, action = "login") {',
    `  const res = await fetch('${baseUrl}/shield/api/v1/captcha/siteverify', {`,
    "    method: 'POST',",
    "    headers: { 'content-type': 'application/json' },",
    '    body: JSON.stringify({',
    '      secret: process.env.MSHIELD_SECRET,',
    '      response: token,',
    '      remoteip: remoteIp, // 可选。传了会核对访客网段。',
    '      action, // 和页面上 data-action 一致；对不上会回 action-mismatch',
    '    }),',
    '    signal: AbortSignal.timeout(5000),',
    '  });',
    '  const data = await res.json();',
    '  return data.success === true;',
    '}',
  ].join('\n');
}

/**
 * 网站后端校验凭证：不调接口，拿密钥离线校验（HS256 的 JWT）。没有网络开销，过期或密钥不对都验不过。
 * 注意：离线校验**不检查「这个凭证用没用过」**，也没有动作核对。会改数据的接口请用上面的 siteverify，
 * 这里适合 GET、页面加载这类幂等检查。
 */
export function offlineVerifyNode(): string {
  return [
    "// npm install jsonwebtoken    密钥放在环境变量 MSHIELD_SECRET",
    "const jwt = require('jsonwebtoken');",
    '',
    "const MSHIELD_SECRET = process.env.MSHIELD_SECRET;",
    "const MSHIELD_SITEKEY = 'sk_你的站点标识';",
    '',
    '/**',
    ' * 返回解析后的凭证内容；无效返回 null。',
    ' * expectType：表单凭证传 "captcha"，嵌入式防护盾的通行令牌传 "clearance"。',
    ' * 只做幂等检查：它不拦「同一个凭证用两次」，也不核对 action。',
    ' */',
    'function verifyOffline(token, expectType) {',
    '  try {',
    "    const c = jwt.verify(token, MSHIELD_SECRET, { algorithms: ['HS256'] });",
    "    if (c.iss !== 'mshield' || c.typ !== expectType || c.sub !== MSHIELD_SITEKEY) return null;",
    '    return c;',
    '  } catch {',
    '    return null; // 签名不对、过期、格式不对',
    '  }',
    '}',
  ].join('\n');
}

export function offlineVerifyPython(): string {
  return [
    '# pip install PyJWT        密钥放在环境变量 MSHIELD_SECRET',
    'import os, jwt',
    '',
    'MSHIELD_SECRET = os.environ["MSHIELD_SECRET"]',
    'MSHIELD_SITEKEY = "sk_你的站点标识"',
    '',
    'def verify_offline(token: str, expect_type: str = "captcha"):',
    '    """返回凭证内容；无效返回 None。表单凭证传 "captcha"，通行令牌传 "clearance"。"""',
    '    try:',
    '        c = jwt.decode(token, MSHIELD_SECRET, algorithms=["HS256"])',
    '    except jwt.PyJWTError:',
    '        return None',
    '    if c.get("iss") != "mshield" or c.get("typ") != expect_type or c.get("sub") != MSHIELD_SITEKEY:',
    '        return None',
    '    return c',
  ].join('\n');
}

// ---------- 嵌入式防护盾 ----------

export function shieldHtml(siteKey: string, scriptUrl: string): string {
  return [
    '<!-- 放在每个页面的 </body> 前。访客第一次访问时在后台完成验证，通行令牌写进 Cookie __mshield_clearance。 -->',
    `<script src="${scriptUrl}" data-sitekey="${siteKey}"><\/script>`,
  ].join('\n');
}

/** 网站自己的「验证页」：中间件发现没有通行令牌时返回它。验证通过后脚本会自动刷新页面。 */
export function challengePageHtml(siteKey: string, scriptUrl: string): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>正在验证</title>',
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6fa;font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}</style>',
    '</head>',
    '<body>',
    '  <!-- 有这个 data 属性的元素是防护盾的容器：验证界面画在这里，通过后页面自动刷新。 -->',
    `  <div data-mshield-challenge style="width:100%;max-width:400px;padding:16px"></div>`,
    '  <!-- data-mshield-challenge-page 告诉脚本「这是网站后端返回的验证页」：手上有旧令牌也会重新验证（换了网络、后端不认的情况），刷新有上限。 -->',
    `  <script src="${scriptUrl}" data-sitekey="${siteKey}" data-mshield-challenge-page><\/script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

/** Express 中间件：没有有效通行令牌的访客，打开网页时给验证页，调接口时给 403。 */
export function clearanceMiddlewareExpress(siteKey: string, scriptUrl: string): string {
  return [
    '// npm install jsonwebtoken    放在所有路由之前。密钥放在环境变量 MSHIELD_SECRET。',
    "const jwt = require('jsonwebtoken');",
    '',
    "const MSHIELD_SECRET = process.env.MSHIELD_SECRET;",
    `const MSHIELD_SITEKEY = '${siteKey}';`,
    "const COOKIE = '__mshield_clearance';",
    '',
    `const CHALLENGE_PAGE = ${JSON.stringify(challengePageHtml(siteKey, scriptUrl))};`,
    '',
    'function readCookie(header, name) {',
    '  for (const part of String(header || "").split(";")) {',
    '    const [k, ...v] = part.trim().split("=");',
    '    if (k === name) return v.join("=");',
    '  }',
    '  return null;',
    '}',
    '',
    'function hasClearance(req) {',
    '  const token = readCookie(req.headers.cookie, COOKIE);',
    '  if (!token) return false;',
    '  try {',
    "    const c = jwt.verify(token, MSHIELD_SECRET, { algorithms: ['HS256'] });",
    "    return c.iss === 'mshield' && c.typ === 'clearance' && c.sub === MSHIELD_SITEKEY;",
    '  } catch {',
    '    return false;',
    '  }',
    '}',
    '',
    '// 放行静态文件和防护盾自己的接口。',
    'const SKIP = /\\.(css|js|png|jpe?g|gif|webp|svg|ico|woff2?|map)$/i;',
    '',
    'function mshieldGuard(req, res, next) {',
    '  if (SKIP.test(req.path) || req.method === "OPTIONS") return next();',
    '  if (hasClearance(req)) return next();',
    '  // 接口请求（fetch / XHR）没法显示验证页：返回 403，前端脚本会先完成验证再重试。',
    '  const wantsHtml = /text\\/html/i.test(req.headers.accept || "");',
    '  if (!wantsHtml) return res.status(403).json({ error: "challenge_required" });',
    "  return res.status(403).type('html').send(CHALLENGE_PAGE);",
    '}',
    '',
    'app.use(mshieldGuard);',
  ].join('\n');
}

/** 单页应用：拿令牌放在请求头里，后端离线校验。 */
export function spaTokenJs(): string {
  return [
    '// 页面里已经放了嵌入式防护盾的脚本。发请求前确保有令牌：',
    'async function apiFetch(url, options = {}) {',
    '  const token = await window.mshield.ensure();',
    '  return fetch(url, {',
    '    ...options,',
    "    headers: { ...(options.headers || {}), 'x-mshield-token': token },",
    '  });',
    '}',
  ].join('\n');
}

export const SETUP_FAQ: { q: string; a: string }[] = [
  { q: 'siteKey 和密钥分别是什么？', a: 'siteKey 是站点的公开标识，写在网页里，谁都能看见。密钥（secret）用来校验令牌，只能放在网站后端，泄露了要到「接入指引」里轮换。' },
  { q: '嵌入式防护盾和人机验证组件怎么选？', a: '整站都要挡（防 CC）：用嵌入式防护盾，每个页面放一段脚本，后端再认 Cookie 里的通行令牌。只想保护登录、注册、下单这几个表单：用人机验证组件。两个可以同时用，脚本互不影响。' },
  { q: '人机验证组件能单独用吗？', a: '能。它只管「这一步操作是不是真人」，适合登录、注册、下单、发帖这些表单。把组件放进表单，后端收到表单后校验令牌即可，和防护模式无关。' },
  { q: '密钥丢了怎么办？', a: '密钥只显示一次。丢了就在「人机验证组件」或「嵌入式防护盾」页签里轮换：旧密钥立刻作废，所有已签发的令牌也一并失效，记得把网站后端的密钥换成新的。' },
];
