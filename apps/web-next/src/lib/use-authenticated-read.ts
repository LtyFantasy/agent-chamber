'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '../components/auth/AuthProvider';
import { withAuthRetry } from './auth-retry';
import { HttpError } from './http';

export type AuthenticatedRead<T> = (token: string, signal: AbortSignal) => Promise<T>;
type Load<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; message: string; error: unknown };

/** 每个只读请求有独立的选择与会话。即使传输层忽略 abort，迟到的结果也不能写回。 */
export function useAuthenticatedRead<T>(read: AuthenticatedRead<T> | null, revision = 0, missingMessage?: string) {
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const userId = status === 'authenticated' ? user?.id : null;
  const [attempt, setAttempt] = useState(0);
  const [last, setLast] = useState<{ read: AuthenticatedRead<T>; userId: string; attempt: number; revision: number; result: Load<T> }>();
  useEffect(() => {
    if (!read || !userId) return;
    const controller = new AbortController();
    const { signal } = controller;
    function finish(result: Load<T>) {
      if (!signal.aborted && read && userId) setLast({ read, userId, attempt, revision, result });
    }
    void withAuthRetry({ getAccessToken, refreshAccessToken }, (token) => read(token, signal), signal).then(
      (data) => finish({ status: 'ready', data }),
      (error: unknown) => {
        const message = error instanceof HttpError && error.status === 404 && missingMessage
          ? missingMessage
          : error instanceof HttpError ? error.message : '读取失败，请重试。';
        finish({ status: 'error', message, error });
      },
    );
    return () => controller.abort();
  }, [read, revision, userId, attempt, missingMessage, getAccessToken, refreshAccessToken]);
  const state: Load<T> = last && last.read === read && last.userId === userId && last.revision === revision && last.attempt === attempt
    ? last.result : { status: 'loading' };
  return { state, retry: () => setAttempt((value) => value + 1) };
}
