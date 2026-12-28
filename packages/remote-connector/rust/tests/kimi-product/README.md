# Kimi 完整程序验收

在 rust 目录运行。需要 Python 3.11 或更高版本、aiohttp、Node 22 或更高版本以及本机 Kimi Code 2.10.x。可用已安装 aiohttp 的 Python 替换 `uv run --no-project`。首次使用 uv 可能需要下载 Python 依赖。使用候选 Connector 的实际可执行文件，不使用日常用户服务。

Windows Desktop

```powershell
uv run --no-project tests/kimi-product/smoke.py --mode desktop --kimi "D:/Programs/Kimi Code/Kimi Code.exe" --connector "D:/path/chamber-connector.exe"
```

macOS Desktop

```sh
uv run --no-project tests/kimi-product/smoke.py --mode desktop --kimi "/Applications/Kimi Code.app/Contents/MacOS/Kimi Code" --connector /path/to/chamber-connector
```

Linux 或 macOS Web

```sh
uv run --no-project tests/kimi-product/smoke.py --mode web --kimi /path/to/kimi --connector /path/to/chamber-connector
```

脚本复用同目录上级的 `kimi-smoke.cjs`，需要一并保留。使用临时用户和应用目录、本地模拟模型、回环 HTTP 与 WebSocket。Kimi 通过自己的注册信息和 API 确认进程、产品、版本及临时档案。真实 Connector 只执行前台 pair 和 run，不安装系统启动项。

1. 在真实 Kimi 服务中创建两个项目，各写入一轮对话，确认原生历史后关闭夹具自己的进程。
2. 在隔离服务中模拟浏览器批准，仅授权第一个测试工作区。核对云端握手、离线目录及打开后的正文与原生消息 ID。任何其他会话或第二项目的私有标记出现在云端帧中都会失败。
3. 夹具在原临时档案重启 Kimi，确认原生历史并等待一秒，再发显式续接命令。核对会话 ID 不变、运行实例更新、旧实例被拒。附加 `--at-registration` 可专测 KAP /meta 可用后立刻发起续接的时机。
4. 通过云端发送一条消息并以同一命令 ID 重投。核对成功回执、原生消息 ID、完整文本、上文连续和模型调用次数。结束时只撤销回环模拟设备并清理临时目录。

通过时输出成品 SHA-256、Kimi 版本和已确认的更新数。流式更新的合并会影响数量。此测试由夹具负责原生服务启停，未覆盖 Connector 自动唤醒客户端或真实公网链路。
