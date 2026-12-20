/**
 * 嵌入式防护盾：Express 中间件。没有有效通行令牌的访客，打开网页时给「验证页」，调接口时给 403。
 *
 *   const { mshieldGuard, CHALLENGE_PAGE } = require('./express-guard');
 *   app.use(mshieldGuard({ siteKey: process.env.MSHIELD_SITEKEY, scriptUrl: 'https://<防护盾>/shield/cdn/v/<版本>/shield.js' }));
 *
 * 页面里要放防护盾的脚本（scriptUrl 和这里填的一样），访客通过验证后脚本会把令牌写进 Cookie，再刷新页面。
 * 这个中间件只认 Cookie 里 typ 为 clearance 的令牌。
 */
const { verifyMShieldToken } = require('./verify-token');

const COOKIE = '__mshield_clearance';

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function challengePageHtml(siteKey, scriptUrl, brandColor = '#3b6cf6') {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>正在验证</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6fa;font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}</style></head>
<body><div data-mshield-challenge style="width:100%;max-width:400px;padding:16px"></div>
<script src="${scriptUrl}" data-sitekey="${siteKey}"></script></body></html>`;
}

function mshieldGuard({ siteKey, scriptUrl, secret = process.env.MSHIELD_SECRET, skip = [], challengeHtml } = {}) {
  if (!siteKey || !scriptUrl) throw new Error('mshieldGuard 需要 siteKey 和 scriptUrl');
  const skipMatchers = [/\/healthz?$/i, /\.(css|js|mjs|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|txt|xml)$/i, ...skip];
  const page = challengeHtml ?? challengePageHtml(siteKey, scriptUrl);

  return function mshieldGuardMiddleware(req, res, next) {
    if (req.method === 'OPTIONS' || skipMatchers.some((re) => re.test(req.path))) return next();
    const token = readCookie(req.headers.cookie, COOKIE);
    if (verifyMShieldToken(token, { siteKey, secret, expectType: 'clearance' })) return next();
    // 接口请求（fetch / XHR）没法显示验证页：返回 403 和一个固定的错误码，前端脚本可以先完成验证再重试。
    if (!/text\/html/i.test(req.headers.accept || '')) {
      return res.status(403).json({ error: 'challenge_required', message: '请先完成验证' });
    }
    return res.status(403).type('html').header('cache-control', 'no-store').send(page);
  };
}

module.exports = { mshieldGuard, challengePageHtml, COOKIE };
