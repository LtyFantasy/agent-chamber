'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import type { AuthenticatedRead } from '../../lib/use-authenticated-read';

type EngineRead<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; error: unknown };

/** Same cancellation/identity discipline as useAuthenticatedRead, retaining status/code for views degradation. */
export function useMemoryEngineRead<T>(read: AuthenticatedRead<T> | null, revision = 0) {
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const userId = status === 'authenticated' ? user?.id : null;
  const [attempt, setAttempt] = useState(0);
  const [last, setLast] = useState<{ read: AuthenticatedRead<T>; userId: string; revision: number; attempt: number; result: EngineRead<T> }>();
  useEffect(() => {
    if (!read || !userId) return;
    const controller = new AbortController();
    const finish = (result: EngineRead<T>) => {
      if (!controller.signal.aborted) setLast({ read, userId, revision, attempt, result });
    };
    void withAuthRetry({ getAccessToken, refreshAccessToken }, (token) => read(token, controller.signal), controller.signal)
      .then((data) => finish({ status: 'ready', data }), (error: unknown) => finish({ status: 'error', error }));
    return () => controller.abort();
  }, [attempt, getAccessToken, read, refreshAccessToken, revision, userId]);
  const state: EngineRead<T> = last && last.read === read && last.userId === userId && last.revision === revision && last.attempt === attempt
    ? last.result : { status: 'loading' };
  return { state, retry: () => setAttempt((value) => value + 1) };
}
