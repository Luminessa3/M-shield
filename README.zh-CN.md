# M-Shield

**给任何网站用的嵌入式防护盾 + 人机验证组件。** 一个 script 标签、后端校验一次令牌，不改 DNS、不做反向代理。

[English](README.md) · [使用说明](docs/使用说明.md) · [设计与实测记录](PLAN.md) · 线上：<https://m-shield.traesite.cn>

<p align="center">
  <img src="docs/images/captcha-widget-zh-2x.png" alt="M-Shield 人机验证组件" width="520" height="104">
</p>

## 为什么还要再造一个验证码

因为 2026 年的机器人和 2019 年不是一回事：装了隐身插件的无头浏览器能过「无感 JS 挑战」，视觉模型能读静态图，真人代打能过任何「只问一次你是不是人」的方案。

M-Shield 打的是**最难伪造的那一层：时间**。其中三种题按**服务端时钟**判定，不看浏览器报的时间：

| 题型 | 靠什么判 | 实测（本机无头 Edge） |
|---|---|---|
| **蓄力** | 指针位置是服务端时间的函数，在窗口内松手 | 1 秒延迟的代理 **0/300**；300 毫秒档能过（窗口物理下限） |
| **接力** | 三步点字，15 秒内，每步由服务端解锁 | 「只按上一屏点」的代理 **6/500** |
| **闪现** | 提示显示 1.2 秒后从 DOM 移除，6 秒内交卷 | 不看提示瞎点 **0/500** |
| **点字** | 逐题变形字形 + 笔画遮罩判分 + 轨迹/节奏 | 直线匀速代理三次不过 |
| **滑块** | 高纹理拼块 + 模糊缺口 + 拖动轨迹 | — |

另外还有：自定义规则（每站 50 条、按顺序命中；「国家」「ASN」条件对每个访客都生效，靠的是随服务带的离线 IP 库 DB-IP Lite——不查第三方，IP 不出站）、按 IP / 网段 / ASN / TLS 指纹的封禁与加白名单、按路径的每 IP 限速、攻击告警邮件、每个请求的判定过程、原始事件 10 天 / 分钟聚合 90 天。

还包括：**10 种界面语言**（zh-CN、zh-TW、en、ja、ko、es、pt-BR、fr、de、ru），按 `navigator.language` / `data-lang` / `setLang()` 选择；按题型的**服务端到达时间下限**；可选的逐击上报（服务端记录的到达间隔 vs 客户端声称的时间轴）；以及零预算版信誉层（跨站点失败记忆、按 ASN 机构名认机房 / 云厂商——47 个品牌登记名 + 通用词，拿库里全部 7.4 万个机构名逐条核对过——、Tor / 扫描器 UA 子集、请求头顺序指纹）。

## 它不是什么

- 不是 CDN、不做 L3/L4 DDoS 清洗、不是 WAF 规则市场。
- **不是反向代理**：没有「把流量导过来」这种接法，请求永远直达你的源站。
- 不是万能。认真的人、或专门写的「浏览器 + 视觉模型」程序能过。数字和边界都写在[使用说明](docs/使用说明.md)里。

## 三步接入

```html
<!-- 1. 防护盾：后台无感通过，写通行令牌 -->
<script src="https://m-shield.traesite.cn/shield/cdn/stable/shield.js"
        data-sitekey="sk_xxxxxxxx"></script>
```

```html
<!-- 2. 组件：放进登录 / 注册 / 下单表单 -->
<div class="mshield-captcha" data-sitekey="sk_xxxxxxxx" data-action="login"></div>
<script src="https://m-shield.traesite.cn/shield/cdn/stable/captcha.js" async defer></script>
```

```js
// 3. 后端校验（一次性、动作绑定）
const res = await fetch('https://m-shield.traesite.cn/shield/api/v1/captcha/siteverify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    secret: process.env.MSHIELD_SECRET,
    response: token,
    action: 'login',
    remoteip: req.ip,
  }),
});
if (!(await res.json()).success) return res.status(403).end();
```

想自己跑一套见下面「本地开发」。

## 结构

```
访客 ──► 你的页面 ──► /shield/cdn/stable/*.js（静态、可缓存）
              │
              └──► /shield/api/v1/*（出题、交卷、令牌）
                             │
你的后端 ◄── 令牌 ───────────┘（用站点密钥校验，可在线也可离线）
```

- **单进程**（Fastify）同时提供控制台、防护盾接口和组件脚本。
- **Postgres** 存站点、策略、事件、聚合（线上演示用 Supabase 免费档；任何 Postgres 都能用）。
- **没有第三方统计/广告脚本**。IP/UA/路径存 10 天，聚合存 90 天。

## 目录

| 路径 | 内容 |
|---|---|
| `apps/api` | 控制面 + 防护盾引擎 + 挑战服务 |
| `apps/console` | React 控制台（站点、策略、事件、实时、系统管理） |
| `apps/sdk` | 浏览器脚本：挑战页、嵌入式防护盾、人机验证组件 |
| `packages/shield-core` | 判定逻辑：令牌、工作量证明、IP 解析、评分、轨迹、蓄力/接力/闪现的时间判定 |
| `packages/protocol` | 共用接口定义（TypeBox） |
| `docs/` | 使用说明、示例代码、设计记录、对比 |

## 本地开发

```bash
pnpm install
pnpm sdk && pnpm assets          # 浏览器脚本 + 题目素材
cp apps/api/.env.example apps/api/.env   # 填 bootstrap 邮箱和密码
pnpm dev                          # API :4787 + 控制台 :5173
pnpm seed                         # 演示站点 + 两小时流量 + 一段攻击
```

需要 Node 20.19+、pnpm 11+、本机的 Edge 或 Chrome（浏览器测试用它，不额外下载）。

## 测试

| 命令 | 内容 |
|---|---|
| `pnpm test` | 核心 96 + API 284（含离线 IP 库与 ASN 名单的端到端用例） |
| `pnpm e2e` | 36 个真实浏览器场景（先 `pnpm sdk`） |
| `pnpm smoke` | 控制台界面 239 项（先 `build`、`preview`、`seed`） |
| `pnpm examples` | 20 项：Node / Python / Go 的令牌校验 |
| `pnpm verify` | 上面全部串起来，每步一行结论 |

CI 只跑类型检查和单元/接口测试；浏览器测试要真实 Edge，在本地跑。

## 安全

- 令牌：HS256、按站点签名、绑网段 + UA 哈希；表单凭证经 `siteverify` 只能用一次，并绑定动作（`act`）。
- 通行令牌：Cookie、滑动续期、按令牌计请求预算；轮换站点密钥立刻全部失效。
- 漏洞请按 [SECURITY.md](SECURITY.md) 私下报告，不要开公开 issue。

## 许可

MIT，见 [LICENSE](LICENSE)。

`apps/api/assets/geo/` 下的离线 IP 库是 **DB-IP Lite**（国家版 + ASN 版，<https://db-ip.com/db/lite.php>），许可为 **CC BY 4.0**，署名见同目录的 `LICENSE.txt`。再分发 M-Shield 时请把这个文件和数据放在一起。每月用 `pnpm --filter @mshield/api geoip` 更新。
