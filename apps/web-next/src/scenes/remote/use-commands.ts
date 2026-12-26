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
  running: '正在压缩上下文…',
  completed: '上下文压缩完成。',
  failed: '上下文压缩失败，请在电脑上查看。',
  unknown: '压缩结果未知，请先在电脑上核对。',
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
  /** 打开或修改原生会话后，目录和快照须各自读回一次。旧能力不能证明新状态。 */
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
export function canRequestOpen(s: RemoteSession, previous?: Operation) {
  if (!supportsOpen(s)) return false;
  if (!previous || previous.result.state === 'applied' || previous.result.state === 'rejected')
    return true;
  // A native peer acknowledgement is the final send receipt. The CLI may
  // exit afterwards. An explicit history read/resume must not resend it.
  if (
    s.capabilities.claude &&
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
      if (result.state === 'accepted') return '已受理压缩请求，等待原生结果。';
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
    return '该轮次已中断。';
  }
  switch (result.state) {
    case 'pending':
      if (action.kind === 'open' && action.resume) return '正在电脑后台恢复原会话…';
      if (
        action.kind === 'open' &&
        (snapshot?.session.capabilities.offline || snapshot?.session.capabilities.claude)
      )
        return '正在读取原会话…';
      if (action.kind === 'open') return '正在连接原会话…';
      if (action.kind === 'send' && action.attachments?.length)
        return '已上传至 Chamber，等待设备接收并投递原生会话…';
      return '已提交，等待设备回执…';
    case 'unknown':
      if (action.kind === 'open' && action.resume)
        return '恢复结果未知，请先在电脑上核对，避免重复启动。';
      if (action.kind === 'send' && snapshot?.session.capabilities.claude)
        return '外部消息送达情况未知。请先在电脑上核对，避免重复发送。';
      if (action.kind === 'open') return '原会话连接未确认。可以查询回执，重新连接不会重发消息。';
      return '结果待确认，请先在电脑核对，避免重复操作。';
    case 'rejected':
      switch (result.reason) {
        case 'claude_untrusted':
          return '请先在电脑的项目目录运行 claude，核对并处理项目信任提示。';
        case 'occupied':
          if (action.kind === 'send')
            return '其他客户端正在使用这条会话，消息未发送。请刷新后重新连接。';
          return '原会话已在运行，请刷新后连接，避免重复启动。';
        case 'history_unavailable':
          return '暂时无法读取原会话历史，请稍后重新连接。';
        case 'history_too_large':
          return '原会话历史过大，电脑端无法载入。请检查 Connector 版本后重新连接。';
        case 'stale_turn':
          return action.kind === 'send'
            ? '原轮次已结束或切换，消息未发送。请核对后再发送。'
            : '原轮次已结束或切换，本次操作未执行。';
        case 'access_confirmation_required':
          return '原生权限已变化，消息未发送。请核对最新权限后再发送。';
        case 'stale_request':
          return '这项审批已失效，请查看最新请求。';
        case 'stale_target':
        case 'open_required':
          return '会话连接已变化，请重新连接原会话。';
        case 'busy':
          return '设备还在处理上一项操作，请稍后再试。';
        case 'expired':
          return '操作已过期，请核对会话状态。';
        case 'workspace':
          return '工作区不可用，请在电脑上检查授权。';
        case 'native_rejected':
          return '原生客户端拒绝了操作，请在电脑上查看。';
        case 'outbox_full':
          return '设备仍有未同步的消息，请等待同步完成。';
        case 'unsupported':
        case 'unavailable':
        case 'Not dispatched':
          return '当前状态不支持此操作，设备未执行。';
        default:
          return result.reason || '设备未执行，请核对当前轮次。';
      }
    case 'accepted':
      if (action.kind === 'send' && snapshot?.session.capabilities.claude)
        return '已提交外部消息，无法确认 Claude Code 何时读取或执行。';
      if (action.kind === 'send' && result.delivery === 'native')
        return '原生客户端已受理，实际发送轮次待确认。';
      return '设备已受理，执行结果待确认。';
    case 'queued':
      return '已加入原生队列，等待下一轮。';
    case 'applied':
      if (action.kind === 'send' && snapshot?.session.capabilities.claude)
        return '已提交外部消息，无法确认 Claude Code 何时读取或执行。';
      if (action.kind === 'stop') return '设备已执行停止请求。';
      if (action.kind === 'approve') return '设备已处理本次决定。';
      if (action.kind === 'rename') return '原生会话已改名。';
      if (action.kind === 'goal') {
        if (action.operation === 'cancel') return '已取消原生目标，当前轮次仍可能继续。';
        return action.operation === 'pause' ? '已暂停原生目标。' : '已继续原生目标。';
      }
      if (action.kind === 'create') return '已创建会话。';
      if (action.kind === 'open' && snapshot?.session.capabilities.offline)
        return '已读取设备历史。';
      if (action.kind === 'open') return '已连接原会话。';
      if (action.kind === 'settings') return '设置请求已执行，请核对原生客户端同步的实际设置。';
      if (action.kind === 'fetch') return '已读取文件。';
      if (action.kind !== 'send') return '操作已执行。';
      if (result.delivery === 'steer' && result.turnId && result.turnId === action.expectedTurnId)
        return '已插入指定轮次。';
      if (result.delivery === 'newTurn' && result.turnId) return '已送入新一轮。';
      if (result.delivery === 'queue') return '已加入原生队列。';
      return '设备已接收，落点待确认。';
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
        result = { commandId, state: 'rejected', reason: failure(error) };
      }
    }
  }
  // 旧设备可能只给出 accepted。仍用同一编号 GET，超时转可手动查询的未知，禁止重复 POST。
  const compact = request.action.kind === 'compact';
  const native = request.action.kind === 'goal' || request.action.kind === 'rename';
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
  const [created, setCreated] = useState<string>();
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
    if (!keepCreate) setCreated(undefined);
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
          action.kind === 'open' || action.kind === 'rename' || action.kind === 'goal'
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
        if (action.kind === 'create' && result.state === 'applied' && result.sessionId)
          setCreated(result.sessionId);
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
        !canRequestOpen(session, operations[key])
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
    created,
    setCreated,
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
