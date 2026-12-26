'use client';

import { uiText } from '../../i18n/format';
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
  | { status: 'error'; query: string; error: unknown };

export function memoryRecallErrorMessage(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.status === 403) return uiText('memory.projectAccessDenied');
    if (error.status === 404) return uiText('memory.selectAnotherProject');
    if (error.status === 429) return uiText('memory.recallRateLimited');
    if (error.status === 502) return uiText('memory.recallRejected');
    if (error.status === 503) return uiText('memory.recallEngineOffline');
    if (error.kind === 'timeout') return uiText('memory.recallTimeout');
    if (error.kind === 'network') return uiText('memory.recallOffline');
    if (error.kind === 'invalid-response') return error.message;
  }
  return uiText('memory.recallFailed');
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
      setState({ status: 'error', query, error });
    } finally {
      if (ticket === generation.current) { controller.current = null; inFlightKey.current = null; }
    }
  }, [getAccessToken, projectId, refreshAccessToken, userId]);

  return { state, submit, reset };
}
