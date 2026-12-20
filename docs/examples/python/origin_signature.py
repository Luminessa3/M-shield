"""
校验防护盾回源时带的签名（Python，Flask / Django / Fastify 都能用）。

    from origin_signature import check_origin_signature

    sig = request.headers.get("X-Mshield-Signature")          # Flask
    # sig = request.headers.get("X-Mshield-Signature")        # Django、Fastify
    # path_with_query = request.full_path                      # Flask（带查询串）
    # path_with_query = request.get_full_path()                # Django
    # path_with_query = request.url.path + ("?" + request.url.query if request.url.query else "")   # Fastify
    why = check_origin_signature(sig, request.method, path_with_query)
    if why:
        return Response("forbidden", status=403), 403

签名格式：X-Mshield-Signature: v1=<密钥编号>:<Unix 秒>:<HMAC 的十六进制>
签名输入：三行文本，用 \\n 连接：HTTP 方法（大写）、请求路径（含查询串，不含域名）、签名时间（Unix 秒）。
算法：HMAC-SHA256，密钥是控制台给的源站密钥，结果转小写十六进制。时间窗：300 秒。

命令行自测：python origin_signature.py <header> <method> <path>   退出码 0 有效
"""
import hashlib
import hmac
import os
import re
import sys
import time

MSHIELD_KEY_ID = "key_xxxxxxxxxxxx"  # 控制台「源站」页的密钥编号
MSHIELD_SECRET = os.environ["MSHIELD_ORIGIN_SECRET"]  # 密钥本身只在创建或轮换时显示一次，放在环境变量里
HEADER = "X-Mshield-Signature"
PATTERN = re.compile(r"^v1=([A-Za-z0-9_-]{1,64}):(\d{1,12}):([0-9a-f]{64})$")


def check_origin_signature(header: str | None, method: str, path_with_query: str) -> str | None:
    """返回 None 表示签名有效；否则返回原因。"""
    m = PATTERN.match(header or "")
    if not m or m.group(1) != MSHIELD_KEY_ID:
        return "bad key"
    ts = int(m.group(2))
    if abs(int(time.time()) - ts) > 300:
        return "expired"
    signed = f"{method.upper()}\n{path_with_query}\n{ts}".encode()
    expected = hmac.new(MSHIELD_SECRET.encode(), signed, hashlib.sha256).hexdigest()
    return None if hmac.compare_digest(expected, m.group(3)) else "mismatch"


if __name__ == "__main__":
    why = check_origin_signature(sys.argv[1], sys.argv[2], sys.argv[3])
    print("OK" if why is None else why)
    sys.exit(0 if why is None else 1)
