#!/bin/bash

# AI Agent Chamber 协作平台 — 一键停止脚本
#
# 优雅停止（Stage 0 / 卡 876c1f22）：SIGTERM → 等待 ≤$STOP_GRACE_SECONDS（默认 15s）→ SIGKILL 兜底。
#   - backend 侧 apps/backend/src/main.ts 已 enableShutdownHooks()：Nest 收到 SIGTERM 会做
#     终局 flush（关 HTTP/WS、断连接池），因此必须给足排空时间，不能立刻 KILL
#     （旧实现 kill -TERM 后只 sleep 2 就 KILL，是「秒级停机」里唯一有损坏风险的动作）；
#   - 正常情况进程几十~几百毫秒内退出 ⇒ 停机窗口仍是秒级，15s 只是兜底上限；
#   - 多个进程共享同一个等待窗口（先全部 TERM、再统一等待），因此最坏总耗时 = 一次 15s，
#     而不是「每个进程各等 15s」。

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$PROJECT_ROOT/logs"

WEB_PORT=8742
BACKEND_PORT=8743
STOP_GRACE_SECONDS="${DEPLOY_STOP_GRACE_SECONDS:-15}"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info() { echo -e "${BLUE}[INFO]${NC} $1"; }
log_ok()   { echo -e "${GREEN}[OK]${NC} $1"; }
log_warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }

# AGENT-CODE-HOOK | 修改以下分类前必读
# [功能概念] 生产停服与并行 Web 预览隔离。
# [代码职责] 孤儿收集与 F10 强杀复核共用同一排除门，不依赖 OSS 未分发的 helper。
# [权威文档] Agent Chamber / docs/frontend/web-next-foundation.md (89770bd0-7fa7-4d0a-a212-89e868005c3c)。
# [关键不变量] cwd 优先；精确 web-next 路径边界；等待后必须重新读元数据，防 PID 复用。
# [修改检查] 已读权威文档；核对不变量/关联代码；合同变动同步文档 Hook；先分析影响再验证。

# 纯元数据分类：无 /proc、无信号、无停服副作用，测试可直接调用。
metadata_is_web_next() {
  local cwd="$1" cmdline="$2" path="$PROJECT_ROOT/apps/web-next"
  local rest prefix suffix
  if [ -n "$cwd" ]; then
    case "$cwd" in "$path" | "$path"/*) return 0 ;; *) return 1 ;; esac
  fi
  # cwd 不可读时逐次寻找完整参数/路径边界；web-nextish 等近似目录不命中。
  rest="$cmdline"
  while [[ "$rest" == *"$path"* ]]; do
    prefix="${rest%%"$path"*}"
    suffix="${rest#*"$path"}"
    case "$prefix" in
      "" | *[[:space:]=\"\'])
        case "$suffix" in "" | /* | [[:space:]\"\']*) return 0 ;; esac
        ;;
    esac
    rest="$suffix"
  done
  return 1
}

# 新应用默认按预览保护。仅 start.sh 启动的宿主机实例带此标志。
# /proc 的环境以 NUL 分隔，不打印或导出其中的其它变量。
pid_is_host_web() {
  grep -zFxq 'CHAMBER_HOST_WEB=8742' "/proc/$1/environ" 2>/dev/null
}

metadata_is_deployment_candidate() {
  local cwd="$1" cmdline="$2"
  if metadata_is_web_next "$cwd" "$cmdline"; then return 1; fi
  if [ -n "$cwd" ]; then
    case "$cwd" in "$PROJECT_ROOT" | "$PROJECT_ROOT"/*) return 0 ;; *) return 1 ;; esac
  fi
  case "$cmdline" in *"$PROJECT_ROOT"*) return 0 ;; *) return 1 ;; esac
}

# 每次读取当前 /proc，不能缓存收集阶段的判定给 F10 使用。
pid_is_deployment_candidate() {
  local pid="$1" cwd cmdline=""
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
  if [ -z "$cwd" ]; then
    cmdline=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
  fi
  if [ "$cwd" = "$PROJECT_ROOT/apps/web-next" ] && pid_is_host_web "$pid"; then
    return 0
  fi
  metadata_is_deployment_candidate "$cwd" "$cmdline"
}

# source 仅导出分类函数供无副作用测试；所有停服行为仍只在直接执行本脚本时发生。
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; fi

# ─── 收集待停进程 ───
# PID 文件、端口监听者与 next-server 孤儿共用同一归属校验，防止旧 PID 指向预览或其它项目。
PIDS=""
add_pid() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  case " $PIDS " in
    *" $pid "*) return 0 ;;
  esac
  if kill -0 "$pid" 2>/dev/null; then
    PIDS="$PIDS $pid"
  fi
}

for pidfile in "$LOG_DIR/backend.pid" "$LOG_DIR/frontend.pid"; do
  if [ -f "$pidfile" ]; then
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if pid_is_deployment_candidate "$pid"; then add_pid "$pid"; fi
  fi
done

# 端口监听者 PID（ss 优先 + lsof 兜底并集）——与 deploy.sh 的 listener_pids 同款，
# 理由见那边的事故注释：2026-10-17 首趟生产实战中 lsof 4.95.0 对 next-server 的 LISTEN
# 套接字完全失明（ss/netlink 正常），只查 lsof 会漏掉真实监听者 ⇒ 端口兜底路径失效。
# -sTCP:LISTEN 保留在 lsof 分支（不带它会把客户端连接也算进来，污染「要停的服务」候选）；
# ss 的 -l 天然 LISTEN-only。
port_listener_pids() {
  local port="$1" from_ss="" from_lsof=""
  if command -v ss >/dev/null 2>&1; then
    from_ss="$(ss -tlnpH "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 || true)"
  fi
  if command -v lsof >/dev/null 2>&1; then
    from_lsof="$(lsof -ti :"$port" -sTCP:LISTEN 2>/dev/null || true)"
  fi
  printf '%s\n%s\n' "$from_ss" "$from_lsof" | sed '/^$/d' | sort -u | tr '\n' ' '
}

for port in "$BACKEND_PORT" "$WEB_PORT"; do
  for pid in $(port_listener_pids "$port"); do
    if pid_is_deployment_candidate "$pid"; then
      add_pid "$pid"
    else
      log_warn "端口 $port 的 PID $pid 不属于本项目，跳过（请人工确认是哪个进程占用）"
    fi
  done
done

for pid in $(ps aux | grep "next-server" | grep -v grep | awk '{print $2}'); do
  if pid_is_deployment_candidate "$pid"; then
    add_pid "$pid"
  fi
done

if [ -z "$PIDS" ]; then
  log_info "未发现运行中的本项目服务进程"
else
  # ─── 优雅停止：先全部 TERM，再共享一个等待窗口 ───
  log_info "发送 SIGTERM 给:$PIDS（Nest enableShutdownHooks 会做终局 flush）"
  for pid in $PIDS; do
    kill -TERM "$pid" 2>/dev/null || true
  done

  waited=0
  while [ "$waited" -lt "$STOP_GRACE_SECONDS" ]; do
    remaining=""
    for pid in $PIDS; do
      if kill -0 "$pid" 2>/dev/null; then
        remaining="$remaining $pid"
      fi
    done
    if [ -z "$remaining" ]; then
      break
    fi
    sleep 1
    waited=$((waited + 1))
  done

  # ─── KILL 兜底（只打未退出的） ───
  killed=0
  skipped=0
  for pid in $PIDS; do
    if kill -0 "$pid" 2>/dev/null; then
      # F10：强杀前复核归属。等待窗口最长 15s，期间该 PID 完全可能已退出并被系统
      # 回收复用给别的进程（邻居 hument/idle-game 等）—— 等待开始时它是我们的进程，
      # 不代表结束时仍是。不复核 = 有概率用 SIGKILL 误杀邻居。
      if ! pid_is_deployment_candidate "$pid"; then
        log_warn "PID $pid 在等待窗口内已不属于本项目部署范围（PID 复用或并行预览？），跳过 SIGKILL（请人工确认）"
        skipped=$((skipped + 1))
        continue
      fi
      log_warn "PID $pid 在 ${STOP_GRACE_SECONDS}s 内未退出，发送 SIGKILL"
      kill -KILL "$pid" 2>/dev/null || true
      killed=$((killed + 1))
    fi
  done
  if [ "$killed" = 0 ] && [ "$skipped" = 0 ]; then
    log_ok "全部进程已优雅退出（等待 ${waited}s）"
  fi
fi

rm -f "$LOG_DIR/backend.pid" "$LOG_DIR/frontend.pid"

echo ""
echo -e "${GREEN}所有服务已停止${NC}"
