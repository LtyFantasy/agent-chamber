#!/usr/bin/env bash
# AGENT-CODE-HOOK | docs/integrations/oss-dual-repo.md §7, §13–15
# Run from the installed release after Compose is ready. Use its own Web image
# (Node 22 Alpine) without passing .env, site credentials or the Docker socket.
set -euo pipefail
cd -P "$(dirname "${BASH_SOURCE[0]}")/.."

fail() { printf '[connector] %s\n' "$*" >&2; exit 1; }
case "${CHAMBER_SKIP_CONNECTORS:-0}" in
  1) echo '[connector] 已按要求跳过 Connector 同步。'; exit 0 ;;
  0) ;;
  *) fail 'CHAMBER_SKIP_CONNECTORS 只接受 0 或 1。' ;;
esac
trap 'rc=$?; if [[ $rc != 0 ]]; then
  echo "[connector] 同步未完成，站点保持运行。请在安装目录重试 bash scripts/connector-sync.sh，或用 CHAMBER_CONNECTOR_ASSETS_DIR 指定离线资产目录。" >&2
fi' EXIT

# A checkout used directly via setup.sh may be a release tarball without Git.
tag="${1:-}"
# The installer passes the checked-out tag first. Manual Compose users can
# request metadata alone with just --on-demand.
mode=online
if [[ "$tag" == --on-demand ]]; then tag=''; mode=on-demand; fi
if [[ "${2:-}" == --on-demand ]]; then mode=on-demand; fi
if [[ -z "$tag" && -e .git ]]; then
  tag="$(git describe --tags --exact-match HEAD 2>/dev/null || true)"
fi
web="$(docker compose ps -q web)"
[[ "$web" =~ ^[a-f0-9]{12,64}$ ]] || fail '需要当前 Compose 项目中唯一运行的 Web 服务。'
inspect_web() { docker inspect --type container --format "$1" "$web"; }
project="$(inspect_web '{{index .Config.Labels "com.docker.compose.project"}}')"
image="$(inspect_web '{{.Image}}')"
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ && "$image" =~ ^sha256:[a-f0-9]{64}$ &&
   "$(inspect_web '{{index .Config.Labels "com.docker.compose.service"}}')" == web &&
   "$(inspect_web '{{index .Config.Labels "com.docker.compose.project.working_dir"}}')" == "$PWD" &&
   "$(inspect_web '{{.State.Running}}')" == true ]] || fail '无法核对运行中的 Web 服务归属。'

# Only the original local Compose volumes may be written. A bind mount or an
# operator-provided volume takes precedence even when only one channel is custom.
mounts=()
channels=()
add_channel() {
  local channel="$1" dest="$2" key="$3" actual name
  name="${project}_$key"
  actual="$(inspect_web "{{range .Mounts}}{{if eq .Destination \"$dest\"}}{{.Type}}:{{.Name}}:{{.RW}}{{end}}{{end}}")"
  case "$actual" in
    "volume:$name:false") ;;
    "volume:$name:true") fail "$channel 的默认分发卷须只读挂载到 Web。" ;;
    bind:*|volume:*) echo "[connector] $channel 使用自定义目录，保持原状。"; return ;;
    *) fail "$channel 缺少分发挂载。" ;;
  esac
  local owner
  owner="$(docker volume inspect --format '{{.Driver}}:{{if .Options}}custom{{end}}:{{index .Labels "com.docker.compose.project"}}:{{index .Labels "com.docker.compose.volume"}}' "$name")"
  [[ "$owner" == "local::$project:$key" ]] || fail "$channel 分发卷归属或驱动不符。"
  mounts+=(--mount "type=volume,src=$name,dst=/store/$channel,volume-nocopy")
  channels+=("$channel")
}
add_channel windows-x64 /srv/chamber/connector connector_releases
add_channel linux-x64 /srv/chamber/linux-x64 connector_linux_releases
add_channel macos-arm64 /srv/chamber/macos-arm64 connector_macos_releases
[[ ${#channels[@]} -gt 0 ]] || exit 0

# --mount uses CSV fields. Do not let a path inject extra options or bind a
# parent directory. Scripts and metadata are read-only, one file at a time.
bind_input() {
  local src="$1" dst="$2"
  [[ "$src" == /* && "$src" != *[,$'\n'$'\r'\"]* && ! -L "$src" ]] ||
    fail '请提供不含逗号、双引号或换行的绝对路径，不能使用链接。'
  mounts+=(--mount "type=bind,src=$src,dst=$dst,readonly")
}
[[ ! -L scripts ]] || fail 'scripts 不能是链接。'
for file in package.json scripts/connector-sync.mjs scripts/connector-release.json; do
  [[ -f "$file" ]] || fail "缺少 $file，请核对安装版本。"
  bind_input "$PWD/$file" "/input/${file##*/}"
done
# An offline directory always takes precedence.
if [[ -n "${CHAMBER_CONNECTOR_ASSETS_DIR:-}" ]]; then
  offline="$CHAMBER_CONNECTOR_ASSETS_DIR"
  [[ -d "$offline" && "$offline" != / && "$(cd -P -- "$offline" && pwd)" == "$offline" ]] ||
    fail '请提供离线资产专用目录的规范绝对路径。'
  bind_input "$offline" /offline
  mode=offline
fi
if [[ "$mode" != online ]]; then mounts+=(--network none); fi
# A single container name serializes concurrent installers for this project.
docker run --rm --pull=never --name "$project-connector-sync" --read-only \
  --cap-drop ALL --security-opt no-new-privileges --entrypoint node \
  "${mounts[@]}" "$image" /input/connector-sync.mjs "$tag" "$mode" "${channels[@]}"
