import { uiText } from '../../i18n/format';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteEndpoint, RemoteSession, RemoteSnapshot } from '@agent-chamber/remote-protocol';
import type { RemoteApi } from '../../lib/remote-api';
import { HttpError } from '../../lib/http';

type Directory = { endpoints: RemoteEndpoint[]; sessions: RemoteSession[] };
export const denied = (error: unknown) =>
  error instanceof HttpError && [401, 403, 404].includes(error.status ?? 0);
export const failure = (error: unknown) =>
  denied(error)
    ? uiText('remote.accessExpired')
    : error instanceof HttpError && error.status === 409
      ? uiText('remote.stateChanged')
      : uiText('remote.remoteUnavailable');

/** 串行合并刷新。按请求发起时的序号确认读到了哪次刷新，慢响应不能替之后的重连解锁。 */
function useReconcile(
  revision: number,
  query: (signal: AbortSignal, requested: number) => Promise<void>,
  epoch = 0,
) {
  const wake = useRef<(requested: number) => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    let pending: number | undefined;
    let running = false;
    wake.current = async (requested) => {
      pending = requested;
      if (running) return;
      running = true;
      while (pending !== undefined && !controller.signal.aborted) {
        const next = pending;
        pending = undefined;
        await query(controller.signal, next);
      }
      running = false;
    };
    return () => controller.abort();
  }, [query, epoch]);
  useEffect(() => {
    wake.current(revision);
  }, [revision, query, epoch]);
}

/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.19
 * 旧目录只提供顺序，内容和可见范围完全取自本次快照。首次按时间排序，之后只在末尾追加新发现的会话。
 */
function mergeDirectory(previous: Directory | undefined, latest: Directory) {
  const unseen = new Map(latest.sessions.map((s) => [s.id, s]));
  const sessions: RemoteSession[] = [];
  for (const { id } of previous?.sessions ?? []) {
    const current = unseen.get(id);
    if (!current) continue;
    sessions.push(current);
    unseen.delete(id);
  }
  const added = [...unseen.values()].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id),
  );
  return { ...latest, sessions: sessions.concat(added) };
}

export function useDirectory(api: RemoteApi) {
  const [directory, setDirectory] = useState<Directory>();
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [revision, setRevision] = useState(0);
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const [onlineRevision, setOnlineRevision] = useState(0);
  const [revocation, setRevocation] = useState(0);
  const generation = useRef(0);
  const [scopeEpoch, setScopeEpoch] = useState(0);
  const [pendingScopes, setPendingScopes] = useState<string[]>([]);
  const disconnected = useRef(false);
  const issued = useRef(0);
  const refresh = useCallback(() => {
    const requested = ++issued.current;
    setRevision(requested);
    return requested;
  }, []);
  // 仅本页新建并核实回执后置顶，不把已撤下的会话带回目录。
  const promoteCreated = useCallback((id: string) => {
    setDirectory((d) => {
      const created = d?.sessions.find((s) => s.id === id);
      if (!d || !created) return d;
      return { ...d, sessions: [created, ...d.sessions.filter((s) => s.id !== id)] };
    });
  }, []);
  // 先撤掉本地可见副本及所有未完成的旧代次读取，再发起对账。
  const remove = useCallback(
    (endpointId?: string, sessionId?: string) => {
      generation.current++;
      if (!sessionId) setRevocation((count) => count + 1);
      setDirectory(
        (d) =>
          d && {
            endpoints: d.endpoints.filter((e) => sessionId || (endpointId && e.id !== endpointId)),
            sessions: d.sessions.filter((s) =>
              sessionId ? s.id !== sessionId : endpointId && s.endpointId !== endpointId,
            ),
          },
      );
      refresh();
    },
    [refresh],
  );

  // 改名只更新已确认的标签，丢弃在写入前发出的目录请求。保留会话、连接及输入草稿。
  const renamed = useCallback(
    (id: string, expectedName: string, name: string) => {
      generation.current++;
      setDirectory(
        (d) =>
          d && {
            ...d,
            endpoints: d.endpoints.map((e) =>
              e.id === id && e.name === expectedName ? { ...e, name } : e,
            ),
          },
      );
      refresh();
    },
    [refresh],
  );

  // 本地保存与其他浏览器的 SSE 使用同一失效路径。保留设备身份，先卸载对应正文、
  // 协作面板和写入目标；取消旧目录读取，防止旧租约的响应回填或拖住新一代请求。
  const scopeChanged = useCallback(
    (endpointId: string) => {
      generation.current++;
      setScopeEpoch((n) => n + 1);
      setPendingScopes((ids) => (ids.includes(endpointId) ? ids : [...ids, endpointId]));
      setDirectory(
        (d) =>
          d && {
            endpoints: d.endpoints.map((e) => (e.id === endpointId ? { ...e, workspaces: [] } : e)),
            sessions: d.sessions.filter((s) => s.endpointId !== endpointId),
          },
      );
      refresh();
    },
    [refresh],
  );

  const load = useCallback(
    async (signal: AbortSignal, requested: number) => {
      if (disconnected.current) return;
      const ticket = generation.current;
      try {
        const data = await api.directory(signal);
        if (signal.aborted || generation.current !== ticket) return;
        setDirectory((previous) => mergeDirectory(previous, data));
        setPendingScopes((ids) => (ids.length ? [] : ids));
        setDirectoryRevision(requested);
        setError('');
      } catch (e) {
        if (signal.aborted || generation.current !== ticket) return;
        if (denied(e)) {
          setDirectory(undefined);
          setRevocation((count) => count + 1);
        }
        setError(failure(e));
      }
    },
    [api],
  );
  useReconcile(revision, load, scopeEpoch);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let backoff = 1000;
    const notify = () => {
      if (signal.aborted || disconnected.current) return;
      setLive(true);
      backoff = 1000;
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          refresh();
        }, 240);
    };
    const connect = async () => {
      try {
        await api.events(
          signal,
          notify,
          (id) => {
            if (!signal.aborted) remove(id);
          },
          (id) => {
            if (!signal.aborted) scopeChanged(id);
          },
        );
      } catch (e) {
        if (signal.aborted) return;
        if (denied(e)) remove();
      }
      if (signal.aborted) return;
      setLive(false);
      refresh();
      retry = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };
    void connect();
    const offline = () => {
      // 断线前已发出的目录请求不能解除只读锁，恢复后须用新一代请求核实设备。
      generation.current++;
      disconnected.current = true;
      setLive(false);
      setError(uiText('remote.networkOffline'));
    };
    const online = () => {
      disconnected.current = false;
      setOnlineRevision(refresh());
    };
    // 提示可能丢失，周期对账与切回前台均无写操作。
    const check = () => {
      if (!document.hidden) refresh();
    };
    const interval = setInterval(check, 15000);
    if (navigator.onLine === false) offline();
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', check);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(retry);
      clearInterval(interval);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', check);
    };
  }, [api, refresh, remove, scopeChanged]);
  return {
    directory,
    error,
    live,
    refresh,
    promoteCreated,
    remove,
    revision,
    directoryRevision,
    onlineRevision,
    revocation,
    renamed,
    scopeChanged,
    pendingScopes,
  };
}

function sameInstance(a: RemoteSession, b: RemoteSession) {
  return (
    a.id === b.id &&
    a.endpointId === b.endpointId &&
    a.runtimeId === b.runtimeId &&
    !!a.archivedWorkspace === !!b.archivedWorkspace &&
    a.installationId === b.installationId &&
    a.workspaceId === b.workspaceId
  );
}

/** 终态属于会话实例，保留已加载历史的证据。重叠页以最新快照为准。 */
function mergeOutcomes(older: RemoteSnapshot, latest: RemoteSnapshot) {
  if (!older.turnOutcomes?.length) return latest.turnOutcomes;
  const outcomes = latest.turnOutcomes ?? [];
  const current = new Set(outcomes.map((o) => o.turnId));
  return [...older.turnOutcomes.filter((o) => !current.has(o.turnId)), ...outcomes];
}

/** 最新页覆盖同 ID 的流式消息。断流超过一页时退回新水位，让用户沿正确游标补齐缺口。 */
export function mergeSnapshot(
  old: RemoteSnapshot | undefined,
  page: RemoteSnapshot,
): RemoteSnapshot {
  if (!old || !sameInstance(old.session, page.session)) return page;
  if (!page.nextCursor) return { ...page, turnOutcomes: mergeOutcomes(old, page) };
  const first = old.messages.findIndex((m) => m.messageId === page.messages[0]?.messageId);
  if (first < 0) return page;
  const changed = new Set(page.messages.map((m) => m.messageId));
  const prefix = old.messages.slice(0, first).filter((m) => !changed.has(m.messageId));
  return {
    ...page,
    messages: [...prefix, ...page.messages],
    nextCursor: old.nextCursor,
    historyAnchor: old.historyAnchor,
    turnOutcomes: mergeOutcomes(old, page),
  };
}

/** RH-33 · 旧设备可能只上传了工具。补页会在已显示的记录之间插入思考段，
 * 或替换同一个消息 ID 的正文，单读旧锚点之前的行无法看到这些变化。
 * 从最近一次已对齐的页边界回读，后续翻页不必反复下载整个长会话。 */
export async function refreshNativeWindow(
  api: RemoteApi,
  id: string,
  signal: AbortSignal,
  previous: RemoteSnapshot,
  after: RemoteSnapshot,
  checkpoint?: { cursor: string; firstId: string },
) {
  const loaded = previous.messages;
  const first = loaded[0]?.messageId;
  const edge = checkpoint ? loaded.findIndex((m) => m.messageId === checkpoint.firstId) : -1;
  let cursor = edge >= 0 ? checkpoint?.cursor : undefined;
  let nextCheckpoint: typeof checkpoint;
  const seen = new Set<string>();
  const pages: RemoteSnapshot[] = [];
  let count = 0;
  do {
    if (signal.aborted || (cursor && seen.has(cursor))) throw new Error('Stale history');
    if (cursor) seen.add(cursor);
    const page = await api.snapshot(id, signal, cursor);
    if (!sameInstance(previous.session, page.session)) throw new Error('Session changed');
    pages.push(page);
    count += page.messages.length;
    if (page.messages.some((m) => m.messageId === first) || !page.nextCursor) break;
    // A vanished anchor must not start an unlimited scan after a clear or a reconnect.
    if (!page.messages.length || count > loaded.length + 256) throw new Error('History changed');
    cursor = page.nextCursor;
    nextCheckpoint = { cursor, firstId: page.messages[0].messageId };
  } while (cursor);
  const refreshed = pages.reverse().flatMap((p) => p.messages);
  const anchor = refreshed.findIndex((m) => m.messageId === first);
  if (anchor < 0) throw new Error('Missing history anchor');
  const prefix = after.messages;
  const rows = [...prefix, ...refreshed.slice(anchor), ...(edge >= 0 ? loaded.slice(edge) : [])];
  return {
    // When an older page overlaps a refreshed page, prefer the freshly read record.
    messages: [...new Map(rows.map((m) => [m.messageId, m])).values()],
    checkpoint: nextCheckpoint ?? (edge >= 0 ? checkpoint : undefined),
  };
}

/** 调用方按会话 ID 设置组件 key，切换时同时取消历史分页和最新快照。 */
export function useSnapshot(
  api: RemoteApi,
  id: string,
  revision: number,
  remove: ReturnType<typeof useDirectory>['remove'],
  nativeBlocks = false,
) {
  const [snapshot, setSnapshot] = useState<RemoteSnapshot>();
  const [snapshotRevision, setSnapshotRevision] = useState(0);
  const [error, setError] = useState('');
  const [pageError, setPageError] = useState('');
  const [paging, setPaging] = useState(false);
  const pageRequest = useRef<AbortController | null>(null);
  const checkpoint = useRef<{ cursor: string; firstId: string } | undefined>(undefined);
  useEffect(() => () => pageRequest.current?.abort(), []);
  const load = useCallback(
    async (signal: AbortSignal, requested: number) => {
      try {
        const page = await api.snapshot(id, signal);
        if (signal.aborted) return;
        setSnapshot((old) => mergeSnapshot(old, page));
        setSnapshotRevision(requested);
        setError('');
      } catch (e) {
        if (signal.aborted) return;
        if (denied(e)) remove(undefined, id);
        else setError(failure(e));
      }
    },
    [api, id, remove],
  );
  useReconcile(revision, load);

  const older = async (readDevice?: (token: string, signal: AbortSignal) => Promise<boolean>) => {
    const cursor = snapshot?.nextCursor;
    const boundary = snapshot?.historyAnchor;
    const token = snapshot?.session.capabilities.historyPage;
    if (!snapshot || (!cursor && (!token || !readDevice)) || pageRequest.current) return;
    const request = new AbortController();
    pageRequest.current = request;
    setPaging(true);
    setPageError('');
    try {
      // 先消费云端分页，到头才向该设备申请一次补页。不要重放输入或覆盖控制回执。
      if (!cursor && token && readDevice) {
        const applied = await readDevice(token, request.signal);
        if (request.signal.aborted) return;
        if (!applied) {
          setPageError(uiText('remote.earlierSyncUnknown'));
          return;
        }
      }
      const page = await api.snapshot(id, request.signal, cursor ?? boundary);
      if (!sameInstance(snapshot.session, page.session)) return;
      const refreshed =
        nativeBlocks && !cursor && boundary && snapshot.messages.length
          ? await refreshNativeWindow(api, id, request.signal, snapshot, page, checkpoint.current)
          : undefined;
      if (request.signal.aborted) return;
      if (refreshed) checkpoint.current = refreshed.checkpoint;
      setSnapshot((current) => {
        if (
          !current ||
          current.nextCursor !== cursor ||
          (!cursor && current.historyAnchor !== boundary) ||
          !sameInstance(current.session, page.session)
        )
          return current;
        if (!cursor && !boundary) return mergeSnapshot(current, page);
        const ids = new Set(current.messages.map((m) => m.messageId));
        let messages = [...page.messages.filter((m) => !ids.has(m.messageId)), ...current.messages];
        if (refreshed) {
          // Preserve live arrivals and same-ID updates committed while the device was paging.
          const prior = new Map(snapshot.messages.map((m) => [m.messageId, m]));
          const changes = new Map(
            current.messages
              .filter((m) => {
                const old = prior.get(m.messageId);
                return (
                  !old ||
                  old.text !== m.text ||
                  old.status !== m.status ||
                  JSON.stringify(old.reasoningRanges) !== JSON.stringify(m.reasoningRanges)
                );
              })
              .map((m) => [m.messageId, m]),
          );
          const combined = new Map(refreshed.messages.map((m) => [m.messageId, m]));
          for (const [key, value] of changes) combined.set(key, value);
          messages = [...combined.values()];
        }
        return {
          ...current,
          messages,
          nextCursor: page.nextCursor,
          historyAnchor:
            page.historyAnchor ?? (!cursor && !page.messages.length ? boundary : undefined),
          session:
            !cursor && current.session.capabilities.historyPage === token
              ? {
                  ...current.session,
                  capabilities: {
                    ...current.session.capabilities,
                    historyPage: page.session.capabilities.historyPage,
                  },
                }
              : current.session,
          turnOutcomes: mergeOutcomes(page, current),
        };
      });
    } catch (e) {
      if (request.signal.aborted) return;
      if (denied(e)) remove(undefined, id);
      else setPageError(uiText('remote.historyLoadFailed'));
    } finally {
      pageRequest.current = null;
      setPaging(false);
    }
  };
  return { snapshot, snapshotRevision, error, pageError, paging, older };
}
