'use client';

import { localFormatter, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { ActivityAction, Priority, TaskDependencyType } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import {
  BOARD_TASK_TIMELINE_LIMIT,
  readBoardTask,
  readBoardTaskActivities,
  readBoardTaskComments,
  readBoardTaskReference,
  readBoardTaskRelations,
} from '../../lib/board-task-api';
import type { BoardWorkspace } from '../../lib/board-workspace-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Drawer, EmptyState, ErrorState, Loading, Modal, Tabs, Tag } from '../../ui';
import { cn } from '../../utils/cn';
import { statusColor, taskStatusLabel } from './BoardTaskCard';
import { BoardTaskEditor, type EditExitState } from './BoardTaskEditor';
import type { ExitGuard, TaskSaved } from './board-task-edit';
import {
  TaskLinkedResources,
  TaskReferencePager,
  TaskReferenceRetry,
  useTaskReferencePage,
  type TaskReferenceRows,
} from './BoardTaskReferences';

const BoardTaskDescription = lazy(() => import('./BoardTaskDescription'));
const taskDate = localFormatter(
  (locale) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeZone: 'UTC',
    }),
);
const eventTime = localFormatter(
  (locale) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
);

type Task = NonNullable<Awaited<ReturnType<typeof readBoardTask>>>;
type Board = Pick<BoardWorkspace, 'id' | 'name' | 'lists'>;
type Relation = Awaited<ReturnType<typeof readBoardTaskRelations>>['dependencies'][number];
type RelatedTask = NonNullable<Awaited<ReturnType<typeof readBoardTaskReference>>>;

const relationLabels = localFormatter(
  () =>
    new Map<string, string>([
      [TaskDependencyType.BLOCKS, uiText('boards.blockingDependency')],
      [TaskDependencyType.RELATES_TO, uiText('boards.related')],
      [TaskDependencyType.DUPLICATES, uiText('boards.duplicate')],
    ]),
);

const actionLabels = localFormatter(
  () =>
    new Map<string, string>([
      [ActivityAction.CREATED, uiText('boards.taskCreated')],
      [ActivityAction.UPDATED, uiText('boards.taskUpdated')],
      [ActivityAction.MOVED, uiText('boards.taskMoved')],
      [ActivityAction.ASSIGNED, uiText('boards.taskAssigned')],
      [ActivityAction.COMMENTED, uiText('boards.commentAdded')],
      [ActivityAction.STATUS_CHANGED, uiText('boards.statusChanged')],
    ]),
);

function DateValue({ value, withTime }: { value: string; withTime?: boolean }) {
  return (
    <time className="mono" dateTime={value} title={value}>
      {(withTime ? eventTime() : taskDate()).format(new Date(value))}
    </time>
  );
}

function CopyTaskId({ id }: { id: string }) {
  const tr = useUiText();
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const shortId = id.slice(0, 8);

  async function copy() {
    setStatus('copying');
    try {
      await navigator.clipboard.writeText(id);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 text-caption">
      <Button
        size="sm"
        variant="ghost"
        icon="copy"
        aria-label={tr('boards.copyTaskId', { value: shortId })}
        title={id}
        loading={status === 'copying'}
        loadingLabel={tr('common.copyPending')}
        className="[&>span]:px-1"
        onClick={() => void copy()}
      >
        <span className="mono normal-case">{shortId}</span>
      </Button>
      {status === 'copied' && (
        <span role="status" className="text-teal-d">
          {tr('boards.taskIdCopied')}
        </span>
      )}
      {status === 'failed' && (
        <span role="alert" className="text-rose">
          {tr('boards.taskIdCopyFailed')}
        </span>
      )}
    </div>
  );
}

function TaskRecord({ board, task }: { board: Board; task: Task }) {
  const tr = useUiText();
  const column = board.lists.find((item) => item.id === task.listId);
  const record: { label: string; value: ReactNode }[] = [
    { label: tr('common.board'), value: board.name },
    { label: tr('boards.column'), value: column?.name ?? tr('boards.columnUnavailable') },
    ...(task.createdAt
      ? [{ label: tr('common.createdAt'), value: <DateValue value={task.createdAt} withTime /> }]
      : []),
    { label: tr('common.modifiedAt'), value: <DateValue value={task.updatedAt} withTime /> },
    ...(task.completedAt
      ? [
          {
            label: tr('boards.completedAt'),
            value: <DateValue value={task.completedAt} withTime />,
          },
        ]
      : []),
  ];
  return (
    <dl
      aria-label={tr('boards.taskHistory')}
      className="grid min-w-0 gap-x-6 gap-y-2 border-t border-line pt-4 text-caption text-ink2 sm:grid-cols-2"
    >
      {record.map(({ label, value }) => (
        <div key={label} className="grid grid-cols-[4.25rem_minmax(0,1fr)] items-baseline gap-2">
          <dt className="label">{label}</dt>
          <dd className="[overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TaskOverview({ task, children }: { task: Task; children: ReactNode }) {
  const tr = useUiText();
  const assignee =
    task.assigneeName ?? (task.assigneeId ? tr('boards.unknownAssignee') : tr('boards.unassigned'));
  const summary: { label: string; value: ReactNode }[] = [
    {
      label: tr('boards.assignee'),
      value: (
        <>
          {assignee}
          {task.assigneeDeletedAt && tr('common.deletedSuffix')}
        </>
      ),
    },
    {
      label: tr('boards.dueDate'),
      value: task.dueDate ? <DateValue value={task.dueDate} /> : tr('common.unset'),
    },
    {
      label: tr('boards.milestone'),
      value:
        task.milestoneName ??
        (task.milestoneId ? tr('boards.milestoneUnavailable') : tr('common.unset')),
    },
  ];
  return (
    <div className="min-w-0 space-y-5">
      <dl
        aria-label={tr('boards.taskProperties')}
        className="grid grid-cols-2 gap-x-5 gap-y-3 border-b border-line pb-4 sm:grid-cols-3"
      >
        {summary.map(({ label, value }) => (
          <div key={label} className="min-w-0 space-y-1 last:col-span-2 sm:last:col-span-1">
            <dt className="label text-caption text-ink2">{label}</dt>
            <dd className="text-ink [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="min-w-0 space-y-4">
        <section
          className="min-w-0 space-y-3 [&_table]:[overflow-wrap:normal]"
          aria-label={tr('boards.description')}
        >
          <h4 className="label text-caption text-ink">{tr('boards.description')}</h4>
          {!task.description?.trim() ? (
            <p className="text-ink2">{tr('boards.noDescription')}</p>
          ) : task.descriptionFormat === 'markdown' ? (
            <Suspense
              fallback={<Loading variant="dots" label={tr('boards.displayingDescription')} />}
            >
              <BoardTaskDescription>{task.description}</BoardTaskDescription>
            </Suspense>
          ) : (
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{task.description}</p>
          )}
        </section>
      </div>
      {children}
    </div>
  );
}

function TaskRelationList({
  title,
  empty,
  relations,
  targets,
  onNavigate,
}: {
  title: string;
  empty: string;
  relations: Relation[];
  targets: TaskReferenceRows<RelatedTask>;
  onNavigate: (id: string) => void;
}) {
  const tr = useUiText();
  return (
    <section className="min-w-0 space-y-2" aria-label={title}>
      <h4 className="label text-caption text-ink">{title}</h4>
      {relations.length ? (
        <ul>
          {relations.map((relation) => {
            const entry = targets.get(relation.dependsOnTaskId);
            const task = entry?.value;
            return (
              <li
                key={relation.id}
                className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line py-1.5"
              >
                <span className="shrink-0 text-caption">
                  {relationLabels().get(relation.type) ?? tr('boards.links')}
                </span>
                {task ? (
                  <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-end gap-x-2 gap-y-1">
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-caption">
                      <span
                        aria-hidden="true"
                        className={cn('size-1.5', statusColor(task.status))}
                      />
                      {taskStatusLabel(task.status)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="arrow"
                      onClick={() => onNavigate(task.id)}
                      className="max-w-full text-teal-d [&>span]:text-current [&>span]:px-1"
                    >
                      <span className="block text-left tracking-normal normal-case [overflow-wrap:anywhere]">
                        {task.title}
                      </span>
                    </Button>
                  </div>
                ) : (
                  <span className="text-caption">
                    {entry?.failed ? tr('boards.linkedTaskFailed') : tr('boards.linkedTaskHidden')}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p>{empty}</p>
      )}
    </section>
  );
}

function TaskTabResult<T>({
  result,
  label,
  children,
}: {
  result: ReturnType<typeof useAuthenticatedRead<T>>;
  label: string;
  children: (data: T) => ReactNode;
}) {
  const tr = useUiText();
  return result.state.status === 'loading' ? (
    <Loading variant="dots" label={tr('boards.loadingSection', { value: label })} />
  ) : result.state.status === 'error' ? (
    <ErrorState
      title={tr('boards.sectionUnavailable', { value: label })}
      description={tr('boards.taskSectionFailed', { value: label })}
      onRetry={result.retry}
    />
  ) : (
    children(result.state.data)
  );
}

function TimelineEntry({
  who,
  createdAt,
  children,
}: {
  who: string;
  createdAt: string;
  children: ReactNode;
}) {
  return (
    <li className="min-w-0 space-y-1.5 border-b border-line py-3 first:pt-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-caption">
        <span className="font-medium text-ink [overflow-wrap:anywhere]">{who}</span>
        <DateValue value={createdAt} withTime />
      </div>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</p>
    </li>
  );
}

function TaskTimeline({
  count,
  label,
  children,
}: {
  count: number;
  label: string;
  children: ReactNode;
}) {
  const tr = useUiText();
  return (
    <div className="space-y-3">
      {count >= BOARD_TASK_TIMELINE_LIMIT && (
        <p className="text-caption">
          {tr('boards.recentItems', { value: BOARD_TASK_TIMELINE_LIMIT, value2: label })}
        </p>
      )}
      <ul aria-label={tr('boards.sectionList', { value: label })}>{children}</ul>
    </div>
  );
}

function TaskTabs({
  board,
  task,
  onNavigate,
  overview,
  preserveOverview,
  activityRevision,
}: {
  board: Board;
  task: Task;
  onNavigate: (id: string) => void;
  overview: ReactNode;
  preserveOverview: boolean;
  activityRevision: number;
}) {
  const tr = useUiText();
  const [tab, setTab] = useState('overview');
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  const taskId = task.id;
  const boardId = board.id;
  const readRelations = useCallback(
    (token: string, signal: AbortSignal) => readBoardTaskRelations(token, taskId, signal),
    [taskId],
  );
  const readComments = useCallback(
    (token: string, signal: AbortSignal) => readBoardTaskComments(token, taskId, signal),
    [taskId],
  );
  const readActivities = useCallback(
    (token: string, signal: AbortSignal) => readBoardTaskActivities(token, taskId, signal),
    [taskId],
  );
  const relations = useAuthenticatedRead(visited.has('relations') ? readRelations : null);
  const comments = useAuthenticatedRead(visited.has('comments') ? readComments : null);
  const activities = useAuthenticatedRead(
    visited.has('activity') ? readActivities : null,
    activityRevision,
  );
  const relationData = relations.state.status === 'ready' ? relations.state.data : null;
  const targetIds = useMemo(
    () =>
      relationData
        ? [
            ...new Set(
              [...relationData.blockers, ...relationData.dependencies].map(
                (edge) => edge.dependsOnTaskId,
              ),
            ),
          ]
        : [],
    [relationData],
  );
  const readTarget = useCallback(
    (token: string, id: string, signal: AbortSignal) =>
      readBoardTaskReference(token, { boardId, taskId: id }, signal),
    [boardId],
  );
  const targets = useTaskReferencePage(targetIds, readTarget);
  const priorityTone =
    task.priority === Priority.P0 ? 'rose' : task.priority === Priority.P1 ? 'amber' : 'line';

  return (
    <div className="min-w-0 space-y-4">
      <div className="space-y-3">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption">
            <Tag tone={priorityTone}>{task.priority.toUpperCase()}</Tag>
            <span className="inline-flex items-center gap-1.5 pr-1 text-ink2">
              <span
                aria-hidden="true"
                className={cn('size-1.5 shrink-0', statusColor(task.status))}
              />
              {taskStatusLabel(task.status)}
            </span>
            {[...new Set(task.labels.filter((label) => label.trim()))].map((label) => (
              <Tag
                key={label}
                className="max-w-full whitespace-normal normal-case [overflow-wrap:anywhere]"
              >
                #{label}
              </Tag>
            ))}
          </div>
        </div>
        <h3 className="font-display text-title font-light text-ink [overflow-wrap:anywhere]">
          {task.title}
        </h3>
        <CopyTaskId id={task.id} />
      </div>
      <Tabs
        label={tr('boards.taskContent')}
        value={tab}
        onChange={(next) => {
          setTab(next);
          setVisited((previous) => (previous.has(next) ? previous : new Set([...previous, next])));
        }}
        items={[
          {
            id: 'overview',
            label: tr('boards.overview'),
            content: overview,
            keepMounted: preserveOverview,
          },
          {
            id: 'relations',
            label: tr('boards.dependencies'),
            content: (
              <TaskTabResult result={relations} label={tr('boards.dependencies')}>
                {(data) => {
                  if (targetIds.length && targets.state.status === 'loading') {
                    return <Loading variant="dots" label={tr('boards.loadingLinkedTasks')} />;
                  }
                  if (targetIds.length && targets.state.status === 'error') {
                    return (
                      <TaskReferenceRetry label={tr('common.relatedTask')} retry={targets.retry} />
                    );
                  }
                  const pageTargets: TaskReferenceRows<RelatedTask> =
                    targets.state.status === 'ready' ? targets.state.data : new Map();
                  const blockers = data.blockers.filter(({ dependsOnTaskId }) =>
                    pageTargets.has(dependsOnTaskId),
                  );
                  const dependencies = data.dependencies.filter(({ dependsOnTaskId }) =>
                    pageTargets.has(dependsOnTaskId),
                  );
                  return (
                    <div className="space-y-6">
                      {(blockers.length > 0 || data.blockers.length === 0) && (
                        <TaskRelationList
                          title={tr('boards.blockingTasks')}
                          empty={tr('boards.noBlockers')}
                          relations={blockers}
                          targets={pageTargets}
                          onNavigate={onNavigate}
                        />
                      )}
                      {(dependencies.length > 0 || data.dependencies.length === 0) && (
                        <TaskRelationList
                          title={tr('boards.dependencyTasks')}
                          empty={tr('boards.noDependencies')}
                          relations={dependencies}
                          targets={pageTargets}
                          onNavigate={onNavigate}
                        />
                      )}
                      {[...pageTargets.values()].some((entry) => entry.failed) && (
                        <TaskReferenceRetry
                          label={tr('boards.someLinkedTasks')}
                          retry={targets.retry}
                        />
                      )}
                      <TaskReferencePager label={tr('common.relatedTask')} {...targets} />
                    </div>
                  );
                }}
              </TaskTabResult>
            ),
          },
          {
            id: 'comments',
            label: tr('boards.comments'),
            content: (
              <TaskTabResult result={comments} label={tr('boards.comments')}>
                {(rows) =>
                  rows.length ? (
                    <TaskTimeline count={rows.length} label={tr('boards.comments')}>
                      {rows.map((row) => (
                        <TimelineEntry
                          key={row.id}
                          who={row.authorName ?? tr('boards.unknownAuthor')}
                          createdAt={row.createdAt}
                        >
                          {row.content}
                        </TimelineEntry>
                      ))}
                    </TaskTimeline>
                  ) : (
                    <p>{tr('boards.noComments')}</p>
                  )
                }
              </TaskTabResult>
            ),
          },
          {
            id: 'activity',
            label: tr('common.activity'),
            content: (
              <TaskTabResult result={activities} label={tr('common.activity')}>
                {(rows) =>
                  rows.length ? (
                    <TaskTimeline count={rows.length} label={tr('common.activity')}>
                      {rows.map((row) => (
                        <TimelineEntry
                          key={row.id}
                          who={`${row.actorName ?? tr('boards.unknownActor')}${row.actorDeletedAt ? tr('common.deletedSuffix') : ''}`}
                          createdAt={row.createdAt}
                        >
                          {row.details ?? actionLabels().get(row.action) ?? row.action}
                        </TimelineEntry>
                      ))}
                    </TaskTimeline>
                  ) : (
                    <p>{tr('boards.noActivity')}</p>
                  )
                }
              </TaskTabResult>
            ),
          },
        ]}
      />
    </div>
  );
}

function TaskSelection({
  board,
  taskId,
  onNavigate,
  milestones,
  exitState,
  guard,
  onSaved,
}: {
  board: Board;
  taskId: string;
  onNavigate: (task: Task, id: string) => void;
  milestones: NonNullable<BoardTaskDrawerProps['milestones']>;
  exitState: RefObject<EditExitState>;
  guard: ExitGuard;
  onSaved?: (change: TaskSaved) => void;
}) {
  const tr = useUiText();
  const boardId = board.id;
  const read = useCallback(
    (token: string, signal: AbortSignal) => readBoardTask(token, { boardId, taskId }, signal),
    [boardId, taskId],
  );
  const { state, retry } = useAuthenticatedRead(read);
  const [editedTask, setEditedTask] = useState<Task | null>();
  const [lockedDraft, setLockedDraft] = useState(false);
  const [editorRevision, setEditorRevision] = useState(0);
  const [activityRevision, setActivityRevision] = useState(0);
  const [saved, setSaved] = useState(false);
  const clearSaved = useCallback(() => setSaved(false), []);
  if (state.status === 'loading') return <Loading label={tr('boards.loadingTask')} />;
  if (state.status === 'error') {
    return (
      <ErrorState
        title={tr('boards.taskUnavailable')}
        description={tr('boards.loadTaskRetry')}
        onRetry={retry}
      />
    );
  }
  const task = editedTask === undefined ? state.data : editedTask;
  if (!task) {
    return (
      <>
        {saved && (
          <p role="status" className="text-caption text-teal-d">
            {tr('boards.taskSaved')}
          </p>
        )}
        <EmptyState title={tr('boards.cannotOpenTask')} description={tr('boards.cannotViewTask')} />
      </>
    );
  }
  function resetDraft() {
    setLockedDraft(false);
    setEditorRevision((revision) => revision + 1);
  }

  const showEditor = task.canEdit || lockedDraft;
  const references = (
    <div className="min-w-0 space-y-4">
      <TaskLinkedResources topicId={task.topicId} docIds={task.docIds} guard={guard} />
      <TaskRecord board={board} task={task} />
    </div>
  );

  return (
    <>
      {saved && (
        <p role="status" className="text-caption text-teal-d">
          {tr('boards.taskSaved')}
        </p>
      )}
      <TaskTabs
        board={board}
        task={task}
        onNavigate={(id) => guard(() => onNavigate(task, id))}
        preserveOverview={showEditor}
        activityRevision={activityRevision}
        overview={
          showEditor ? (
            <BoardTaskEditor
              key={editorRevision}
              boardId={boardId}
              initial={task}
              milestones={milestones}
              exitState={exitState}
              onDirty={clearSaved}
              onCancel={() =>
                guard(() => {
                  setSaved(false);
                  resetDraft();
                })
              }
              onSaved={(change) => onSaved?.(change)}
              onRead={(next, outcome) => {
                setEditedTask(next);
                setLockedDraft(outcome === 'locked');
                if (outcome === 'saved') {
                  setSaved(true);
                  setActivityRevision((revision) => revision + 1);
                  resetDraft();
                }
              }}
            >
              {references}
            </BoardTaskEditor>
          ) : (
            <TaskOverview task={task}>{references}</TaskOverview>
          )
        }
      />
    </>
  );
}

interface BoardTaskDrawerProps {
  board: Board;
  taskId: string | null;
  onSelect: (id: string | null) => void;
  milestones?: { id: string; name: string }[];
  onSaved?: (change: TaskSaved) => void;
  navigationGuard?: RefObject<ExitGuard | null>;
}

/** Keep the portal and its focus owner mounted while replacing the selected task's reads and tabs. */
export function BoardTaskDrawer(props: BoardTaskDrawerProps) {
  const { status, user } = useAuth();
  const reader = status === 'authenticated' ? user?.id : null;
  // The return trail carries titles from earlier reads. Reset it with the authenticated actor.
  return <BoardTaskDrawerSession key={`${props.board.id}:${reader ?? ''}`} {...props} />;
}

function BoardTaskDrawerSession({
  board,
  taskId,
  onSelect,
  milestones = [],
  onSaved,
  navigationGuard,
}: BoardTaskDrawerProps) {
  const tr = useUiText();
  const [trail, setTrail] = useState<{
    currentId: string;
    previous: Pick<Task, 'id' | 'title'>[];
  } | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const exitState = useRef<EditExitState>('clean');
  const [pendingExit, setPendingExit] = useState<{
    from: string | null;
    proceed: () => void;
  } | null>(null);
  const guard = useCallback<ExitGuard>(
    (proceed) => {
      if (exitState.current === 'busy') return false;
      if (exitState.current === 'dirty') {
        setPendingExit({ from: taskId, proceed });
        return false;
      }
      proceed();
      return true;
    },
    [taskId],
  );
  useLayoutEffect(() => {
    if (!navigationGuard) return;
    navigationGuard.current = guard;
    return () => {
      navigationGuard.current = null;
    };
  }, [guard, navigationGuard]);
  const previous = trail?.currentId === taskId ? trail.previous : [];
  const back = previous.at(-1);

  function selectRelated(task: Task, id: string) {
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView?.({ block: 'start' });
    setTrail({ currentId: id, previous: [...previous, { id: task.id, title: task.title }] });
    onSelect(id);
  }

  function returnToTask(task: NonNullable<typeof back>) {
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView?.({ block: 'start' });
    setTrail({ currentId: task.id, previous: previous.slice(0, -1) });
    onSelect(task.id);
  }

  return (
    <>
      <Drawer
        open={taskId !== null}
        onClose={() =>
          guard(() => {
            setTrail(null);
            onSelect(null);
          })
        }
        title={tr('boards.taskDetails')}
        className="max-w-2xl"
        backdrop="context"
      >
        <div ref={top} tabIndex={-1} className="min-w-0 space-y-3 outline-none">
          {back && (
            <Button
              size="sm"
              variant="ghost"
              icon="back"
              onClick={() => guard(() => returnToTask(back))}
            >
              <span className="[overflow-wrap:anywhere]">
                {tr('boards.backTo', { value: back.title })}
              </span>
            </Button>
          )}
          {taskId !== null && (
            <TaskSelection
              key={taskId}
              board={board}
              taskId={taskId}
              onNavigate={selectRelated}
              milestones={milestones}
              exitState={exitState}
              guard={guard}
              onSaved={onSaved}
            />
          )}
        </div>
      </Drawer>
      <Modal
        open={pendingExit !== null && pendingExit.from === taskId}
        onClose={() => setPendingExit(null)}
        title={tr('common.discardChanges')}
      >
        <p className="text-body-small">{tr('boards.unsavedTask')}</p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setPendingExit(null)}>
            {tr('common.keepEditing')}
          </Button>
          <Button
            onClick={() => {
              setPendingExit(null);
              pendingExit?.proceed();
              requestAnimationFrame(() => {
                if (document.activeElement === document.body)
                  top.current?.focus({ preventScroll: true });
              });
            }}
          >
            {tr('boards.discardChanges')}
          </Button>
        </div>
      </Modal>
    </>
  );
}
