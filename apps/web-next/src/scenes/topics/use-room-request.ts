'use client';

import { uiText } from '../../i18n/format';
import { useCallback, useEffect, useRef } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { HttpError } from '../../lib/http';

export type RoomRequest = <T>(action: (token: string, signal: AbortSignal) => Promise<T>) => Promise<T>;

/** 父级用 topicId 与 actorId 挂载会话。离开后终止所有在途操作。 */
export function useRoomRequest(): RoomRequest {
  const { getAccessToken, refreshAccessToken } = useAuth();
  const scope = useRef<AbortController | null>(null);
  useEffect(() => () => {
    scope.current?.abort();
    scope.current = null;
  }, []);
  return useCallback(async (action) => {
    scope.current ??= new AbortController();
    const { signal } = scope.current;
    const value = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) => action(token, signal), signal);
    if (signal.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
    return value;
  }, [getAccessToken, refreshAccessToken]);
}

export function roomError(error: unknown, fallback: string): string | null {
  if (!(error instanceof HttpError)) return fallback;
  return error.kind === 'aborted' ? null : error.message;
}
