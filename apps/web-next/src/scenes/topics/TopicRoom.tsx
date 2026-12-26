'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Fragment, useCallback, useRef, useState } from 'react';
import { ParticipantStatus, TopicStatus, UserRole, Visibility } from '@agent-chamber/shared';
import { clsx } from 'clsx';
import { useAuth } from '../../components/auth/AuthProvider';
import { PageBack } from '../../components/PageBack';
import {
  topicDetailHref,
  topicDirectoryHref,
  type TopicDirectoryQuery,
} from '../../lib/topic-routes';
import { readTopicList, readTopicUnread } from '../../lib/topics-api';
import {
  joinRoom,
  markRoomRead,
  readRoom,
  readRoomUnread,
  type RoomDetail,
} from '../../lib/topic-room-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Drawer, EmptyState, ErrorState, Icon, Loading, Panel } from '../../ui';
import { TopicComposer } from './TopicComposer';
import { TopicContext } from './TopicContext';
import { roomDay, TopicMessage } from './TopicMessage';
import { roomError, useRoomRequest } from './use-room-request';
import { useTopicFeed, visibleMessageId } from './use-topic-feed';

interface RoomProps {
  topicId: string;
  directoryQuery: TopicDirectoryQuery;
  initialMessageId?: string;
}
type RoomUser = NonNullable<ReturnType<typeof useAuth>['user']>;
const ROOM_MISSING = '话题不存在或无法访问。';
/** 各宽度共用同一组触发器，抽屉打开期间跨断点也能归还焦点。 */
const ROOM_DRAWERS = [
  { id: 'channels', icon: 'list', label: '频道', action: '切换频道' },
  { id: 'members', icon: 'users', label: '成员', action: '查看成员' },
] as const;

function useChannelRail(revision: number) {
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readTopicList(token, { mine: true, pageSize: 30 }, signal),
    [],
  );
  return {
    channels: useAuthenticatedRead(read),
    unread: useAuthenticatedRead(readTopicUnread, revision),
  };
}

function ChannelRail({
  room,
  query,
  rail,
  onNavigate,
}: {
  room: RoomDetail;
  query: TopicDirectoryQuery;
  rail: ReturnType<typeof useChannelRail>;
  onNavigate?: () => void;
}) {
  const { channels, unread } = rail;
  const rows = channels.state.status === 'ready' ? channels.state.data.items : [];
  const counts = new Map(
    unread.state.status === 'ready'
      ? unread.state.data.map((item) => [item.topicId, item.unreadCount])
      : [],
  );
  function channel(id: string, title: string) {
    const count = counts.get(id);
    const active = id === room.id;
    return (
      <Link
        key={id}
        href={topicDetailHref(id, query)}
        prefetch={false}
        aria-current={active ? 'page' : undefined}
        title={title}
        onClick={onNavigate}
        className={clsx(
          'flex min-h-11 items-center gap-2 border-l px-2 py-1 text-step-12-5 hover:bg-teal/10 xl:min-h-8',
          active ? 'border-teal bg-teal/10 text-ink' : 'border-transparent text-ink2',
        )}
      >
        <span aria-hidden="true" className="font-mono text-teal-d">
          #
        </span>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {count !== undefined && (
          <span
            className="shrink-0 font-mono text-caption text-teal-d"
            aria-label={count + ' 条未读'}
          >
            {count}
          </span>
        )}
      </Link>
    );
  }
  return (
    <nav aria-label="参与的频道" className="space-y-1">
      {channel(room.id, room.title)}
      {rows.filter((row) => row.id !== room.id).map((row) => channel(row.id, row.title))}
      {channels.state.status === 'loading' && <Loading variant="shimmer" label="读取频道" />}
      {channels.state.status === 'error' && (
        <Button size="sm" onClick={channels.retry}>
          重试频道列表
        </Button>
      )}
      {channels.state.status === 'ready' && channels.state.data.hasNext && (
        <Link
          href={topicDirectoryHref({ view: 'mine', q: '', page: 1 })}
          className="inline-block px-2 py-2 text-caption text-teal-d hover:underline"
        >
          查看全部参与频道
        </Link>
      )}
    </nav>
  );
}

function RoomSession({
  initialRoom,
  directoryQuery,
  initialMessageId,
  user,
}: {
  initialRoom: RoomDetail;
  directoryQuery: TopicDirectoryQuery;
  initialMessageId?: string;
  user: RoomUser;
}) {
  const [room, setRoom] = useState(initialRoom);
  const router = useRouter();
  const [drawer, setDrawer] = useState<(typeof ROOM_DRAWERS)[number]['id'] | null>(null);
  const [unreadRevision, setUnreadRevision] = useState(0);
  const [markFailure, setMarkFailure] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinFailure, setJoinFailure] = useState<string | null>(null);
  const markPending = useRef(false);
  const lastMarked = useRef<string | undefined>(undefined);
  const joinPending = useRef(false);
  const roomRead = useRef(0);
  const request = useRoomRequest();
  const topicId = room.id;
  const membership = room.participants.find((p) => p.participantId === user.id && !p.deletedAt);
  const mayMark =
    membership?.status === ParticipantStatus.ACTIVE ||
    membership?.status === ParticipantStatus.INVITED;
  const needsJoin =
    room.visibility === Visibility.PRIVATE &&
    membership?.status === ParticipantStatus.INVITED &&
    user.role !== UserRole.ADMIN;
  const writable = room.status === TopicStatus.ACTIVE || room.status === TopicStatus.OPEN;
  const feed = useTopicFeed(topicId, request, initialMessageId);
  const rail = useChannelRail(unreadRevision);
  const unread = useCallback(
    (token: string, signal: AbortSignal) => readRoomUnread(topicId, token, signal),
    [topicId],
  );
  const unreadState = useAuthenticatedRead(mayMark ? unread : null, unreadRevision);
  const summary = unreadState.state.status === 'ready' ? unreadState.state.data : undefined;
  const mentionTargets = room.participants
    .filter((p) => !p.deletedAt && p.status !== ParticipantStatus.LEFT)
    .map((p) => p.name);
  const messages = feed.window?.messages ?? [];

  function openLatest() {
    if (initialMessageId) {
      router.replace(topicDetailHref(topicId, directoryQuery), { scroll: false });
      return;
    }
    feed.jumpToLatest();
  }

  async function refreshRoom() {
    const sequence = ++roomRead.current;
    const detail = await request((token, signal) => readRoom(topicId, token, signal));
    if (sequence === roomRead.current) setRoom(detail);
  }

  async function mark(id: string | undefined) {
    if (
      !mayMark ||
      !id ||
      markPending.current ||
      lastMarked.current === id ||
      document.visibilityState === 'hidden'
    )
      return;
    markPending.current = true;
    setMarkFailure(null);
    try {
      await request((token, signal) => markRoomRead(topicId, id, token, signal));
      lastMarked.current = id;
      setUnreadRevision((rev) => rev + 1);
    } catch (error) {
      setMarkFailure(roomError(error, '标记已读失败，可再试一次。'));
    } finally {
      markPending.current = false;
    }
  }

  async function join() {
    if (joinPending.current) return;
    joinPending.current = true;
    setJoining(true);
    setJoinFailure(null);
    try {
      await request((token, signal) => joinRoom(topicId, token, signal));
      await refreshRoom();
      setUnreadRevision((rev) => rev + 1);
    } catch (error) {
      setJoinFailure(roomError(error, '加入频道失败，可再试一次。'));
    } finally {
      joinPending.current = false;
      setJoining(false);
    }
  }

  function afterSend() {
    void feed.poll();
    setUnreadRevision((rev) => rev + 1);
    if (!membership) {
      void refreshRoom().catch(() => {});
    }
  }

  function revealUnread() {
    const id = summary?.firstId;
    if (!id) return;
    void feed.load('unread', id, () => {
      void mark(id);
    });
  }

  if (feed.accessLost)
    return (
      <section className="space-y-4">
        <div className="flex items-center gap-3">
          <PageBack href={topicDirectoryHref(directoryQuery)} label="返回频道目录" />
          <h1 className="font-display text-title text-ink">话题会话</h1>
        </div>
        <ErrorState title="无法打开话题" description={ROOM_MISSING} onRetry={feed.retryFailed} />
      </section>
    );

  return (
    <section
      aria-label="话题会话"
      className="flex h-[calc(100dvh-var(--spacing-header)-3rem)] min-h-80 min-w-0 flex-col gap-3 sm:h-[calc(100dvh-var(--spacing-header)-4rem)] sm:gap-4"
    >
      <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 sm:gap-3">
        <PageBack href={topicDirectoryHref(directoryQuery)} label="返回频道目录" />
        <div className="min-w-0 flex-1">
          <h1
            title={room.title}
            className="line-clamp-2 break-words font-display text-subtitle font-normal text-ink sm:truncate sm:text-title"
          >
            <span aria-hidden="true" className="mr-1 font-mono text-teal-d">
              #
            </span>
            {room.title}
          </h1>
          {room.description && (
            <p
              title={room.description}
              className="truncate text-caption text-mute sm:text-body-small"
            >
              {room.description}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-1 sm:gap-2">
          {ROOM_DRAWERS.map(({ id, icon, label, action }) => (
            <Button
              key={id}
              size="sm"
              aria-label={action}
              title={action}
              aria-haspopup="dialog"
              aria-expanded={drawer === id}
              onClick={() => setDrawer(id)}
              className="grid max-sm:size-11 max-sm:[&>span]:px-0 [&>span]:text-body-small [&>span]:tracking-normal"
            >
              <span className="flex items-center gap-2">
                <Icon name={icon} size={16} />
                <span className="hidden sm:inline">{label}</span>
              </span>
            </Button>
          ))}
        </div>
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 grid-rows-1">
        <Panel
          aria-label="消息与发言"
          className="relative min-h-0 min-w-0"
          bodyClass="flex h-full min-h-0 min-w-0 flex-col p-0"
        >
          {mayMark && !!messages.length && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-line bg-paper/80 px-2.5 py-1 sm:px-4">
              {summary && summary.count > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="查看未读"
                  icon="arrow"
                  disabled={!!feed.activity}
                  onClick={revealUnread}
                >
                  {summary.count} 条未读{summary.mentionsOnly ? ' · 提及我' : ''}
                </Button>
              ) : unreadState.state.status === 'error' ? (
                <Button size="sm" variant="ghost" onClick={unreadState.retry}>
                  重试未读摘要
                </Button>
              ) : (
                <span className="text-caption text-mute">消息记录</span>
              )}
              <Button
                size="sm"
                variant="ghost"
                icon="check"
                className="[&>span]:text-step-12 [&>span]:tracking-normal"
                onClick={() => void mark(visibleMessageId(feed.viewport.current))}
              >
                标记可见为已读
              </Button>
              {markFailure && (
                <p role="alert" className="basis-full text-caption text-rose">
                  {markFailure}
                </p>
              )}
            </div>
          )}
          <div
            ref={feed.viewport}
            tabIndex={0}
            role="log"
            aria-live="off"
            aria-label="消息记录"
            onScroll={feed.clearPendingAtBottom}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 [overflow-anchor:none] sm:px-5"
          >
            {feed.window?.hasBefore && (
              <div className="flex justify-center pt-3">
                <Button
                  size="sm"
                  variant="ghost"
                  icon="history"
                  loading={feed.activity === 'history'}
                  disabled={!!feed.activity && feed.activity !== 'history'}
                  onClick={() => void feed.load('history')}
                >
                  加载更早消息
                </Button>
              </div>
            )}
            {!feed.window && !feed.error && !feed.anchorMissing && (
              <div className="grid h-full place-items-center">
                <Loading label="读取消息" />
              </div>
            )}
            {feed.anchorMissing && (
              <div className="pt-3">
                <EmptyState
                  title="消息不存在或已删除"
                  description="这条消息不在当前话题中，或已经被删除。可以打开最新消息继续阅读。"
                  action={
                    <Button size="sm" icon="arrow" onClick={openLatest}>
                      打开最新消息
                    </Button>
                  }
                />
              </div>
            )}
            {feed.error && (
              <div className="pt-3">
                <ErrorState
                  title="消息读取失败"
                  description={feed.error}
                  onRetry={feed.retryFailed}
                />
              </div>
            )}
            {feed.window && !messages.length && (
              <EmptyState title="还没有消息" description="可以在这里发起讨论。" />
            )}
            {messages.map((message, index) => {
              const previous = messages[index - 1];
              const day = roomDay(message.createdAt);
              const startsDay = !previous || roomDay(previous.createdAt) !== day;
              const group =
                !startsDay &&
                previous.senderId === message.senderId &&
                previous.seatLabel === message.seatLabel &&
                previous.senderType === message.senderType &&
                previous.type === message.type &&
                new Date(message.createdAt).getTime() - new Date(previous.createdAt).getTime() <
                  4 * 60_000;
              return (
                <Fragment key={message.id}>
                  {startsDay && (
                    <div className="mt-4 flex items-center gap-3 text-caption text-mute">
                      <span className="h-px flex-1 bg-line" />
                      <time dateTime={message.createdAt} className="font-mono">
                        {day}
                      </time>
                      <span className="h-px flex-1 bg-line" />
                    </div>
                  )}
                  <TopicMessage
                    message={message}
                    group={group}
                    currentActorId={user.id}
                    request={request}
                    onDeleted={feed.drop}
                  />
                </Fragment>
              );
            })}
            {feed.window?.hasNewer && (
              <div className="pt-3 text-center">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void feed.load('newer')}
                  loading={feed.activity === 'newer'}
                >
                  加载后续消息
                </Button>
              </div>
            )}
          </div>
          {(feed.connectionLost || !!feed.window?.pending || feed.window?.hasNewer) && (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line bg-paper/90 px-3 py-1">
              <span role="status" className="text-caption text-teal-d">
                {feed.connectionLost
                  ? '消息更新暂不可用'
                  : feed.window?.pending
                    ? feed.window.pending + ' 条新消息'
                    : '还有较新的消息'}
              </span>
              <Button size="sm" variant="ghost" aria-label="跳到最新" onClick={openLatest}>
                跳到最新
              </Button>
            </div>
          )}
          {writable && !needsJoin ? (
            <TopicComposer
              topicId={topicId}
              mentionTargets={Array.from(new Set(mentionTargets))}
              request={request}
              onSent={afterSend}
            />
          ) : (
            <div className="shrink-0 border-t border-line bg-paper/90 p-3 text-body-small text-mute">
              {needsJoin && writable ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>接受邀请后可以发送消息。</span>
                  <Button size="sm" variant="primary" loading={joining} onClick={() => void join()}>
                    加入频道
                  </Button>
                  {joinFailure && (
                    <p role="alert" className="basis-full text-rose">
                      {joinFailure}
                    </p>
                  )}
                </div>
              ) : (
                '当前频道仅供阅读。'
              )}
            </div>
          )}
        </Panel>
        <TopicContext
          room={room}
          user={user}
          request={request}
          drawerOpen={drawer === 'members'}
          closeDrawer={() => setDrawer(null)}
          refreshRoom={refreshRoom}
          refreshMessages={() => void feed.poll()}
        />
      </div>
      <Drawer open={drawer === 'channels'} onClose={() => setDrawer(null)} title="频道列表">
        <ChannelRail
          room={room}
          query={directoryQuery}
          rail={rail}
          onNavigate={() => setDrawer(null)}
        />
      </Drawer>
    </section>
  );
}

/**
 * AGENT-CODE-HOOK — DocSpace / docs/frontend/frontend-architecture.md
 * 「Web Next Topics：频道目录与聊天室」→「聊天室与消息」。
 * 消息和输入独占单栏，频道与成员抽屉不重建会话或改变消息区宽度。
 * 详情确认可访问后才挂载会话，身份、话题或搜索 message anchor 变化销毁消息窗口、草稿和在途请求。
 * 搜索深链只定位，不自动已读；消息级 404/200 缺目标提供「打开最新消息」，并清除 URL message 后重建 latest。
 */
export default function TopicRoom({ topicId, directoryQuery, initialMessageId }: RoomProps) {
  const { status, user } = useAuth();
  const read = useCallback(
    (token: string, signal: AbortSignal) => readRoom(topicId, token, signal),
    [topicId],
  );
  const room = useAuthenticatedRead(read, 0, ROOM_MISSING);
  if (status === 'authenticated' && user && room.state.status === 'ready') {
    return (
      <RoomSession
        key={user.id + ':' + topicId + ':' + (initialMessageId ?? '')}
        initialRoom={room.state.data}
        directoryQuery={directoryQuery}
        initialMessageId={initialMessageId}
        user={user}
      />
    );
  }
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-3">
        <PageBack href={topicDirectoryHref(directoryQuery)} label="返回频道目录" />
        <h1 className="font-display text-title text-ink">话题会话</h1>
      </div>
      {room.state.status === 'error' ? (
        <ErrorState title="无法打开话题" description={room.state.message} onRetry={room.retry} />
      ) : (
        <Panel>
          <Loading label="读取话题" />
        </Panel>
      )}
    </section>
  );
}
