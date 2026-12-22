# M-Shield

网站防 CC 盾 + 人机验证 + 控制台。怎么用见 [docs/使用说明.md](docs/使用说明.md)；要做什么、为什么这样做、平台实测结论见 [PLAN.md](PLAN.md)。

**当前状态（2026-12-20）**：三件产品都能用了，已经部署在 <https://m-shield.traesite.cn>。

- 整站防护（反向代理 `/s/<短名>/`）、嵌入式防护盾（页面里放一段脚本）、人机验证组件（滑块、点字），控制台十个页面。
- 线上现在跑在实例自带的临时库上，**实例休眠后数据会丢**。填上 `apps/api/.env.prod` 里的 `MESHIELD_DATABASE_URL` 再 `pnpm release` 部署一次，才是持久的。
- 还没做的：告警、素材库审核页面、图像九宫格、事件的保留期；真实用户的通过率测试。

## 目录

```
apps/api/           控制面 API + 防护盾服务（Fastify 5 + TypeScript，单进程）
  src/shield/       防护盾：整站代理、验证引擎、挑战页、访客接口、限速、站点缓存
  scripts/          素材生成、发布打包、各种真实浏览器和线上检查
apps/console/       控制台（React 18 + Ant Design 5 + Vite 7）
apps/sdk/           浏览器端脚本：挑战页、嵌入式防护盾、人机验证组件（esbuild）
packages/protocol/  共用的接口定义和校验规则
packages/shield-core/ 判定逻辑：工作量证明、令牌、访客 IP 解析、信号评分、轨迹分析
docs/               使用说明和示例代码
archive/            旧方向（类 Cloudflare 平台）的计划，留档
PLAN.md             计划
```

## 环境

- Node.js 20.19 或更高。本机用 22 验证过。
- pnpm 11。
- 浏览器测试用本机的 Edge 或 Chrome，不额外下载浏览器。
- 生成题目素材、跑示例代码检查还要本机的 Edge 和 openssl（Python、Go 可选）。

## 本地启动

```bash
pnpm install
pnpm sdk && pnpm assets           # 浏览器脚本和题目素材（构建发布包需要）
cp apps/api/.env.example apps/api/.env   # 然后填 MESHIELD_BOOTSTRAP_EMAIL 和 MESHIELD_BOOTSTRAP_PASSWORD
pnpm dev                                 # 同时起 API 和控制台
pnpm seed                                # 灌演示数据：3 个站点、12 小时流量、一段攻击
```

- 控制台：<http://localhost:5173>，用 `.env` 里的 bootstrap 账号登录。
- API：<http://127.0.0.1:4787>，健康检查在 `/readyz`。
- 如果 `apps/api/.env` 已经存在（开发时留下的），直接 `pnpm dev` 即可。本地库在 `apps/api/.data/pglite`，删掉这个目录就能重置。

启动时报 `EACCES`、端口被拒绝：Windows 上常见，是端口落在了系统保留段里。用 `netsh interface ipv4 show excludedportrange protocol=tcp` 查看，换一个 `PORT`。

## 命令

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 起开发服务器：API 在 4787，控制台在 5173（接口和 `/shield` 都走代理） |
| `pnpm seed` | 往运行中的 API 灌演示数据。重复执行会追加事件 |
| `pnpm test` | 自动化测试：核心逻辑 59 个、API 224 个，跑在进程内 Postgres 上 |
| `pnpm typecheck` | 四个包一起做类型检查 |
| `pnpm verify` | 一键跑完全部检查，每步一行结论：类型检查、核心包和 API 测试、示例比对、构建脚本、真实浏览器端到端、构建控制台。加 `-- --smoke` 带上界面冒烟，加 `-- --release` 带上打包和发布包检查。改了代码、发版之前跑一遍 |
| `pnpm sdk` / `pnpm assets` | 构建浏览器脚本 / 生成题目素材（从壁纸接口取图、渲染字形、合成图集） |
| `pnpm build` | 构建控制台到 `apps/console/dist` |
| `pnpm preview` | 预览构建产物，端口 4173 |
| `pnpm smoke` | 控制台界面冒烟：无头浏览器登录并逐页检查（含每个站点页面直接打开一次），132 项。加 `SMOKE_ACCOUNT=1`（并设 `SMOKE_MAIL_URL` 指向 `_fake-mail-sink.mjs`）再跑一遍注册、找回密码、账号设置、系统管理的完整流程，共 219 项。需要先 `build`、`preview`、`seed` |
| `pnpm e2e` | 真实浏览器端到端：整站代理、滑块、点字、嵌入式防护盾（含正式接法和三种出错情况）、三种自动化工具、两种「会截图点击的 AI 代理」，18 项。需要先 `sdk` |
| `pnpm examples` | 用真实令牌和签名验证文档、控制台里的示例代码（Node、Python、Go），20 项 |
| `pnpm release` | 打发布包到 `apps/api/release/`：sdk → build → 打包（素材用 `pnpm assets` 单独生成） |
| `pnpm --filter @mshield/api exec node scripts/release-smoke.mjs` | 把发布包在本地跑起来检查（18 项，会真连配置里的数据库） |
| `pnpm --filter @mshield/api exec node scripts/live-check.mjs` | 对线上做 28 项检查。用 `MESHIELD_LIVE_URL` 指定地址；设 `LIVE_TEST_EMAIL=1` 时会从线上真发一封验证码邮件 |
| `pnpm --filter @mshield/api exec tsx scripts/screenshots.ts` | 给挑战页、组件截图，供人工看观感 |

界面冒烟测试每跑一次，会新建并删除一个叫「冒烟测试站」的站点，并给「商城 API」保存一次新策略版本。它只适合对着本地开发库跑。

## 部署

```bash
# 1. 准备好 apps/api/.env.prod（含 MESHIELD_DATABASE_URL、MESHIELD_PUBLIC_URL）
pnpm release
pnpm --filter @mshield/api exec node scripts/release-smoke.mjs
# 2. 把 apps/api/release/ 的内容作为源码上传：类型 function-web，运行时 nodejs20，
#    构建脚本 build.sh、输出目录 dist、启动脚本 run.sh、端口 8000
# 3. 上线后
$env:MESHIELD_LIVE_URL = 'https://<站点地址>'; pnpm --filter @mshield/api exec node scripts/live-check.mjs
```

平台限制（源码包的文件数、图片数、不能带 node_modules 等）和应对见使用说明的「部署与运维」。

## 图片素材接口

人机验证的滑块背景取自小小API 的随机壁纸接口，GET 即可，不需要密钥：

```bash
curl 'https://v2.xxapi.cn/api/wallpaper'
# {"code":200,"msg":"数据请求成功","data":"https://images.xxapi.cn/images/wallpaper/<编号>.jpg"}
```

只在生成素材时（`pnpm assets`）调用，不在访客请求的路径上调用。生成的素材在 `apps/api/assets/`，可以直接看、也可以换成自己的图片（保持索引文件 `index.json` 的结构）。

## 开发约定

- 数据库：本地开发和测试用进程内的 Postgres（PGlite），SQL 和真 Postgres 一致；生产通过 `MESHIELD_DATABASE_URL` 接托管的 Postgres。SQL 只许写在 `apps/api/src/modules/` 和 `apps/api/src/shield/` 里。
- 接口定义只写在 `packages/protocol`，控制面、防护盾、控制台都从那里取类型和校验规则；判定逻辑只写在 `packages/shield-core`，不做 I/O，方便单独测试。
- 测试用 Node 自带的测试器。新功能要带测试，正常和出错的路径都要覆盖。给站长复制的代码（`docs/examples/`、控制台里的片段）改了要跑 `pnpm examples`。
- 界面改动要截图并量 DOM，不只靠肉眼看；`pnpm e2e` 和 `pnpm smoke` 要过。
- 文件一律 UTF-8 无 BOM，换行用 LF（见 `.gitattributes`）。Windows 上不要用 `Get-Content`、`Set-Content` 读写含中文的文件；部署用的 `.sh` 只写 ASCII。
- 没开发的页面在界面上如实标注所属阶段，不放空壳。
