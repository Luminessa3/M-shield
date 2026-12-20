"""
校验 M-Shield 签发的凭证（离线，不调接口）。

    from verify_token import verify_mshield_token

    claims = verify_mshield_token(token, site_key="sk_xxx", secret=os.environ["MSHIELD_SECRET"])
    if claims is None:
        ...  # 无效：签名不对、过期、不是这个站点的、类型不对

依赖：pip install PyJWT

凭证是一个 HS256 的 JWT，密钥就是控制台给的站点密钥（secret）。
人机验证组件的凭证 typ 是 captcha（5 分钟有效、只能用一次）；嵌入式防护盾的通行令牌 typ 是 clearance。
"""
import ipaddress
import sys

import jwt  # PyJWT


def ip_prefix_of(ip: str) -> str | None:
    """IPv4 取 /24，IPv6 取 /64。和服务端签发令牌时的写法一致。

    IPv4 映射的写法（::ffff:1.2.3.4）就是 IPv4。
    IPv6 的写法：取前 4 组、去掉每组的前导零、去掉末尾的零组、后面接 ::。
    （服务端按 RFC 5952 压缩，而后 4 组永远是零，所以压掉的一定是从末尾算起的那一串零。）
    """
    try:
        addr = ipaddress.ip_address(ip.strip())
    except ValueError:
        return None
    if addr.version == 6 and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if addr.version == 4:
        return f"{'.'.join(str(addr).split('.')[:3])}.0/24"
    groups = [f"{int(g, 16):x}" for g in addr.exploded.split(":")[:4]]
    while groups and groups[-1] == "0":
        groups.pop()
    return ":".join(groups) + "::/64"


def verify_mshield_token(token: str, site_key: str, secret: str, expect_type: str = "captcha", remote_ip: str | None = None) -> dict | None:
    """返回凭证内容；无效返回 None。传了 remote_ip 会核对网段。"""
    if not isinstance(token, str) or not token or len(token) > 4096 or not site_key or not secret:
        return None
    try:
        claims = jwt.decode(token, secret, algorithms=["HS256"])
    except jwt.PyJWTError:
        return None  # 签名不对、已过期、格式不对
    if claims.get("iss") != "mshield" or claims.get("typ") != expect_type or claims.get("sub") != site_key:
        return None
    # 传了访客 IP 就核对网段：令牌绑了网段的话，换了个网络就不认。
    # 令牌没绑网段（签发时防护盾认不出访客 IP，比如本地联调）的不核对。
    if remote_ip and claims.get("ipf") is not None and claims.get("ipf") != ip_prefix_of(remote_ip):
        return None
    return claims


if __name__ == "__main__":
    token, site_key, secret = sys.argv[1:4]
    expect_type = sys.argv[4] if len(sys.argv) > 4 else "captcha"
    remote_ip = sys.argv[5] if len(sys.argv) > 5 else None
    result = verify_mshield_token(token, site_key, secret, expect_type, remote_ip)
    print("INVALID" if result is None else "OK")
    sys.exit(1 if result is None else 0)
