import { uiText } from '../../i18n/format';
import { useCallback, useEffect, useRef, useState } from 'react';
import { canResumeNative, supportsNative } from '@agent-chamber/remote-protocol';
import type {
  CommandRequest,
  RemoteAction,
  RemoteCommandResult,
  RemoteEndpoint,
  RemoteSession,
  RemoteSnapshot,
} from '@agent-chamber/remote-protocol';
import type { RemoteApi } from '../../lib/remote-api';
import { HttpError } from '../../lib/http';
import { failure } from './use-remote';
import type { Staged } from './DraftAttachments';

export const compactionLabels = {
  get running() {
    return uiText('remote.compactingContext');
  },
  get completed() {
    return uiText('remote.compactComplete');
  },
  get failed() {
    return uiText('remote.compactFailed');
  },
  get unknown() {
    return uiText('remote.compactUnknown');
  },
};

function compactStatus(op: Operation, session?: RemoteSession) {
  const fact = session?.capabilities.controls?.compaction;
  if (
    fact &&
    op.request.action.kind === 'compact' &&
    op.endpointId === session?.endpointId &&
    'sessionId' in op.request &&
    op.request.commandId === fact.commandId &&
    op.request.sessionId === session.id &&
    op.request.expectedRuntimeId === session.runtimeId
  )
    return fact.status;
  return undefined;
}

/** 压缩可能跨越普通操作；按原命令单独保留回执，不能被下一条消息或 open 覆盖。 */
const compactKey = (sessionId: string, commandId: string) => sessionId + ':' + commandId;

export function blocksInput(op: Operation, session: RemoteSession) {
  const { request, result } = op;
  if (
    request.action.kind !== 'compact' ||
    !('sessionId' in request) ||
    request.sessionId !== session.id ||
    op.endpointId !== session.endpointId ||
    request.expectedRuntimeId !== session.runtimeId ||
    (result.state !== 'pending' && result.state !== 'accepted')
  )
    return false;
  // 提交时可能仍显示上一条压缩；只有之后出现的其他编号才代表本次已被替换。
  const id = session.capabilities.controls?.compaction?.commandId;
  if (id === request.commandId) return compactStatus(op, session) === 'running';
  return !id || id === op.previousCompactId;
}

export interface Operation {
  request: CommandRequest;
  endpointId: string;
  result: RemoteCommandResult;
  previousCompactId?: string;
  /** 新建先读回目录。打开或修改原生会话后，目录和快照须各自读回一次。 */
  verifyAfter?: number;
}

/** 离线历史与 Claude Code 支持只读查看。打开目录和翻页都不能触发原生恢复。 */
export const supportsOpen = (s: RemoteSession) =>
  !s.archivedWorkspace &&
  (!!s.capabilities.offline ||
    !!s.capabilities.claude ||
    s.phase !== 'unloaded' ||
    s.capabilities.resume);

/** 仅允许人为发起一次新的连接。查询仍沿用原编号，其他未确认操作的回执不得被覆盖。 */
export function canRequestOpen(s: RemoteSession, previous?: Operation, device?: RemoteEndpoint) {
  if (!supportsOpen(s)) return false;
  if (!previous || previous.result.state === 'applied' || previous.result.state === 'rejected')
    return true;
  // A native acknowledgement is the final send receipt. After a disconnect,
  // reopening the same Antigravity catalog entry must never resubmit the input.
  if (
    (s.capabilities.claude ||
      (s.capabilities.offline === 'catalog' &&
        device?.id === s.endpointId &&
        device.workspaces.some(
          (w) =>
            w.harness === 'antigravity' &&
            w.installationId === s.installationId &&
            w.workspaceId === s.workspaceId,
        ))) &&
    previous.result.state === 'accepted' &&
    previous.result.delivery === 'native' &&
    previous.request.action.kind === 'send' &&
    previous.endpointId === s.endpointId &&
    'sessionId' in previous.request &&
    previous.request.sessionId === s.id
  )
    return true;
  return (
    previous.result.state === 'unknown' &&
    previous.request.action.kind === 'open' &&
    !previous.request.action.resume &&
    previous.endpointId === s.endpointId &&
    'sessionId' in previous.request &&
    previous.request.sessionId === s.id
  );
}

export function receiptLabel(
  { endpointId, request, result }: Operation,
  snapshot?: RemoteSnapshot,
) {
  const { action } = request;
  if (action.kind === 'compact') {
    if (result.state === 'applied') return compactionLabels.completed;
    if (result.state === 'rejected' && result.reason === 'COMPACTION_FAILED')
      return compactionLabels.failed;
    if (result.state !== 'rejected') {
      const status = compactStatus({ endpointId, request, result }, snapshot?.session);
      if (status) return compactionLabels[status];
      if (result.state === 'unknown') return compactionLabels.unknown;
      if (result.state === 'accepted') return uiText('remote.compactAccepted');
    }
  }
  // 受理只说明请求已到设备。按原目标核对原生终态，不从空闲、消息或其他轮次推断。
  if (
    action.kind === 'stop' &&
    (result.state === 'accepted' || result.state === 'applied') &&
    snapshot &&
    'sessionId' in request &&
    endpointId === snapshot.session.endpointId &&
    request.sessionId === snapshot.session.id &&
    request.expectedRuntimeId === snapshot.session.runtimeId &&
    (!result.sessionId || result.sessionId === request.sessionId) &&
    (!result.turnId || result.turnId === action.expectedTurnId) &&
    snapshot.turnOutcomes?.some(
      (o) => o.turnId === action.expectedTurnId && o.status === 'interrupted',
    )
  ) {
    // 电脑端可以直接续聊。明确换轮后只保留时间线记录，避免旧停止提示指向新工作。
    // 未确认的回执仍需保留查询入口，不能用新轮次推断旧操作成功。
    const active = snapshot.session.turnId;
    const latest = snapshot.turnOutcomes.at(-1)?.turnId;
    if (
      (active && active !== action.expectedTurnId) ||
      (latest && latest !== action.expectedTurnId)
    )
      return null;
    return uiText('remote.turnStopped');
  }
  switch (result.state) {
    case 'pending':
      if (action.kind === 'open' && action.resume) return uiText('remote.restoringSession');
      if (
        action.kind === 'open' &&
        (snapshot?.session.capabilities.offline || snapshot?.session.capabilities.claude)
      )
        return uiText('remote.readingSession');
      if (action.kind === 'open') return uiText('remote.connectingSession');
      if (action.kind === 'send' && action.attachments?.length)
        return uiText('remote.waitingForDelivery');
      return uiText('remote.waitingForReceipt');
    case 'unknown':
      if (action.kind === 'create' && action.antigravityProject)
        return uiText('remote.antigravityCreationUnknown');
      if (action.kind === 'open' && action.resume) return uiText('remote.resumeUnknown');
      if (action.kind === 'send' && snapshot?.session.capabilities.claude)
        return uiText('remote.externalMessageUnknown');
      if (action.kind === 'open') return uiText('remote.connectionUnconfirmed');
      return uiText('remote.resultUnconfirmed');
    case 'rejected':
      switch (result.reason) {
        case 'antigravity_connector_update_required':
          return uiText('remote.antigravityUpdateRequired');
        case 'claude_untrusted':
          return uiText('remote.claudeTrustRequired');
        case 'occupied':
          if (action.kind === 'send') return uiText('remote.sessionInUse');
          return uiText('remote.alreadyRunning');
        case 'history_unavailable':
          return uiText('remote.historyUnavailable');
        case 'history_too_large':
          return uiText('remote.historyTooLarge');
        case 'stale_turn':
          return action.kind === 'send'
            ? uiText('remote.turnChangedBeforeSend')
            : uiText('remote.turnChangedBeforeAction');
        case 'access_confirmation_required':
          return uiText('remote.permissionsChanged');
        case 'stale_request':
          return uiText('remote.approvalExpired');
        case 'stale_target':
        case 'open_required':
          return uiText('remote.connectionChanged');
        case 'busy':
          return uiText('remote.deviceBusy');
        case 'input_too_large':
          return uiText('remote.inputTooLarge');
        case 'attachment_failed':
          return uiText('remote.attachmentFailed');
        case 'expired':
          return uiText('remote.operationExpired');
        case 'workspace':
          return uiText('remote.workspaceUnavailable');
        case 'native_rejected':
          return uiText('remote.nativeRejected');
        case 'outbox_full':
          return uiText('remote.pendingMessages');
        case 'unsupported':
        case 'unavailable':
        case 'Not dispatched':
          return uiText('remote.actionNotSupported');
        default:
          return result.reason || uiText('remote.deviceDidNotRun');
      }
    case 'accepted':
      if (action.kind === 'send' && snapshot?.session.capabilities.claude)
        return uiText('remote.externalMessageSubmitted');
      if (action.kind === 'send' && result.delivery === 'native')
        return uiText('remote.nativeAccepted');
      return uiText('remote.deviceAccepted');
    case 'queued':
      return uiText('remote.queuedForNextTurn');
    case 'applied':
      if (action.kind === 'send' && snapshot?.session.capabilities.claude)
        return uiText('remote.externalMessageSubmitted');
      if (action.kind === 'stop') return uiText('remote.stopExecuted');
      if (action.kind === 'approve') return uiText('remote.decisionHandled');
      if (action.kind === 'rename') return uiText('remote.nativeRenamed');
      if (action.kind === 'goal') {
        if (action.operation === 'cancel') return uiText('remote.goalCanceled');
        return action.operation === 'pause'
          ? uiText('remote.goalPaused')
          : uiText('remote.goalResumed');
      }
      if (action.kind === 'create') return uiText('remote.sessionCreated');
      if (action.kind === 'open' && snapshot?.session.capabilities.offline)
        return uiText('remote.historyLoaded');
      if (action.kind === 'open') return uiText('remote.originalConnected');
      if (action.kind === 'settings') return uiText('remote.settingsApplied');
      if (action.kind === 'fetch') return uiText('remote.fileRead');
      if (action.kind !== 'send') return uiText('remote.actionCompleted');
      if (result.delivery === 'steer' && result.turnId && result.turnId === action.expectedTurnId)
        return uiText('remote.steeredToTurn');
      if (result.delivery === 'newTurn' && result.turnId) return uiText('remote.sentToNewTurn');
      if (result.delivery === 'queue') return uiText('remote.nativeQueued');
      return uiText('remote.deliveryUnconfirmed');
  }
}

export const awaiting = (op?: Operation) =>
  op?.result.state === 'pending' || op?.result.state === 'unknown';

/** 局域网开发环境可能不提供 randomUUID，使用随机字节并固定 UUID v4 的版本位和变体位。 */
export function newCommandId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return Array.from(
    bytes,
    (value, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + value.toString(16).padStart(2, '0'),
  ).join('');
}

/** 文件读取独立于写操作。网络断开只查询同一编号，禁止再次派发。 */
export async function executeOnce(
  api: RemoteApi,
  endpointId: string,
  request: CommandRequest,
  signal: AbortSignal,
  reconcile = false,
  onCompactAccepted?: (result: RemoteCommandResult) => void,
): Promise<RemoteCommandResult> {
  const { commandId } = request;
  let result: RemoteCommandResult = { commandId, state: 'unknown' };
  if (!reconcile) {
    try {
      result = await api.command(endpointId, request, signal);
    } catch (error) {
      if (error instanceof HttpError && error.status && error.status >= 400 && error.status < 500) {
        const reason =
          error.status === 409 && error.metadata?.reason === 'antigravity_connector_update_required'
            ? error.metadata.reason
            : failure(error);
        result = { commandId, state: 'rejected', reason };
      }
    }
  }
  // 旧设备可能只给出 accepted。仍用同一编号 GET，超时转可手动查询的未知，禁止重复 POST。
  const compact = request.action.kind === 'compact';
  // 原生新建只有 applied + 后端核实的会话 ID 才可打开。其余回执按原命令查证。
  const creating = request.action.kind === 'create' && !!request.action.antigravityProject;
  const native = request.action.kind === 'goal' || request.action.kind === 'rename' || creating;
  let announced = false;
  // 后端 30 秒才把持续 pending 归为 unknown。等待上游响应后再计时，确保最后一次 GET 跨过该窗口。
  const deadline = Date.now() + 31000;
  for (
    let n = 0;
    !signal.aborted &&
    (result.state === 'pending' ||
      result.state === 'unknown' ||
      ((compact || native) && result.state === 'accepted'));
    n++
  ) {
    if (compact && result.state === 'accepted' && !announced) {
      announced = true;
      onCompactAccepted?.(result);
    }
    if (n || !reconcile)
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(500 + 250 * n, 2500));
        signal.addEventListener('abort', finish, { once: true });
      });
    if (signal.aborted) return { commandId, state: 'unknown' };
    try {
      const finalCheck = Date.now() >= deadline;
      result = await api.receipt(commandId, signal);
      if (result.state === 'unknown' || finalCheck) break;
    } catch {
      result = { commandId, state: 'unknown' };
      if (n >= 2 || reconcile) break;
    }
  }
  if (signal.aborted) return { commandId, state: 'unknown' };
  if (
    result.state === 'pending' ||
    (request.action.kind === 'open' &&
      (result.state === 'accepted' ||
        result.state === 'queued' ||
        (result.sessionId && 'sessionId' in request && result.sessionId !== request.sessionId))) ||
    (native && result.state === 'queued') ||
    (creating && result.state === 'applied' && !result.sessionId) ||
    ((compact || native) &&
      (result.state === 'accepted' ||
        (result.sessionId && 'sessionId' in request && result.sessionId !== request.sessionId)))
  )
    result = { commandId, state: 'unknown' };

  return result;
}

/** 命令记录与草稿只留在当前账号的页面内存。切走会话仍保留原编号，断线仅补查 GET。 */
export function useCommands(
  api: RemoteApi,
  refresh: () => number,
  directory?: { endpoints: RemoteEndpoint[]; sessions: RemoteSession[] },
  reconcilingScope = false,
) {
  const [operations, setOperations] = useState<Record<string, Operation>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [staged, setStaged] = useState<Record<string, Staged[]>>({});
  const setFiles = (key: string, files: Staged[]) => setStaged((old) => ({ ...old, [key]: files }));
  const active = useRef(new Map<string, AbortController>());
  // 记住曾经观察到的本次终态。后续快照可能只含另一台设备的压缩，迟到的 HTTP 回执不能降级。
  const observeCompact = useCallback((session: RemoteSession) => {
    const fact = session.capabilities.controls?.compaction;
    if (!fact || (fact.status !== 'completed' && fact.status !== 'failed')) return;
    const { commandId } = fact;
    const key = compactKey(session.id, commandId);
    setOperations((old) => {
      const op = old[key];
      if (
        !op ||
        op.result.state === 'applied' ||
        op.result.state === 'rejected' ||
        !compactStatus(op, session)
      )
        return old;
      const result: RemoteCommandResult =
        fact.status === 'completed'
          ? { commandId, state: 'applied' }
          : { commandId, state: 'rejected', reason: 'COMPACTION_FAILED' };
      return { ...old, [key]: { ...op, result } };
    });
  }, []);
  useEffect(() => {
    for (const s of directory?.sessions ?? []) observeCompact(s);
  }, [directory, observeCompact]);
  const setDraft = (key: string, value: string) => setDrafts((old) => ({ ...old, [key]: value }));
  useEffect(
    () => () => {
      for (const controller of active.current.values()) controller.abort();
      active.current.clear();
    },
    [],
  );
  useEffect(() => {
    // 已归档会话仍然可见，但不能保留旧设备的草稿、附件、命令与回执。
    const visible = new Set(
      directory?.sessions.filter((s) => !s.archivedWorkspace).map((s) => s.id),
    );
    // 范围变更会保留设备、撤下旧工作区。旧租约的创建回执不能自动打开新范围中的会话。
    const action = operations.create?.request.action;
    const keepCreate =
      action?.kind === 'create' &&
      directory?.endpoints.some(
        (e) =>
          e.id === operations.create.endpointId &&
          e.workspaces.some(
            (w) =>
              w.installationId === action.installationId && w.workspaceId === action.workspaceId,
          ),
      );
    const keep = (key: string) => (key === 'create' ? keepCreate : visible.has(key.split(':')[0]));
    for (const [key, controller] of active.current) {
      const op = operations[key];
      if (
        !keep(key) ||
        (op?.request.action.kind === 'compact' &&
          (op.result.state === 'applied' || op.result.state === 'rejected'))
      ) {
        controller.abort();
        active.current.delete(key);
      }
    }
    if (Object.keys(operations).some((key) => !keep(key))) {
      setOperations((old) => Object.fromEntries(Object.entries(old).filter(([key]) => keep(key))));
    }
    // Revoke all old in-flight operations now. Keep drafts inaccessible until the new
    // directory arrives, then discard only sessions the owner actually excluded.
    if (reconcilingScope && directory) return;
    setDrafts((old) =>
      Object.keys(old).every(keep)
        ? old
        : Object.fromEntries(Object.entries(old).filter(([key]) => keep(key))),
    );
    setStaged((old) =>
      Object.keys(old).every(keep)
        ? old
        : Object.fromEntries(Object.entries(old).filter(([key]) => keep(key))),
    );
  }, [directory, operations, reconcilingScope]);

  const run = useCallback(
    async (key: string, op: Operation, reconcile = false) => {
      if (active.current.has(key)) return;
      const controller = new AbortController();
      const { signal } = controller;
      active.current.set(key, controller);
      const { endpointId, request } = op;
      const { commandId, action } = request;
      const save = (result: RemoteCommandResult, verifyAfter?: number) => {
        if (!signal.aborted)
          setOperations((old) => {
            const previous = old[key];
            if (
              action.kind === 'compact' &&
              previous &&
              (previous.result.state === 'applied' || previous.result.state === 'rejected')
            )
              return old;
            return { ...old, [key]: { ...op, result, verifyAfter } };
          });
      };
      save({ commandId, state: 'pending' });
      try {
        const result = await executeOnce(
          api,
          endpointId,
          request,
          signal,
          reconcile,
          (accepted) => {
            save(accepted);
            refresh();
          },
        );
        if (signal.aborted) return;
        const revision = refresh();
        save(
          result,
          action.kind === 'create' ||
            action.kind === 'open' ||
            action.kind === 'rename' ||
            action.kind === 'goal'
            ? revision
            : undefined,
        );
        if (action.kind === 'send' && result.state !== 'unknown' && result.state !== 'rejected') {
          setDrafts((old) => (old[key]?.trim() === action.text ? { ...old, [key]: '' } : old));
          const sent = new Set(action.attachments?.map((file) => file.id));
          if (sent.size)
            setStaged((old) => ({
              ...old,
              [key]: (old[key] ?? []).filter(
                (item) => !item.uploaded || !sent.has(item.uploaded.id),
              ),
            }));
        }
      } finally {
        if (active.current.get(key) === controller) active.current.delete(key);
      }
    },
    [api, refresh],
  );

  const submit = (endpointId: string, action: RemoteAction, session?: RemoteSession) => {
    if (session?.archivedWorkspace) return;
    const key = session?.id ?? 'create';
    if (active.current.has(key)) return;
    if (action.kind === 'open') {
      if (
        !session ||
        session.endpointId !== endpointId ||
        (action.resume &&
          (!canResumeNative(session) || session.approvals.length || awaiting(operations[key]))) ||
        !canRequestOpen(
          session,
          operations[key],
          directory?.endpoints.find((e) => e.id === endpointId),
        )
      )
        return;
    } else if (awaiting(operations[key])) return;
    const native = action.kind === 'goal' || action.kind === 'rename';
    if (
      native &&
      (!session || session.endpointId !== endpointId || !supportsNative(session, action))
    )
      return;
    if (
      session &&
      (action.kind === 'compact' || action.kind === 'open' || native) &&
      Object.values(operations).some((op) => blocksInput(op, session))
    )
      return;
    const commandId = newCommandId();
    const request: CommandRequest =
      action.kind === 'create'
        ? { commandId, action }
        : { commandId, action, sessionId: session!.id, expectedRuntimeId: session!.runtimeId };
    const op: Operation = { endpointId, request, result: { state: 'pending', commandId } };
    if (action.kind === 'compact') {
      op.previousCompactId = session?.capabilities.controls?.compaction?.commandId;
      void run(compactKey(key, commandId), op);
    } else void run(key, op);
    return commandId;
  };
  return {
    submit,
    operations,
    observeCompact,
    drafts,
    staged,
    setFiles,
    setDraft,
    check: (key: string) => void run(key, operations[key], true),
    dismiss: (key: string) =>
      setOperations((old) => {
        const copy = { ...old };
        delete copy[key];
        return copy;
      }),
  };
}

export type Commands = ReturnType<typeof useCommands>;
