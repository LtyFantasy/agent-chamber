#!/usr/bin/env bash
# =============================================================================
# setup.sh — Agent Chamber 一键部署脚本
#
# 面向首次部署的用户：git clone 后直接执行 ./scripts/setup.sh 即可完成：
#   1. 检查 Docker / Docker Compose
#   2. 生成 .env（随机 JWT 密钥 + admin 初始账号）
#   3. docker compose up -d --build（postgres + backend + web + mcp）
#   4. 等待 backend 健康检查通过（ migrations 与首个 admin 由 backend 启动时自动完成）
#   5. 打印访问入口与 admin 凭据
#   6. 同步本版本的签名 Connector 安装包（自定义目录仍由站点维护）
#
# 非交互用法（CI / 自动化）：
#   ./scripts/setup.sh --cn   # 仅本次构建使用国内镜像；已有自定义源优先
#   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=your-password ./scripts/setup.sh
#   TYPESAFE_API_KEY=<TypeSafe 官方 key> ./scripts/setup.sh   # 顺带启用经验库判别（可选；见下）
#
# 经验库判别（可选增强，缺省关闭）：给经验库条目加机器初评标注。不配也能正常使用录入/
# 检索/评审；启用后条目文本会上传至 TypeSafe 云端并按量计费——详见 .env.example 判别块。
# 非交互环境下不传 TYPESAFE_API_KEY 即保持关闭（不会追问、不会失败）。
#
# 重复执行是安全的：.env 已存在则沿用，admin 仅在系统无管理员时创建。
# =============================================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$(pwd)"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
info() { echo -e "${GREEN}[setup]${NC} $*"; }
warn() { echo -e "${YELLOW}[setup]${NC} $*"; }
fail() { echo -e "${RED}[setup] ERROR:${NC} $*" >&2; exit 1; }

# Parse options before creating configuration or starting containers.
# --cn is intentionally per-run; persistent custom build sources belong in .env.
USE_CN_MIRRORS=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cn) USE_CN_MIRRORS=1; shift ;;
    -h|--help)
      echo 'Usage: setup.sh [--cn]'
      echo '--cn uses CN build mirrors for this run; shell/.env custom values take priority.'
      echo 'Persistent build sources can be configured in .env.'
      echo 'Connector files are fetched on demand. Set CHAMBER_CONNECTOR_ASSETS_DIR=/absolute/path for offline assets, or CHAMBER_SKIP_CONNECTORS=1 to skip setup.'
      exit 0 ;;
    *) fail "未知参数: $1（--help 查看用法）" ;;
  esac
done

# ---------- 1. 依赖检查 ----------
command -v docker >/dev/null 2>&1 || fail "未找到 docker，请先安装 Docker"
docker compose version >/dev/null 2>&1 || fail "未找到 docker compose（v2），请升级 Docker"

# ---------- 2. .env 生成 ----------
rand_hex() { openssl rand -hex 32 2>/dev/null || od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

# sed 替换值转义（& # \ 为 delimiter/特殊字符）
sed_esc() { printf '%s' "$1" | sed -e 's/[&#\\]/\\&/g'; }

set_env() { # set_env KEY VALUE —— 有则替换，无则追加
  local key="$1" val
  val="$(sed_esc "$2")"
  if grep -q "^${key}=" .env; then
    # GNU/BSD sed 兼容：macOS BSD sed 的 -i 必须跟备份后缀，统一写 -i.bak 后删除备份
    sed -i.bak "s#^${key}=.*#${key}=${val}#" .env && rm -f .env.bak
  else
    echo "${key}=$2" >> .env
  fi
}

if [[ ! -f .env ]]; then
  # 写入凭据前就限制新文件的读取权限，保留已有文件权限和调用方的 umask。
  (umask 077 && cp .env.example .env)
  info "已生成 .env（来自 .env.example）"
fi

# JWT 密钥：占位值一律替换为随机值
if grep -q '^JWT_SECRET=change-me' .env; then
  set_env JWT_SECRET "$(rand_hex)"
  info "已生成随机 JWT_SECRET"
fi
if grep -q '^JWT_REFRESH_SECRET=change-me' .env; then
  set_env JWT_REFRESH_SECRET "$(rand_hex)"
  info "已生成随机 JWT_REFRESH_SECRET"
fi
# 附件签名 URL 密钥（v1.75 起后端 fail-fast 必填，且须异于 JWT_SECRET）：占位值同样替换为随机值
if grep -q '^ATTACHMENT_URL_SECRET=change-me' .env; then
  set_env ATTACHMENT_URL_SECRET "$(rand_hex)"
  info "已生成随机 ATTACHMENT_URL_SECRET"
fi

# ---------- 3. admin 初始账号 ----------
# 优先级：shell 环境变量 > .env 中已被用户修改的值 > 交互询问/自动生成
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
GENERATED_PASSWORD=""

if [[ -z "$ADMIN_EMAIL" ]]; then
  if grep -q '^ADMIN_EMAIL=' .env && ! grep -q '^ADMIN_EMAIL=admin@example.com' .env; then
    ADMIN_EMAIL="$(grep '^ADMIN_EMAIL=' .env | head -n1 | cut -d= -f2-)"
  elif [[ -t 0 ]]; then
    read -rp "[setup] admin 邮箱 [admin@example.com]: " ADMIN_EMAIL
    ADMIN_EMAIL="${ADMIN_EMAIL:-admin@example.com}"
  else
    ADMIN_EMAIL="admin@example.com"
  fi
fi

if [[ -z "$ADMIN_PASSWORD" ]]; then
  if grep -q '^ADMIN_PASSWORD=' .env && ! grep -q '^ADMIN_PASSWORD=change-me' .env; then
    ADMIN_PASSWORD="$(grep '^ADMIN_PASSWORD=' .env | head -n1 | cut -d= -f2-)"
  elif [[ -t 0 ]]; then
    read -rsp "[setup] admin 密码（留空则自动生成）: " ADMIN_PASSWORD
    echo ""
  fi
  if [[ -z "$ADMIN_PASSWORD" ]]; then
    ADMIN_PASSWORD="$(openssl rand -base64 12 2>/dev/null | tr -d '=+/' | cut -c1-16 || od -An -N12 -tx1 /dev/urandom | tr -d ' \n' | cut -c1-16)"
    GENERATED_PASSWORD="$ADMIN_PASSWORD"
  fi
fi

set_env ADMIN_EMAIL "$ADMIN_EMAIL"
set_env ADMIN_PASSWORD "$ADMIN_PASSWORD"

# ---------- 3.2 经验库判别（可选；缺省关闭） ----------
# 判别服务是**可选增强**：不配也能用完整体验（录入/检索/评审），故这里绝不强制。
# 优先级与 admin 一致：shell 环境变量（`TYPESAFE_API_KEY=… ./scripts/setup.sh`）> .env 已有
# 非空值（重复执行不覆盖）> 交互询问（仅 tty；curl|bash 的 stdin 非 tty ⇒ 自然跳过）。
# ⚠️ 三个触点共用一条前置守卫：**trim 后为空 ⇒ 一律视为"跳过"**（既不写 key 也不写 typesafe）
#    ——空白 key 直写 .env 会让 production 走 fail-fast ⇒ 容器 on-failure 重启循环 ⇒ setup 白等 300s。
# ⚠️ **绝不把用户已显式关闭的判别静默改回启用**：`.env` 里的 `JUDGMENT_PROVIDER` 是用户的显式决定，
#    "key 留在原处 + provider 改回 none" 是文档支持的关闭方式。改写它**只在两种情况**：
#    ① 用户**本次**显式提供 key（shell env 或交互输入）；② `.env` 本就是 `typesafe`（幂等回写）。
#    其余情况（key 只是 .env 里既有的、而 provider 非 typesafe）⇒ 只保留 key，provider 原样不动。
trim_ws() { printf '%s' "$1" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'; }

existing_env_value() { # existing_env_value KEY —— .env 中该键的首个值（无则空串；单进程无管道）
  awk -v k="$1" 'index($0, k "=") == 1 { print substr($0, length(k) + 2); exit }' .env
}

# key 来源（shell / env-file / prompt）——决定是否允许改写 provider（见上守则）
KEY_SOURCE=""
TYPESAFE_KEY="$(trim_ws "${TYPESAFE_API_KEY:-}")"
if [[ -n "$TYPESAFE_KEY" ]]; then
  KEY_SOURCE="shell"
  info "检测到 shell 环境变量 TYPESAFE_API_KEY——将启用经验库判别"
else
  # 重复执行幂等：.env 里已有非空 key 就沿用，绝不覆盖用户填好的值
  TYPESAFE_KEY="$(trim_ws "$(existing_env_value TYPESAFE_API_KEY)")"
  if [[ -n "$TYPESAFE_KEY" ]]; then
    KEY_SOURCE="env-file"
    info "沿用以 .env 中已有的 TYPESAFE_API_KEY（不覆盖）"
  fi
fi

if [[ -z "$TYPESAFE_KEY" && -t 0 ]]; then
  echo -e "${YELLOW}[setup]${NC} 可选：启用经验库判别（录入/改写后给条目加机器初评标注）"
  echo -e "        需要 TypeSafe 官方 key，申请入口 ${YELLOW}https://console.typesafe.ai/keys${NC}"
  echo -e "        ⚠️ 启用 = 条目文本出境：标题/摘要/正文节选/信号/领域/环境指纹，以及"
  echo -e "           疑似重复候选的标题与质量都会上传到 TypeSafe 云端。"
  echo -e "        💰 按输入 token 计费，账单记在**你自己的 TypeSafe 账号**；"
  echo -e "           出境量上限取三级额度**更严者**（缺省 JUDGMENT_RATE_LIMIT 60/actor、"
  echo -e "           JUDGMENT_CAPABILITY_RATE_LIMIT 120/能力、JUDGMENT_GLOBAL_RATE_LIMIT 240/实例，"
  echo -e "           每小时）——调低任一级即调低上限。留空 = 跳过（推荐先跳过）。"
  read -rsp "[setup] TYPESAFE_API_KEY（留空跳过）: " TYPESAFE_KEY || TYPESAFE_KEY=""
  echo ""
  TYPESAFE_KEY="$(trim_ws "$TYPESAFE_KEY")"
  if [[ -n "$TYPESAFE_KEY" ]]; then
    KEY_SOURCE="prompt"
  fi
fi

if [[ -n "$TYPESAFE_KEY" ]]; then
  set_env TYPESAFE_API_KEY "$TYPESAFE_KEY"

  # 用户显式关闭时不得改写 provider（B1）：只有"本次显式给 key"或"本来就是 typesafe"才写
  PROVIDER_IN_ENV="$(trim_ws "$(existing_env_value JUDGMENT_PROVIDER)")"
  if [[ "$KEY_SOURCE" == "shell" || "$KEY_SOURCE" == "prompt" || "$PROVIDER_IN_ENV" == "typesafe" ]]; then
    set_env JUDGMENT_PROVIDER "typesafe"
    info "已启用经验库判别（.env 写入 TYPESAFE_API_KEY + JUDGMENT_PROVIDER=typesafe）"
  else
    info "已保留 TYPESAFE_API_KEY；JUDGMENT_PROVIDER=${PROVIDER_IN_ENV:-<空>} 未改动 ⇒ 判别保持关闭"
    info "  （要启用：把 .env 的 JUDGMENT_PROVIDER 改成 typesafe，再 docker compose up -d backend）"
  fi
else
  info "经验库判别保持关闭（JUDGMENT_PROVIDER=none）——录入/检索/评审不受影响"
fi
unset TYPESAFE_KEY KEY_SOURCE PROVIDER_IN_ENV

# ---------- 3.5 显式构建镜像源 ----------
# Default stays on official sources with no speed probe or implicit regional choice.
# Per-run --cn fills only missing settings; shell > effective target .env > --cn defaults.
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

SOURCE_STATE="$(build_source_state "$ROOT")"
read -r APK_CONFIGURED NPM_CONFIGURED <<< "$SOURCE_STATE"
if [[ "$USE_CN_MIRRORS" == 1 ]]; then
  configure_build_source APK_MIRROR mirrors.aliyun.com "$APK_CONFIGURED"
  configure_build_source NPM_REGISTRY https://registry.npmmirror.com "$NPM_CONFIGURED"
  info "本次构建使用国内镜像缺省；已有自定义源优先，.env 不改写"
else
  configure_build_source APK_MIRROR '' "$APK_CONFIGURED"
  configure_build_source NPM_REGISTRY '' "$NPM_CONFIGURED"
  info "本次构建沿用自定义源或官方源；.env 不改写"
fi

# ---------- 4. 构建并启动 ----------
if [[ -f scripts/site-upgrade.sh ]]; then
  bash scripts/site-upgrade.sh auto || warn "Web 一键升级未启用，仍可手动更新"
fi
info "开始构建并启动容器（首次构建需要几分钟）..."
docker compose up -d --build

# ---------- 5. 等待 backend 就绪 ----------
info "等待 backend 健康检查（migrations 与 admin 初始化在此期间自动完成）..."
install_tag="${CHAMBER_INSTALL_TAG:-}"
# 从当前项目容器内检查，避免宿主绑定地址或其他进程误导首装。
for i in $(seq 1 100); do
  if docker compose exec -T backend node -e '
    fetch("http://127.0.0.1:8743/api/v1/health", { signal: AbortSignal.timeout(3000) })
      .then(async r => {
        const { status, version } = await r.json();
        if (!r.ok || status !== "ok" || (process.argv[1] && version !== process.argv[1])) process.exit(1);
      }).catch(() => process.exit(1));
  ' "${install_tag#v}" >/dev/null 2>&1; then
    break
  fi
  if [[ "$i" -eq 100 ]]; then
    fail "backend 300 秒内未就绪，请执行 'docker compose logs backend' 排查"
  fi
  sleep 3
done

# ---------- 6. 完成 ----------
echo ""
echo -e "${GREEN}════════════════════════════════════════════════${NC}"
echo -e "${GREEN}  Agent Chamber 部署完成${NC}"
echo -e "${GREEN}════════════════════════════════════════════════${NC}"
echo -e "  Web UI      : ${YELLOW}http://localhost:8742${NC}"
echo -e "  Backend API : ${YELLOW}http://localhost:8743/api/v1${NC}"
echo -e "  MCP 端点    : ${YELLOW}http://localhost:8745/mcp${NC}"
echo ""
echo -e "  admin 邮箱  : ${YELLOW}${ADMIN_EMAIL}${NC}"
if [[ -n "$GENERATED_PASSWORD" ]]; then
  echo -e "  admin 密码  : ${YELLOW}${GENERATED_PASSWORD}${NC}（自动生成，请登录后尽快修改）"
else
  echo -e "  admin 密码  : （使用你设定的密码）"
fi
echo ""
echo -e "  停止服务    : docker compose down"
echo -e "  查看日志    : docker compose logs -f backend"
echo ""
# 判别提示行**按写入后的 .env 状态条件化**（非 tty 安装的唯一可见落点：curl|bash 的 stdin
# 非 tty ⇒ 上面的交互询问不可达，用户必须在这里被告知"还有这个可选增强"）。
# 打印 .env 的**绝对路径**：curl|bash 用户的 CWD 在 $HOME，相对路径会指错地方。
if grep -q '^JUDGMENT_PROVIDER=typesafe' .env; then
  echo -e "  经验库判别  : ${GREEN}已启用（typesafe）${NC}"
else
  echo -e "  经验库判别  : ${YELLOW}可选${NC}（当前关闭，录入/检索/评审不受影响）"
  echo -e "                启用 → 见 ${YELLOW}${ROOT}/.env${NC} 判别块：把 JUDGMENT_PROVIDER=none"
  echo -e "                改成 typesafe 并填 TYPESAFE_API_KEY，再 docker compose up -d backend"
fi

# Publish metadata after migration and first-login instructions. No binary is
# needed to install the site. An explicit offline directory still seeds the files.
if [[ -e scripts/connector-sync.sh || -e scripts/connector-release.json ]]; then
  bash scripts/connector-sync.sh "${CHAMBER_INSTALL_TAG:-}" --on-demand
fi
