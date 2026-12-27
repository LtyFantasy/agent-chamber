#!/usr/bin/env bash
# =============================================================================
# install.sh — Agent Chamber 一键安装 / 更新脚本
#
# 用法（一键）:
#   curl -fsSL https://raw.githubusercontent.com/LtyFantasy/agent-chamber/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/LtyFantasy/agent-chamber/main/install.sh | bash -s -- -d ~/my-chamber
#
# 行为:
#   - 目标目录无 git 仓库 → 全新安装：拉取最新正式 Release tag，clone 后执行 scripts/setup.sh
#   - 目标目录已有安装   → 更新：比较本地 tag 与最新正式 Release，备份数据库后
#                         checkout 新 tag 并重建容器（migrations 由 backend 启动时自动执行）
#
# 版本策略：只追踪正式 Release（vX.Y.Z，无后缀）。GitHub releases/latest API
#           天然跳过 prerelease，开发版（-dev）永远不会被安装/更新到。
#
# 前置要求：git、curl、docker、docker compose v2
#
# 非 git 安装（如下载 zip 解压）不支持 update，请用本脚本或 git clone 安装。
# =============================================================================
set -euo pipefail

# ---------- 默认值（均可被同名环境变量覆盖） ----------
INSTALL_DIR="${INSTALL_DIR:-$HOME/agent-chamber}"   # 安装目录
TARGET_TAG="${TARGET_TAG:-}"                        # 指定版本（默认最新正式 Release）
REPO_URL="${REPO_URL:-https://github.com/LtyFantasy/agent-chamber.git}"  # clone 地址（可切 SSH/镜像）
GH_PROXY="${GH_PROXY:-}"                            # GitHub 访问代理前缀（如 https://mirror.ghproxy.com/），作用于 API/raw/clone
USE_CN_MIRRORS=0                                   # --cn affects only this build, never persists defaults
DRY_RUN="${DRY_RUN:-0}"                             # 1 = 只打印动作不执行

# GitHub API 地址（经 GH_PROXY 前缀，便于网络受限环境走镜像）
GH_API="${GH_PROXY}https://api.github.com/repos/LtyFantasy/agent-chamber/releases/latest"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
info() { echo -e "${GREEN}[install]${NC} $*"; }
warn() { echo -e "${YELLOW}[install]${NC} $*"; }
fail() { echo -e "${RED}[install] ERROR:${NC} $*" >&2; exit 1; }

# run —— dry-run 模式下只打印命令不执行
run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    echo -e "${YELLOW}[dry-run]${NC} $*"
  else
    "$@"
  fi
}

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Install or update Agent Chamber (stable releases only).

Options:
  -d, --dir <path>    Installation directory (default: $HOME/agent-chamber)
      --tag <tag>     Install/update to a specific release tag (default: latest stable)
      --cn            Use CN build mirrors for this run (custom env/.env values win)
      --dry-run       Print actions without executing anything
  -h, --help          Show this help message and exit

Environment variables:
  INSTALL_DIR         Same as --dir
  TARGET_TAG          Same as --tag
  REPO_URL            Git remote URL (default: https://github.com/LtyFantasy/agent-chamber.git)
  GH_PROXY            URL prefix for GitHub API/raw/clone access (e.g. a mirror), default empty
  CHAMBER_CONNECTOR_ASSETS_DIR  Absolute directory with offline Connector release assets
  CHAMBER_SKIP_CONNECTORS       Set to 1 to skip configuring on-demand Connector downloads
  DRY_RUN             Set to 1 to enable dry-run mode

Examples:
  # 全新安装到默认目录
  curl -fsSL https://raw.githubusercontent.com/LtyFantasy/agent-chamber/main/install.sh | bash
  # 更新已有安装到最新正式版
  curl -fsSL https://raw.githubusercontent.com/LtyFantasy/agent-chamber/main/install.sh | bash
  # 仅本次构建使用国内镜像；持久源可配置在目标目录 .env
  ./install.sh --cn
  # 安装/更新到指定版本
  ./install.sh --tag v1.40.0
EOF
}

# ---------- 参数解析 ----------
while [[ $# -gt 0 ]]; do
  case "$1" in
    -d|--dir)
      [[ $# -ge 2 ]] || fail "$1 需要一个参数"
      INSTALL_DIR="$2"; shift 2 ;;
    --tag)
      [[ $# -ge 2 ]] || fail "$1 需要一个参数"
      TARGET_TAG="$2"; shift 2 ;;
    --cn)
      USE_CN_MIRRORS=1; shift ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      fail "未知参数: $1（-h 查看用法）" ;;
  esac
done

# Ask Compose whether the target's effective values are nonempty. The controlled
# stdin model renders only two fixed markers, never URLs/credentials or the real stack.
# config does not contact the daemon/pull scratch, and .env is never sourced/eval'ed.
build_source_state() { # TARGET_DIR -> APK/NPM nonempty flags (0 or 1)
  local directory="$1" rendered
  local -a compose_args=(--project-directory "$directory" -p chamber-build-sources -f -)
  [[ ! -f "$directory/.env" ]] || compose_args+=(--env-file "$directory/.env")
  if ! rendered="$(
    # An empty caller variable must not hide a nonempty .env value from Compose.
    [[ -n "${APK_MIRROR:-}" ]] || unset APK_MIRROR
    [[ -n "${NPM_REGISTRY:-}" ]] || unset NPM_REGISTRY
    docker compose "${compose_args[@]}" config 2>/dev/null <<'YAML'
services:
  source_policy:
    image: scratch
    environment:
      APK_CONFIGURED: "${APK_MIRROR:+configured}"
      NPM_CONFIGURED: "${NPM_REGISTRY:+configured}"
YAML
  )"; then
    fail "无法解析目标 .env 构建源配置（docker compose config 失败；请检查配置）"
  fi
  # Only parse our own marker lines, including Compose versions that quote scalars.
  awk '
    $1 == "APK_CONFIGURED:" { apk_seen=1; gsub(/["\047]/, "", $2); apk=($2 == "configured") }
    $1 == "NPM_CONFIGURED:" { npm_seen=1; gsub(/["\047]/, "", $2); npm=($2 == "configured") }
    END { if (!apk_seen || !npm_seen) exit 1; print apk+0, npm+0 }
  ' <<< "$rendered" || fail "无法读取 Compose 构建源配置标记"
}

# Preserve Compose's own .env quoting/interpolation instead of exporting its raw text.
# Only a caller's nonempty shell value or this run's missing-value default is exported.
configure_build_source() { # KEY DEFAULT CONFIGURED -> effective value left for Compose
  local key="$1" fallback="$2" configured="$3"
  if [[ -n "${!key:-}" ]]; then
    export "$key"
  elif [[ "$configured" == 1 ]]; then
    unset "$key"
  else
    printf -v "$key" '%s' "$fallback"
    export "$key"
  fi
}

# Resolve in the checked-out release, so fresh and update use the target's configuration.
# Explicit official defaults also stop older setup.sh releases from auto-selecting CN mirrors.
configure_build_sources() { # TARGET_DIR -> exports two effective Compose build args
  local directory="$1" state apk_configured npm_configured
  local apk_default=dl-cdn.alpinelinux.org npm_default=https://registry.npmjs.org
  state="$(build_source_state "$directory")" || return "$?"
  read -r apk_configured npm_configured <<< "$state"
  if [[ "$USE_CN_MIRRORS" == 1 ]]; then
    apk_default=mirrors.aliyun.com
    npm_default=https://registry.npmmirror.com
  fi
  configure_build_source APK_MIRROR "$apk_default" "$apk_configured"
  configure_build_source NPM_REGISTRY "$npm_default" "$npm_configured"
  # Registry URLs can contain credentials; report policy without printing effective values.
  if [[ "$USE_CN_MIRRORS" == 1 ]]; then
    info "本次构建使用国内镜像缺省；已有自定义源优先，.env 不改写"
  else
    info "本次构建沿用自定义源或官方源；.env 不改写"
  fi
}

# ---------- 1. 依赖检查 ----------
# install.sh 自身全流程依赖；docker compose 仅 update/启动阶段需要，提前一并检查
for cmd in git curl docker; do
  command -v "$cmd" >/dev/null 2>&1 || fail "未找到 $cmd，请先安装"
done
docker compose version >/dev/null 2>&1 || fail "未找到 docker compose（v2），请升级 Docker"

# ---------- 2. 解析目标版本 ----------
# latest_stable_tag —— 从 GitHub releases/latest API 取最新正式版 tag。
# API 只返回非 prerelease 的 Release，开发版（-dev）天然被过滤。
# 无正式版时 API 返回 404 → 优雅报错（脚本随首个正式版发布后可用）。
latest_stable_tag() {
  local resp
  resp="$(curl -fsSL --max-time 30 "$GH_API")" || fail "获取最新正式版失败：当前可能尚无正式 Release（HTTP 错误）。请稍后重试或到 GitHub 仓库页面确认。"
  # 不依赖 jq：tag_name 是响应顶层固定字段，grep/sed 提取
  local tag
  tag="$(printf '%s' "$resp" | grep -m1 '"tag_name"' | sed 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/')"
  [[ -n "$tag" ]] || fail "解析 releases/latest 响应失败（未找到 tag_name）"
  printf '%s' "$tag"
}

# strip_v —— 去掉版本号 v 前缀，供 sort -V 做语义化比较
strip_v() { printf '%s' "${1#v}"; }

if [[ -z "$TARGET_TAG" ]]; then
  info "查询最新正式 Release..."
  TARGET_TAG="$(latest_stable_tag)"
fi
info "目标版本: $TARGET_TAG"

# ---------- 3. 模式判断：fresh install or update ----------
if [[ -d "$INSTALL_DIR/.git" ]] && git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null | grep -q 'agent-chamber'; then
  MODE="update"
else
  MODE="fresh"
fi
info "安装目录: $INSTALL_DIR（模式: $MODE）"

# =============================================================================
# Fresh Install：clone 指定 tag（浅克隆）→ 执行 setup.sh
# =============================================================================
if [[ "$MODE" == "fresh" ]]; then
  if [[ -e "$INSTALL_DIR" && -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]]; then
    fail "目录 $INSTALL_DIR 已存在且非 chamber 安装（非空、无匹配的 git remote）。请换目录（-d）或手动处理。"
  fi
  info "开始全新安装 $TARGET_TAG ..."
  run git clone --depth 1 --branch "$TARGET_TAG" "$REPO_URL" "$INSTALL_DIR"
  info "执行 setup.sh（生成 .env、构建并启动容器、等待健康检查）..."
  if [[ "$DRY_RUN" == "1" ]]; then
    echo -e "${YELLOW}[dry-run]${NC} (cd $INSTALL_DIR && ./scripts/setup.sh)"
  else
    configure_build_sources "$INSTALL_DIR"
    (cd "$INSTALL_DIR" && CHAMBER_INSTALL_TAG="$TARGET_TAG" ./scripts/setup.sh)
  fi
  info "安装完成: $TARGET_TAG @ $INSTALL_DIR"
  exit 0
fi

# =============================================================================
# Update：版本比较 → 备份 DB → checkout 新 tag → 重建 → 验证 → 回滚指引
# =============================================================================
cd "$INSTALL_DIR"

# Web 请求由 scripts/site-upgrade.sh 持锁并传入已确认的源版本。手动更新也参与同一个互斥。
WEB_FROM="${CHAMBER_WEB_UPGRADE_FROM:-}"
if [[ -z "$WEB_FROM" && "$DRY_RUN" != 1 ]] && command -v flock >/dev/null; then
  exec 9>.git/chamber-upgrade.lock
  flock -n 9 || fail "另一个升级正在进行中"
fi
web_stage() {
  [[ -n "$WEB_FROM" ]] || return 0
  printf '%s %s\n' "$1" "${TARGET_TAG#v}" > .git/chamber-upgrade.state.tmp
  mv -f .git/chamber-upgrade.state.tmp .git/chamber-upgrade.state
}

# AGENT-CODE-HOOK | docs/integrations/oss-dual-repo.md §7 — 源码 tag 不能证明更新完成。
# 3.1 当前源码版本。运行版本另从 backend 确认。
CURRENT_TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
[[ -n "$CURRENT_TAG" ]] || fail "无法识别当前版本（无 git tag）。该目录可能不是通过 install.sh/git tag 方式安装的，不支持自动更新。"
info "当前版本: $CURRENT_TAG → 目标版本: $TARGET_TAG"

# Only execute the target checkout's installer. Older releases predate Connector delivery.
sync_connectors() {
  if [[ -e scripts/connector-sync.sh || -e scripts/connector-release.json ]]; then
    # An untracked helper left behind in an older checkout is not a release asset.
    local files=(scripts/connector-sync.sh scripts/connector-sync.mjs scripts/connector-release.json package.json)
    git ls-files --error-unmatch -- "${files[@]}" >/dev/null &&
      git diff --quiet HEAD -- "${files[@]}" || fail "请先核对当前版本的 Connector 脚本和清单，避免运行本地变更。"
    run bash scripts/connector-sync.sh "$TARGET_TAG" --on-demand
  fi
}

# curl | bash 从标准输入读取脚本。-T 只禁用伪终端，非交互命令仍可能读走后续脚本。
compose_exec() {
  docker compose exec -T "$@" </dev/null
}

# 只向当前 Compose 项目的 backend 查询。宿主机 PORT 和其他 HTTP 服务不能证明升级成功。
backend_ready() {
  compose_exec backend node -e '
    fetch("http://127.0.0.1:8743/api/v1/health", { signal: AbortSignal.timeout(3000) })
      .then(async r => {
        const { status, version } = await r.json();
        if (!r.ok || status !== "ok" || version !== process.argv[1]) process.exit(1);
      }).catch(() => process.exit(1));
  ' "$(strip_v "${1:-$TARGET_TAG}")" >/dev/null 2>&1
}

if [[ -n "$WEB_FROM" ]]; then
  # 独立核对三项：请求对应本站正在运行的版本、只前进、用户确认的仍是最新正式标签。
  backend_ready "$WEB_FROM" || fail "运行版本已经变化，请刷新页面"
  [[ "$(printf '%s\n%s\n' "$WEB_FROM" "${TARGET_TAG#v}" | sort -V | head -n1)" == "$WEB_FROM" &&
     "$WEB_FROM" != "${TARGET_TAG#v}" ]] || fail "仅允许升级到更高的正式版本"
  [[ "$TARGET_TAG" == "$(latest_stable_tag)" ]] || fail "最新正式版本已变化，请重新检查"
fi

# 3.2 检出 tag 后构建可能中断，只有运行版本也匹配才能跳过重建。
if [[ "$CURRENT_TAG" == "$TARGET_TAG" ]]; then
  if [[ "$DRY_RUN" == 1 ]] || backend_ready; then
    info "源码已是 $CURRENT_TAG，服务健康且版本一致时无需重建。"
    sync_connectors
    exit 0
  fi
  warn "源码已是目标版本，运行服务未通过核验，继续重建。"
else
  OLDEST="$(printf '%s\n%s\n' "$(strip_v "$CURRENT_TAG")" "$(strip_v "$TARGET_TAG")" | sort -V | head -n1)"
  if [[ "$OLDEST" == "$(strip_v "$TARGET_TAG")" ]]; then
    fail "当前版本 ($CURRENT_TAG) 比目标版本 ($TARGET_TAG) 还新，拒绝降级。如需降级请手动操作。"
  fi
fi

# 3.3 工作区脏检查（tracked 文件有改动则中止；.env 为 gitignored 不受影响）
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  fail "工作区有未提交的 tracked 文件改动，为避免丢失请手动处理后重试：\n$(git status --short --untracked-files=no)"
fi

# 3.4 数据库备份（生产 DB 安全第一：升级前必须 pg_dump）
#     postgres 未运行时先单独拉起等 healthy，否则 exec 直接失败
info "升级前备份数据库..."
web_stage backup
DB_USER="$(grep '^DB_USERNAME=' .env 2>/dev/null | head -n1 | cut -d= -f2- || true)"; DB_USER="${DB_USER:-chamber}"
DB_NAME="$(grep '^DB_DATABASE=' .env 2>/dev/null | head -n1 | cut -d= -f2- || true)"; DB_NAME="${DB_NAME:-agent_chamber}"
if ! docker compose ps --status running postgres 2>/dev/null | grep -q postgres; then
  warn "postgres 容器未运行，先单独启动..."
  run docker compose up -d postgres
  # dry-run 不真正等待；真实执行时最多等 90s 等 postgres 就绪
  if [[ "$DRY_RUN" != "1" ]]; then
    for i in $(seq 1 30); do
      compose_exec postgres pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1 && break
      [[ "$i" -eq 30 ]] && fail "postgres 90 秒内未就绪，无法备份"
      sleep 3
    done
  fi
fi
mkdir -p backups
BACKUP_FILE="backups/agent_chamber_pre_${TARGET_TAG}_$(date +%Y%m%d_%H%M%S)_$$.sql.gz"
MIGRATIONS_BEFORE="$(compose_exec postgres psql -U "$DB_USER" -d "$DB_NAME" -tAc 'SELECT count(*) FROM migrations' 2>/dev/null || echo '?')"
if [[ "$DRY_RUN" == "1" ]]; then
  echo -e "${YELLOW}[dry-run]${NC} docker compose exec -T postgres pg_dump -U $DB_USER $DB_NAME | gzip > $BACKUP_FILE"
else
  # 重试也不能覆盖先前备份。pg_dump 或压缩失败时 pipefail 中止升级。
  # 只收紧备份文件的创建权限，避免影响后续检出和分发容器对公开文件的读取。
  (umask 077; set -C; compose_exec postgres pg_dump -U "$DB_USER" "$DB_NAME" | gzip > "$BACKUP_FILE")
  gzip -t "$BACKUP_FILE"
  info "备份完成: $BACKUP_FILE（migrations 条数: $MIGRATIONS_BEFORE）"
fi

# 3.5 拉取并切换到目标 tag（浅克隆下必须显式 fetch tag）
if [[ "$CURRENT_TAG" != "$TARGET_TAG" ]]; then
  run git fetch --depth 1 origin tag "$TARGET_TAG"
  run git checkout --detach "refs/tags/$TARGET_TAG"
fi

# 3.6 .env 漂移检查：新版 .env.example 新增的 key 若 .env 缺失则警告（不自动改用户配置）
NEW_KEYS="$(comm -13 <(grep -oE '^[A-Z_]+=' .env 2>/dev/null | sort -u) <(grep -oE '^[A-Z_]+=' .env.example 2>/dev/null | sort -u) || true)"
if [[ -n "$NEW_KEYS" ]]; then
  warn "新版本引入了 .env 中缺失的配置键，请按需补充到 .env："
  printf '%s\n' "$NEW_KEYS" | sed 's/^/  - /'
fi

# 3.7 重建并重启（migrations 由 backend 启动时自动执行，失败自动 crash 重启最多 5 次）
info "重建并重启容器（数据库 migrations 将自动执行）..."
web_stage building
if [[ -z "$WEB_FROM" && "$DRY_RUN" != 1 && -f scripts/site-upgrade.sh ]]; then
  bash scripts/site-upgrade.sh auto || warn "Web 一键升级未启用，仍可手动更新"
fi
configure_build_sources "$PWD"
run docker compose up -d --build || {
  rc=$?
  warn "重建未完成，备份 $BACKUP_FILE 已保留。排除上面的错误后可重试同一条升级命令。"
  exit "$rc"
}

# 3.8 与同版快路径使用相同的运行版本判据。
info "等待 backend 健康检查及运行版本 $TARGET_TAG"
web_stage verifying
HEALTHY=0
if [[ "$DRY_RUN" == "1" ]]; then
  HEALTHY=1
else
  for i in $(seq 1 100); do
    backend_ready && { HEALTHY=1; break; }
    sleep 3
  done
fi

# 3.9 migration 验证：对比升级前后 migrations 条数并打印最新一条
if [[ "$DRY_RUN" != "1" ]]; then
  MIGRATIONS_AFTER="$(compose_exec postgres psql -U "$DB_USER" -d "$DB_NAME" -tAc 'SELECT count(*) FROM migrations' 2>/dev/null || echo '?')"
  LATEST_MIGRATION="$(compose_exec postgres psql -U "$DB_USER" -d "$DB_NAME" -tAc 'SELECT name FROM migrations ORDER BY timestamp DESC LIMIT 1' 2>/dev/null || echo '?')"
fi

if [[ "$HEALTHY" == "1" ]]; then
  echo ""
  echo -e "${GREEN}════════════════════════════════════════════════${NC}"
  echo -e "${GREEN}  更新完成: $CURRENT_TAG → $TARGET_TAG${NC}"
  echo -e "${GREEN}════════════════════════════════════════════════${NC}"
  info "migrations: $MIGRATIONS_BEFORE → ${MIGRATIONS_AFTER:-?}（最新: ${LATEST_MIGRATION:-?}）"
  info "数据库备份: $BACKUP_FILE（确认无问题后可自行清理）"
  sync_connectors
else
  warn "backend 未通过健康与版本核验，请检查 docker compose logs backend。"
  warn "如需回滚，先停写并保留现场。此次备份 $BACKUP_FILE（迁移数 $MIGRATIONS_BEFORE），重试时请选首次升级前的备份。"
  warn "先核对迁移版本，勿用旧程序直接连接已升级的库。需要恢复时，先用 gzip -t 校验备份，仅向新的空库导入。"
  warn "启用 pipefail、psql -X -v ON_ERROR_STOP=1。核对迁移、业务数据、对象存储和传输卷，旧版验证通过再切换。"
  exit 1
fi
