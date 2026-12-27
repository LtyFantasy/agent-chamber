'use client';

/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md「Web Next Ops」
 * AuthFrame 按用户和角色隔离 Shell。侧栏、抽屉与运维页共享一次读取和一条轮询链。
 * GET 能恢复其他管理员发起的升级，只有明确操作才能触发 POST。
 */
import { isSiteUpdateRunning as isRunning, type SiteUpdate } from '@agent-chamber/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { withAuthRetry } from '../lib/auth-retry';
import { HttpError } from '../lib/http';
import { requestSiteUpdate } from '../lib/ops-api';
import { useAuth } from './auth/AuthProvider';

const DAY = 86_400_000;
type Action = Parameters<typeof requestSiteUpdate>[2];
type Issue = 'expired' | 'denied' | 'readFailed' | 'conflict' | 'reconnecting' | 'unconfirmed';

function useUpdates() {
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const adminId = status === 'authenticated' && user?.role === 'admin' ? user.id : null;
  const [result, setResult] = useState<{ data: SiteUpdate | null; issue: Issue | null }>({
    data: null,
    issue: null,
  });
  const { data, issue } = result;
  const [pending, setPending] = useState<Action | null>(null);
  const request = useRef<AbortController | null>(null);
  const tracking = useRef<{ version: string; lostSince?: number } | null>(null);
  const storageKey = `agent-chamber.web-next.defer-update.${adminId}`;
  const release = data?.comparison === 'newer' ? data.release : null;
  const version = release?.version;

  // Shell 按账号和角色重挂载。在首次请求返回前读取偏好，避免已暂缓的标记闪现。
  const [deferred, setDeferred] = useState(() => {
    if (!adminId || typeof window === 'undefined') return '';
    try {
      const saved = localStorage.getItem(storageKey) ?? '';
      return Number(saved.split(':')[1]) > Date.now() ? saved : '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    if (!deferred) return;
    const timer = setTimeout(() => setDeferred(''), Number(deferred.split(':')[1]) - Date.now());
    return () => clearTimeout(timer);
  }, [deferred]);
  const remindLater = () => {
    if (!version) return;
    const preference = `${version}:${Date.now() + DAY}`;
    setDeferred(preference);
    try {
      localStorage.setItem(storageKey, preference);
    } catch {
      /* Retain the in-memory choice. */
    }
  };

  const run = useCallback(
    async (action: Action) => {
      if (!adminId || request.current || (action !== 'read' && tracking.current)) return false;
      const controller = new AbortController();
      const { signal } = controller;
      request.current = controller;
      setPending(action);
      if (typeof action === 'object') tracking.current = { version: action.version };
      // 宿主交接中可能短暂失联或返回空状态。只读回查，连续 90 秒仍无进展则提示人工核实。
      const reconnect = (): Issue => {
        const target = tracking.current;
        if (!target) return 'readFailed';
        target.lostSince ??= Date.now();
        if (Date.now() - target.lostSince < 90_000) return 'reconnecting';
        tracking.current = null;
        return 'unconfirmed';
      };
      const send = (command: Action) =>
        withAuthRetry(
          { getAccessToken, refreshAccessToken },
          (token) => requestSiteUpdate(token, signal, command),
          signal,
        );
      let conflict = false;
      try {
        let next: SiteUpdate;
        try {
          next = await send(action);
        } catch (error) {
          if (typeof action !== 'object' || !(error instanceof HttpError) || error.status !== 409)
            throw error;
          tracking.current = null;
          conflict = true;
          next = await send('read');
        }
        if (signal.aborted) return false;
        const { host } = next;
        if (isRunning(host) && host?.version) tracking.current = { version: host.version };
        const target = tracking.current;
        if (target && (host?.version !== target.version || host.state === 'idle')) {
          setResult({ data: next, issue: reconnect() });
        } else {
          if (!isRunning(host)) tracking.current = null;
          setResult({ data: next, issue: conflict ? 'conflict' : null });
        }
      } catch (error) {
        if (signal.aborted) return false;
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          tracking.current = null;
          setResult({ data: null, issue: error.status === 401 ? 'expired' : 'denied' });
          return false;
        }
        const problem = reconnect();
        setResult((previous) => ({ data: previous.data, issue: problem }));
      } finally {
        if (!signal.aborted) {
          request.current = null;
          setPending(null);
        }
      }
      return !conflict;
    },
    [adminId, getAccessToken, refreshAccessToken],
  );

  useEffect(() => {
    if (!adminId) return;
    // StrictMode 会同步执行一次挂载和清理，延后一轮以免重复查询。
    let mounted = true;
    queueMicrotask(() => {
      if (mounted) void run('read');
    });
    return () => {
      mounted = false;
      request.current?.abort();
      request.current = null;
    };
  }, [adminId, run]);

  const watching =
    issue === 'reconnecting' || (issue !== 'unconfirmed' && isRunning(data?.host ?? null));
  useEffect(() => {
    if (!adminId || pending || issue === 'expired' || issue === 'denied' || issue === 'unconfirmed')
      return;
    // 从上一次响应结束算起，不让慢请求重叠。后台标签页到期后等回到前台再查。
    const read = () => {
      if (!document.hidden) void run('read');
      else document.addEventListener('visibilitychange', read, { once: true });
    };
    const retryLater = issue === 'readFailed' || data?.comparison === 'unavailable';
    const timer = setTimeout(read, watching ? 3_000 : retryLater ? 3_600_000 : DAY);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [adminId, pending, issue, watching, run, result, data?.comparison]);

  if (!adminId) return null;
  const showReminder = version && !deferred.startsWith(`${version}:`) && !watching && !issue;
  return {
    data,
    issue,
    watching,
    pending,
    run,
    remindLater,
    reminder: showReminder ? version : null,
  };
}

const Updates = createContext<ReturnType<typeof useUpdates>>(null);

export function SiteUpdateProvider({ children }: { children: ReactNode }) {
  return <Updates.Provider value={useUpdates()}>{children}</Updates.Provider>;
}

export function useSiteUpdate() {
  return useContext(Updates);
}
