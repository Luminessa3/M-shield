/**
 * 校验 M-Shield 签发的凭证（离线，不调接口）。
 *
 * 用法：
 *   const { verifyMShieldToken } = require('./verify-token');
 *   const claims = verifyMShieldToken(token, { siteKey: 'sk_xxx', secret: process.env.MSHIELD_SECRET });
 *   if (!claims) { /* 无效：签名不对、过期、不是这个站点的、类型不对 *\/ }
 *
 * 依赖：npm install jsonwebtoken@9
 *
 * 凭证是一个 HS256 的 JWT，密钥就是控制台给的站点密钥（secret）。能验过签名，说明签发它的人持有这把密钥。
 * 人机验证组件的凭证 typ 是 captcha（5 分钟有效、只能用一次）；嵌入式防护盾的通行令牌 typ 是 clearance。
 */
const jwt = require('jsonwebtoken');

/** IPv4 取 /24，IPv6 取 /64。和服务端签发令牌时的写法一致。
 *
 *  IPv4 映射的写法（::ffff:1.2.3.4）就是 IPv4：Node 服务监听双栈时，IPv4 访客的 req.socket.remoteAddress 是这种形式。
 *  IPv6 的写法：取前 4 组、去掉每组的前导零、去掉末尾的零组、后面接 ::。
 *  服务端按 RFC 5952 压缩，而后 4 组永远是零，所以压掉的一定是从末尾算起的那一串零。
 */
function ipPrefixOf(ip) {
  if (!ip) return null;
  const value = ip.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  const text = mapped ? mapped[1] : value;
  if (!text.includes(':')) {
    const p = text.split('.');
    return `${p[0]}.${p[1]}.${p[2]}.0/24`;
  }
  // 先展开成 8 组（处理 :: 缩写和末尾的 IPv4 点分写法），只留前 4 组。
  const splitGroups = (text) => {
    const parts = text.split(':');
    const last = parts[parts.length - 1] ?? '';
    if (last.includes('.')) {
      const [a = 0, b = 0, c = 0, d = 0] = last.split('.').map(Number);
      return [...parts.slice(0, -1), ((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
    }
    return parts;
  };
  const halves = text.split('::');
  const head = halves[0] ? splitGroups(halves[0]) : [];
  const tail = halves.length === 2 && halves[1] ? splitGroups(halves[1]) : [];
  const groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => '0'), ...tail]
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16));
  while (groups.length > 0 && groups[groups.length - 1] === '0') groups.pop();
  return `${groups.join(':')}::/64`;
}

/**
 * 返回凭证内容；无效返回 null。
 * @param {string} token
 * @param {{ siteKey: string, secret: string, expectType?: 'captcha'|'clearance', remoteIp?: string }} opts
 */
function verifyMShieldToken(token, { siteKey, secret, expectType = 'captcha', remoteIp } = {}) {
  if (typeof token !== 'string' || token.length > 4096 || !siteKey || !secret) return null;
  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ['HS256'] });
  } catch {
    return null; // 签名不对、已过期、格式不对
  }
  if (claims.iss !== 'mshield' || claims.typ !== expectType || claims.sub !== siteKey) return null;
  // 传了访客 IP 就核对网段：令牌绑了网段的话，换了个网络就不认。
  // 令牌没绑网段（签发时防护盾认不出访客 IP，比如本地联调）的不核对。
  if (remoteIp && claims.ipf != null && claims.ipf !== ipPrefixOf(remoteIp)) return null;
  return claims;
}

module.exports = { verifyMShieldToken, ipPrefixOf };

// 直接运行这个文件时，从命令行读参数做一次校验，方便自己试。
if (require.main === module) {
  const [token, siteKey, secret, type = 'captcha', remoteIp = ''] = process.argv.slice(2);
  const claims = verifyMShieldToken(token, { siteKey, secret, expectType: type, remoteIp: remoteIp || undefined });
  if (!claims) {
    console.log('INVALID');
    process.exit(1);
  }
  console.log(JSON.stringify(claims));
}
