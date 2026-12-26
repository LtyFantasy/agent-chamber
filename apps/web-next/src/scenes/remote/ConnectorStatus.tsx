import { uiLocale } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  const tr = useUiText();
  const report = device.connectorUpdate;
  if (!report) return null;
  const { phase, version, target, latest, reportedAt } = report;
  const pending = latest && newer(latest, version) ? latest : undefined;
  const destination = target || pending;
  const status = {
    current: pending ? tr('remote.updatePending') : tr('remote.running'),
    checking: tr('remote.checkingUpdates'),
    downloading: tr('remote.downloading'),
    waitingForIdle: tr('remote.updateWhenReady'),
    verifying: tr('remote.verifyingConnection'),
    retrying: tr('remote.automaticRetry'),
    failed: tr('remote.updateFailed'),
    rolledBack: tr('remote.updateRolledBack'),
  }[phase];
  const attention = needsUpdateAttention(device);
  const label =
    device.online || attention
      ? status
      : pending
        ? tr('remote.updateWhenOnline')
        : tr('remote.lastReport');
  return (
    <p
      className={
        attention
          ? 'border-l-2 border-amber bg-amber/10 px-3 py-2 text-body-small text-ink2'
          : 'text-label text-mute-strong'
      }
      title={tr('remote.lastStatusChange', {
        value: new Date(reportedAt).toLocaleString(uiLocale()),
      })}
    >
      Connector v{version}
      {destination &&
        destination !== version &&
        (phase === 'rolledBack' ? (
          <>{tr('remote.updateAttempt', { value: destination })}</>
        ) : (
          <> → v{destination}</>
        ))}
      {' · '}
      <span className={attention ? 'font-medium text-ink' : undefined}>{label}</span>
    </p>
  );
}
