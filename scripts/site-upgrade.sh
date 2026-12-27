#!/usr/bin/env bash
# AGENT-CODE-HOOK | docs/integrations/oss-dual-repo.md §7
# Only the local control socket is mounted into the API container, read-only.
# systemd accepts each connection separately so replacing the stack cannot kill an upgrade.
set -euo pipefail

cd -P "$(dirname "${BASH_SOURCE[0]}")/.."
socket_dir="$PWD/.chamber-upgrade"
state=.git/chamber-upgrade.state
disabled=.git/chamber-upgrade.disabled
version='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'

# A source clone at a release commit and an install.sh checkout are both supported.
# Custom remotes, private worktrees and development builds keep manual upgrades.
official_checkout() {
  [[ -d .git && -f .env ]] || return 1
  local origin tag
  origin="$(git remote get-url origin)" || return 1
  [[ "${origin%.git}" == https://github.com/LtyFantasy/agent-chamber ||
     "${origin%.git}" == git@github.com:LtyFantasy/agent-chamber ]] || return 1
  tag="$(git describe --exact-match --tags HEAD 2>/dev/null)" || return 1
  [[ "$tag" =~ ^v$version$ ]] &&
    grep -Eq '^  "name": "agent-chamber",?$' package.json &&
    grep -Fqx "  \"version\": \"${tag#v}\"," package.json &&
    git diff --quiet HEAD --
}

save_state() {
  printf '%s %s\n' "$1" "$target" > "$state.tmp"
  mv -f "$state.tmp" "$state"
}

serve() {
  local action current target extra last=idle
  # Never eval, source or execute input. One bounded line, two verbs and numeric versions.
  read -r -t 3 -n 128 action current target extra || exit 1
  [[ ! -f "$disabled" && -z "$extra" && "$current" =~ ^$version$ ]] || exit 1
  exec 9>.git/chamber-upgrade.lock
  if [[ "$action" == status && -z "$target" ]]; then
    if [[ -s "$state" ]]; then
      read -r last target < "$state"
      # A reboot or killed worker leaves the last phase behind but releases the lock.
      if [[ "$last" != succeeded && "$last" != failed ]] && flock -n 9; then
        # The worker can finish between the first read and flock. Recheck under lock.
        read -r last target < "$state"
        [[ "$last" == succeeded || "$last" == failed ]] || last=failed
      fi
      printf '%s %s\n' "$last" "$target"
    else
      printf 'idle\n'
    fi
    return
  fi
  if [[ "$action" != start || ! "$target" =~ ^$version$ ]] || ! flock -n 9 ||
     ! official_checkout || [[ "$current" == "$target" ]]; then
    printf 'conflict\n'
    return
  fi

  # The request ends here. No installer output or credentials can reach the socket.
  save_state checking
  printf 'checking %s\n' "$target"
  # The first pre-migration backup is the recovery point. Keep its path on retries.
  (umask 077; : >>.git/chamber-upgrade.log)
  exec </dev/null >>.git/chamber-upgrade.log 2>&1
  printf '\n[%s] v%s -> v%s\n' "$(date -u +%FT%TZ)" "$current" "$target"
  # Hold the old installer open while git checkout replaces files. The current
  # running version and the latest stable tag are checked again inside it.
  if CHAMBER_WEB_UPGRADE_FROM="$current" GIT_TERMINAL_PROMPT=0 \
    bash -s -- --dir "$PWD" --tag "v$target" < install.sh; then
    save_state succeeded
  else
    save_state failed
    return 1
  fi
}

configure() {
  local mode="$1" units unit
  local -a ctl=(systemctl)
  if [[ "$mode" == auto ]]; then
    [[ ! -f "$disabled" ]] && official_checkout || return 0
  elif [[ "$mode" == enable ]]; then
    official_checkout || { echo 'A clean official release checkout is required.' >&2; return 1; }
  elif [[ "$mode" == disable && -d .git ]]; then
    : > "$disabled"
  else
    echo 'Usage: bash scripts/site-upgrade.sh enable|disable' >&2
    return 1
  fi

  # Do not request sudo, change login policy or replace another installation's unit.
  [[ "$PWD" =~ ^/[[:alnum:]_./+\ -]+$ && ${#socket_dir} -lt 94 ]] || return 1
  if (( EUID == 0 )); then
    units=/etc/systemd/system
  else
    ctl+=(--user)
    units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  fi
  unit="chamber-upgrade-$(printf '%s' "$PWD" | sha256sum | cut -c1-12)"
  if [[ "$mode" == disable ]]; then
    if [[ -f "$units/$unit.socket" ]]; then
      "${ctl[@]}" disable --now "$unit.socket"
      rm -f -- "$units/$unit.socket" "$units/$unit@.service"
      "${ctl[@]}" daemon-reload
    fi
    return
  fi
  # No usable systemd manager (e.g. a container or a remote session without a user bus).
  for tool in flock systemctl curl gzip docker; do
    command -v "$tool" >/dev/null || return 1
  done
  "${ctl[@]}" show --property=Version >/dev/null || return 1

  mkdir -p "$units" "$socket_dir"
  chmod 700 "$socket_dir"
  cat > "$units/$unit.socket" <<EOF
[Socket]
ListenStream=$socket_dir/control.sock
SocketMode=0600
Accept=yes
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
EOF
  cat > "$units/$unit@.service" <<EOF
[Service]
WorkingDirectory=$PWD
ExecStart=/bin/bash scripts/site-upgrade.sh serve
StandardInput=socket
StandardOutput=socket
StandardError=journal
EOF
  "${ctl[@]}" daemon-reload
  "${ctl[@]}" enable --now "$unit.socket"
  rm -f -- "$disabled"
}

if [[ "${1:-}" == serve ]]; then
  serve
else
  configure "${1:-}"
fi
