/**
 * AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md · RH-05a、RH-18、RH-19
 * 仅在配对窗口读取 Web 同源清单。首装信任当前站点，命令固定版本、体积和摘要。
 * 后续签名校验归 Connector。与 AccessDialog.tsx、tests/remote.test.tsx 一起复核。
 */
import { useEffect, useState } from 'react';
import { connectorManifestSchema } from '@agent-chamber/remote-protocol';
import { API_ROOT, readConnectorRelease } from '../../lib/http';

/** 目标由用户选择。站点下载通道、清单中的原生平台名和管理命令必须来自同一项。 */
export const installerTargets = {
  windows: {
    channel: 'windows-x64',
    platform: 'win32-x64',
    shell: 'PowerShell',
    command: '& "$env:LOCALAPPDATA\\AgentChamber\\remote-connector\\bin\\chamber-connector.exe"',
  },
  linux: {
    channel: 'linux-x64',
    platform: 'linux-x64',
    shell: 'Linux',
    command:
      '"${XDG_STATE_HOME:-$HOME/.local/state}/agent-chamber/remote-connector/bin/chamber-connector"',
  },
  macos: {
    channel: 'macos-arm64',
    platform: 'darwin-arm64',
    shell: 'macOS',
    command:
      '"$HOME/Library/Application Support/Agent Chamber/remote-connector/bin/chamber-connector"',
  },
} as const;
export type InstallerOS = keyof typeof installerTargets;

/** 与 Connector 的 chamberOrigin 对齐，额外排除 PowerShell 有特殊含义的主机名字符。 */
function allowedOrigin(url: URL) {
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  return (
    (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/.test(url.hostname)
  );
}

export function installerOrigins(webOrigin: string, apiRoot: string) {
  try {
    const web = new URL(webOrigin);
    const api = new URL(apiRoot, web);
    if (webOrigin === web.origin && allowedOrigin(web) && allowedOrigin(api))
      return { web: web.origin, server: api.origin };
  } catch {
    // 站点配置错误时仍可使用配对码。
  }
  return null;
}

/** 只投影命令所需字段，清单不能指定下载地址、额外参数或文件名。 */
export function connectorRelease(value: unknown, os: InstallerOS) {
  const parsed = connectorManifestSchema.safeParse(value);
  if (!parsed.success || parsed.data.platform !== installerTargets[os].platform) return null;
  const { version, bytes, sha256 } = parsed.data;
  return { version, bytes, sha256 };
}

type Release = NonNullable<ReturnType<typeof connectorRelease>>;

/** undefined 正在读取，null 表示此次只能使用已有的本地安装包。 */
export function useConnectorInstaller(pairing: boolean, os: InstallerOS) {
  const origins = installerOrigins(window.location.origin, API_ROOT);
  const enabled = pairing && !!origins;
  // Bind the result to the chosen target so a switch cannot reuse the previous OS's digest.
  const [result, setResult] = useState<{ os: InstallerOS; release: Release | null }>();
  const release = result?.os === os ? result.release : undefined;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      setResult({ os, release: null });
    }, 5000);
    void readConnectorRelease(installerTargets[os].channel, controller.signal)
      .then((value) => connectorRelease(value, os))
      .catch(() => null)
      .then((value) => {
        clearTimeout(timer);
        if (!controller.signal.aborted) setResult({ os, release: value });
      });
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, os]);
  return { origins, release };
}

/**
 * PS 5.1 / 7 均可直接运行。调用方只传上面验证过的来源、发布字段与固定选项。
 * HttpClient 拒绝重定向并限制响应体积，持有文件读锁校验和调用，不经过二次 shell 解析。
 */
export function windowsInstallCommand(
  origins: NonNullable<ReturnType<typeof installerOrigins>>,
  release: Release,
  options: string,
) {
  const { web, server } = origins;
  const { version, bytes, sha256 } = release;
  const url = web + '/connector/windows-x64/chamber-connector-' + version + '.exe';
  const split = web === server ? '' : " --web-origin '" + web + "'";
  return [
    "& { $ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Net.Http',
    '$handler=[Net.Http.HttpClientHandler]::new()',
    '$handler.AllowAutoRedirect=$false',
    "Write-Host '正在下载并校验 Connector v" + version + "…'",
    '$http=[Net.Http.HttpClient]::new($handler)',
    'try { $http.MaxResponseContentBufferSize=' + bytes,
    '$http.Timeout=[TimeSpan]::FromMinutes(5)',
    "$data=$http.GetByteArrayAsync('" +
      url +
      "').GetAwaiter().GetResult() } catch { throw '下载失败，请检查网络和本站安装包大小' } finally { $http.Dispose() }",
    'if($data.Length -ne ' + bytes + "){ throw '下载大小不符，已取消安装' }",
    "$dir=Join-Path $env:LOCALAPPDATA 'AgentChamber\\downloads\\" + version + "'",
    '[void][IO.Directory]::CreateDirectory($dir)',
    "$exe=Join-Path $dir ([guid]::NewGuid().ToString()+'.exe')",
    "$out=[IO.File]::Open($exe,'CreateNew','Write','None')",
    'try { try { $out.Write($data,0,$data.Length) } finally { $out.Dispose() }',
    "$file=[IO.File]::Open($exe,'Open','Read','Read')",
    "try { if((Get-FileHash -InputStream $file -Algorithm SHA256).Hash -ne '" +
      sha256 +
      "'){ throw 'SHA-256 校验失败，已取消安装' }",
    "& $exe install --server '" + server + "'" + split + options,
    "if($LASTEXITCODE -ne 0){ throw 'Connector 安装未完成，请检查上方提示' } } finally { $file.Dispose() } } finally { [IO.File]::Delete($exe) } }",
  ].join('; ');
}

/** Run in an isolated subshell. No shell script is downloaded. Both arguments
 * supplied by the operator stay quoted even with whitespace and dollar signs.
 * The first download trusts the same site as the pairing UI. */
export function unixInstallCommand(
  os: 'linux' | 'macos',
  origins: NonNullable<ReturnType<typeof installerOrigins>>,
  release: Release | null,
  harness: string,
  fixed: boolean,
) {
  const { web, server } = origins;
  const split = web === server ? '' : " --web-origin '" + web + "'";
  const steps = [
    'set -eu',
    'umask 077',
    os === 'macos'
      ? '[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] || { echo "需要 Apple Silicon Mac 的原生终端" >&2; exit 1; }'
      : '[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "需要 Linux x64" >&2; exit 1; }',
  ];
  if (fixed)
    steps.push(
      "printf '设备名: '",
      'IFS= read -r device',
      "printf '项目绝对路径: '",
      'IFS= read -r workspace',
    );
  if (release) {
    const { version, bytes, sha256 } = release;
    const url =
      web + '/connector/' + installerTargets[os].channel + '/chamber-connector-' + version;
    steps.push(
      'dir=$(mktemp -d)',
      'exe="$dir/chamber-connector"',
      'trap \'rm -f -- "$exe"; rmdir -- "$dir"\' EXIT',
      'code=$(curl --disable --fail --silent --show-error --max-time 300 --max-filesize ' +
        bytes +
        ' --output "$exe" --write-out "%{http_code}" \'' +
        url +
        "')",
      '[ "$code" = 200 ] && [ "$(wc -c < "$exe")" -eq ' +
        bytes +
        ' ] || { echo "安装包下载不完整" >&2; exit 1; }',
      os === 'macos' ? 'digest=$(/usr/bin/shasum -a 256 < "$exe")' : 'digest=$(sha256sum < "$exe")',
      '[ "${digest%% *}" = ' + sha256 + ' ] || { echo "安装包校验失败" >&2; exit 1; }',
      'chmod 700 "$exe"',
    );
  } else steps.push('exe=./chamber-connector');
  steps.push(
    '"$exe" install --server \'' +
      server +
      "'" +
      split +
      (fixed ? ' --name "$device" --workspace "$workspace"' : '') +
      harness,
  );
  return '( ' + steps.join('; ') + ' )';
}
