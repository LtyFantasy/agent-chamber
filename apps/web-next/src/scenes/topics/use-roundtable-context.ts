'use client';

import { uiText } from '../../i18n/format';
import { useCallback, useEffect, useRef, useState } from 'react';
import { readTopicApprovals, readTopicSeats } from '../../lib/topic-governance-api';
import { roomError, type RoomRequest } from './use-room-request';

type RoundtableRead<T> = (token: string, signal: AbortSignal) => Promise<T>;

/** 轮询保留上一次成功读数。写入后的强制刷新使早发的读请求失效。 */
function useRoundtableSnapshot<T>(enabled: boolean, request: RoomRequest, read: RoundtableRead<T>) {
  const [snapshot, setSnapshot] = useState<{ read: RoundtableRead<T>; value: T }>();
  const [failure, setFailure] = useState<{ read: RoundtableRead<T>; message: string }>();
  const call = useRef(0);
  const busy = useRef(false);

  const refresh = useCallback(async (force = true) => {
    if (!enabled || (!force && busy.current)) return;
    const sequence = ++call.current;
    busy.current = true;
    try {
      const value = await request(read);
      if (sequence !== call.current) return;
      setSnapshot({ read, value });
      setFailure(undefined);
    } catch (error) {
      if (sequence !== call.current) return;
      const message = roomError(error, uiText('topics.roundtableLoadFailed'));
      if (message) setFailure({ read, message });
    } finally {
      if (sequence === call.current) busy.current = false;
    }
  }, [enabled, read, request]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const poll = () => {
      if (document.visibilityState !== 'hidden') void refresh(false);
    };
    const timer = window.setInterval(poll, 12_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      ++call.current;
      busy.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [enabled, refresh]);

  return {
    data: enabled && snapshot?.read === read ? snapshot.value : undefined,
    error: enabled && failure?.read === read ? failure.message : undefined,
    refresh,
  };
}

/** 桌面、抽屉、@ 补全共用座位读数。普通话题无圆桌读取。 */
export function useRoundtableContext(topicId: string, enabled: boolean, request: RoomRequest) {
  const [page, setPage] = useState(1);
  const readSeats = useCallback((token: string, signal: AbortSignal) => readTopicSeats(topicId, token, signal), [topicId]);
  const readApprovals = useCallback((token: string, signal: AbortSignal) => readTopicApprovals(topicId, page, token, signal), [topicId, page]);
  return {
    seats: useRoundtableSnapshot(enabled, request, readSeats),
    approvals: useRoundtableSnapshot(enabled, request, readApprovals),
    page,
    setPage,
  };
}
