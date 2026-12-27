# 直接在宿主机上部署 Agent Chamber 2.0

[English](./host-deployment.md) | **简体中文**

以下示例使用 Bash，在同一台机器上运行 API、Web 和 MCP。话题、看板、文档和 MCP 都可以独立使用，只有远程会话需要 Connector。使用 Docker 请看 [README](../README.zh-CN.md)。

## 1. 首次安装

准备 Git、Node.js 22、pnpm 9.15.9、PostgreSQL 15 及其客户端工具和可访问的 MinIO。PostgreSQL 需提供 `uuid-ossp`、`pgcrypto`、`pg_trgm`，并允许数据库所有者启用这些扩展。以下命令假设本机管理员角色是 `postgres`。已有数据库请直接跳到升级部分。

```bash
git clone --branch v2.0.1 https://github.com/LtyFantasy/agent-chamber.git
cd agent-chamber
createuser -U postgres --pwprompt chamber
createdb -U postgres -O chamber agent_chamber
(umask 077 && cp .env.example .env)
```

在仓库根目录编辑 `.env`，保留 `NODE_ENV=production`，替换所有示例凭据。进程环境中的同名变量优先于文件。

- 设置 `DB_HOST=127.0.0.1`、`DB_PORT=5432`、`DB_USERNAME=chamber`、`DB_DATABASE=agent_chamber`，把建角色时输入的密码填入 `DB_PASSWORD`。若设了 `DB_NAME`，后端优先使用它。
- 填写 `MINIO_ENDPOINT`（不含协议）、`MINIO_PORT`、`MINIO_USE_SSL`、`MINIO_ACCESS_KEY`、`MINIO_SECRET_KEY` 和 `MINIO_BUCKET`。授予存储账号读写桶的权限，桶不存在时须允许建桶。
- 分别运行 `openssl rand -hex 32`，为 `JWT_SECRET`、`JWT_REFRESH_SECRET`、`ATTACHMENT_URL_SECRET` 设置三个不同的随机值。设置 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD`。仅在还没有管理员时创建账号。
- 本机访问时设置 `CORS_ORIGINS=http://127.0.0.1:8742`，把 `DOC_TRANSFER_PUBLIC_ORIGIN` 和 `DOC_TRANSFER_PUBLIC_API_BASE_URL` 分别设为 Web 地址和带 `/api/v1` 的 API 地址。

## 2. 构建并启动

后续命令都从仓库根目录运行。保留构建依赖，直接把浏览器访问的 API 地址传给构建命令。地址变更后重新构建。

```bash
pnpm install --frozen-lockfile
NEXT_PUBLIC_API_URL=http://127.0.0.1:8743/api/v1 pnpm run build:prod
```

分别在三个终端启动服务。先启动 API，首次启动会执行数据库迁移。请用防火墙限制 8743 和 8745 的外部访问。

```bash
node --env-file=.env apps/backend/dist/apps/backend/src/main.js
```

确认 API 健康检查成功，再启动 Web。

```bash
curl -fsS http://127.0.0.1:8743/api/v1/health
pnpm --dir apps/web-next exec next start -H 127.0.0.1 -p 8742
```

启动 MCP。

```bash
node packages/automcp/dist/cli.js serve \
  --spec http://127.0.0.1:8743/api/docs-json \
  --base-url http://127.0.0.1:8743/api/v1 \
  --port 8745 --base-path /mcp \
  --profile-path apps/backend/config/mcp-profiles/agent.json \
  --custom-tools packages/platform-mcp/dist/index.js
```

打开 [Web](http://127.0.0.1:8742) 验证管理员登录，上传并下载一份附件。用 `curl -fsS http://127.0.0.1:8745/health` 检查 MCP，Agent 接入地址是 `http://127.0.0.1:8745/mcp`。

**跨设备访问**请使用可信 HTTPS。把 `/api/v1/` 和 `/ws/remote` 转给 API，保留 WebSocket 升级头。其余路径（含 `/connector/`）转给 Web。由代理按实际协议覆盖 `X-Forwarded-Proto`。把上述 Web 地址换成公网来源，把 API 地址换成例如 `https://chamber.example.org/api/v1`，更新配置、重新构建并重启。

## 3. 可选的 Connector 安装包

需要远程会话时，在站点安装或升级后执行以下命令。它只准备签名清单。Web 在电脑首次请求时下载并缓存对应程序或 Claude SDK。离线部署请先把六件原名文件放入同一目录，再执行 `export CHAMBER_CONNECTOR_ASSETS_DIR=/srv/connector-assets`，此时会直接校验并导入文件。使用不含符号链接的绝对路径。

```bash
export CONNECTOR_ROOT="$HOME/.local/share/agent-chamber/connectors"
node --input-type=module <<'JS'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { syncConnectors } from './scripts/connector-sync.mjs'
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const lock = read('scripts/connector-release.json')
const packageVersion = read('package.json').version
const root = process.env.CONNECTOR_ROOT
const channels = Object.keys(lock.channels)
for (const channel of [...channels, 'cache']) mkdirSync(join(root, channel), { recursive: true })
await syncConnectors({
  lock, packageVersion, tag: 'v' + lock.version, channels, root: realpathSync(root),
  onDemand: true, offline: process.env.CHAMBER_CONNECTOR_ASSETS_DIR || null
})
JS
```

让 Web 进程能写入缓存目录，并能读取三个分发目录。停止原 Web 进程，在同一终端运行以下命令。使用进程管理器时，将这四个路径配置到 Web 服务。要主动通知已配对设备更新，后端服务也需要前三个目录的只读访问权限和对应的环境变量。

```bash
export CHAMBER_CONNECTOR_DIR="$CONNECTOR_ROOT/windows-x64"
export CHAMBER_LINUX_CONNECTOR_DIR="$CONNECTOR_ROOT/linux-x64"
export CHAMBER_MACOS_CONNECTOR_DIR="$CONNECTOR_ROOT/macos-arm64"
export CHAMBER_CONNECTOR_CACHE="$CONNECTOR_ROOT/cache"
pnpm --dir apps/web-next exec next start -H 127.0.0.1 -p 8742
```

登录后打开 **远程会话 → 配对设备**，选择工作电脑的平台，在那台电脑运行页面给出的命令。详见[远程会话](./remote-sessions.zh-CN.md)。

## 4. 升级与回滚

先停止三个应用进程，保留 PostgreSQL 与 MinIO 运行。记录当前版本和配置。在与 API 相同的环境下备份数据库，以下命令将备份路径打印到终端。

```bash
umask 077
node --env-file=.env --input-type=module <<'JS'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
const env = process.env
const file = join(homedir(), 'chamber-' + Date.now() + '.dump')
execFileSync('pg_dump', ['-Fc', '-f', file], {
  stdio: 'inherit',
  env: {
    PATH: env.PATH, PGHOST: env.DB_HOST, PGPORT: env.DB_PORT, PGUSER: env.DB_USERNAME,
    PGDATABASE: env.DB_NAME || env.DB_DATABASE, PGPASSWORD: env.DB_PASSWORD
  }
})
console.log(file)
JS
```

另行备份 `.env`、MinIO 桶和 `DOC_TRANSFER_DIR`（默认 `~/.local/state/agent-chamber/doc-transfers`，包含隐藏文件）。在新目录检出目标版本，按新模板核对配置，保留原有数据库名和密钥。重复构建、启动和验证。已启用 Connector 时重新同步安装包。

若启动或迁移失败，停止新版本并查看 API 日志。需要回滚时，用 `pg_restore` 将备份恢复到**新的空数据库**，恢复同一时间点的对象存储和传输目录，让旧版本连接恢复后的数据库并重新验证。保留升级现场以便排查。
