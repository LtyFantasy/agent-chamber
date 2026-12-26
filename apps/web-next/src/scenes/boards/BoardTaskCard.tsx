import { localFormatter, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useId } from 'react';
import { Priority, TaskStatus } from '@agent-chamber/shared';
import type { BoardTask, BoardWorkspace } from '../../lib/board-workspace-api';
import { Avatar, Icon, Tag } from '../../ui';
import { cn } from '../../utils/cn';

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  get [TaskStatus.BACKLOG]() {
    return uiText('boards.backlog');
  },
  get [TaskStatus.TODO]() {
    return uiText('boards.todo');
  },
  get [TaskStatus.IN_PROGRESS]() {
    return uiText('common.inProgress');
  },
  get [TaskStatus.REVIEW]() {
    return uiText('boards.inReview');
  },
  get [TaskStatus.DONE]() {
    return uiText('common.done');
  },
  get [TaskStatus.BLOCKED]() {
    return uiText('boards.blocked');
  },
  get [TaskStatus.ARCHIVED]() {
    return uiText('common.archived');
  },
};

export function taskStatusLabel(status: string) {
  return Object.hasOwn(TASK_STATUS_LABELS, status)
    ? TASK_STATUS_LABELS[status as TaskStatus]
    : status;
}

const statusTones = new Map<string, { dot: string; edge: string }>([
  [TaskStatus.IN_PROGRESS, { dot: 'bg-amber', edge: 'border-l-amber/55' }],
  [TaskStatus.REVIEW, { dot: 'bg-violet', edge: 'border-l-violet/40' }],
  [TaskStatus.BLOCKED, { dot: 'bg-rose', edge: 'border-l-rose/50' }],
  [TaskStatus.DONE, { dot: 'bg-teal', edge: 'border-l-teal/35' }],
]);

export function statusColor(status: string | null | undefined) {
  return statusTones.get(status ?? '')?.dot ?? 'bg-ink/40';
}

const taskDay = localFormatter(
  (locale) =>
    new Intl.DateTimeFormat(locale, {
      month: '2-digit',
      day: '2-digit',
      timeZone: 'UTC',
    }),
);
const fullTaskDay = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }),
);
const updatedTime = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }),
);

interface BoardTaskCardProps {
  task: BoardTask;
  member?: BoardWorkspace['members'][number];
  active: boolean;
  showList?: boolean;
  onOpen: (id: string, origin: HTMLButtonElement) => void;
}

export function BoardTaskCard({ task, member, active, showList, onOpen }: BoardTaskCardProps) {
  const tr = useUiText();
  const detailsId = useId();
  const contextId = useId();
  const peopleId = useId();
  const labelsId = useId();
  const assignee = task.assigneeName ?? member?.name;
  const kind = task.assigneeType ?? member?.type;
  const deleted = Boolean(task.assigneeDeletedAt ?? member?.deletedAt);
  const date = task.dueDate ? new Date(task.dueDate) : null;
  const closed = task.status === TaskStatus.DONE || task.status === TaskStatus.ARCHIVED;
  const overdue = Boolean(date && !closed && date.getTime() < Date.now());
  const updatedAt = showList ? task.updatedAt : null;
  const showContext = showList && (task.listName || updatedAt);
  const priorityTone =
    task.priority === Priority.P0 ? 'rose' : task.priority === Priority.P1 ? 'amber' : 'line';

  return (
    <button
      type="button"
      className={cn(
        'chamfer-tr group flex w-full min-w-0 cursor-pointer flex-col gap-2 border border-l-2 border-line bg-paper p-3 text-left transition-colors hover:border-teal/60 hover:bg-paper-raised focus-visible:border-teal-d focus-visible:-outline-offset-2 motion-reduce:transition-none',
        statusTones.get(task.status)?.edge,
        active && 'border-teal/70',
      )}
      aria-label={task.title}
      aria-describedby={[
        detailsId,
        showContext ? contextId : null,
        task.labels.length ? labelsId : null,
        peopleId,
      ]
        .filter(Boolean)
        .join(' ')}
      aria-current={active || undefined}
      onClick={(event) => onOpen(task.id, event.currentTarget)}
    >
      <span
        id={detailsId}
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pr-2 text-caption text-ink2"
      >
        <Tag tone={priorityTone}>{task.priority.toUpperCase()}</Tag>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={cn('size-1.5 shrink-0', statusColor(task.status))} />
          {taskStatusLabel(task.status)}
        </span>
        {task.hasBlockers && (
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-rose">
            <Icon name="alert" size={13} />
            {tr('boards.hasBlockers')}
          </span>
        )}
      </span>
      <span
        className={cn(
          'text-body [overflow-wrap:anywhere] group-hover:text-teal-d',
          closed ? 'text-ink2' : 'text-ink',
        )}
      >
        {task.title}
      </span>
      {showContext && (
        <span
          id={contextId}
          className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-caption text-ink2 [overflow-wrap:anywhere]"
        >
          {task.listName && <span>{task.listName}</span>}
          {updatedAt && (
            <span className="ml-auto">
              {tr('common.updatedAt')}
              <time className="mono" dateTime={updatedAt} title={updatedAt}>
                {updatedTime().format(new Date(updatedAt))}
              </time>
            </span>
          )}
        </span>
      )}
      {task.labels.length > 0 && (
        <span id={labelsId} className="flex min-w-0 flex-wrap gap-1 text-caption">
          {task.labels.map((label) => (
            <Tag
              className="max-w-full whitespace-normal normal-case [overflow-wrap:anywhere]"
              key={label}
            >
              #{label}
            </Tag>
          ))}
        </span>
      )}
      <span
        id={peopleId}
        className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-line pt-2 text-caption text-ink2"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {task.assigneeId && assignee && (kind === 'agent' || kind === 'human') ? (
            <span aria-hidden="true" className="shrink-0">
              <Avatar
                identity={{
                  id: task.assigneeId,
                  name: assignee,
                  kind,
                  avatarUrl: member?.avatarUrl,
                }}
                size={20}
              />
            </span>
          ) : (
            <Icon name="users" size={15} className="shrink-0 text-mute" />
          )}
          <span className="[overflow-wrap:anywhere]">
            {assignee ?? (task.assigneeId ? tr('boards.unknownAssignee') : tr('boards.unassigned'))}
            {deleted && tr('common.deletedSuffix')}
          </span>
        </span>
        {date && (
          <span
            className={cn('inline-flex shrink-0 items-center gap-1', overdue && 'text-rose')}
            title={fullTaskDay().format(date)}
          >
            <Icon name="clock" size={13} />
            {overdue && <span>{tr('boards.overdue')}</span>}
            <span className="sr-only">{tr('boards.dueDate')} </span>
            <time className="mono" dateTime={task.dueDate ?? undefined}>
              {taskDay().format(date)}
            </time>
          </span>
        )}
      </span>
    </button>
  );
}
