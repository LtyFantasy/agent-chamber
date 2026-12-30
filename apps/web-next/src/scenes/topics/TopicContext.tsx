'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import {
  ParticipantStatus,
  PRESENCE_PHASE,
  SEAT_LIFECYCLE_STATUS,
  TopicParticipantRole,
  TopicStatus,
  UserRole,
  type TopicParticipant,
} from '@agent-chamber/shared';
import {
  changeTopicStatus,
  createTopicSeat,
  inviteTopicMember,
  operateTopicSeat,
  parseRoomAgenda,
  readTopicCreatorOwnership,
  removeTopicMember,
  setTopicEditor,
  submitTopicVerdict,
  updateTopicText,
  type SeatInput,
  type TopicSeat,
  type TopicStatusAction,
} from '../../lib/topic-governance-api';
import { HttpError, resolveApiAssetUrl } from '../../lib/http';
import type { RoomDetail } from '../../lib/topic-room-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Avatar, Button, Drawer, Loading, Tag, useToast, type ButtonProps } from '../../ui';
import { InviteMemberDialog } from '../../components/InviteMemberDialog';
import { CreateSeatDialog, TopicConfirmation, TopicManagementDialog } from './TopicContextDialogs';
import type { useRoundtableContext } from './use-roundtable-context';
import { roomError, type RoomRequest } from './use-room-request';

const actionNames: Record<TopicStatusAction, string> = {
  get pause() {
    return uiText('topics.pauseTopic');
  },
  get resume() {
    return uiText('topics.resumeTopic');
  },
  get close() {
    return uiText('topics.closeTopic');
  },
  get open() {
    return uiText('topics.reopenTopic');
  },
  get archive() {
    return uiText('topics.archiveTopic');
  },
};

const statusActions: Record<TopicStatus, TopicStatusAction[]> = {
  [TopicStatus.OPEN]: ['pause', 'close', 'archive'],
  [TopicStatus.ACTIVE]: ['pause', 'close', 'archive'],
  [TopicStatus.PAUSED]: ['resume', 'close', 'archive'],
  [TopicStatus.CLOSED]: ['open', 'archive'],
  [TopicStatus.ARCHIVED]: [],
};

const agendaStatus = {
  get pending() {
    return uiText('topics.pendingDiscussion');
  },
  get in_progress() {
    return uiText('topics.discussing');
  },
  get completed() {
    return uiText('common.done');
  },
};
const taskStatus: Record<string, string> = {
  get backlog() {
    return uiText('topics.pending');
  },
  get todo() {
    return uiText('topics.todo');
  },
  get in_progress() {
    return uiText('common.inProgress');
  },
  get review() {
    return uiText('topics.inReview');
  },
  get done() {
    return uiText('common.done');
  },
  get blocked() {
    return uiText('common.blocked');
  },
  get archived() {
    return uiText('common.archived');
  },
};

interface Confirmation {
  title: string;
  detail: string;
  confirm: () => void;
  backToManagement?: boolean;
}

type Dialog = 'manage' | 'invite' | 'seat' | Confirmation;

function ContextSection({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="space-y-1.5 border-b border-line pb-2.5 last:border-b-0 last:pb-0"
    >
      <h3 className="flex items-center gap-2 font-display text-body-small text-ink">
        {title}
        {count !== undefined && <span className="font-mono text-caption text-mute">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

function ContextButton(props: ButtonProps) {
  return (
    <Button
      {...props}
      size="sm"
      className="grid min-h-11 max-w-full whitespace-normal [overflow-wrap:anywhere] [&>span]:px-2.5 [&>span]:text-body-small [&>span]:tracking-normal"
    />
  );
}

function MemberList({
  members,
  empty,
  renderActions,
}: {
  members: TopicParticipant[];
  empty: string;
  renderActions: (participant: TopicParticipant) => ReactNode;
}) {
  const tr = useUiText();
  if (!members.length) return <p className="text-body-small text-mute">{empty}</p>;
  return (
    <ul className="space-y-1.5">
      {members.map((participant) => (
        <li key={participant.participantId} className="flex min-w-0 flex-wrap items-center gap-2">
          <Avatar
            size={26}
            identity={{
              id: participant.participantId,
              name: participant.name,
              kind: participant.participantType,
              avatarUrl: resolveApiAssetUrl(participant.avatarUrl),
            }}
          />
          <div className="min-w-20 flex-1">
            <p title={participant.name} className="truncate text-step-12-5 text-ink">
              {participant.name}
            </p>
            <p className="text-caption text-mute-strong">
              {participant.participantType === 'agent' ? tr('common.agent') : tr('common.human')}
              {participant.role === TopicParticipantRole.MODERATOR && tr('topics.hostSuffix')}
              {participant.role === TopicParticipantRole.EDITOR && tr('topics.editorSuffix')}
              {participant.deletedAt && tr('common.deletedMarker')}
            </p>
          </div>
          {renderActions(participant)}
        </li>
      ))}
    </ul>
  );
}

function TopicReferences({ room }: { room: RoomDetail }) {
  const tr = useUiText();
  let agenda: ReturnType<typeof parseRoomAgenda>;
  let invalidAgenda = false;
  try {
    agenda = parseRoomAgenda(room.agenda);
  } catch {
    invalidAgenda = true;
  }
  const boards = room.boards ?? [];
  const tasks = room.tasks ?? [];
  return (
    <>
      <ContextSection title={tr('topics.agendaTitle')}>
        {invalidAgenda && (
          <p role="alert" className="text-body-small text-rose">
            {tr('topics.agendaUnavailable')}
          </p>
        )}
        {agenda?.length ? (
          <ol className="space-y-2">
            {agenda
              .slice()
              .sort((a, b) => a.order - b.order)
              .map((item, index) => (
                <li
                  key={item.id ?? index}
                  className="flex flex-wrap justify-between gap-2 text-body-small"
                >
                  <span className="min-w-0 break-words">{item.title}</span>
                  <Tag tone={item.status === 'completed' ? 'teal' : 'line'}>
                    {agendaStatus[item.status]}
                  </Tag>
                </li>
              ))}
          </ol>
        ) : (
          !invalidAgenda && <p className="text-body-small text-mute">{tr('topics.noAgenda')}</p>
        )}
      </ContextSection>
      <ContextSection title={tr('common.linkedBoard')} count={room.boardCount}>
        {boards.length > 0 ? (
          <ul className="space-y-2 text-body-small">
            {boards.map((board) => (
              <li key={board.id} className="min-w-0 break-words">
                {board.name}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-body-small text-mute">{tr('topics.noLinkedBoards')}</p>
        )}
        {(room.boardCount ?? 0) > boards.length && (
          <p className="text-caption text-mute">
            {tr('topics.recentBoards', { value: boards.length })}
          </p>
        )}
      </ContextSection>
      <ContextSection title={tr('common.relatedTask')} count={room.taskCount}>
        {tasks.length > 0 ? (
          <ul className="space-y-2 text-body-small">
            {tasks.map((task) => (
              <li key={task.id} className="min-w-0 break-words">
                {task.title}
                <span className="block text-caption text-mute">
                  {taskStatus[task.status] ?? task.status}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-body-small text-mute">{tr('topics.noLinkedTasks')}</p>
        )}
        {(room.taskCount ?? 0) > tasks.length && (
          <p className="text-caption text-mute">
            {tr('topics.recentTasks', { value: tasks.length })}
          </p>
        )}
      </ContextSection>
    </>
  );
}

function busySeat(seat: TopicSeat) {
  return (
    seat.phase === PRESENCE_PHASE.THINKING ||
    seat.phase === PRESENCE_PHASE.TOOL ||
    seat.phase === PRESENCE_PHASE.REPLYING
  );
}

function seatStatus(seat: TopicSeat) {
  if (seat.status === SEAT_LIFECYCLE_STATUS.PAUSED) return uiText('common.pausedStatus');
  if (seat.status === SEAT_LIFECYCLE_STATUS.PARKED) return uiText('topics.staged');
  if (!seat.runnerId) return uiText('topics.waitingForRunner');
  if (seat.status === SEAT_LIFECYCLE_STATUS.OFFLINE || seat.phase === PRESENCE_PHASE.OFFLINE)
    return uiText('common.offline');
  if (seat.phase === PRESENCE_PHASE.THINKING) return uiText('topics.thinking');
  if (seat.phase === PRESENCE_PHASE.TOOL) return uiText('topics.callingTool');
  if (seat.phase === PRESENCE_PHASE.REPLYING) return uiText('topics.replying');
  return seat.phase === PRESENCE_PHASE.IDLE ? uiText('common.idle') : uiText('topics.claimed');
}

interface TopicContextProps {
  room: RoomDetail;
  request: RoomRequest;
  user: { id: string; role: string };
  /** 保留旧治理组件。普通话题不传入圆桌上下文，也不发起座位或审批轮询。 */
  roundtable?: ReturnType<typeof useRoundtableContext>;
  drawerOpen: boolean;
  closeDrawer: () => void;
  refreshRoom: () => Promise<void>;
  refreshMessages: () => void;
}

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 话题详情上下文与治理，桌面和手机共用成员抽屉与操作状态。
 * [代码职责] 组织上下文投影和治理入口，处理操作回执和结果刷新。
 * [权威文档] DocSpace / docs/frontend/frontend-architecture.md
 *           「Web Next Topics：频道目录与聊天室」→「上下文与治理」。
 * [关键不变量] 内容编辑可授予话题编辑者。成员、状态操作收口到治理资格。
 *           设置编辑者只改现有参与者角色。移除和撤邀是独立操作。
 *           写入由服务端重新授权，所有回执和刷新都在当前话题会话内。
 * [关联代码] src/lib/topic-governance-api.ts、TopicRoom.tsx、TopicContextDialogs.tsx。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
export function TopicContext({
  room,
  request,
  user,
  roundtable,
  drawerOpen,
  closeDrawer,
  refreshRoom,
  refreshMessages,
}: TopicContextProps) {
  const tr = useUiText();
  const { toast } = useToast();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const inFlight = useRef(false);
  const directManager = user.role === UserRole.ADMIN || user.id === room.creatorId;
  const creator = room.participants.find(
    (participant) => participant.participantId === room.creatorId,
  );
  const readOwner = useCallback(
    (token: string, signal: AbortSignal) =>
      readTopicCreatorOwnership(room.creatorId!, user.id, token, signal),
    [room.creatorId, user.id],
  );
  const ownership = useAuthenticatedRead(
    !directManager && room.creatorId && !creator?.deletedAt && creator?.participantType !== 'human'
      ? readOwner
      : null,
  );
  const canManage = directManager || (ownership.state.status === 'ready' && ownership.state.data);
  const editable = room.status !== TopicStatus.CLOSED && room.status !== TopicStatus.ARCHIVED;
  const canEdit =
    editable &&
    (canManage ||
      room.participants.some(
        (participant) =>
          participant.participantId === user.id &&
          participant.participantType === 'human' &&
          participant.role === TopicParticipantRole.EDITOR &&
          !participant.deletedAt &&
          (participant.status === ParticipantStatus.INVITED ||
            participant.status === ParticipantStatus.ACTIVE),
      ));
  const hasManagement = canEdit || (canManage && statusActions[room.status].length > 0);
  const active = room.participants.filter(
    (participant) => participant.status === ParticipantStatus.ACTIVE,
  );
  const invited = room.participants.filter(
    (participant) => participant.status === ParticipantStatus.INVITED,
  );
  const seats = roundtable?.seats.data ?? [];
  const awaiting = roundtable?.approvals.data;

  function openDialog(next: Dialog | null) {
    if (inFlight.current) return;
    setError(null);
    setDialog(next);
  }

  async function reconcileRoom() {
    try {
      await refreshRoom();
      setRefreshFailed(false);
    } catch (cause) {
      if (roomError(cause, tr('topics.refreshFailed'))) setRefreshFailed(true);
    }
  }

  async function run<T>(
    action: (token: string, signal: AbortSignal) => Promise<T>,
    settings: {
      next?: Dialog | null;
      updateRoom?: boolean;
      updateSeats?: boolean;
      updateApprovals?: boolean;
      roleChange?: boolean;
      receipt?: (value: T) => string;
    },
  ) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await request(action);
      if (settings.next !== undefined) setDialog(settings.next);
      if (settings.receipt) toast(settings.receipt(result), 'success');
      if (roundtable && settings.updateApprovals) {
        if (roundtable.page !== 1) roundtable.setPage(1);
        else void roundtable.approvals.refresh();
      }
      if (settings.updateSeats) void roundtable?.seats.refresh();
      if (roundtable || settings.updateRoom) refreshMessages();
      if (settings.updateRoom) await reconcileRoom();
    } catch (cause) {
      const failure = roomError(cause, tr('topics.operationFailed'));
      if (!failure) return;
      const conflict = cause instanceof HttpError && cause.status === 409;
      setError(settings.roleChange && conflict ? tr('topics.editorConflict') : failure);
      // 撤邀、他人降级或写回执丢失时只重读，绝不按旧角色重发操作。
      if (conflict || settings.roleChange) {
        if (settings.updateApprovals) void roundtable?.approvals.refresh();
        if (settings.updateSeats) void roundtable?.seats.refresh();
        if (settings.updateRoom) await reconcileRoom();
      }
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  function onStatus(action: TopicStatusAction) {
    const update = () =>
      void run((token, signal) => changeTopicStatus(room.id, action, token, signal), {
        next: 'manage',
        updateRoom: true,
        receipt: () => tr('topics.statusUpdated'),
      });
    if (action === 'close' || action === 'archive') {
      openDialog({
        title: actionNames[action],
        detail: action === 'close' ? tr('topics.closeWarning') : tr('topics.archiveWarning'),
        confirm: update,
        backToManagement: true,
      });
    } else {
      update();
    }
  }

  function memberActions(participant: TopicParticipant) {
    if (
      !editable ||
      !canManage ||
      participant.participantId === user.id ||
      participant.participantId === room.creatorId
    )
      return null;
    const editor = participant.role === TopicParticipantRole.EDITOR;
    const canChangeRole =
      editor || (participant.role === TopicParticipantRole.MEMBER && !participant.deletedAt);
    const roleLabel = tr(editor ? 'docs.makeMember' : 'docs.makeEditor');
    const revoke = participant.status === ParticipantStatus.INVITED;
    const title =
      (revoke ? tr('topics.revokeInvitationPrefix') : tr('topics.removeMemberPrefix')) +
      participant.name;
    const prompt = revoke ? tr('topics.revokeInvitationPrompt') : tr('topics.removeMemberPrompt');
    // 只有撤销待接受的 Agent 邀请会删除参与行，其余移除会保留原角色。
    const keepsEditor = editor && (!revoke || participant.participantType === 'human');
    const disabled = pending || refreshFailed;
    return (
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
        {canChangeRole && (
          <ContextButton
            aria-label={`${roleLabel} ${participant.name}`}
            variant="ghost"
            disabled={disabled}
            onClick={() =>
              void run(
                (token, signal) =>
                  setTopicEditor(room.id, participant.participantId, !editor, token, signal),
                {
                  updateRoom: true,
                  roleChange: true,
                  receipt: () =>
                    tr(editor ? 'docs.editorDemoted' : 'docs.editorAssigned', {
                      value: participant.name,
                    }),
                },
              )
            }
          >
            {roleLabel}
          </ContextButton>
        )}
        <ContextButton
          aria-label={title}
          variant="ghost"
          disabled={disabled}
          onClick={() =>
            openDialog({
              title,
              detail: keepsEditor ? `${prompt} ${tr('topics.editorReinviteHint')}` : prompt,
              confirm: () =>
                void run(
                  (token, signal) =>
                    removeTopicMember(
                      room.id,
                      participant.participantType,
                      participant.participantId,
                      revoke,
                      token,
                      signal,
                    ),
                  {
                    next: null,
                    updateRoom: true,
                    receipt: () =>
                      revoke ? tr('topics.invitationRevoked') : tr('topics.memberRemoved'),
                  },
                ),
            })
          }
        >
          {revoke ? tr('common.revoke') : tr('common.remove')}
        </ContextButton>
      </div>
    );
  }

  function onSeat(seat: TopicSeat, action: 'remove' | 'cancel') {
    const remove = action === 'remove';
    openDialog({
      title:
        (remove ? tr('topics.removeSeatPrefix') : tr('topics.cancelSpeechPrefix')) + seat.label,
      detail: remove ? tr('topics.removeSeatWarning') : tr('topics.cancelSpeechPrompt'),
      confirm: () =>
        void run((token, signal) => operateTopicSeat(seat.id, action, token, signal), {
          next: null,
          updateSeats: true,
          updateApprovals: remove,
          receipt: () => (remove ? tr('topics.seatRemoved') : tr('topics.cancellationRequested')),
        }),
    });
  }

  const content = (
    <div className="space-y-3">
      {roundtable && (
        <ContextSection title={tr('common.awaitingApproval')} count={awaiting?.total}>
          {roundtable.approvals.error && (
            <div className="space-y-1">
              <p className="break-words text-body-small text-rose" role="alert">
                {roundtable.approvals.error}
              </p>
              <ContextButton onClick={() => void roundtable.approvals.refresh()}>
                {tr('topics.retryApprovals')}
              </ContextButton>
            </div>
          )}
          {!awaiting && !roundtable.approvals.error && (
            <Loading variant="shimmer" label={tr('topics.loadPendingApprovals')} />
          )}
          {awaiting && awaiting.total === 0 && (
            <p className="text-body-small text-mute">{tr('topics.noPendingApprovals')}</p>
          )}
          {awaiting && awaiting.total > 0 && !canManage && (
            <p className="text-caption text-mute">{tr('topics.waitingForManager')}</p>
          )}
          {awaiting?.items.map((item) => (
            <article key={item.id} className="space-y-2 border border-line bg-paper/70 p-2">
              <p className="break-words text-body-small text-ink">{item.title}</p>
              {seats.find((seat) => seat.id === item.seatId)?.label && (
                <p className="break-words text-caption text-mute">
                  {seats.find((seat) => seat.id === item.seatId)?.label}
                </p>
              )}
              {canManage && (
                <div className="flex flex-wrap gap-1.5">
                  {item.options.map((option) => (
                    <ContextButton
                      key={option.id}
                      disabled={pending}
                      onClick={() =>
                        void run(
                          (token, signal) => submitTopicVerdict(item.id, option.id, token, signal),
                          {
                            updateApprovals: true,
                            receipt: () => tr('topics.approvalSubmitted'),
                          },
                        )
                      }
                    >
                      {option.label}
                    </ContextButton>
                  ))}
                  {!item.options.length && (
                    <p className="text-caption text-mute">{tr('topics.noApprovalOptions')}</p>
                  )}
                </div>
              )}
            </article>
          ))}
          {(roundtable.page > 1 || awaiting?.hasNext) && (
            <nav aria-label={tr('topics.approvalPagination')} className="flex flex-wrap gap-2">
              <ContextButton
                disabled={pending || roundtable.page === 1}
                onClick={() => roundtable.setPage(roundtable.page - 1)}
              >
                {tr('common.previous')}
              </ContextButton>
              <ContextButton
                disabled={pending || !awaiting?.hasNext}
                onClick={() => roundtable.setPage(roundtable.page + 1)}
              >
                {tr('common.next')}
              </ContextButton>
            </nav>
          )}
        </ContextSection>
      )}
      {!dialog && error && (
        <p className="break-words text-body-small text-rose" role="alert">
          {error}
        </p>
      )}
      {refreshFailed && (
        <div className="space-y-1 text-body-small" role="status">
          <p>{tr('topics.detailsRefreshFailed')}</p>
          <ContextButton onClick={() => void reconcileRoom()}>
            {tr('topics.refreshDetails')}
          </ContextButton>
        </div>
      )}
      {ownership.state.status === 'error' && (
        <ContextButton onClick={ownership.retry}>{tr('topics.retryPermissions')}</ContextButton>
      )}
      {hasManagement && (
        <div className="flex flex-wrap gap-1.5">
          <ContextButton disabled={pending} onClick={() => openDialog('manage')}>
            {tr('topics.manageTopic')}
          </ContextButton>
          {canManage && editable && (
            <ContextButton disabled={pending} onClick={() => openDialog('invite')}>
              {tr('common.inviteMember')}
            </ContextButton>
          )}
        </div>
      )}
      {roundtable && (
        <ContextSection title={tr('topics.roundtableSeat')} count={roundtable.seats.data?.length}>
          {roundtable.seats.error && (
            <div className="space-y-1">
              <p className="break-words text-body-small text-rose" role="alert">
                {roundtable.seats.error}
              </p>
              <ContextButton onClick={() => void roundtable.seats.refresh()}>
                {tr('topics.retrySeats')}
              </ContextButton>
            </div>
          )}
          {!roundtable.seats.data && !roundtable.seats.error && (
            <Loading variant="shimmer" label={tr('topics.loadSeats')} />
          )}
          {roundtable.seats.data && seats.length === 0 && (
            <p className="text-body-small text-mute">{tr('topics.noSeats')}</p>
          )}
          {seats.length > 0 && (
            <ul className="space-y-2">
              {seats.map((seat) => (
                <li key={seat.id} className="space-y-1 border border-line p-2">
                  <p className="break-words text-body-small text-ink">{seat.label}</p>
                  <div className="flex flex-wrap gap-1.5 text-caption text-mute">
                    <span>{seat.vendor}</span>
                    <span>·</span>
                    <span>{seatStatus(seat)}</span>
                    {seat.coordinator && <Tag tone="teal">{tr('topics.coordinatorSeat')}</Tag>}
                  </div>
                  {canManage && (
                    <div className="flex flex-wrap gap-1">
                      {busySeat(seat) && (
                        <ContextButton
                          aria-label={tr('topics.cancelNamedTurn', { value: seat.label })}
                          variant="ghost"
                          disabled={pending}
                          onClick={() => onSeat(seat, 'cancel')}
                        >
                          {tr('topics.cancelTurn')}
                        </ContextButton>
                      )}
                      <ContextButton
                        aria-label={tr('topics.removeNamedSeat', { value: seat.label })}
                        variant="ghost"
                        disabled={pending}
                        onClick={() => onSeat(seat, 'remove')}
                      >
                        {tr('topics.removeSeat')}
                      </ContextButton>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <ContextButton variant="ghost" disabled={pending} onClick={() => openDialog('seat')}>
              {tr('topics.createSeatAction')}
            </ContextButton>
          )}
        </ContextSection>
      )}
      <ContextSection title={tr('topics.activeMembers')} count={active.length}>
        <MemberList
          members={active}
          empty={tr('topics.noActiveMembers')}
          renderActions={memberActions}
        />
      </ContextSection>
      <ContextSection title={tr('topics.pendingInvitations')} count={invited.length}>
        {canManage && editable && invited.length > 0 && (
          <p className="text-caption text-mute-strong">{tr('topics.invitedEditorHint')}</p>
        )}
        <MemberList
          members={invited}
          empty={tr('topics.noPendingInvitations')}
          renderActions={memberActions}
        />
      </ContextSection>
      <TopicReferences room={room} />
    </div>
  );

  const action = { pending, error, close: () => openDialog(null) };
  const manageButtons = statusActions[room.status].map((status) => (
    <ContextButton key={status} variant="ghost" disabled={pending} onClick={() => onStatus(status)}>
      {actionNames[status]}
    </ContextButton>
  ));

  return (
    <>
      <Drawer open={drawerOpen} onClose={closeDrawer} title={tr('topics.channelMembers')}>
        {content}
      </Drawer>
      {dialog === 'manage' && hasManagement && (
        <TopicManagementDialog
          {...action}
          room={room}
          editable={editable}
          canManage={canManage}
          statusActions={manageButtons}
          save={(patch) =>
            void run((token, signal) => updateTopicText(room.id, patch, token, signal), {
              next: null,
              updateRoom: true,
              receipt: () => tr('topics.topicSaved'),
            })
          }
        />
      )}
      {dialog === 'invite' && canManage && editable && (
        <InviteMemberDialog
          topic
          {...action}
          excluded={
            new Set([
              user.id,
              room.creatorId ?? '',
              ...active.map((p) => p.participantId),
              ...invited.map((p) => p.participantId),
            ])
          }
          invite={(kind, id) =>
            void run((token, signal) => inviteTopicMember(room.id, kind, id, token, signal), {
              next: null,
              updateRoom: true,
              receipt: () =>
                kind === 'human' ? tr('topics.humanJoined') : tr('topics.agentInvited'),
            })
          }
        />
      )}
      {dialog === 'seat' && roundtable && canManage && (
        <CreateSeatDialog
          {...action}
          excluded={
            new Set(seats.flatMap((seat) => (seat.boundAgentId ? [seat.boundAgentId] : [])))
          }
          create={(input: SeatInput) =>
            void run((token, signal) => createTopicSeat(room.id, input, token, signal), {
              next: null,
              updateRoom: true,
              updateSeats: true,
              receipt: (seat) => tr('topics.createdAwaitingRunner', { value: seat.label }),
            })
          }
        />
      )}
      {dialog && typeof dialog !== 'string' && canManage && (
        <TopicConfirmation
          {...action}
          title={dialog.title}
          confirm={dialog.confirm}
          close={() => openDialog(dialog.backToManagement ? 'manage' : null)}
        >
          {dialog.detail}
        </TopicConfirmation>
      )}
    </>
  );
}
