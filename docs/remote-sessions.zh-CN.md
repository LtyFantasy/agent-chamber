# 远程会话

[Agent Chamber](../README.zh-CN.md) · [English](./remote-sessions.md)

用手机或另一台电脑的浏览器接着聊，项目、工具和模型登录仍留在工作电脑上。已有 Chamber 站点可以直接配对。站点管理员可先看[配置安装包下载](#配置安装包下载)。

## 配对电脑

1. 在存放项目的电脑上安装并登录受支持的客户端，打开项目，处理原生信任提示。用同一系统用户安装 Connector。
2. 登录你信任的 Chamber 站点，进入 **远程会话**（`/remote`）→ **配对设备**。即使用手机打开页面，也要选择工作电脑的系统。
3. 核对范围。默认配对一次，自动发现所有受支持客户端中各个项目的会话。可以展开 **高级设置** 限制客户端，或仅授权指定项目的绝对路径。指定目录不含子目录。以后还可以在 **设备** 中单独排除项目。
4. 确认页面上有安装包版本，核对站点地址，点 **复制安装命令**，粘贴到工作电脑上对应的终端执行。命令会从本站下载 Rust Connector，核对文件大小和 SHA-256，无需自行编译。
5. 保持终端打开。在浏览器里核对站点、本人账号、设备和授权范围，确认一次本人发起的配对。工作电脑没有浏览器时，可在另一台设备上打开链接或扫描二维码。使用六位码时，还需在电脑终端核对账号标识后确认。等网页显示设备在线。

| 目标电脑 | 执行位置 | 启动方式 |
|---|---|---|
| Windows x64 | PowerShell | 随 Windows 用户登录启动 |
| Linux x64，含 WSL | Linux 终端，需有 `curl`、`mktemp`、`sha256sum` 和允许执行程序的临时目录 | 有 systemd 用户服务时随登录启动，否则用 `start` 手动启动。WSL 发行版需保持运行 |
| macOS Apple Silicon | 原生 arm64 终端，需有 `curl`、`mktemp` 和 `shasum` | LaunchAgent 随图形桌面登录启动 |

Windows 和 WSL 的项目与配对相互独立。暂不支持 Intel Mac 和 Rosetta 终端。跨设备访问时，网页和 API 都要使用 HTTPS。仅本机回环地址允许 HTTP，命令里的 `localhost` 指执行命令的电脑。

## 选择客户端

网页根据客户端版本、当前会话和原生权限显示可用操作。留在工作电脑上的提示需要在原生客户端处理。

| 客户端 | 原生入口 | 可用操作与限制 |
|---|---|---|
| Codex | 三个平台均可用 CLI 的共享 App Server。Windows 另有实验性桌面共享 | 可续聊、插话、停止当前轮、处理受支持的审批。无法接管没有共享服务的独立终端会话。macOS 仅用共享 CLI。Windows 桌面共享状态为 `waitingForDesktop` 时，先保存工作再退出并重开 ChatGPT。共享时部分桌面工具可能不可用 |
| Kimi Code | Windows 用 Kimi Code Desktop，Linux 和 macOS 用 `kimi web` | 可续聊、忙时插话、停止、审批和调整可用的模型设置。使用原会话所属的用户档案。独立终端界面不能代替 Desktop 接入 |
| DeepSeek Harness | Windows 用 Desktop，macOS 优先用 Desktop。已由 Web 持有的会话仍在原进程续聊。Linux 和 macOS 可用 `dsh web` | 配对后保存工作，重开已运行的客户端一次，让插件生效。可发送、中断和调整当前会话可用的模型设置。审批、权限调整和本地文件访问在电脑上处理 |
| Claude Code | 三个平台均用交互式 `claude` CLI | 照常启动。已有终端可在下次输入后接入。已受理表示消息进入原生收件箱，是否执行请看后续回复。网页只展示能核实的原生审批。停止当前轮请在终端按 Esc |

## 继续会话

按设备、项目和会话选择目标，核对工作目录及最近消息再发送。想另开一条，可在允许新建的在线工作区点 **新建会话**。默认使用原生权限，也可选择界面提供的其他模式。

- **客户端运行中**。直接在原会话发消息。忙时按页面提供的操作处理。发送结果不明确时，先核对会话再决定是否重发。
- **客户端已关，Connector 在线**。目录可以显示本地历史会话，发现时不会批量上传正文。点开一条，按需读取其可见历史。点 **继续原会话** 只恢复连接，点 **恢复并发送** 会等同一会话恢复且可发送时再投递一次。原权限未知时按提示确认。若项目或原会话无法核实，先回电脑打开。
- **电脑或 Connector 离线**。只能查看已经同步的内容，无法补取历史、唤醒电脑或排队发送。请等设备重新上线。

打开会话时，Chamber 会同步原生客户端提供的内容，包括可用的工具名、参数和输出。你和获准读取正文的本人名下 Agent 在授权范围内看到相同的原文。原生客户端没有保存或提供的输出无法补回。标题、路径和工具输出都可能包含敏感信息。

当站点和 Connector 都支持思考分段时，DeepSeek Harness 和 Kimi Code 提供的可见思考会按原顺序穿插在工具调用之间。每段都能单独折叠。查看旧会话时，需要设备重新同步仍保存在本机的原文。

设备中的 **Agent 协作** 单独控制共享。开启后，本人名下的 Agent 可查看授权范围内未绑定会话的目录和状态。进展、最近正文和提醒需要分别授权。已绑定会话沿用各自的读者列表。协作权限不含审批权。

## 管理访问

在 **配对设备 → 检查连接和升级** 复制对应平台的命令。用 `status` 查看配对、自启和运行版本，`update --check` 检查版本，`update` 请求升级。支持更新通知的设备会在发布后收到提示，离线设备重连时补更。旧版先靠定期检查升级。Connector 在空闲时切换工作进程并自动重连。打开「设备」可查看最近结果。等待空闲、验证中和自动重试无需操作，更新失败或回退才需要检查。把命令中的 `status` 换成 `stop` 或 `start` 可以暂停或启动。用 `uninstall` 会停止连接并取消自启，保留配对。要彻底撤权，请在网页的 **设备** 中撤销访问。

同一用户重复安装通常会复用完好的配对。看到设备恢复提示时，请核对短 ID 和最近连接时间。替换离线设备会撤销旧安装的访问权，既有云端历史仅供查看，Agent 协作也会暂停。需要时请重新开启协作并绑定会话。确实是另一台电脑时，保留原设备并新增。

## 配置安装包下载

宿主机直装请看[直装指南](./host-deployment.zh-CN.md)。以下命令适用于 Docker Compose。

通过 [Compose 安装流程](../README.zh-CN.md#快速开始docker-compose) 部署时，站点只准备签名清单。查看版本、切换平台或升级站点都不会预下载文件。工作电脑执行安装命令或请求更新时，站点才会从对应的 GitHub Release 获取该平台的程序。Claude SDK 仅在设备请求时单独下载。站点校验长度和摘要后，将文件保存在 `connector_downloads` 卷中供同平台设备复用。自定义挂载仍由管理员维护。

跨设备访问需配置可信的 HTTPS。将 `/connector/` 转发给 Web，`/api/v1/` 转发给 API，并将 `/ws/remote` 的 WebSocket 升级请求转发给后端。在配对页面逐个切换目标系统，确认能看到版本。只供已有 Connector 使用的命令无法完成新设备首次安装。

Compose 默认只在宿主机的 `127.0.0.1:8743` 发布 API。升级前如果有别的机器直接访问该端口，请先把代理迁到宿主机。让代理覆盖 `X-Forwarded-Proto` 为真实协议，按外部地址设置 `NEXT_PUBLIC_API_URL=https://chamber.example.org/api/v1` 并重新构建 Web。设置其他 `CHAMBER_API_BIND_IP` 会关闭远程会话对 Docker 网关的本机信任。请勿将数据库、对象存储或 MCP 端口直接暴露到公网。

**手动启动 Compose 或补开按需下载**。保持站点运行，在安装目录执行以下命令。

```bash
bash scripts/connector-sync.sh --on-demand
```

首次下载可能需要等待。若遇到 HTTP 503，检查站点到 GitHub 的连接后重试原命令。其他功能仍可使用。管理员也可以运行 `bash scripts/connector-sync.sh` 提前下载本版本全部六个文件。

自动更新会替换 Connector 工作进程。如需同时更新管理器，请在该设备上重新运行完整安装程序。

**离线准备 Connector 文件**。站点 `v2.0.1` 的三端程序均为 `2.0.6`，下载时按站点版本选择 Release，保留文件名中的程序版本。主机无法访问 GitHub Releases 时，从[对应的正式版](https://github.com/LtyFantasy/agent-chamber/releases)下载六个文件，保留原名，平铺在一个专用目录中。`windows-x64`、`linux-x64`、`macos-arm64` 各有一个 `chamber-connector-<版本>-<平台>` 程序（Windows 另加 `.exe`）和一个 `claude-sdk-<平台>-<摘要>.zst`。使用不含链接的绝对路径。离线目录只供 Connector 分发使用，站点构建和原生客户端仍有各自的网络要求。

```bash
CHAMBER_CONNECTOR_ASSETS_DIR=/srv/connector-assets bash scripts/connector-sync.sh
```

安装脚本从当前终端读取这两个选项，请勿写入 `.env`。若要跳过分发配置，可在新检出的目录运行 `CHAMBER_SKIP_CONNECTORS=1 bash scripts/setup.sh`。使用一键安装时，把变量放在管道的 `bash` 一侧。离线目录变量也可按相同方式传入。

```bash
curl -fsSL https://raw.githubusercontent.com/LtyFantasy/agent-chamber/main/install.sh | CHAMBER_SKIP_CONNECTORS=1 bash
```

跳过配置会保留原有通道。要启用按需下载，请去掉跳过变量，执行上面的 `--on-demand` 命令。

## 升级与重启

升级前记下当前版本，备份 `.env`、数据库和对象存储。用 `install.sh` 升级时，脚本会在 `backups/` 下另存一次数据库备份。回滚时先暂停写入，在隔离环境用旧版本、原配置和升级前的备份验证恢复，检查登录及附件后再切回。同步脚本拒绝降级 Connector，恢复站点不会自动降级已配对的电脑。

Docker 重启后，之前运行的服务会自动恢复，手动停止的服务保持停止。需要重新启动已停止的服务时，在安装目录执行 `docker compose up -d backend mcp`。用 `docker compose ps -a` 查看状态，用 `curl -fsS http://127.0.0.1:8743/api/v1/health` 检查 API。

若显示 `unhealthy`，请先查看 `docker compose logs --tail=100 backend mcp`。API 等待 MinIO 就绪，MCP 等待 API 就绪。应用启动失败后最多重试 5 次。看到 `startup halted` 时，先解决配置或迁移错误，再执行 `docker compose restart backend mcp`。修改过 `.env` 时请用 `docker compose up -d --force-recreate backend mcp` 重新载入配置。
