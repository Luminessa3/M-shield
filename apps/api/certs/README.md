# 校验外部数据库服务器用的根证书

这里放的都是**公开的 CA 证书**，不是密钥，可以进版本库。连接外部数据库时用 `sslmode=verify-full&sslrootcert=certs/<文件名>`，
让服务端证书对照这里的根证书校验，而不是「只加密、不校验」。

| 文件 | 用途 | 指纹（SHA-256） | 有效期到 |
|---|---|---|---|
| `supabase-root-2021-ca.pem` | Supabase 连接池（`*.pooler.supabase.com`）的根证书 | `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA` | 2031-04-26 |

## Supabase 根证书的来历

Supabase 的连接池用的不是公共 CA 签的证书，证书链是：

```
*.pooler.supabase.com  ←  Supabase Intermediate 2021 CA  ←  Supabase Root 2021 CA
```

所以 Node 的 `pg` 驱动只写 `sslmode=require` 会直接报 `SELF_SIGNED_CERT_IN_CHAIN`（`pg-connection-string` 把 `require` 当作 `verify-full` 处理）。

这张根证书是 2026-12-20 从连接池的 TLS 握手里取出来的：直连和走本地代理两条线路各取一次，指纹一致。
官方文档说同一张证书也可以在控制台的 Project Settings → Database → SSL Configuration 里下载（文件名 `prod-ca-2021.crt`）。
要核对的话，把下载的文件和这里的比对指纹：

```
openssl x509 -in prod-ca-2021.crt -noout -fingerprint -sha256
```

## 换了数据库供应商怎么办

把这里的证书换成对方公布的根证书，并更新 `MESHIELD_DATABASE_URL` 里的 `sslrootcert`。发布脚本会检查配置里引用的证书文件在不在。
