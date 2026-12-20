# M-Shield

网站防 CC 盾 + 人机验证 + 控制台。要做什么、为什么这样做，见 [PLAN.md](PLAN.md)。

**当前状态**：控制面 API 和控制台已经在本地跑通并通过测试。防护网关本体、人机验证组件还没开始。没有部署到 trae-deploy。

## 目录

```
apps/api/           控制面 API（Fastify 5 + TypeScript）
apps/console/       控制台（React 18 + Ant Design 5 + Vite 7）
packages/protocol/  三端共用的接口定义和校验规则
archive/            旧方向（类 Cloudflare 平台）的计划，留档
PLAN.md             计划
```

## 环境

- Node.js 20.19 或更高。本机用 22 验证过。
- pnpm 11。
- 界面冒烟测试需要本机装有 Edge 或 Chrome，不额外下载浏览器。

## 本地启动

```bash
pnpm install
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
| `pnpm dev` | 起开发服务器：API 在 4787，控制台在 5173（接口请求走代理） |
| `pnpm seed` | 往运行中的 API 灌演示数据。重复执行会追加事件 |
| `pnpm test` | API 的自动化测试，91 个，跑在进程内 Postgres 上 |
| `pnpm typecheck` | 三个包一起做类型检查 |
| `pnpm build` | 构建控制台到 `apps/console/dist` |
| `pnpm preview` | 预览构建产物，端口 4173 |
| `pnpm smoke` | 界面冒烟测试：用无头浏览器登录并逐页检查，需要先 `build`、`preview`、`seed` |

界面冒烟测试每跑一次，会新建并删除一个叫「冒烟测试站」的站点，并给「商城 API」保存一次新策略版本。它只适合对着本地开发库跑。

## 部署

还没有部署。等 Phase 0 的平台探针做完再定。计划里的 Site 拓扑见 PLAN.md 的 6.10。

## 图片素材接口

人机验证的滑块背景计划取自小小API 的随机壁纸接口，GET 即可，不需要密钥：

```bash
curl 'https://v2.xxapi.cn/api/wallpaper'
# {"code":200,"msg":"数据请求成功","data":"https://images.xxapi.cn/images/wallpaper/<编号>.jpg"}
curl -I 'https://v2.xxapi.cn/api/wallpaper?return=302'   # 或让它直接 302 到图片
```

`code` 为 200 时，`data` 就是图片地址。代码在 `apps/api/src/modules/assets/wallpaper.ts`：取地址、从 302 取地址、带校验的下载（主机白名单、大小上限、文件头确认）。实测记录和官方文档出处见 PLAN.md 的 6.7。

## 开发约定

- 数据库：本地开发和测试用进程内的 Postgres（PGlite），SQL 和真 Postgres 一致；生产通过 `MESHIELD_DATABASE_URL` 接托管的 Postgres。SQL 只许写在 `apps/api/src/modules/` 里。
- 接口定义只写在 `packages/protocol`，控制面和控制台都从那里取类型和校验规则。
- 测试用 Node 自带的测试器：`apps/api/test/`。新功能要带测试，正常和出错的路径都要覆盖。
- 文件一律 UTF-8 无 BOM。Windows 上不要用 `Get-Content`、`Set-Content` 读写含中文的文件。
- 没开发的页面在界面上如实标注所属阶段，不放空壳。
