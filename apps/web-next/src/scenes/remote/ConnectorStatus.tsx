import type { RemoteEndpoint } from '@agent-chamber/remote-protocol';

/** Version numbers are validated by the protocol. Compare numerically, including 2.10 vs 2.9. */
function newer(version: string, current: string) {
  const base = current.split('.').map(Number);
  for (const [i, part] of version.split('.').entries()) {
    if (Number(part) !== base[i]) return Number(part) > base[i];
  }
  return false;
}

/** Connectivity and pending work alone are not failures. */
export function needsUpdateAttention(device: RemoteEndpoint) {
  const phase = device.connectorUpdate?.phase;
  return phase === 'failed' || phase === 'rolledBack';
}

export function ConnectorStatus({ device }: { device: RemoteEndpoint }) {
  const report = device.connectorUpdate;
  if (!report) return null;
  const { phase, version, target, latest, reportedAt } = report;
  const pending = latest && newer(latest, version) ? latest : undefined;
  const destination = target || pending;
  const status = {
    current: pending ? '待更新' : '运行中',
    checking: '检查更新中',
    downloading: '下载中',
    waitingForIdle: '空闲后自动更新',
    verifying: '正在验证连接',
    retrying: '将自动重试',
    failed: '更新失败，请在设备上检查 Connector',
    rolledBack: '已回退，请检查新版 Connector',
  }[phase];
  const attention = needsUpdateAttention(device);
  const label = device.online || attention ? status : pending ? '上线后自动更新' : '上次报告';
  return (
    <p
      className={
        attention
          ? 'border-l-2 border-amber bg-amber/10 px-3 py-2 text-body-small text-ink2'
          : 'text-label text-mute-strong'
      }
      title={'上次状态变化 ' + new Date(reportedAt).toLocaleString()}
    >
      Connector v{version}
      {destination &&
        destination !== version &&
        (phase === 'rolledBack' ? <>（尝试升级到 v{destination}）</> : <> → v{destination}</>)}
      {' · '}
      <span className={attention ? 'font-medium text-ink' : undefined}>{label}</span>
    </p>
  );
}
