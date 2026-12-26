'use client';

import { uiText } from '../i18n/format';
import { useEffect, useState } from 'react';
import { useAuth } from '../components/auth/AuthProvider';
import { withAuthRetry } from './auth-retry';
import { HttpError } from './http';

export type AuthenticatedRead<T> = (token: string, signal: AbortSignal) => Promise<T>;
type ReadResult<T> = { status: 'ready'; data: T } | { status: 'error'; error: unknown };
type Load<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; message: string; error: unknown };

/** 每个只读请求有独立的选择与会话。即使传输层忽略 abort，迟到的结果也不能写回。 */
export function useAuthenticatedRead<T>(read: AuthenticatedRead<T> | null, revision = 0, missingMessage?: string) {
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const userId = status === 'authenticated' ? user?.id : null;
  const [attempt, setAttempt] = useState(0);
  const [last, setLast] = useState<{ read: AuthenticatedRead<T>; userId: string; attempt: number; revision: number; result: ReadResult<T> }>();
  useEffect(() => {
    if (!read || !userId) return;
    const controller = new AbortController();
    const { signal } = controller;
    function finish(result: ReadResult<T>) {
      if (!signal.aborted && read && userId) setLast({ read, userId, attempt, revision, result });
    }
    void withAuthRetry({ getAccessToken, refreshAccessToken }, (token) => read(token, signal), signal).then(
      (data) => finish({ status: 'ready', data }),
      (error: unknown) => finish({ status: 'error', error }),
    );
    return () => controller.abort();
  }, [read, revision, userId, attempt, getAccessToken, refreshAccessToken]);

  // Localized 404 copy is presentation only. Changing it must never refetch or unmount a draft.
  const current = last && last.read === read && last.userId === userId && last.revision === revision && last.attempt === attempt
    ? last.result : null;
  let state: Load<T>;
  if (current?.status === 'error') {
    const { error } = current;
    const message = error instanceof HttpError && error.status === 404 && missingMessage
      ? missingMessage
      : error instanceof HttpError ? error.message : uiText('api.readFailed');
    state = { ...current, message };
  } else {
    state = current ?? { status: 'loading' };
  }
  return { state, retry: () => setAttempt((value) => value + 1) };
}
