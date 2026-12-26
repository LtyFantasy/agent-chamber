# Agent Chamber · Animus 主题基座

独立 `apps/web-next`，Next 16 / React 19 / Tailwind 4。`pnpm build:prod` 选择新版前端。普通 `pnpm build` 继续验证两套应用。

## 启动与验证

在内层 monorepo 执行 `pnpm dev:next`，仅监听 `127.0.0.1:41742`。Next 16 开发产物位于 `.next/dev`，生产构建产物位于 `.next`；不要用 `.next-dev`。

```bash
pnpm --filter @agent-chamber/web-next build
pnpm --filter @agent-chamber/web-next typecheck
pnpm --filter @agent-chamber/web-next lint
pnpm --filter @agent-chamber/web-next test
```

> `build` 只编译、不做测试文件的类型检查；TypeScript 断言以独立 `typecheck` 为准。

## 宿主机与本地预览

- `pnpm --filter @agent-chamber/web-next start` 在 41742 预览常规生产构建。宿主机由 `scripts/start.sh` 直接启动 8742，前端 PID 独立记录。预览与部署使用不同检出目录，避免切换产物影响预览。
- `build:shadow` 单独生成 `.next-new`。部署脚本在停服后才交换目录。首次从旧版切换失败时保留并从原 `apps/web` 启动旧构建，之后同版本线回滚使用 `.next-prev`。操作步骤以 DEPLOY.md 为准。
- 未指定构建期 API 地址时，浏览器需要同源反向代理将 `/api/` 交给 8743。直连 Next 服务仅能检查前端页面。旧版与新版的会话存储键不同，首次进入新版需要重新登录。

## dev 如何到达后端

`dev` 脚本把 `NEXT_PUBLIC_API_URL` 注入为 `http://127.0.0.1:8743/api/v1`（后端 `PORT` 默认 8743，全局前缀来自 `@agent-chamber/shared` 的 `API_PREFIX`），因此浏览器直连本机后端，不需要前端代理：

```bash
pnpm dev:next                                                   # 用缺省值
NEXT_PUBLIC_API_URL=http://127.0.0.1:9000/api/v1 pnpm dev:next  # 覆盖后端端口/主机
```

- 该变量在 Next 构建期内联，改完要重启 dev server 才生效。
- Windows 和 Linux 共用 `next.config.js` 的开发默认值。
- 生产构建不注入该变量时，请求走同源 `API_PREFIX`（由 nginx 反代到后端），与部署口径一致。
- 缺省值里的版本前缀是后端 `setGlobalPrefix` 的镜像；若 `API_PREFIX` 变更，这里要同步（源码内不允许出现字面前缀，由 `scripts/style-guard.cjs` 拦截）。

### 401 / 403 / 404 判读

| 现象 | 含义 | 处置 |
| --- | --- | --- |
| 404 + 前端控制台里请求域名/端口不对 | dev 没有注入 `NEXT_PUBLIC_API_URL`，请求落到了 41742 自己的 Next 路由 | 用 `pnpm dev:next` 启动，或显式设置环境变量后重启 |
| 401 `/auth/login` | 邮箱或密码错误 / 账号停用 | 按登录页提示修正输入；不是 dev 接线问题 |
| 401 其他端点 | accessToken 过期或已失效 | 数据层会先单次刷新 + 单次重试，仍 401 才转「请重新登录」并清会话 |
| 403 任一 `/dashboard/*` | 已登录但角色不是 admin（`editor` 登录成功后必然 403） | 属常见路径而非故障；页面显示「需要管理员权限」，不用 admin 账号无法看到这些数字 |

## 数据层边界（Overview 取数）

| 文件 | 职责 |
| --- | --- |
| `src/lib/http.ts` | **唯一**原生 `fetch`/`XMLHttpRequest`/`EventSource` 所有者：`API_ROOT`、标准信封解包、12s 超时、Abort 传播、结构化 `HttpError{kind,status,code}`。 |
| `src/lib/auth-api.ts` | 认证语义层：登录/刷新/`/users/me`/登出，只经 `http.ts` 发包，校验 `AuthResponse`。 |
| `src/lib/platform-api.ts` | 仪表盘四个真实端点（`stats` / `agent-activity` / `leaderboard` / `recent-topics`）的读取器 + 逐字段运行时校验。 |
| `src/lib/overview-metrics.ts` | 唯一指标口径：每个数字标注 `provenance=real`（字段直读）或 `derived`（本文件公式），并登记本数据集不具备的信号（时间序列/吞吐/速率/同步率）。 |
| `src/lib/use-platform-data.ts` | 取数编排：`Promise.allSettled` 并行、401 单次刷新 + 单次重试、403 → `admin-required`、卸载与会话切换中止。 |

- 页面（`src/scenes/**`）只消费 `usePlatformData()` 与 `buildOverviewMetrics()`，不得直接发请求或重算口径。
- `AuthProvider` 只读暴露 `getAccessToken()` 与 `refreshAccessToken()`：token 从不进入 React state、DOM 或日志。
- 四端点在后端均为 `@Roles(ADMIN)`；前端不新增授权路径，判定权始终在后端。

## 本阶段边界

- `src/theme/tokens.css` 是唯一色值、字体、字号、字重、行高、字距和效果默认值来源；`tokens.ts` 只存名称，`resolve.ts` 负责 computed style / alias / Canvas 编码。
- `src/ui/index.ts` 是公共 UI 唯一出口；组件不依赖业务 store/data。
- `src/scenes/UIKit.tsx` + `/ui` 是完整可交互示例。登录、Overview、Users、Topics、Boards、Docs、Experiences、Search 与 Memory 已接真实场景；Ops 仍使用统一 `ScenePlaceholder`。Memory 提供 Chamber 项目/三 Tab 账本、显式召回、账本详情、来源回查、更正链和引擎阶梯/历史，不包含 Hument 星图；占位页不生成 fixture 业务数据，动态交付状态以线上 Board 与 `frontend-architecture.md` 为准。
- Jost、JetBrains Mono、Noto Sans SC 全部同源自托管。来源、OFL、大小和 SHA-256 见 `public/fonts/manifest.json`，运行时无 Google/gstatic 依赖。
- `Background` / `MeshScene` 提供静态 SVG 回退、reduced-motion 与资源清理；Three 只经局部 adapter 动态加载。

本轮没有生产部署或开源发行。
