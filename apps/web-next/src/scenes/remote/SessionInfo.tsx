import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useState } from 'react';
import type { RemoteEndpoint, RemoteSession, RemoteSnapshot } from '@agent-chamber/remote-protocol';
import { Button, Tag } from '../../ui';
import { receiptLabel, type Commands } from './use-commands';

export const phase = {
  get idle() {
    return uiText('common.idle');
  },
  get active() {
    return uiText('remote.inProgress');
  },
  get approval() {
    return uiText('common.awaitingApproval');
  },
  get input() {
    return uiText('remote.awaitingAnswer');
  },
  get unknown() {
    return uiText('remote.unknownStatus');
  },
  get unloaded() {
    return uiText('remote.notLoaded');
  },
  get error() {
    return uiText('remote.error');
  },
};
/** The device may be online while the harness only offers a local catalog. */
export function sessionPhase(s: RemoteSession) {
  if (s.capabilities.offline) return uiText('remote.deviceHistory');
  switch (s.capabilities.claude) {
    case 'history':
      return uiText('remote.readOnlyHistory');
    case 'waiting':
      return uiText('remote.waitingForComputer');
    case 'catalog':
      return s.phase === 'unloaded' ? uiText('remote.sessionSummary') : phase[s.phase];
    default:
      return phase[s.phase];
  }
}
export function SessionStatus({ session }: { session: RemoteSession }) {
  const busy = session.phase === 'approval' || session.phase === 'input';
  return (
    <Tag
      tone={
        busy
          ? 'amber'
          : session.phase === 'active'
            ? 'teal'
            : session.phase === 'error'
              ? 'rose'
              : 'line'
      }
    >
      {sessionPhase(session)}
    </Tag>
  );
}

export function project(device: RemoteEndpoint, session: RemoteSession) {
  return device.workspaces.find(
    (w) => w.workspaceId === session.workspaceId && w.installationId === session.installationId,
  );
}
export const time = (date: string) =>
  new Date(date).toLocaleString(uiLocale(), {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

/** 仅已确认落到指定轮次的普通投递自动淡出。未知结果、排队与操作回执仍可人工核对。 */
function Delivery({ label }: { label: string }) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), 3500);
    return () => clearTimeout(timer);
  }, []);
  return visible ? (
    <p role="status" className="text-code text-center text-mute-strong">
      {label}
    </p>
  ) : null;
}

export function Receipt({
  mobile,
  commands,
  id,
  snapshot,
}: {
  mobile?: boolean;
  commands: Commands;
  id: string;
  snapshot?: RemoteSnapshot;
}) {
  const tr = useUiText();
  const op = commands.operations[id];
  if (!op) return null;
  const state = op.result.state;
  if (op.request.action.kind === 'open' && state === 'applied') return null;
  const label = receiptLabel(op, snapshot);
  if (label === null) return null;
  const action = op.request.action;
  const result = op.result;
  if (
    mobile &&
    action.kind === 'send' &&
    result.state === 'applied' &&
    result.turnId &&
    (result.delivery === 'newTurn' ||
      (result.delivery === 'steer' && result.turnId === action.expectedTurnId))
  ) {
    return <Delivery key={op.request.commandId} label={label} />;
  }
  const last = snapshot?.session.capabilities.controls?.compaction;
  const historical =
    op.request.action.kind === 'compact' &&
    'sessionId' in op.request &&
    snapshot &&
    (snapshot.session.runtimeId !== op.request.expectedRuntimeId ||
      (last && last.commandId !== op.request.commandId && last.commandId !== op.previousCompactId));
  return (
    <div className="flex flex-wrap gap-2 items-center text-body-small [overflow-wrap:anywhere]">
      {historical && <Tag tone="line">{tr('remote.previousCompaction')}</Tag>}
      <span role="status">{label}</span>
      {state === 'unknown' && (
        <Button size="sm" onClick={() => commands.check(id)}>
          {tr('remote.checkReceipt')}
        </Button>
      )}
      {state !== 'pending' &&
        !(state === 'accepted' && op.request.action.kind === 'compact') &&
        (op.request.action.kind !== 'open' || op.request.action.resume) && (
          <Button size="sm" variant="ghost" onClick={() => commands.dismiss(id)}>
            {state === 'unknown' ? tr('remote.verifiedDismiss') : tr('remote.dismiss')}
          </Button>
        )}
    </div>
  );
}
