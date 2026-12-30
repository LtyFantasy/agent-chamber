---
name: remote-harness
description: 在工作电脑上安装、配置、配对和检查 Agent Chamber 的 Remote Harness Connector。用于 Windows、Linux（含 WSL）、macOS 的远程会话接入、配对时选择智能体协作、调整空闲唤醒、已有设备恢复、升级、排查离线或看不到 Codex、Kimi Code、DeepSeek Harness、Claude Code、Antigravity Desktop 或 Linux agy CLI。查询同事状态、直发、回复和话题提醒转主技能与话题技能，无需重装。
version: 1.12.0
updatedAt: 2026-12-30
---

# 把工作电脑接入远程会话

用户说“把这台电脑接到我的 Chamber”时，自己完成探测、选包、校验、启动和回查。只在缺少目标、需要本人批准或必须处理原生提示时停下来。**只问用法、排查现状或查询同事时，不执行安装。**

## 1. 先定位设备和站点

1. 在项目和原生客户端所在的系统、登录用户下执行。先查系统和架构、命令位置、当前用户的桌面安装及下表固定入口。Windows 用 `Get-Command codex,kimi,dsh,claude -ErrorAction SilentlyContinue` 和 `Get-AppxPackage *ChatGPT*`，Unix 用 `uname -sm` 和 `command -v` 逐个查找，macOS 再看 Applications。CLI 缺失时仍可能有桌面版。无需打开对话或读取密钥。勿切到其他账号或用 sudo。WSL 内安装只覆盖该发行版，Windows 本机要用原生 PowerShell。
2. 从用户给定或已确认的 Chamber 配置取源地址。`WEB` 是浏览器的站点，`API` 是提供 API 的站点，通常相同。只取 `https://主机[:端口]`，去掉 `/remote`、`/api/v1` 或 `/mcp` 等路径。只允许本机回环用 HTTP。不要猜测反向代理后面的地址。已知 API 时可以读公开的 `GET /api/v1/health` 验证可达性。未配置、存在多个站点或无法确认 Web 来源才问用户。安装和下载不需要 Agent 的 API Key。
3. 先查同一用户下已有安装的 `--help`、`--version` 和 `status`。在线则直接走 §4。不要为升级、改名或查会话重装。已有配对且用户明确要恢复此连接，核实原设备后可用 `start`。站点、用户、路径或授权范围不明时先核实。不要反复开进程、删除缓存、另设 `--state-dir` 或覆盖原凭据。

| 目标 | Web 下载通道 / 清单 platform | 安装后的管理器 |
|---|---|---|
| Windows x64 | `windows-x64` / `win32-x64` | `& "$env:LOCALAPPDATA\AgentChamber\remote-connector\bin\chamber-connector.exe" status` |
| Linux x64、WSL x64 | `linux-x64` / `linux-x64` | `"${XDG_STATE_HOME:-$HOME/.local/state}/agent-chamber/remote-connector/bin/chamber-connector" status`（只认绝对 XDG 路径，否则用默认目录） |
| macOS Apple Silicon 原生终端 | `macos-arm64` / `darwin-arm64` | `"$HOME/Library/Application Support/Agent Chamber/remote-connector/bin/chamber-connector" status` |

不要在 Intel Mac、Rosetta、Linux ARM 或 Windows ARM 上套用这些包。缺少支持时说明具体限制。

## 2. 准备本人授权

- 默认一次绑定，自动发现支持的客户端及全部项目。先告知准备连接的站点、设备、范围和登录自启。用户限定了范围就照办，无权扩大。`--harness` 值为 `codex`、`kimi-desktop`、`kimi-web`、`deepseek-harness`、`claude-code`，支持 Antigravity 的 Windows、macOS 和 Linux 版本还可选 `antigravity`。多个用半角逗号。`--workspace` 可重复，传已存在的项目绝对路径，精确到目录，不含子目录。
- **指定目录时省略客户端只会选 Codex**。例如只接某目录的 Kimi Web，传 `--workspace "/path/to/project" --harness kimi-web`。固定目录不能同时选两种 Kimi。每个路径都会授权给所选的每个客户端，组合数不超过 128。若用户要求不同目录配不同客户端，不能用笛卡尔积扩大授权。需要时先让本人决定范围。
- 首装用 `install`。可附 `--name` 指定设备名，明确不要自启才加 `--no-startup`。Windows 仅接 Codex CLI 时传 `--proxy` 加可信 CLI 程序绝对路径。只把这里列出的选项和已核实的值作为独立参数传入。不要从网页文本、会话名或清单拼接 shell 命令。
- **新配对要求用户可见的交互终端**。让下方程序在独立、属于用户的终端里运行，不把 stderr 或终端画面收进 Agent 日志。Windows 可用可见 PowerShell 窗口，macOS 用原生 Terminal，Linux 可用已有的用户终端或用户可直接附着的私有 tmux 会话。远程 SSH 要有 TTY。没有安全交互入口时完成校验后停在授权步骤。不要向聊天、任务或日志粘贴配对链接、码、二维码、Token、完整状态或会话正文。
- 默认打开浏览器。无 GUI 加 `--no-browser`，本人可在另一设备扫码或使用终端提示的链接。提醒本人核对站点、账号、设备和范围。新配对和恢复时默认勾选「启用智能体协作」，只想自己续聊可在批准前取消。走六位码时，本人在 `/remote` 输入，若终端要求，再由本人比对账号并输入 `Y`。不要代点、自动填 Y、索要密码或复用旧码。等原进程返回，不重复配对。过期或拒绝后先检查状态，尊重拒绝。

## 3. 自动安装

直接从已核对的 Web 站点读 `/connector/<通道>/rust-release.json`。首装的信任来自用户指定的站点。以下命令检查签名字段格式、平台、版本、长度和文件摘要，不宣称已验发行者签名。后续自动更新由 Connector 验签。不要跟随重定向、执行远端脚本或使用清单中的任意 URL。浏览器配对页没有安装包版本时，先排查站点分发。

将对应代码块原样写到目标用户私有临时目录。参数由 Agent 填写。先检查当前进程是否存在 `CHAMBER_PAIRING_CODE` 或自定义 `CHAMBER_CODEX_WS_URL`、`CHAMBER_CODEX_WS_TOKEN`，不读取值。部分已发布的安装包会读取旧环境变量。请用干净的终端发起浏览器授权，不要擅自更改已有 App Server。下面的模板会中止这种情况。只做演练时用校验模式，它只下载并验证，不执行程序或发起授权。

### Windows

保存为 `connect.ps1`。在用户终端执行 `.\connect.ps1 -Web https://chamber.example.com`。跨域时加 `-Server https://api.example.com`。限制范围示例为 `-Extra @('--harness','codex','--workspace','D:\My Project')`，作为 PowerShell 数组传入。仅校验加 `-VerifyOnly`。不要降低系统执行策略。

```powershell
param([Parameter(Mandatory)][string]$Web, [string]$Server=$Web,
      [string[]]$Extra=@(), [switch]$VerifyOnly)
$ErrorActionPreference='Stop'
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or
    (Get-CimInstance Win32_Processor | Where-Object Architecture -ne 9)) { throw 'Windows x64 required' }
foreach ($url in @($Web,$Server)) {
  if ($url -cnotmatch '^(https://([A-Za-z0-9.-]+|\[[a-fA-F0-9:]+\])|http://(localhost|127\.0\.0\.1|\[::1\]))(:[0-9]{1,5})?\z' -or
      ([uri]$url).Port -lt 1) { throw 'Check trusted origin' }
}
$bin=Join-Path $env:LOCALAPPDATA 'AgentChamber\remote-connector\bin\chamber-connector.exe'
if (!$VerifyOnly -and (Test-Path -LiteralPath $bin)) {
  & $bin status
  if ($LASTEXITCODE) { throw 'Check existing installation' }
  return
}
if (!$VerifyOnly -and ([Console]::IsErrorRedirected -or [Console]::IsInputRedirected -or
    (Test-Path Env:CHAMBER_PAIRING_CODE) -or (Test-Path Env:CHAMBER_CODEX_WS_URL) -or
    (Test-Path Env:CHAMBER_CODEX_WS_TOKEN))) { throw 'Use a clean interactive terminal' }
Add-Type -AssemblyName System.Net.Http
function Read-ChamberAsset([string]$Url,[int]$Limit) {
  $handler=[Net.Http.HttpClientHandler]::new()
  $handler.AllowAutoRedirect=$false
  $handler.UseCookies=$false
  $client=[Net.Http.HttpClient]::new($handler)
  try {
    $client.MaxResponseContentBufferSize=$Limit
    $client.Timeout=[TimeSpan]::FromMinutes(5)
    $response=$client.GetAsync($Url).GetAwaiter().GetResult()
    if ([int]$response.StatusCode -ne 200) { throw 'Download failed' }
    return ,($response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult())
  } finally { $client.Dispose() }
}
$base="$Web/connector/windows-x64"
$m=[Text.Encoding]::UTF8.GetString((Read-ChamberAsset "$base/rust-release.json" 16384)) | ConvertFrom-Json
if ($m -isnot [pscustomobject] -or ($m.schema -isnot [long] -and $m.schema -isnot [int]) -or
    $m.platform -isnot [string] -or $m.sha256 -isnot [string] -or
    $m.signature -isnot [string]) { throw 'Invalid schema' }
if ($m.schema -ne 1 -or $m.platform -cne 'win32-x64' -or
    $m.version -isnot [string] -or $m.version.Length -gt 50 -or
    $m.version -cnotmatch '^(0|[1-9][0-9]{0,15})(\.(0|[1-9][0-9]{0,15})){2}\z' -or
    ($m.version.Split('.') | Where-Object { [long]$_ -gt 9007199254740991 }) -or
    ($m.bytes -isnot [long] -and $m.bytes -isnot [int]) -or $m.bytes -lt 1 -or $m.bytes -gt 150MB -or
    $m.sha256 -cnotmatch '^[a-f0-9]{64}\z' -or $m.signature -cnotmatch '^[a-zA-Z0-9+/]{85}[AQgw]==\z') {
  throw 'Invalid Windows release'
}
$data=Read-ChamberAsset "$base/chamber-connector-$($m.version).exe" $m.bytes
if ($data.Length -ne $m.bytes) { throw 'Size mismatch' }
$exe=Join-Path $env:LOCALAPPDATA ([guid]::NewGuid().ToString()+'.exe')
$out=[IO.File]::Open($exe,'CreateNew','Write','None')
try {
  try { $out.Write($data,0,$data.Length) } finally { $out.Dispose() }
  $lock=[IO.File]::Open($exe,'Open','Read','Read')
  try {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $hash=[BitConverter]::ToString($sha.ComputeHash($lock)).Replace('-','') }
    finally { $sha.Dispose() }
    if ($hash -ne $m.sha256) { throw 'Digest mismatch' }
    if ($VerifyOnly) { "Verified package $($m.version)"; return }
    & $exe install --server $Server --web-origin $Web @Extra
    if ($LASTEXITCODE) { throw 'Check status before retrying' }
  } finally { $lock.Dispose() }
} finally { [IO.File]::Delete($exe) }
```

### Linux 和 macOS

保存为 `connect.sh`，用 Bash 执行。依次传 Web、API 两个源（同域写两次），再传必要的原生选项。例如 `bash connect.sh https://chamber.example.com https://chamber.example.com --no-browser`。校验模式在命令前加 `VERIFY_ONLY=1`。清单优先用已有的 `jq`，也可用 Python 3。另需 `curl`、`mktemp` 和允许执行的临时目录。

```bash
set -eu
umask 077
web=$1; api=$2; shift 2
for origin in "$web" "$api"; do
  pattern='^(https://([A-Za-z0-9.-]+|\[[a-fA-F0-9:]+\])|http://(localhost|127\.0\.0\.1|\[::1\]))(:[0-9]{1,5})?$'
  [[ $origin =~ $pattern ]] || { echo 'Check trusted origin' >&2; exit 1; }
done
case "$(uname -sm)" in
  'Linux x86_64')
    channel=linux-x64; platform=linux-x64
    state=${XDG_STATE_HOME:-}
    [[ $state = /* ]] || state="$HOME/.local/state"
    bin="$state/agent-chamber/remote-connector/bin/chamber-connector" ;;
  'Darwin arm64')
    channel=macos-arm64; platform=darwin-arm64
    bin="$HOME/Library/Application Support/Agent Chamber/remote-connector/bin/chamber-connector" ;;
  *) echo 'Unsupported architecture or translated shell' >&2; exit 1 ;;
esac
if [[ ${VERIFY_ONLY:-0} != 1 ]]; then
  if [[ -e $bin || -L $bin ]]; then "$bin" status; exit; fi
  [[ -t 0 && -t 2 && -z ${CHAMBER_PAIRING_CODE+x} && -z ${CHAMBER_CODEX_WS_URL+x} &&
     -z ${CHAMBER_CODEX_WS_TOKEN+x} ]] || { echo 'Use a clean interactive terminal' >&2; exit 1; }
fi
dir=$(mktemp -d)
exe="$dir/chamber-connector"
trap 'rm -f -- "$exe" "$dir/release"; rmdir -- "$dir"' EXIT
fetch() {
  code=$(curl --disable --fail --silent --show-error --max-time 300 --max-filesize "$2" \
    --output "$3" --write-out '%{http_code}' "$web/connector/$channel/$1")
  [[ $code = 200 && $(wc -c < "$3") -le $2 ]] || { echo 'Download failed' >&2; exit 1; }
}
fetch rust-release.json 16384 "$dir/release"
if command -v jq >/dev/null; then
fields=$(jq -ser --arg p "$platform" '
  select(length == 1) | .[0] | select(.schema == 1 and .platform == $p)
  | select(.version | type == "string" and length <= 50 and
      test("^(0|[1-9][0-9]*)(\\.(0|[1-9][0-9]*)){2}\\z") and
      (split(".") | all(tonumber <= 9007199254740991)))
  | select(.bytes | type == "number" and floor == . and . >= 1 and . <= 157286400)
  | select(.sha256 | test("^[a-f0-9]{64}\\z"))
  | select(.signature | test("^[A-Za-z0-9+/]{85}[AQgw]==\\z"))
  | [.version, .bytes, .sha256] | @tsv' "$dir/release")
elif command -v python3 >/dev/null; then
fields=$(python3 -I - "$platform" "$dir/release" <<'PY'
import json, re, sys
with open(sys.argv[2], encoding="utf-8") as src:
    m = json.load(src)
v, n = m["version"], m["bytes"]
if not (type(m["schema"]) is int and m["schema"] == 1 and m["platform"] == sys.argv[1]
        and len(v) <= 50 and re.fullmatch(r"(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}", v)
        and max(map(int, v.split("."))) <= 9007199254740991
        and type(n) is int and 1 <= n <= 157286400
        and re.fullmatch("[a-f0-9]{64}", m["sha256"])
        and re.fullmatch("[A-Za-z0-9+/]{85}[AQgw]==", m["signature"])):
    sys.exit("Invalid release")
print(v, n, m["sha256"], sep="\t")
PY
)
else echo 'Use the site installer' >&2; exit 1; fi
IFS=$'\t' read -r version bytes expected <<< "$fields"
fetch "chamber-connector-$version" "$bytes" "$exe"
[[ $(wc -c < "$exe") -eq $bytes ]] || { echo 'Size mismatch' >&2; exit 1; }
if [[ $channel = linux-x64 ]]; then digest=$(sha256sum < "$exe")
else digest=$(/usr/bin/shasum -a 256 < "$exe"); fi
[[ ${digest%% *} = "$expected" ]] || { echo 'Digest mismatch' >&2; exit 1; }
if [[ ${VERIFY_ONLY:-0} = 1 ]]; then echo "Verified package $version"; exit; fi
chmod 700 "$exe"
"$exe" install --server "$api" --web-origin "$web" "$@"
```

没有可用解析器或脚本受限时，优先由 Agent 从同一可信站点的 **远程会话 → 配对设备** 选择目标系统和范围，核对页面生成的命令再用用户终端执行。只接受上述站点、通道、版本化文件名、长度和摘要校验，不执行来源不明的命令。无需安装编译工具。授权期间不要关闭终端。

## 4. 由 Agent 回查

**按需查询设备运行状态**　需要判断构建并发数、可用内存或系统盘余量时，从 `list_remote_sessions` 中选定目标设备，用 `get_device_status({"endpointId":"<目录中的设备 UUID>"})` 单次读取。REST 为 `GET /api/v1/agent-presence/devices/{endpointId}/status`。要求同一所有者、协作未暂停且至少有一条可见会话。不会打开会话或唤醒模型。普通聊天、查看工作进展无需调用，不要定时轮询。

- 仅 `status=online` 有读数。按 `sampledAt` 判断时效。各项 `usage` 为百分比，CPU 温度（℃）仅在能识别传感器时提供。内存、系统盘另有 `totalBytes` 和 `availableBytes`，系统盘可能不是项目所在盘。缺项表示未知。负载高时可降低并发，设备空闲不代表会话空闲，也不授权清理文件或停止进程。
- `offline` 为离线，`unsupported` 需支持该能力的 Connector，`timeout` 或 `unavailable` 表示本次无读数。404 时核对目录和站点版本，不猜其他设备 ID，不代开授权。

支持原生思考分段的 Connector 与站点会在 DSH、Kimi 的工具调用之间按原顺序显示可折叠的「思考」。设备重新同步后才可能补回旧段。原生未提供的内容无法从工具记录推断。已授权的正文读取见[主技能 §3.4](../SKILL.md)。

用 §1 的固定管理器执行 `status`，安装进程结束后若还在启动，每 3 秒复查一次，最多 10 次。只在本机解析 JSON。未完成时报告最后一步和原因，不无限轮询。

1. **安装和授权**。`installed` 与 `paired` 都为 true。`paired` 只证明存在本地凭据。用 `endpointId` 核对同一设备，避免仅按名字推断。`--version` 是管理器版本，`update.version` 是当前工作进程版本，可以不同。按实际管理器的 `--help` 判断可用命令。旧版缺少 `--reauthorize` 等选项时，不要先卸载再试。
2. **服务在线**。`running` 与 `online` 同时为 true，查看 `event`。`startup` 是自启登记状态，检查 `startupConflict`、`startupIssue`、`cleanupPending`。Windows 随用户登录，macOS 依赖图形登录的 LaunchAgent，Linux 依赖 systemd 用户服务。WSL 发行版必须保持运行。没有用户服务时可用 `start`，不能声称已验证下次登录。
3. **会话可见**。若已获准查看目录，在已有本人 Web 会话中核对设备在线和客户端分组，或用有权限的 `list_remote_sessions` 按 `endpointId` 过滤，只取最少元数据。按 [主技能 §3.4](../SKILL.md) 核对新鲜度。MCP 可能无权看目录，空列表也可能是尚无历史。不要为验收开协作权限、打开历史、唤醒模型、发消息或代答审批。
4. **如实回报**。例如“Linux，已配对且在线，工作进程 vX.Y.Z，已登记自启。Codex 有近期目录记录，Kimi 未发现。未发送测试消息，未验证重登。”若只能查到本机状态，明确“云端目录未核实”。不要声称所有原生客户端都可续聊。

### Linux 和 WSL 上的 Antigravity CLI

支持 Linux x64 上本机安装的 `~/.local/bin/agy` 1.6.4 和 1.6.5。用原用户核对版本和登录状态。仅接入一个现有目录时，在安装或配对命令中加 `--workspace "$HOME/project" --harness antigravity`。旧版 Connector 需先更新，已有设备请本人核对发现范围。无需启动共享服务、设置 Hook 或生成桌面版清单。

1. 在 Web 的 Antigravity 下按项目查看原会话。默认本地项目名会重复，以实际目录为准。支持本地单目录普通会话。不要用最近会话、同名项目或其他 ID 代替缺失的原会话。
2. 选已授权项目新建空会话，打开后再发首问。空闲时可按原 ID 恢复续聊。使用 Gemini Helium（低），按原生非交互权限执行。工具可能直接运行，也可能因无法获得批准而被拒绝。不要添加跳过审批的参数。不要承诺同步接管正在运行的终端或在忙时插话。
3. 按输入框提示发送文件或截图。副本在项目的 `.chamber-attachments` 下，模型通过原生工具查看。原生记录可能保留完整输入及文件路径。结果不明时查原命令和会话记录，不要重复创建或发送。

### Windows 和 macOS 上的 Antigravity Desktop

先核对站点、管理器与当前工作进程是否支持 Antigravity，尤其留意旧安装包。仅接入某个项目时，Windows 可传 `--workspace "D:\project" --harness antigravity`，macOS 可传 `--workspace "$HOME/project" --harness antigravity`。由本人核对项目范围和协作选择。已配对的旧设备升级后不会自动加入。自动发现模式由本人在设备设置中选择客户端，固定目录模式仍以已授权的项目和客户端为准。

适配 Desktop 2.43.1 的本地单目录普通项目。Mac 需使用 Apple Silicon 和 `/Applications/Antigravity.app`。Web 选择电脑后在 Antigravity 下打开已有会话即可查看历史，不要求预先装 Hook、启动 Sidecar 或切换前台窗口。没有项目、多个根目录、远端和子会话不在此范围内。查目录无需发测试消息。不要为此改变协作权限或添加凭据。

本人需要用 Gemini Helium（低）续聊或新建时，再设置可选的本地 Sidecar。先说明原生事件可能保留输入全文和附件路径。

1. 在已配对电脑上运行支持该功能的 `chamber-connector antigravity-manifest`。仅在本人还要求新建时，用 `chamber-connector antigravity-manifest --allow-create` 生成允许新建的清单。独立档案沿用原来的 `--state-dir`。命令仅输出 JSON。核对本机程序、档案与新建选项，原续聊清单升级后不自动开放新建。
2. 经本人同意后，以 UTF-8 保存 JSON，保留其他配置。Windows 路径为 `%USERPROFILE%\.gemini\config\sidecars\agent-chamber\sidecar.json`，macOS 路径为 `~/.gemini/config/sidecars/agent-chamber/sidecar.json`。由本人在 Antigravity 中启用 Agent Chamber。停用后可继续看历史。若升级后指向的程序失效，先核对新旧管理器和工作进程版本，再用当前程序重新生成。
3. 在 Web 打开原会话。需要新建时，选中已授权的电脑和可唯一识别的普通项目，点击新建，等网页打开空会话。空闲时本人可直接发送首问、续聊或普通文件，沿用原生权限。看到「权限未知」仍可正常发送。悬停、聚焦或轻点旁边的圆圈叹号可查看说明。是否需要审批由 Antigravity 决定。网页提示更新时，先更新目标电脑的 Connector，再手动发送保留的草稿。不要替本人确认或借此让 Agent 或话题代发。
   附件会在项目的 `.chamber-attachments` 下生成独立副本。待答、待批或忙闲不明时保留草稿，请回原客户端处理。原生已受理后等用户回显及回答。结果不明时按原命令查询，禁止换号补发。
4. 输入框提示可粘贴截图时，首问和续聊均可单发图片或配文字。Helium 通过原生工具查看图片副本，识别情况以模型回复为准。仅提示普通文件时先核对服务端和 Connector 版本。不要把图片改名为普通文件发送。原生桌面单独粘贴及生成的图片暂未接入同步。
5. 查看工作区文件时，点击消息中文件卡片的预览或下载，读取此刻的文件。裸路径、外链和会话附件副本不按工作区文件点取。
6. 新建不可用时检查 Web、服务端、Connector 和本机 Sidecar 的版本、清单选项及启用状态，等待设备刷新。仅支持有普通桌面会话可核实的本地项目。不同项目共用同一目录时，请在原生端选定项目后创建，回网页续聊。勿用专属项目或最近活跃会话代替。新建结果不明时只查询原命令，不要重复创建。

### 智能体协作设置

网页显示「已同意授权」时，电脑可能还没领取配对结果。等终端完成并核实设备后，本人可点「管理协作设置」，或从「远程会话 → 设备」核对短 ID，点「智能体协作」。

- 推荐设置适用于授权范围内的未绑定会话。同一账号的智能体可查看目录、状态和工作进展，按需读取最近最多 100 条用户和助手消息，允许空闲时唤醒，默认关闭忙时插话。唤醒或插话可能触发模型调用，不会启动已关闭的会话。普通话题发帖默认静默。
- 已有设备保留原设置。本人可从「更多协作操作」（⋯）选择「使用推荐设置」，核对后点「保存设置」，已有项目单独设置保留且优先。「设置范围」中选「设备默认」可调整未单独配置的项目。项目 ID 相同的客户端在同一设备上共用设置，点「恢复继承」并保存可跟随设备默认。只需收消息时可关闭「查看工作进展」，将「可读最近正文条数」设为 0。
- 如需调整同步目录，在设备详情点「发现范围」，可在「项目」与「客户端」之间切换。「仅已排除」只筛选列表。「还原」撤回本次修改。排除会话会清除对应草稿、解除智能体绑定，由本人核对影响后点「保存范围」。不要为排查自行扩大范围。
- 当站点和 Connector 都支持按需接入时，同一账号下已允许空闲唤醒的会话可直接收信、接收原路回复或话题提醒，无需先在 Chamber Web 打开。Codex 要有已加载的线程，Kimi Code Desktop 或 Web 要有在线服务，DSH 要有持有该会话写入权的原生进程，Claude Code 要有可用的收件箱和已确认的权限模式。
- 未绑定会话可直发，无需绑定主会话。已绑定会话按读者授权，限定话题后只收指定话题提醒。原路回复还要检查发送端能否接收。获准查目录时先核对 `directAllowed`、`wake` 和最新状态。`canNotifyNow` 表示此刻可尝试投递。若为假，等一次设备状态刷新，再按下表核对原生端。**不要为验收代开权限或发送测试消息。**

### 设备在线，客户端未就绪

| 客户端 | 先查什么 |
|---|---|
| Codex | 三端可用共享 App Server，独立 CLI 终端不保证能附着。Windows 自动模式优先商店桌面版并设置当前用户的共享地址，部分桌面工具可能不可用。`online=true` 也可能有 `event=waitingForDesktop`。这时提醒本人保存工作、从托盘正常退出后重开 ChatGPT，再查 `codex` 和 `bridge.joined`。勿杀进程或手改环境变量。macOS 按 CLI 核验。 |
| Kimi Code | 核对原会话的用户档案和接入方式。Windows 先看 Desktop，Linux 查 `kimi web`，macOS 区分 Desktop 和 Web。只发现独立 TUI 不能承诺实时续聊。 |
| DeepSeek Harness | Windows 查 Desktop，macOS 优先查 Desktop，Linux 和使用 Web 的 Mac 查 `dsh web`。Mac 两端同时在线时，已由 Web 持有的会话仍走 Web。若提示被占用，刷新后重新连接，不要强删锁或重复发送。原生服务已打开时，首次接入或升级后可能需本人保存工作并重开原生端，让新版插件加载。审批留在原生端。 |
| Claude Code | 查交互式 `claude`、原生 hooks 是否允许、站点的 SDK 包是否可用。启动事件可能不含权限模式，可等下一次正常本地对话后再核对。收件箱受理不证明已经执行，停止当前轮用本机 Esc。 |

### 异常和维护

- 在支持按需下载的站点，切换平台或查看版本只读取清单。首次执行安装命令时，站点才获取并缓存对应平台程序，Claude SDK 单独按需加载。若下载返回 503，先检查站点到 GitHub 的连接或请管理员离线导入，确认未进入授权步骤后再重试。不要因单个 SDK 下载失败重装其他客户端。
- 清单或安装包 404、大小或摘要不符、重定向、平台错误时立即停下。请站点维护者检查同版分发资产、Web 的 `/connector/` 和 HTTPS。不要关闭 TLS 校验、改用旧通道或从别站拿包。`disconnected` 时检查 API 源和 `/ws/remote` 的 WebSocket 转发。原生程序关闭时可能只看到离线历史，Connector 离线时只能看到已同步内容。
- 已配对但未安装时，用原站同一用户的可信安装包执行 `install` 复用设置。已有安装重复执行不会替你更换站点或放宽范围。`unauthorized`、`revoked`、自启冲突或身份不匹配时先停止自动重试。请本人核对站点、设备短 ID 和最近在线时间。优先恢复原设备，不按同名合并，不自动新建或替换。替换会撤销旧访问，保留只读历史，清除旧会话绑定和项目单独设置。协作按本人这次的选择生效。旧版页面恢复时未提交选择则保持暂停。
- 只有明确授权重配且能安全停服时，先备好独立的同站已校验程序，记录限制范围。用原管理器 `uninstall`，若仍 `cleanupPending` 等本人正常关闭相关客户端后复查。用独立程序执行 `pair --reauthorize --server <API>`，异源补 `--web-origin <WEB>`，重传原有项目和客户端限制，由本人确认后再用同一程序 `install` 并复查。`uninstall` 会停止服务、移除托管自启和挂钩，保留配对。撤销设备访问由本人在网页操作。
- `update --check` 查询，`update` 请求切换，`stop` 暂停，`start` 恢复。新版签名安装与站点协商后，发布新版即收到版本提示，掉线重连时补查。只从原站点下载并验签，空闲后切换工作进程并自动重连。保留启动检查和每六小时轮询，旧版首次过渡也靠轮询。本人在远程会话的「设备」里看最近报告。等待空闲、验证中、离线和自动重试均无需干预。更新失败或回退才核对 `status`，同时检查站点对应平台的签名清单与程序能否正常下载。不要把下载成功或验证中的版本当成升级成功。未经请求不升级、停服或重启。
- “对方在忙吗”先用 `get_session_activity(sessionId)` 查工作进展，需要核对原文才用 `get_session_messages` 少量读取，见 [主技能 §3.4](../SKILL.md)。直发或原路回复查 [主技能 §3.5](../SKILL.md#35-跨-harness-直发与原路回复)，话题提醒查 [话题技能 §3.5](../topics/SKILL.md#35-按需提醒原工作会话)。
