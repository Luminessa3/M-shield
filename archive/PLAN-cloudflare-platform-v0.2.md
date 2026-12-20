# M-Edge 实施计划：在 trae-deploy 上构建「类 Cloudflare」服务平台

| | |
|---|---|
| 版本 | v0.2（2026-12-19 已记录 3 项决策，见第 8 节；Phase 0 待确认后启动） |
| 日期 | 2026-12-19 |
| 代号 | M-Edge（暂定，取自目录名 `3m-work`，可随时改） |
| 核对脚本 | `node archive/verify_plan.mjs`，复核本文引用的条目数与分级数字 |

**标注约定**：【事实】有实测或官方来源；【推断】基于事实的工程判断，附置信度；【待实测】尚未验证，统一编号 U1–U14，见 1.3。

## 0. 结论先行

1. **能做的**：Cloudflare「开发者平台」这条线基本可以全覆盖——Workers、Pages、KV、D1、R2、Queues、Durable Objects、Workflows、Vectorize、AI Gateway，以及应用层的 WAF / 规则 / 限速 / 缓存、Access、Tunnel、分析与日志。
2. **做不了的**：依赖自有网络基础设施的能力——权威 DNS、全球边缘 CDN 与证书、L3/L4 DDoS 防护、SASE/Zero Trust 设备侧、Argo、GPU 模型推理、实时音视频。trae-deploy 的工具面不提供，应用软件也补不出来。
3. **数字**【事实】：Cloudflare 官方文档目录共 142 个条目（2026-12-19 抓取）。其中 136 个产品类条目：**A 可落地 23 个、B 可仿真 59 个、C 做不到 53 个**、待调研 1 个；其余 6 个是纯文档条目。A+B 约占 60%。按官方分组看，「Developer platform」59 个条目里 44 个（75%）落在 A/B。
4. **三个硬前提**：
   - **状态放哪**：trae-deploy 没有数据库或对象存储产品。KV / D1 / R2 / 队列 / DO 都需要一个持久化底座。
   - **Site 不能自助创建**：创建 Site 只能走带登录态的 trae-deploy CLI，上限 100 个。所以 Site 要预置，平台内的变更（租户、规则、Worker 代码）必须做成「数据」而不是「部署」。
   - **规模上限**：单地域（cn）加每站点 QPS / 流量配额。以现有站点为参考是 100 QPS、每日 10 GiB 出流量。定位是个人 / 小团队 / 演示级，不是运营级 CDN。

**建议路径**：先花 3–5 天做 Phase 0 探针，把 U1–U14 测清楚再定最终方案。Phase 1–2 跑通「网关 + Workers + 存储」主线后，最常用的开发者能力就都能用了。

**已定决策（2026-12-19）**：存储用外部托管；面向小团队多账号；域名既用 `*.traesite.cn`，也支持自有域名经外部转发接入。详见第 8 节。

## 1. 事实基线

### 1.1 trae-deploy 已核实的能力与配额【事实】

来源：`deployment_check`、`sites_quota`、`sites_list` 实测（2026-12-19）。

| 项 | 实测结果 |
|---|---|
| 通道 | 凭据有效；lane=prod；region=cn |
| 部署类型 | `static-web`：`public/index.html` 静态站<br>`function-web`：Node.js 20，`build.sh` 产出 `dist`，`run.sh` 监听 `runtime.port` |
| 配额 | Site 100 个（已用 1，为 Aurora）；资源 120（已用 1） |
| 上传上限 | function-web：单文件与总量均 250 MiB<br>static-web：1000 个文件、1 GiB。工具说明另写「≤99 文件、≤50 MiB，超出需转 function-web」，两处口径不一致，以实测为准 |
| 单 Site 规格 | 1000 millicores、2 GiB、最多 10 实例（样本 n=1） |
| 单 Site 限额 | 100 QPS、每日出流量 10 GiB（样本 n=1）。CPU / 内存 / QPS / 出流量可通过 `sites_update_config` 调整，上限未知 |
| 域名 | 只有 `<前缀>.traesite.cn`，前缀可改（≤50 字符）。没有自定义域名工具 |
| 访问策略 | private（仅自己）/ public（所有人）；没有团队级 |
| 运维能力 | 部署历史、回滚、暂停 / 恢复 / 删除；构建 / 部署 / 运行日志（运行日志支持关键词过滤）；截图 |
| 不提供 | 数据库、对象存储、KV、队列、DNS、证书、CDN / WAF 配置、定时触发器、Site 的自助编程创建 |

「平台后端无法自己创建 Site」是【推断，置信度中高】：工具面里创建 Site 的唯一入口是这个带登录态的 CLI，没有可供后端服务调用的开放 API。

### 1.2 本质差异

Cloudflare 是「全球 anycast 网络 + 控制面 + 跑在这张网上的数据面产品」。trae-deploy 是「单地域应用托管」：静态站、Node 20 容器、固定的 `*.traesite.cn` 域名。网络层（DNS、BGP、L4、TLS 终止、边缘节点）完全拿不到。

全篇的分级依据【推断，置信度高】：

- 本质是「应用层软件 + 存储」的产品，能做（A），或至少能做出接口与语义兼容的版本（B）。
- 本质是「网络 / 硬件 / 资质」的产品，做不到（C）。

### 1.3 待实测的 14 个未知项

这几项决定架构能不能成立，全部放进 Phase 0 的探针里一次测完。

| 编号 | 未知项 | 为什么重要 | 探针方法 |
|---|---|---|---|
| U1 | 容器磁盘是否持久（重启、重新部署后文件还在吗） | 决定「纯平台内」能否存放任何状态 | 写文件并记录，等待与重部署后读回 |
| U2 | 多实例如何伸缩；QPS 限额是站点级还是实例级 | 决定限速、缓存、DO 的一致性设计 | 每个响应回显 instance-id；梯度加压观察 429 |
| U3 | WebSocket / SSE / 长连接是否被边缘代理支持，空闲超时多久 | DO、Agents、Tunnel、Tail 依赖长连接 | echo 服务保活 10 分钟 |
| U4 | `run.sh` 能否启动多进程，能否执行自带的原生二进制（glibc 版本、CPU 架构） | 决定能否使用 workerd | 在 `run.sh` 里启动 workerd 并转发请求 |
| U5 | 出网：能否访问任意外网（含境外）、npm 源、其他 Site | **项目成立的必要条件**：决定外部存储、依赖安装、站间调用 | 出网矩阵测试并计时，第一天先测到候选存储服务的连通与时延 |
| U6 | 站点间有没有内网互通 | 没有的话，站间调用走公网并消耗 QPS 与流量 | 测到另一 Site 的时延与出口 IP |
| U7 | 空闲时是否休眠或缩容到 0 | 决定调度器、队列消费者能否常驻 | 空载 1 小时后测首请求延迟 |
| U8 | 制品审计与 URL 审核查什么、耗时多久 | 影响二进制、动态代码、公开内容 | 观察各部署阶段耗时与拒绝原因 |
| U9 | CPU / 内存 / QPS / 出流量可调到多高 | 决定平台上限 | 逐级上调 `sites_update_config` |
| U10 | 是否只有 Node 20 一种运行时 | 影响技术栈 | 查询并尝试其他 `runtime_key` |
| U11 | `execution_config.environment` 是否注入环境变量，是否保密 | 决定密钥分发方式 | 注入测试变量并在日志确认 |
| U12 | 边缘代理透传哪些请求头（客户端 IP、Host、协议）；请求体大小与超时限制 | 决定 IP 规则、限速、日志是否准确 | 打印全部请求头；上传大文件；慢请求 |
| U13 | 构建阶段能否出网装依赖，是否有缓存，超时多久 | 决定包体与构建方式 | `build.sh` 内 `npm ci` 并计时 |
| U14 | 监听端口如何下发（环境变量名） | 所有 `run.sh` 都要用 | 打印 `process.env` 的键名（不打印值） |

## 2. 功能映射

### 2.1 分级定义

| 级别 | 含义 |
|---|---|
| A 可落地 | 能在 trae-deploy 上做出真实可用的产品，只受平台规模上限约束 |
| B 可仿真 | 能复刻开发者可见的接口与语义（API、binding、CLI），但缺少 Cloudflare 的网络属性（全球边缘、规模），或需要外部供应商配合 |
| C 做不到 | 需要网络基础设施、GPU、UDP/QUIC 或经营资质，trae-deploy 工具面不提供 |
| D 文档 | 非产品条目 |
| ? 待调研 | 官方目录里有，但当前没有足够依据定级 |

### 2.2 汇总

条目数与分组为【事实】，来源是官方目录页的 `data-groups` 属性；分级为【推断】，是我的工程判断，不是官方说法。

| 总数 | A 可落地 | B 可仿真 | C 做不到 | D 文档 | 待调研 |
|---|---|---|---|---|---|
| 142 | 23 | 59 | 53 | 6 | 1 |

按官方分组（一个产品可属于多个组，各组之和大于 142）：

| 官方分组 | 条目 | A | B | C | D/待调研 |
|---|---|---|---|---|---|
| Developer platform | 59 | 8 | 36 | 14 | 1 |
| Core platform | 29 | 14 | 6 | 4 | 5 |
| Application security | 27 | 5 | 14 | 8 | 0 |
| Application performance | 26 | 4 | 10 | 12 | 0 |
| Cloudflare One | 22 | 1 | 2 | 19 | 0 |
| AI | 16 | 2 | 11 | 2 | 1 |
| Network security | 16 | 4 | 1 | 11 | 0 |
| Analytics | 14 | 6 | 4 | 4 | 0 |
| Storage | 11 | 0 | 8 | 3 | 0 |
| Privacy | 10 | 0 | 7 | 3 | 0 |
| Media | 7 | 0 | 3 | 4 | 0 |
| Consumer services | 3 | 0 | 0 | 3 | 0 |
| Docs collections | 6 | 0 | 0 | 0 | 6 |

怎么读这两张表：

- Developer platform 组的 14 个 C 集中在：模型推理（AI、Workers AI）、数据湖（Basin 系列 4 个）、流媒体与实时音视频（Stream、Realtime SFU、TURN Service、MoQ）、私有网络（Workers VPC）、地域类（Data Localization Suite、Network Quality、Privacy Proxy）。
- Cloudflare One 组 22 个条目里 19 个是 C。可做的只有 Access（A），以及 AI controls、Load Balancing 两个 B。SASE 与设备侧整体不可行。
- B 不等于「假的」。Workers、KV、D1、R2 属于高保真仿真，接口、语义、CLI 力求一致，差的只是「全球边缘」这个属性本身。

### 2.3 核心能力的落地方式

| 能力 | 级别 | 怎么做 | 与官方的差距 |
|---|---|---|---|
| Workers | B | 网关内嵌 workerd（备选 isolated-vm 或 QuickJS 沙箱）；fetch handler、bindings、路由、版本 / 部署 / 回滚、CPU 限时 | 单地域；冷启动与计费模型不同 |
| Pages | A | 构建器 Site 跑用户构建，产物入对象存储，由网关或专属 Site 托管；Functions 映射到 Workers | 构建并发受单容器限制；项目数受 Site 数或路径前缀限制 |
| KV | B | 存储底座上的 KV 表；list、metadata、expiration | 延迟取决于底座位置 |
| D1 | B | SQL 转发到集中式 SQLite / libSQL，或 Postgres（方言差异需映射） | 没有边缘副本 |
| R2 | B | S3 兼容端点（SigV4 校验）+ 底座对象存储 + 生命周期 | 出流量受站点配额 |
| Queues | B | 底座事务表 + 消费者；批量、延迟、重试、死信 | 吞吐受站点 QPS |
| Durable Objects | B | 「对象 → 实例」租约表 + 集中存储；WebSocket 取决于 U3 | 没有 WebSocket hibernation；一致性依赖底座 |
| Workflows | B | 步骤状态持久化，由调度器唤醒 | 同上 |
| Vectorize | B | pgvector 或 sqlite-vec + 元数据过滤 | 规模 |
| AI Gateway | A | 统一的 OpenAI 兼容入口；多上游、缓存、限流、重试与回退、成本统计 | 不自带模型 |
| Rules / Ruleset Engine | A | 按官方文档实现表达式解析器，按官方 phases 顺序执行 | 无 |
| WAF | B | 自研精简托管规则集 + 自定义规则 + 威胁评分 | 规则覆盖面与准确率不等价 |
| Rate limiting | A | 网关内令牌桶 + 跨实例集中计数 | 只在应用层 |
| Cache | B | HTTP 语义缓存：Cache-Control、规则、缓存键、标签清除 | 单地域 |
| Turnstile / Challenges | B | JS 挑战 + 工作量证明 + 兼容的 siteverify 接口 | 机器人识别能力弱于官方 |
| Access | A | OIDC / SAML 登录 + 策略引擎 + 会话 JWT + service token + 审计 | 没有设备姿态与 mTLS 身份 |
| Tunnel | A | 自研客户端经 WebSocket 出站连接到中继 Site，按主机名路由 | 需要自研客户端；单地域 |
| Analytics / Logs | A/B | 采样日志入库；GraphQL 与 SQL 查询；Tail；Logpush 到自家 R2 | 只覆盖经过网关的流量 |
| 多账号与成员 | B | 账号 / 成员 / 角色 / API Token scopes；dispatch namespace（P5） | 自定义主机名经外部转发接入，不能直接指向平台 |
| DNS、SSL/TLS、CDN 边缘、DDoS | C | 由 traesite 平台承担，不可配置，不可自定义域名 | 整体缺失 |

## 3. 目标与非目标

**目标**：一个给小团队用的「Cloudflare 开发者平台兼容层」，多个账号之间相互隔离。

- 沿用 Cloudflare 的心智模型：zone、Worker、KV namespace、ruleset、bindings。
- API 形状与 CLI 命令向官方靠拢，现有 Cloudflare 项目能低成本迁入。目标是大部分 Worker 代码不改或少量改动即可部署。
- 账号隔离从第一天就是数据模型的一部分：所有资源都带 account_id。
- 一切结论以探针实测和差异测试为准。

**非目标**：

- 2.2 节里的 53 个 C 类能力。
- 运营级的 SLA 与规模。
- 对外商用（收费、自助开通）。小团队内部使用暂不涉及；将来要对外时另行做合规与计费评估（见第 9 节）。

## 4. 总体架构

### 4.1 分层

```
开发者：CLI（类 wrangler）· SDK（改 baseURL）· 控制台 SPA
              │
              ▼
控制面 api：账号 / 团队 / API Token · zone 与各产品配置 · 版本与部署 · 计量与审计
              │  配置按版本号拉取（网关每 5–10 秒轮询，可选推送）
              ▼
数据面 gw：客户端上下文 → 规则引擎 → WAF → 限速 → Access → 挑战
           → Workers 运行时 → 缓存 → 回源（源站 / 隧道 / 静态资源）→ 响应改写 → 日志
              │
              ▼
存储底座：Postgres + S3 兼容对象存储（外部托管，见 4.5）
```

辅助面：`r2`（S3 端点）、`build`（构建器）、`sched`（调度器）、`tunnel`（中继）。

### 4.2 Site 拓扑

| Site（前缀是否可占用待确认） | 类型 | 职责 | 引入阶段 |
|---|---|---|---|
| `m-probe` | function-web | Phase 0 探针，完成后可删除释放配额 | P0 |
| `m-api` | function-web | 控制面：`/client/v4`、登录、API Token、审计、计量 | P1 |
| `m-console` | static-web | 控制台 SPA | P1 |
| `m-gw` | function-web | 共享网关：多账号统一入口，先按 Host 再按路径前缀路由，含 `/cdn-cgi/*` | P1 |
| `m-r2` | function-web | S3 兼容端点。必须是独立 Site 且根路径就是 S3 API，标准 S3 客户端才能直连 | P2 |
| `m-build` | function-web | 构建器：执行 Pages / Workers 的用户构建脚本 | P2 |
| `m-sched` | function-web | 调度器：Cron、Workflow 唤醒、延迟消息、健康检查 | P4 |
| `m-tunnel` | function-web | Tunnel 中继 | P4 |
| `m-app-<name>` | function-web | 专属实例：一个 App 独占一个 Site，有独立域名、配额、故障域 | P3 起 |

核心 8 个，剩余配额留给专属实例，总量不超过 99。

网关是同一份代码，两种运行模式：

- **共享网关模式**：所有应用经 `m-gw` 路由，先按 Host 匹配，再按路径前缀匹配。省 Site，但路径前缀会让应用里的绝对路径资源（如 `/static/x.css`）失效，且所有租户共享一个站点的 QPS。
- **专属实例模式**：启动时用环境变量绑定到单个应用。适合绝对路径资源和需要独立配额的应用，代价是占用 Site 配额。

**自有域名接入**：在控制台添加主机名并通过所有权校验（TXT 记录或 HTTP 令牌）后，由域名前面的一层反向代理或 CDN 把请求转发到 `m-gw` 的 traesite 地址，并保留原始 Host。TLS 证书由那一层负责签发和续期，因为 traesite 边缘只有自己域名的证书。转发配置指引随功能一起交付。

注意客户端 IP 在这条链路上要经过两跳代理（外部转发层、traesite 边缘）。自有域名必须配置可信代理，由转发层带共享密钥的签名头传入真实 IP，否则 IP 规则与限速看到的只是中间层地址。

### 4.3 请求流水线

1. **接入**：解析客户端 IP（来自 traesite 边缘的转发头，取决于 U12）、地理信息（离线 IP 库）、协议信息（如有）。
2. **配置版本检查**：本地缓存，过期则拉取，保证最多 10 个实例之间一致。
3. **规则引擎**：按 Cloudflare 官方 phases 的名称与顺序执行（实现时逐项对照官方 Ruleset Engine 文档）：自定义 WAF 规则 → 托管规则 → 速率限制 → 请求转换 → 缓存设置 → 路由。
4. **访问控制**：Access 判定，然后按需下发 JS 挑战或 Turnstile。
5. **Worker 调用**（命中路由时）：构造 Request → 注入 bindings → 限时执行。Worker 内的子请求回到流水线开头，带防循环标记。
6. **回源**：静态资源、源站（负载均衡）或隧道。
7. **响应阶段**：头转换、压缩、Minify、注入（Web Analytics 信标、Zaraz loader）、缓存写入。
8. **上报**：采样后写入日志与指标。

兼容端点 `/cdn-cgi/trace`、`/cdn-cgi/access/*`、`/cdn-cgi/challenge-platform/*`、`/cdn-cgi/zaraz/*`、`/cdn-cgi/rum` 一并实现，`/cdn-cgi/trace` 从 Phase 1 就有，是排查代理行为的第一工具。

### 4.4 Workers 运行时选型

| 方案 | 做法 | 保真度 | 关键前提 |
|---|---|---|---|
| W1 workerd | 网关旁路启动 Cloudflare 开源的 workerd（V8 isolates），Node 侧用 Miniflare 驱动 | 最高，就是官方运行时 | U4 允许多进程与原生二进制；开源协议在选型时复核 |
| W2 isolated-vm | 进程内 V8 isolate + 自写 Workers API 适配层 | 中，API 要逐项对齐 | 原生 npm 模块能在容器里加载 |
| W3 QuickJS（WASM） | 纯 WASM 解释器 + 宿主桥 | 中低，性能弱，Web API 要 polyfill | 无，最容易通过制品审计 |

决策规则：Phase 0 里三个方案都跑通 Hello Worker。U4 允许就用 W1；不允许原生二进制但允许原生 npm 模块就用 W2；都不允许就用 W3。一个进程内跑多个租户脚本的需求，W2 / W3 天然更轻；W1 用「每账号一个 workerd 进程 + 双进程蓝绿」实现。

### 4.5 存储底座

| 方案 | 内容 | 评价 |
|---|---|---|
| O1 外部托管（**已采用**） | 托管 Postgres + S3 兼容对象存储 | 最可靠、最简单；平台依赖一项外部资源 |
| O2 平台内单点（不采用，留档） | 专用 Site + 本地 SQLite | 仅当 U1 证明磁盘持久且能锁定单实例；重部署或平台调度有丢数据风险 |
| O3 平台内多副本（不采用，留档） | 多个 Site 之间做复制 | 复杂度高 |

具体供应商在 P0 用探针实测「容器到候选服务」的时延之后再定。

无论选哪种，对上暴露同一组适配器接口：`kv`、`sql`、`object`、`queue`、`lease`（DO 与调度器用的租约）、`timeseries`、`vector`。本地开发用 SQLite 单文件实现同一接口。

### 4.6 部署与发布的协作方式

- 仓库里每个可部署目录都有 `build.sh` 和 `run.sh`。`scripts/pack.mjs` 负责把产物复制到 `C:\Users\w l\AppData\Local\Temp\opencode\deploy\<app>\`，做体积与文件数校验，并生成 `execution_config`。
- 部署只能由带登录态的 agent 或 CLI 发起；同一 Site 同时只能有一个进行中的部署；回滚、暂停、删除需要人工确认。
- 所以 Site 清单一次性预置，平台内部的所有变更都是数据，秒级热生效：Worker 代码按内容哈希存对象存储，网关拉取后校验签名再加载。
- 发布流程：pack → `deployments_create`（只调一次）→ `deployments_wait` → 冒烟（`/healthz` 加关键路径）→ 失败则回滚（需确认）。

### 4.7 日志约定

运行期唯一能用的观测手段是 `logs_runtime`：关键词过滤、每页最多 100 条、默认查最近一小时。所以：

- 所有服务以 JSON Lines 写 stdout，字段名稳定，便于按关键词过滤。
- 每个实例启动时打印一条含 instance-id、版本号、配置版本的启动日志。
- 统一提供 `/healthz` 与 `/readyz`。

## 5. 路线图

| 阶段 | 里程碑 | 主要交付 | 验收标准 | 粗估工作量 |
|---|---|---|---|---|
| P0 探针与选型 | M0 探针报告 | 探针 Site；运行时 spike；存储供应商选型（实测时延）；计划 v0.3 | U1–U14 逐项有实测记录；给出 Go / No-Go | 0.5–1 周 |
| P1 骨架 | M1 第一个站点接入 | monorepo；控制面 v0（账号、API Token，所有资源带 account_id）；网关 v0（反向代理、按 Host 路由、热配置、`/cdn-cgi/trace`）；控制台 v0 | 测试站点经网关访问成功；配置变更 10 秒内在所有实例生效；两个账号的数据互不可见 | 2–3 周 |
| P2 开发者平台核心 | M2 Hello Worker 上线 | Workers 运行时；KV；D1；R2；Pages；CLI；SDK 兼容冒烟 | 3 个官方示例不改代码迁入；有差异测试报告 | 4–6 周 |
| P3 安全与性能 | M3 WAF / 限速 / Access 演示 | 规则引擎全阶段；WAF；限速；缓存；Bots；Challenges；Turnstile；Access；Waiting Room；自有域名接入（所有权校验与转发指引）；专属实例模式 | 官方文档的示例规则逐条生效；常见攻击样例拦截报告；自有域名经外部转发可访问 | 4–6 周 |
| P4 异步 / 状态 / 智能 | M4 DO 聊天室 + 队列 | Queues；Durable Objects；Workflows；Vectorize；调度器；Analytics / Logs / Tail；AI Gateway；Email；Tunnel；团队成员与角色 | 重部署后 DO 状态与队列不丢；成员只能看到被授权的账号 | 6–10 周 |
| P5 平台化 | M5 配额与用量 | 配额与用量计量；Workers for Platforms；Terraform provider；合规评估（仅在对外运营时） | 用量报表与配额拦截生效 | 持续 |

粗估按「单人 + AI 辅助」计，只用于排序，不作承诺。

P0 的 Go / No-Go 门槛：存储已定为外部托管，所以 U5（容器能否出网访问外部 Postgres 与对象存储）是项目成立的必要条件，第一天先测。U4 只决定运行时走 W1 还是 W2 / W3，不构成否决。U5 不通的话，项目只能做无状态子集（规则、WAF、限速、代理），需要重新定范围。

## 6. 测试与验收

- **差异测试**：把真实 Cloudflare（免费版）当标准答案。同一份 Worker、规则、配置两边部署，比对状态码、响应头、行为。
- **契约测试**：用官方 SDK 改 baseURL 跑冒烟；校验 `/client/v4` 的响应信封结构。
- **运行时一致性**：挑 50–100 个代表性 Worker 片段（fetch、流、`crypto.subtle`、`caches.default`、KV / D1 / Queue / DO 绑定、scheduled）。
- **每条路径单独测**：流式与非流式、正常与错误是四条独立路径，都要有对应用例；共享结构改动前先枚举全部使用方。
- **验收看实测**：以线上日志和探针结果为准，不以「编译通过」为准。
- **本地环境**：Docker Compose（Postgres + MinIO）或 SQLite 单文件模式。Windows 下文件一律 UTF-8 无 BOM，由校验脚本把关。

尚未核实、到对应阶段再验证的假设：

- workerd 的开源协议，以及它能否在平台容器内运行（P0，取决于 U4）。
- 官方 SDK 能否自定义 baseURL（P2 冒烟时确认；不行就自己维护适配层）。
- wrangler 能否改指自定义 API 地址（P2；不行就自研 CLI，计划里本来就按自研排期）。

## 7. 风险与对策

| # | 风险 | 影响 | 对策 |
|---|---|---|---|
| 1 | 容器不能出网访问外部存储（U5） | 所有有状态产品无处落脚，没有备选 | P0 第一天先测；不通则项目不成立，或退到无状态子集 |
| 2 | U4 禁止原生二进制 | 用不了 workerd | W2 / W3 已列入 spike |
| 3 | U3 不支持 WebSocket | DO、Agents、Tunnel、Tail 受限 | 降级为轮询或 SSE；Tail 改 HTTP 批量推送 |
| 4 | QPS 与流量上限低且不可上调 | 平台吞吐天花板低 | 按产品或租户拆 Site 分摊；明确「小规模」定位 |
| 5 | 平台无法自建 Site | 不能自助开通 | Site 清单预置；变更数据化热生效；预留 2–3 个空闲 Site 作缓冲 |
| 6 | 没有自定义域名 | 自有域名不能直接指向平台 | 已定：自有域名经外部转发接入，TLS 由该层负责；交付转发配置指引 |
| 7 | 边缘不透传真实客户端 IP | IP 规则、限速、风控失真 | 先测 U12；自有域名另配可信代理签名头；必要时放弃 IP 维度 |
| 8 | 运行用户代码 | 沙箱逃逸、资源滥用 | 沙箱 + CPU / 内存 / 子请求限制 + 账号配额；生产只开给可信用户 |
| 9 | 密钥分发 | 泄露 | 先确认 U11；不保密则改用启动引导令牌 + 控制面下发加密配置 |
| 10 | 平台政策 | 服务被限制 | 上线前阅读 Trae 服务条款，确认允许运行对外服务与动态代码 |
| 11 | 对外运营合规 | 下架或处罚 | 小团队内部使用暂不涉及；将来对外运营前评估备案、许可、内容审核义务 |
| 12 | 工期 | 范围蔓延 | 严格按里程碑裁剪，先保 P0–P2 的主线 |

## 8. 决策记录

| # | 决策 | 结论（2026-12-19） | 对计划的影响 |
|---|---|---|---|
| 1 | 存储底座 | **外部托管**：Postgres + S3 兼容对象存储 | 4.5 采用 O1；U5 成为 P0 的必要条件 |
| 2 | 服务对象 | **小团队多账号** | 账号隔离从 P1 进数据模型；成员与角色放在 P4；不做计费 |
| 3 | 域名 | **两者都要**：默认 `<前缀>.traesite.cn`，同时支持自有域名经外部转发接入 | 网关从 P1 起按 Host 路由；P3 交付所有权校验与转发指引 |
| 4 | 是否启动 Phase 0 | 待确认 | 确认之前不创建任何资源 |

## 9. 命名与合规提示

- Cloudflare、wrangler 及其标识是对方的商标。本项目的兼容只体现在接口与语义上，产品名、Logo、界面文案都不要借用，避免混淆。
- 平台位于 cn 地域，公开访问要通过平台的 URL 审核。面向公众运营前需要评估大陆的备案、许可与内容审核义务；这属于合规判断，建议另行咨询。
- 模型名、产品能力这类信息变化很快。本文的官方目录数据核对日期是 2026-12-19，之后以官方文档为准。

## 附录 A：官方目录 142 个条目的完整分级

条目名与官方目录一致，可运行 `node archive/verify_plan.mjs` 复核。

<!-- MAP-START -->

### A.1 计算与运行时

- Workers [B] — fetch handler、bindings、路由、版本与部署；见 4.4
- Dynamic Workers [B] — 按需拉起的隔离 Worker，依赖运行时方案
- Sandboxes [B] — isolate 或解释器级沙箱，不是 microVM
- Containers [B] — 只能拿预置 Site 充当容器，不能按需启停或休眠
- Workers for Platforms [B] — dispatch namespace，多租户代码热加载
- Workers VPC [C] — 需要私有网络

### A.2 静态托管

- Pages [A] — 构建、托管、Functions

### A.3 存储

- KV [B] — 最终一致的键值存储，list、metadata、expiration
- D1 [B] — SQL 转发到集中式 SQLite / libSQL 或 Postgres
- R2 [B] — S3 兼容端点，独立 Site
- Vectorize [B] — pgvector 或 sqlite-vec 加元数据过滤
- Cache Reserve [B] — 缓存对象落到对象存储的低频层
- Artifacts [B] — 新品，细节待查官方文档后定方案
- Secrets Store [A] — 加密存储，网关注入

### A.4 协调与异步

- Durable Objects [B] — 租约表加集中存储；无 WebSocket hibernation
- Queues [B] — 事务表实现；批量、延迟、重试、死信
- Workflows [B] — 步骤状态持久化，由调度器唤醒
- K2 [B] — 新品，细节待查官方文档后定方案

### A.5 Agents 与 AI

- AI Gateway [A] — 统一的 OpenAI 兼容入口，多上游、缓存、限流、成本统计
- AI Crawl Control [A] — 爬虫识别与规则，HTTP 层可实现
- AI Search [B] — RAG 流水线，依赖外部模型
- Agents [B] — Agents SDK 语义建立在仿真的 DO 之上
- Agent Memory [B] — 建立在向量与 KV 之上
- Agent Readiness [B] — 新品，细节待查官方文档后定方案
- Agent Lee [B] — 控制台内的 AI 助手，接入大模型即可
- AI controls [B] — MCP 统一入口加 Access 策略可做；设备侧流量管控不可
- AI [C] — 需要 GPU 推理集群
- Workers AI [C] — 同上；binding 可改为转发到外部模型 API

### A.6 数据库加速

- Hyperdrive [B] — 连接池与查询缓存可实现；没有全球分布

### A.7 规则与限速

- Rules [A] — 重定向、重写、请求头修改、缓存设置等
- Ruleset Engine [A] — 表达式解析器加官方 phases 顺序
- Rate limiting [A] — 令牌桶加跨实例集中计数

### A.8 安全

- WAF [B] — 自研精简托管规则集加自定义规则；覆盖面不等价
- API Shield [B] — Schema 校验、JWT 校验、序列规则；mTLS 仅限网关终止的 TLS
- Bots [B] — 启发式检测，不是全球流量训练出的评分
- Fraud Detection [B] — 序列规则可做
- Challenges [B] — JS 挑战与工作量证明；识别能力弱于官方
- Turnstile [B] — 小组件加兼容的 siteverify 接口
- Leaked credentials detection [B] — 依赖外部泄露凭据数据源
- Waiting Room [A] — 签名令牌排队
- Security Center [B] — 建立在自家 WAF 与分析之上的面板
- Smart Shield [B] — 一键加固预设
- Client-side security [B] — HTML 改写注入
- DDoS Protection [C] — 网络级防护由 traesite 上游承担，不可控；应用层洪水由限速与 WAF 承担

### A.9 身份接入

- Access [A] — SSO、策略、会话审计、service token；不含设备姿态
- Cloudflare Tunnel [A] — 自研客户端加中继

### A.10 平台化

- Cloudflare for Platforms [B] — 多租户控制面
- Cloudflare for SaaS [B] — 自定义主机名依赖外部
- Tenant [B] — 账号与团队模型
- Billing [A] — 自家平台的套餐与用量计量；真实收款需支付渠道

### A.11 Zero Trust / SASE 设备与网络侧

整组做不到：需要设备客户端或 inline 网络检测。

- Cloudflare One [C]
- Cloudflare One Appliance [C]
- Cloudflare One Client [C]
- WARP Client [C]
- Cloudflare Tunnel for SASE [C]
- Gateway [C]
- CASB [C]
- Data Loss Prevention [C]
- Cloud Workload Security [C]
- Email security [C]
- Digital Experience Monitoring [C]
- Posture checks [C]
- Network visibility [C]

### A.12 网络基础设施（L3 / L4）

整组做不到：需要自有网络与 IP 资源。

- Magic Transit [C]
- Spectrum [C]
- BYOIP [C]
- Cloudflare WAN [C]
- Network Interconnect [C]
- Cloudflare Network Firewall [C]
- Cloudflare Mesh [C]
- Public to private [C]
- Privacy Proxy [C]

### A.13 DNS 与域名

整组做不到：容器只暴露一个 HTTP 端口，没有 anycast，没有注册商资质。DNS 的记录管理界面可以做，但解析数据面不存在。

- DNS [C]
- DNS Firewall [C]
- Internal DNS [C]
- Registrar [C]
- 1.1.1.1 [C]

### A.14 证书与密钥

- SSL/TLS [C] — 证书由 traesite 平台管理，无法为自定义主机名签发
- Keyless SSL [C] — 我们不终止 TLS
- Geo Key Manager [C] — 需要多地域密钥存储
- Key Transparency Auditor [B] — 小众，后置

### A.15 CDN 与性能

- Cache [B] — 单地域 HTTP 缓存
- Load Balancing [B] — 应用层负载均衡加健康检查
- Health Checks [B] — 只能从单地域探测
- Speed [B] — 压缩、Minify、Early Hints 可做
- Argo Smart Routing [C] — 需要私有骨干网
- Automatic Platform Optimization [C] — 需要边缘缓存与合作方集成
- Network [C] — HTTP/2、HTTP/3、IPv6 等由 traesite 边缘决定，不可配置
- China Network [C] — 平台本身已在 cn，但这个产品是另一回事

### A.16 媒体与实时

- Cloudflare Images [B] — 用 sharp 做变换；CPU 受限
- Realtime [B] — 取决于其中的 RealtimeKit
- RealtimeKit [B] — 建立在仿真的 DO 之上
- Stream [C] — 转码所需算力不具备；只做 HLS 分发可行
- Realtime SFU [C] — 需要 UDP 与媒体服务器
- TURN Service [C] — 需要 UDP 与公网 IP
- MoQ [C] — 需要 QUIC

### A.17 分析与可观测

- GraphQL Analytics API [A]
- Logs [A]
- Log Explorer [A]
- Cloudflare Observability [A]
- Cloudflare Web Analytics [A]
- Network Error Logging [A] — 发响应头并接收上报
- Notifications [A]
- Analytics [B] — 只覆盖经过网关的流量
- Workers Analytics Engine [B] — 高基数写入加 SQL 查询
- Radar [C] — 需要全球流量视野
- Network Flow [C]
- Network Quality [C]

### A.18 数据湖

整组做不到：分布式查询引擎与算力不匹配。

- Basin [C]
- Basin Catalog [C]
- Basin Pipelines [C]
- Basin SQL [C]

### A.19 邮件

- Email Service [B] — 发送依赖第三方邮件 API；Email Routing 依赖入站邮件 webhook
- DMARC Management [B] — 需要入站邮件通道

### A.20 隐私协议与公共端点

- Privacy Pass [B] — 协议可自行实现
- Cloudflare Oblivious HTTP Suite [B]
- Cloudflare OHTTP Gateway [B]
- Cloudflare OHTTP Relay [B]
- Randomness Beacon [C] — drand 由第三方运营
- Time Services [C] — NTP 需要 UDP 123

### A.21 变现与内容治理

- Monetization Gateway [B] — 依赖支付渠道
- Web3 [B] — 依赖外部节点服务商
- Web Search API [B] — 依赖上游搜索供应商
- Google tag gateway for advertisers [B] — 反代特定域名的脚本
- Zaraz [B] — 服务端注入 loader，代发厂商事件
- Cloudflare Wallets [?] — 新品，涉及支付与实名，待调研

### A.22 浏览器自动化

- Browser Run [B] — 小规模截图与 PDF 可行；不适合多租户并发
- Browser Isolation [C]

### A.23 数据驻留

- Data Localization Suite [C] — 需要多地域节点

### A.24 管理与工具

- Account [A]
- Resource Tagging [A]
- Version Management [A]
- Flagship [A]
- Cloudflare CLI [A] — 自研类 wrangler 的 CLI
- Terraform [B] — 为自家控制面写 provider，后置
- Pulumi [B] — 同上，后置

### A.25 文档类

- API documentation [D]
- Cloudflare Fundamentals [D]
- Learning Paths [D]
- OAuth documentation [D]
- Reference Architecture [D]
- Support [D]

<!-- MAP-END -->

## 附录 B：来源与核对记录

- **trae-deploy 能力与配额**：`deployment_check`、`sites_quota`、`sites_list`，2026-12-19 实测。单 Site 规格与限额来自账号下唯一的 function-web 站点（Aurora），样本量为 1，是否为默认值待实测。
- **Cloudflare 官方目录**：https://developers.cloudflare.com/products/ ，2026-12-19 抓取。Markdown 列表与原始 HTML 的 `data-directory-cell` 各数一次，均为 142 条，顺序一致。
- **分级**：A/B/C 是我的工程判断，不是官方分类。`scripts/verify_plan.mjs` 可离线复核数字，也可传 `--html <官方目录页>` 比对新增或下线的条目。
