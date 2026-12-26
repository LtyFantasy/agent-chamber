/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Topics 消息窗口：前后游标、滚动锚点、轮询与本地移除。
 * [代码职责] 维护 FeedWindow（messages/hasBefore/hasNewer/pending）、合并分页区段、
 *           在提交后恢复阅读位置，并向 TopicRoom 暴露 load / poll / drop。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Topics」
 *           →「聊天室与消息」：初次读取、前后续页、4 秒锚点轮询与未读定位的合同。
 *           搜索 message 深链与缺失出口由主 Agent 同步到本节及文档侧 AGENT-DOC-HOOK。
 * [关键不变量] ① 窗口按服务端 (created_at, id) 次序合并，只按 ID 去重，不本地排序；
 *             ② `after` 只取窗口末条 ID、`before` 只取首条 ID；
 *             ③ 任何本地移除（删除自己的消息）必须立即换成相邻有效锚点，绝不靠重拉整页恢复；
 *              焦点也跟随该锚点（相邻 article，窗口删空则消息 log），不得让焦点掉回 body；
 *             ④ 搜索 message 深链初次直接 start=anchor 并聚焦 article，不自动已读；
 *              仅消息级 404/200 缺目标进入缺失出口，网络错误不得误报删除；anchor 变化由 RoomSession key 重建窗口；
 *             ⑤ ErrorState 用 retryFailed 精确重放最后失败的 mode/anchor/didReveal，成功清理；
 *              无快照（如 poll 失权）必须 fallback latest，禁止空动作或按 initialMessageId 猜模式。
 * [关联代码] src/scenes/topics/TopicRoom.tsx — 渲染窗口并把 drop 传给 TopicMessage；
 *           src/lib/topic-room-api.ts — readMessages / deleteRoomMessage 合同；
 *           tests/topic-room.test.tsx — 折叠、复制、删除与游标回归。
 * [持久踩坑] DELETE-TAIL-CURSOR(删除尾消息游标): 软删末条后 after 仍指向已删 ID，
 *            轮询会收到消息级 404 并把窗口误判为「消息更新暂不可用」。安全方向：删除成功后 drop()
 *            本地移除并记录会话内 tombstone，用相邻消息继续锚定；在途旧锚点的消息级 404 不升级为
 *            connectionLost，后续合并也过滤已删 ID。403/500 不享受该豁免。详情见权威文档「聊天室与消息」。
 * [修改检查]
 *   □ 已读权威文档，确认滚动、游标和轮询语义未被破坏
 *   □ 已核对 drop 后 after/before 锚点仍指向窗口内真实消息
 *   □ 行为、合同或不变量变化时，同步文档侧 AGENT-DOC-HOOK 与 TopicMessage
 *   □ 变更需有 tests/topic-room.test.tsx 覆盖（含删除尾消息后的轮询）
 * =============================================================================
 */
'use client';

import { uiText } from '../../i18n/format';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ErrorCode } from '@agent-chamber/shared';
import { HttpError } from '../../lib/http';
import { readMessages, type RoomMessage } from '../../lib/topic-room-api';
import { roomError, type RoomRequest } from './use-room-request';

interface FeedWindow {
  messages: RoomMessage[];
  hasBefore: boolean;
  hasNewer: boolean;
  pending: number;
}

type FeedMode = 'latest' | 'history' | 'newer' | 'unread' | 'anchor';
type FailedLoad = { mode: FeedMode; anchorId?: string; didReveal?: () => void };
type ScrollIntent =
  | { kind: 'bottom' }
  | { kind: 'message'; id: string; didReveal?: () => void; focus?: boolean }
  | { kind: 'preserve'; id: string; offset: number };

const POLL_INTERVAL = 4_000;
const FOLLOW_DISTANCE = 64;

function nearBottom(node: HTMLElement | null) {
  return !!node && node.scrollHeight - node.clientHeight - node.scrollTop < FOLLOW_DISTANCE;
}

/** API 已按 (created_at, id) 排序，合并时只按 ID 去重，保留分页区段次序。 */
export function mergeMessages(first: RoomMessage[], second: RoomMessage[]): RoomMessage[] {
  const seen = new Set<string>();
  return [...first, ...second].filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

function accessError(cause: unknown) {
  // 消息级 404 只说明游标指向的消息已被删除，不代表话题访问丢失；
  // 把它升级成 accessLost 会让一次正常删除替换掉整个会话。
  return (
    cause instanceof HttpError &&
    (cause.status === 403 ||
      (cause.status === 404 &&
        cause.code !== ErrorCode.TOPIC_MESSAGE_NOT_FOUND &&
        cause.code !== ErrorCode.MESSAGE_NOT_FOUND))
  );
}

/** 只有消息级 404 才能被 tombstone 当作良性旧请求；403/500 等仍按原错误处理。 */
function staleAnchorError(cause: unknown) {
  return (
    cause instanceof HttpError &&
    cause.status === 404 &&
    (cause.code === ErrorCode.TOPIC_MESSAGE_NOT_FOUND || cause.code === ErrorCode.MESSAGE_NOT_FOUND)
  );
}

function rowsOf(node: HTMLElement) {
  return Array.from(node.querySelectorAll<HTMLElement>('[data-message-id]'));
}

export function visibleMessageId(node: HTMLElement | null): string | undefined {
  if (!node || node.clientHeight === 0) return undefined;
  const viewport = node.getBoundingClientRect();
  return rowsOf(node).findLast((row) => {
    const rect = row.getBoundingClientRect();
    // 一条超高消息滚读到末行时也可以确认其游标。
    return rect.bottom > viewport.top && rect.bottom <= viewport.bottom + 1;
  })?.dataset.messageId;
}

/** 手动换窗与轮询共用消息窗口；发言、附件和已读的出入站不受窗口锁控制。 */
export function useTopicFeed(topicId: string, request: RoomRequest, initialMessageId?: string) {
  const [window, setWindow] = useState<FeedWindow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [anchorMissing, setAnchorMissing] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const [activity, setActivity] = useState<FeedMode | null>('latest');
  const [connectionLost, setConnectionLost] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const current = useRef<FeedWindow | null>(null);
  const busy = useRef(false);
  const alive = useRef(false);
  const intent = useRef<ScrollIntent | null>(null);
  const requestVersion = useRef(0);
  const lastFailed = useRef<FailedLoad | null>(null);
  const pollPending = useRef(false);
  const denied = useRef(false);
  // 会话内 tombstone：服务端已软删的消息不再进入窗口，也不被在途分页/轮询复活。
  const dropped = useRef(new Set<string>());
  // 删除成功后的待定焦点：消息 ID = 相邻行，null = 窗口已空、聚焦消息 log，undefined = 无待办。
  const focusAfterDrop = useRef<string | null | undefined>(undefined);

  const commit = useCallback((next: FeedWindow, scroll?: ScrollIntent) => {
    current.current = next;
    if (scroll) intent.current = scroll;
    setWindow(next);
  }, []);

  const withoutDropped = useCallback(
    (rows: RoomMessage[]) => rows.filter((row) => !dropped.current.has(row.id)),
    [],
  );

  useLayoutEffect(() => {
    if (!intent.current || !viewport.current) return;
    // Message bodies measure and fold during layout. Anchor against those final row heights.
    const frame = requestAnimationFrame(() => {
      const node = viewport.current;
      const scroll = intent.current;
      if (!node || !scroll) return;
      intent.current = null;
      if (scroll.kind === 'bottom') {
        node.scrollTop = node.scrollHeight;
        return;
      }
      const row = rowsOf(node).find((item) => item.dataset.messageId === scroll.id);
      if (!row) return;
      const offset = row.getBoundingClientRect().top - node.getBoundingClientRect().top;
      node.scrollTop += offset - (scroll.kind === 'preserve' ? scroll.offset : 8);
      if (scroll.kind === 'message') {
        if (scroll.focus) row.focus({ preventScroll: true });
        const rect = row.getBoundingClientRect();
        const bounds = node.getBoundingClientRect();
        if (bounds.height > 0 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1)
          scroll.didReveal?.();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [window]);

  useLayoutEffect(() => {
    const target = focusAfterDrop.current;
    if (target === undefined) return;
    focusAfterDrop.current = undefined;
    const node = viewport.current;
    if (!node) return;
    // 删除成功后确认框与整行一起卸载，origin.isConnected 为 false，焦点会掉到 body。
    // 用 drop 已选定的相邻锚点接住焦点：article 是 tabIndex=-1 的 programmatic 目标，
    // 不新增自然 Tab 停止点；窗口被删空时退回消息 log。preventScroll 保持 preserve 滚动意图。
    const row =
      target === null ? undefined : rowsOf(node).find((item) => item.dataset.messageId === target);
    (row ?? node).focus({ preventScroll: true });
  }, [window]);

  useEffect(() => {
    const node = viewport.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    let previousHeight = node.clientHeight;
    const observer = new ResizeObserver(() => {
      const height = node.clientHeight;
      // When the composer grows, follow the latest message only if the reader was already there.
      if (
        height < previousHeight &&
        !current.current?.hasNewer &&
        node.scrollHeight - previousHeight - node.scrollTop <= 2
      ) {
        node.scrollTop = node.scrollHeight;
      }
      previousHeight = height;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [accessLost]);

  const load = useCallback(
    async (mode: FeedMode, anchorId?: string, didReveal?: () => void) => {
      if (busy.current) return;
      const previous = current.current;
      if (mode === 'unread' && anchorId && previous?.messages.some((row) => row.id === anchorId)) {
        lastFailed.current = null;
        commit({ ...previous }, { kind: 'message', id: anchorId, didReveal });
        return;
      }
      // 续页真正使用的锚点：若该消息在响应前被本人删除，404 属于已知良性旧请求。
      const requestAnchor =
        mode === 'history'
          ? previous?.messages[0]?.id
          : mode === 'newer'
            ? previous?.messages.at(-1)?.id
            : undefined;
      busy.current = true;
      const version = ++requestVersion.current;
      setActivity(mode);
      setError(null);
      if (mode === 'latest' || mode === 'anchor') setAnchorMissing(false);
      try {
        const page = await request((token, signal) =>
          readMessages(
            topicId,
            {
              before: mode === 'history' ? requestAnchor : undefined,
              after: mode === 'newer' ? requestAnchor : undefined,
              start: mode === 'unread' || mode === 'anchor' ? anchorId : undefined,
            },
            token,
            signal,
          ),
        );
        if (!alive.current || version !== requestVersion.current) return;
        lastFailed.current = null;
        const messages = withoutDropped(page.messages);
        if (mode === 'anchor' && anchorId && !messages.some((row) => row.id === anchorId)) {
          setAnchorMissing(true);
          return;
        }
        setConnectionLost(false);
        denied.current = false;
        setAccessLost(false);
        if (mode === 'history' && previous) {
          const node = viewport.current;
          const bounds = node?.getBoundingClientRect();
          const first =
            node &&
            bounds &&
            rowsOf(node).find((row) => row.getBoundingClientRect().bottom > bounds.top);
          const id = first?.dataset.messageId;
          const keep =
            id && first && bounds
              ? {
                  kind: 'preserve' as const,
                  id,
                  offset: first.getBoundingClientRect().top - bounds.top,
                }
              : undefined;
          commit(
            {
              ...previous,
              hasBefore: page.hasMore,
              messages: withoutDropped(mergeMessages(page.messages, previous.messages)),
            },
            keep,
          );
        } else if (mode === 'newer' && previous) {
          commit({
            ...previous,
            hasNewer: page.hasMore,
            messages: withoutDropped(mergeMessages(previous.messages, page.messages)),
          });
        } else if ((mode === 'unread' || mode === 'anchor') && anchorId) {
          commit(
            { messages, hasBefore: true, hasNewer: page.hasMore, pending: 0 },
            { kind: 'message', id: anchorId, didReveal, focus: mode === 'anchor' },
          );
        } else {
          commit(
            {
              messages: withoutDropped(page.messages),
              hasBefore: page.hasMore,
              hasNewer: false,
              pending: 0,
            },
            { kind: 'bottom' },
          );
        }
      } catch (cause) {
        if (!alive.current || version !== requestVersion.current) return;
        // 本人在请求途中删掉了锚点：只有消息级 404 才是预期结果，drop() 已负责清理旧错误。
        if (requestAnchor && dropped.current.has(requestAnchor) && staleAnchorError(cause)) return;
        lastFailed.current = { mode, anchorId, didReveal };
        if (mode === 'anchor' && staleAnchorError(cause)) {
          setAnchorMissing(true);
          return;
        }
        if (accessError(cause)) {
          denied.current = true;
          setAccessLost(true);
        }
        setError(roomError(cause, uiText('topics.readMessagesFailed')));
      } finally {
        if (alive.current && version === requestVersion.current) {
          busy.current = false;
          setActivity(null);
        }
      }
    },
    [commit, request, topicId, withoutDropped],
  );

  const retryFailed = useCallback(() => {
    const failed = lastFailed.current;
    if (failed) void load(failed.mode, failed.anchorId, failed.didReveal);
    else void load('latest');
  }, [load]);

  useEffect(() => {
    alive.current = true;
    void load(initialMessageId ? 'anchor' : 'latest', initialMessageId);
    return () => {
      alive.current = false;
      requestVersion.current++;
      busy.current = false;
      pollPending.current = false;
    };
  }, [initialMessageId, load]);

  const poll = useCallback(async () => {
    const previous = current.current;
    if (
      !previous ||
      denied.current ||
      busy.current ||
      previous.hasNewer ||
      pollPending.current ||
      document.visibilityState === 'hidden'
    )
      return;
    const version = requestVersion.current;
    const after = previous.messages.at(-1)?.id;
    pollPending.current = true;
    try {
      const page = await request((token, signal) =>
        readMessages(topicId, { after }, token, signal),
      );
      if (!alive.current || version !== requestVersion.current) return;
      setConnectionLost(false);
      const live = current.current;
      if (!live || !page.messages.length) return;
      const messages = withoutDropped(mergeMessages(live.messages, page.messages));
      const added = messages.length - live.messages.length;
      if (!added) return;
      const follows = nearBottom(viewport.current);
      commit(
        {
          messages,
          hasBefore: after ? live.hasBefore : page.hasMore,
          hasNewer: false,
          pending: follows ? 0 : live.pending + added,
        },
        follows ? { kind: 'bottom' } : undefined,
      );
    } catch (cause) {
      if (alive.current && version === requestVersion.current) {
        // 删除末条后，用旧锚点发出的在途轮询会得到消息级 404；窗口已换到相邻锚点，不能判为连接失效。
        if (after && dropped.current.has(after) && staleAnchorError(cause)) return;
        if (roomError(cause, uiText('topics.updateFailed'))) {
          // 过期、软删或失去访问的游标并不清空历史，点「跳到最新」重新建立窗口。
          setConnectionLost(true);
          if (accessError(cause)) {
            denied.current = true;
            setAccessLost(true);
          }
        }
      }
    } finally {
      pollPending.current = false;
    }
  }, [commit, request, topicId, withoutDropped]);

  useEffect(() => {
    const timer = setInterval(() => void poll(), POLL_INTERVAL);
    document.addEventListener('visibilitychange', poll);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [poll]);

  function clearPendingAtBottom() {
    const feed = current.current;
    if (feed?.pending && nearBottom(viewport.current)) commit({ ...feed, pending: 0 });
  }

  /**
   * 本地移除一条已成功软删的消息（只由本人删除成功后调用）。
   * 删除末条后 `after` 必须立即指向相邻消息，否则下一轮轮询会拿已删 ID 当游标；
   * 移除前记录相邻行的视口偏移，提交后由 preserve 意图恢复阅读位置。
   * 服务端软删可能早于 DELETE 回执被在途轮询/续页观察到，这里兜底清掉由已删锚点引起的瞬时错误。
   */
  const drop = useCallback(
    (id: string) => {
      dropped.current.add(id);
      setConnectionLost(false);
      setError(null);
      const feed = current.current;
      if (!feed) return;
      const index = feed.messages.findIndex((row) => row.id === id);
      if (index < 0) return;
      const anchor = feed.messages[index + 1] ?? feed.messages[index - 1];
      const node = viewport.current;
      const bound = node?.getBoundingClientRect();
      const row =
        node && bound && anchor
          ? rowsOf(node).find((item) => item.dataset.messageId === anchor.id)
          : undefined;
      const keep =
        row && bound && anchor
          ? {
              kind: 'preserve' as const,
              id: anchor.id,
              offset: row.getBoundingClientRect().top - bound.top,
            }
          : undefined;
      // 焦点同样跟着锚点走；没有相邻消息时交给渲染后的空窗口（消息 log）。
      focusAfterDrop.current = anchor?.id ?? null;
      commit({ ...feed, messages: feed.messages.filter((item) => item.id !== id) }, keep);
    },
    [commit],
  );

  function jumpToLatest() {
    const feed = current.current;
    if (!feed || feed.hasNewer || connectionLost) void load('latest');
    else commit({ ...feed, pending: 0 }, { kind: 'bottom' });
  }

  return {
    window,
    viewport,
    activity,
    error,
    anchorMissing,
    accessLost,
    connectionLost,
    load,
    retryFailed,
    poll,
    jumpToLatest,
    clearPendingAtBottom,
    drop,
  };
}
