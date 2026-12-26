'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';
import {
  MEMORY_RECALL_MAX_ITEMS, memoryContextEpoch, memoryContextIdentity, recallMemory,
  type MemoryRecallResponse,
} from '../../lib/memory-api';

export type MemoryRecallState =
  | { status: 'idle' }
  | { status: 'loading'; query: string }
  | { status: 'ready'; query: string; data: MemoryRecallResponse }
  | { status: 'error'; query: string; message: string };

export function memoryRecallErrorMessage(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.status === 403) return '当前账号没有该项目的内容读权限。请申请绑定来源的读取权限。';
    if (error.status === 404) return '项目不存在、已删除或当前账号无法访问。请返回项目列表重新选择。';
    if (error.status === 429) return '召回请求过于频繁，请稍后手动重试。等待时长只以响应 Retry-After 头为准。';
    if (error.status === 502) return '记忆引擎拒绝了本次召回。可以稍后手动重试，或先检查项目引擎绑定。';
    if (error.status === 503) return '记忆引擎当前不可用。本地账本仍可阅读，请稍后再手动召回。';
    if (error.kind === 'timeout') return '召回请求超时，没有自动重发。请明确决定是否再次提交。';
    if (error.kind === 'network') return '无法连接 Chamber 服务，请检查网络后手动重试。';
    if (error.kind === 'invalid-response') return error.message;
  }
  return '召回失败，没有自动重发。请稍后手动重试。';
}

/** Only submit() starts the sole POST. Project/identity changes invalidate both transport and result generation. */
export function useMemoryRecall(projectId: string | null) {
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const userId = status === 'authenticated' ? user?.id ?? null : null;
  const [state, setState] = useState<MemoryRecallState>({ status: 'idle' });
  const controller = useRef<AbortController | null>(null);
  const inFlightKey = useRef<string | null>(null);
  const generation = useRef(0);

  const reset = useCallback(() => {
    generation.current += 1;
    controller.current?.abort();
    controller.current = null;
    inFlightKey.current = null;
    setState({ status: 'idle' });
  }, []);

  useEffect(() => {
    generation.current += 1;
    controller.current?.abort();
    controller.current = null;
    inFlightKey.current = null;
    setState({ status: 'idle' });
    return () => { controller.current?.abort(); };
  }, [projectId, userId]);

  const submit = useCallback(async (rawQuery: string) => {
    const query = rawQuery.trim();
    if (!projectId || !userId || !query) return;
    const requestKey = `${projectId}:${userId}:${query}`;
    // setState is not synchronous: this ref blocks a second Enter in the same render cycle.
    if (inFlightKey.current === requestKey && controller.current && !controller.current.signal.aborted) return;
    generation.current += 1;
    const ticket = generation.current;
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    inFlightKey.current = requestKey;
    setState({ status: 'loading', query });
    try {
      const data = await withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => recallMemory(token, projectId, {
          query,
          view: 'current',
          maxItems: MEMORY_RECALL_MAX_ITEMS,
          contextIdentity: memoryContextIdentity(userId, projectId),
          contextEpoch: memoryContextEpoch(),
        }, current.signal),
        current.signal,
      );
      if (ticket === generation.current && !current.signal.aborted) setState({ status: 'ready', query, data });
    } catch (error) {
      if (ticket !== generation.current || current.signal.aborted) return;
      setState({ status: 'error', query, message: memoryRecallErrorMessage(error) });
    } finally {
      if (ticket === generation.current) { controller.current = null; inFlightKey.current = null; }
    }
  }, [getAccessToken, projectId, refreshAccessToken, userId]);

  return { state, submit, reset };
}
