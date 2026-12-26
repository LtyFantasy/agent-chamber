import { useEffect, useState } from 'react';
import type { RemoteEndpoint, RemoteSession, RemoteSnapshot } from '@agent-chamber/remote-protocol';
import { Button, Tag } from '../../ui';
import { receiptLabel, type Commands } from './use-commands';

export const phase = {
  idle: '空闲',
  active: '执行中',
  approval: '待审批',
  input: '待回答',
  unknown: '状态未知',
  unloaded: '未加载',
  error: '异常',
};
/** The device may be online while the harness only offers a local catalog. */
export function sessionPhase(s: RemoteSession) {
  if (s.capabilities.offline) return '设备历史';
  switch (s.capabilities.claude) {
    case 'history':
      return '只读历史';
    case 'waiting':
      return '等待电脑';
    case 'catalog':
      return s.phase === 'unloaded' ? '会话摘要' : phase[s.phase];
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
  new Date(date).toLocaleString('zh-CN', {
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
      {historical && <Tag tone="line">之前的压缩</Tag>}
      <span role="status">{label}</span>
      {state === 'unknown' && (
        <Button size="sm" onClick={() => commands.check(id)}>
          查询回执
        </Button>
      )}
      {state !== 'pending' &&
        !(state === 'accepted' && op.request.action.kind === 'compact') &&
        (op.request.action.kind !== 'open' || op.request.action.resume) && (
          <Button size="sm" variant="ghost" onClick={() => commands.dismiss(id)}>
            {state === 'unknown' ? '已核对，关闭提示' : '关闭提示'}
          </Button>
        )}
    </div>
  );
}
