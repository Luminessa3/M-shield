/**
 * 人机验证组件：Express 里校验表单凭证。
 *
 *   const { requireCaptcha } = require('./express-siteverify');
 *   app.post('/login', requireCaptcha(process.env.MSHIELD_SITEKEY), (req, res) => { ... });
 *
 * 组件验证通过后把凭证写进名字为 mshield-captcha-response 的表单字段（可以用 data-response-name 改）。
 * 这里从表单里取出来离线校验。离线校验不检查「只能用一次」：同一个凭证在 5 分钟内可以重复提交。
 * 在意这一点的（比如投票、领券）改成调 siteverify 接口，见 verify-siteverify.js。
 */
const { verifyMShieldToken } = require('./verify-token');

function readToken(req, field) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  return typeof body[field] === 'string' ? body[field] : '';
}

function requireCaptcha(siteKey, { field = 'mshield-captcha-response', secret = process.env.MSHIELD_SECRET, checkIp = false } = {}) {
  if (!siteKey || !secret) throw new Error('requireCaptcha 需要 siteKey 和 secret（默认读环境变量 MSHIELD_SECRET）');
  return (req, res, next) => {
    const claims = verifyMShieldToken(readToken(req, field), { siteKey, secret, expectType: 'captcha', remoteIp: checkIp ? req.ip : undefined });
    if (!claims) return res.status(403).json({ error: 'captcha_required', message: '请先完成人机验证' });
    // 凭证内容挂在请求上备用：claims.lvl 是验证等级，claims.jti 是凭证编号。
    req.mshield = claims;
    next();
  };
}

module.exports = { requireCaptcha };
