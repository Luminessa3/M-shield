/**
 * 人机验证组件：调防护盾的 siteverify 接口校验凭证（不依赖第三方库，顺便检查凭证是不是被重复使用）。
 *
 *   const { siteverify } = require('./verify-siteverify');
 *   const ok = await siteverify(token, { secret: process.env.MSHIELD_SECRET, remoteIp: req.ip });
 */
const SHIELD_BASE = process.env.MSHIELD_URL || 'https://你的防护盾地址';

async function siteverify(token, { secret = process.env.MSHIELD_SECRET, remoteIp, baseUrl = SHIELD_BASE } = {}) {
  if (!token || !secret) return { success: false, 'error-codes': ['missing-input'] };
  try {
    const res = await fetch(`${baseUrl}/shield/api/v1/captcha/siteverify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret, response: token, ...(remoteIp ? { remoteip: remoteIp } : {}) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { success: false, 'error-codes': [`http-${res.status}`] };
    return await res.json();
  } catch {
    return { success: false, 'error-codes': ['network-error'] };
  }
}

module.exports = { siteverify };
