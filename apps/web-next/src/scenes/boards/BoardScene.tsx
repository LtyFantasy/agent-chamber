'use client';

import { useUiText } from '../../i18n/client';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { useRouter } from 'next/navigation';
import { TaskStatus, Visibility } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { CreateResourceDialog } from '../../components/CreateResourceDialog';
import { ResourceSettings } from '../../components/ResourceSettings';
import { ResourceMembers } from '../../components/ResourceMembers';
import { PageBack } from '../../components/PageBack';
import { historyEntry, HISTORY_TRAVERSAL_EVENT } from '../../lib/history-traversal';
import { withAuthRetry } from '../../lib/auth-retry';
import { boardResource, useResourceAccess } from '../../lib/use-resource-access';
import {
  parseBoardDirectoryPage,
  parseBoardTaskFilter,
  parseBoardTaskId,
  readBoardMilestones,
  readBoardWorkspace,
  type BoardTaskFilter,
  type BoardWorkspace,
} from '../../lib/board-workspace-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Avatar,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  Input,
  Loading,
  Modal,
  PageHeader,
  Panel,
  Progress,
  Select,
} from '../../ui';
import { TASK_STATUS_LABELS } from './BoardTaskCard';
import { BoardSpaces } from './BoardSpaces';
import { BoardTaskDrawer } from './BoardTaskDrawer';
import { BoardTaskFeed } from './BoardTaskFeed';
import type { ExitGuard, TaskSaved } from './board-task-edit';

const BoardTaskDescription = lazy(() => import('./BoardTaskDescription'));

interface BoardSceneProps {
  boardId: string;
  directoryPage: number;
  initialFilter: BoardTaskFilter;
  initialTaskId: string | null;
}

function directoryHref(page: number) {
  return page > 1 ? `/boards?page=${page}` : '/boards';
}

function UnavailableBoard({ page }: { page: number }) {
  const tr = useUiText();
  return (
    <>
      <PageHeader
        left={<PageBack href={directoryHref(page)} label={tr('boards.backToBoards')} />}
        title={tr('boards.boardUnavailable')}
      />
      <EmptyState
        title={tr('boards.cannotOpenBoard')}
        description={tr('boards.boardAccessDenied')}
      />
    </>
  );
}

/** Next's History integration keeps the existing workspace mounted and preserves unrelated query keys and the hash. */
function updateBoardUrl(changes: Record<string, string | null>) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  // 标记曾经浅更新的历史项。即使已清空所有筛选或关闭抽屉，前进也不能恢复旧服务端参数。
  window.history.replaceState({ chamberBoard: url.pathname }, '', url);
}

/** Forward 可能复用旧的服务端页面，浅更新后的任务、筛选和页码以当前历史项为准。 */
function boardQuery(params: URLSearchParams) {
  const raw = params.get('taskId');
  return {
    taskId: parseBoardTaskId(raw ?? undefined) ?? (raw || null),
    page: parseBoardDirectoryPage(params.get('page') ?? undefined),
    filter: parseBoardTaskFilter(
      params.get('q') ?? undefined,
      params.get('status') ?? undefined,
      params.get('milestone') ?? undefined,
      params.get('label') ?? undefined,
    ),
  };
}

function BoardCompletion({
  taskCount,
  completedTaskCount,
}: Pick<BoardWorkspace, 'taskCount' | 'completedTaskCount'>) {
  const tr = useUiText();
  const completion = taskCount ? (completedTaskCount / taskCount) * 100 : 0;
  let label = `${Math.round(completion)}%`;
  if (completion > 0 && completion < 0.5) label = '<1%';
  if (completion >= 99.5 && completion < 100) label = '>99%';
  return (
    <div className="w-44 shrink-0 border-l border-line2 pl-4">
      <div className="mb-1.5 flex items-center justify-between gap-3 text-caption text-ink2">
        <span className="label">{tr('common.progress')}</span>
        <span className="mono text-ink">{label}</span>
      </div>
      <Progress
        value={completion}
        label={tr('boards.taskProgress', { value: completedTaskCount, value2: taskCount })}
        thin
      />
    </div>
  );
}

function BoardMemberAvatars({ members }: { members: BoardWorkspace['members'] }) {
  const tr = useUiText();
  const active = members.filter(
    (member) => !member.deletedAt && (member.type === 'human' || member.type === 'agent'),
  );
  if (!active.length) return null;
  return (
    <ul aria-label={tr('boards.boardMembers')} className="flex shrink-0 items-center -space-x-1">
      {active.slice(0, 5).map((member) => (
        <li key={member.id}>
          <Avatar
            identity={{ ...member, kind: member.type === 'agent' ? 'agent' : 'human' }}
            size={28}
            ring
          />
        </li>
      ))}
      {active.length > 5 && (
        <li className="mono pl-2 text-caption text-ink2">+{active.length - 5}</li>
      )}
    </ul>
  );
}

function BoardWorkspaceContent({
  board: initialBoard,
  directoryPage: initialDirectoryPage,
  initialFilter,
  initialTaskId,
}: Omit<BoardSceneProps, 'boardId'> & { board: BoardWorkspace }) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const router = useRouter();
  const [panel, setPanel] = useState<'members' | 'settings' | 'spaces' | null>(null);
  const [boardRead, setBoardRead] = useState<{
    board?: BoardWorkspace;
    failed?: boolean;
    revision: number;
  }>({ revision: 0 });
  const [boardRevision, setBoardRevision] = useState(0);
  const [feedRevisions, setFeedRevisions] = useState({
    all: 0,
    search: 0,
    columns: new Map<string, number>(),
  });
  const board = boardRead.board ?? initialBoard;
  const [entry] = useState(() =>
    typeof window !== 'undefined' &&
    window.location.pathname === `/boards/${initialBoard.id}` &&
    (window.history.state?.chamberBoard === window.location.pathname ||
      new URLSearchParams(window.location.search).has('taskId'))
      ? boardQuery(new URLSearchParams(window.location.search))
      : { taskId: initialTaskId, page: initialDirectoryPage, filter: initialFilter },
  );
  const [filter, setFilter] = useState(entry.filter);
  const [queryInput, setQueryInput] = useState(entry.filter.q);
  const [activeTaskId, setActiveTaskId] = useState(entry.taskId);
  const [directoryPage, setDirectoryPage] = useState(entry.page);
  const [showDescription, setShowDescription] = useState(false);
  const [creatingColumn, setCreatingColumn] = useState(false);
  const [accessDenied, setAccessDenied] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const taskOpener = useRef<HTMLButtonElement | null>(null);
  const navigationGuard = useRef<ExitGuard | null>(null);
  const boardEntry = useRef<ReturnType<typeof historyEntry> | null>(null);
  const members = useMemo(
    () => new Map(board.members.map((member) => [member.id, member])),
    [board.members],
  );
  const resource = useMemo(() => boardResource(board), [board]);
  const { owner, canWrite, canManage } = useResourceAccess(accessDenied ? null : resource);
  const closePanel = () => setPanel(null);
  const reloadBoard = () => setBoardRevision((revision) => revision + 1);
  const filtered = Boolean(filter.q || filter.status !== 'all' || filter.milestone || filter.label);
  const denyAccess = useCallback(() => setAccessDenied(true), []);
  const readMilestones = useCallback(
    (token: string, signal: AbortSignal) => readBoardMilestones(token, board.id, signal),
    [board.id],
  );
  const { state: milestones, retry: retryMilestones } = useAuthenticatedRead(
    accessDenied ? null : readMilestones,
  );
  const milestoneOptions = milestones.status === 'ready' ? milestones.data : [];
  const description = board.description?.trim() ? board.description : null;

  useEffect(() => {
    if (!boardRevision || accessDenied) return;
    const controller = new AbortController();
    const { signal } = controller;
    void withAuthRetry(
      { getAccessToken, refreshAccessToken },
      (token) => readBoardWorkspace(token, initialBoard.id, signal),
      signal,
    ).then(
      (updated) => {
        if (signal.aborted) return;
        if (updated) setBoardRead({ board: updated, revision: boardRevision });
        else denyAccess();
      },
      () => {
        if (!signal.aborted) setBoardRead((previous) => ({ ...previous, failed: true }));
      },
    );
    return () => controller.abort();
  }, [
    boardRevision,
    accessDenied,
    getAccessToken,
    refreshAccessToken,
    initialBoard.id,
    denyAccess,
  ]);

  useEffect(() => {
    boardEntry.current = historyEntry();
    let returning = false;
    let resume: (() => void) | null = null;
    let allowed: string | null = null;
    function restoreQuery(event: Event) {
      const origin = boardEntry.current;
      if (!origin) return;
      const target = historyEntry();
      if (returning && target.href === origin.href) {
        // 撤销被拦下的遍历，不叫路由器或任务读取层再次切换页面。
        event.preventDefault();
        returning = false;
        const next = resume;
        resume = null;
        next?.();
        return;
      }
      const url = new URL(target.href);
      const current = new URL(origin.href);
      const sameBoard = current.pathname === url.pathname;
      const { taskId: nextId, page, filter: nextFilter } = boardQuery(url.searchParams);
      function apply() {
        if (!sameBoard) return; // 跨路由由 Next 处理。
        boardEntry.current = target;
        setFilter(nextFilter);
        setQueryInput(nextFilter.q);
        setDirectoryPage(page);
        setActiveTaskId(nextId);
      }

      const approved = allowed === target.href;
      allowed = null;
      const guard = navigationGuard.current;
      if (approved || !guard || (sameBoard && nextId === current.searchParams.get('taskId'))) {
        apply();
        return;
      }
      const delta = target.index != null && origin.index != null ? target.index - origin.index : 0;
      let blocked = false;
      function proceed() {
        if (!blocked) return apply();
        // 只授权重放刚刚确认的目的地。确认可能早于异步的 history.go 返回。
        const follow = () => {
          allowed = target.href;
          window.history.go(delta || -1);
        };
        if (returning) resume = follow;
        else follow();
      }
      if (guard(proceed)) return;
      blocked = true;
      // popstate 发生在地址栏已变更之后。必须先于 Next 的处理器保护编辑树。
      event.preventDefault();
      if (delta) {
        returning = true;
        window.history.go(-delta);
      } else {
        // 无可用历史索引时，目标项留在下方，明确放弃后可精确返回。
        window.history.pushState(origin.state, '', origin.href);
        boardEntry.current = historyEntry();
      }
    }
    window.addEventListener(HISTORY_TRAVERSAL_EVENT, restoreQuery);
    return () => window.removeEventListener(HISTORY_TRAVERSAL_EVENT, restoreQuery);
  }, []);

  function applyFilter(q: string, status: string, milestone?: string, label?: string) {
    const next = parseBoardTaskFilter(q, status, milestone, label);
    setFilter(next);
    setQueryInput(next.q);
    updateBoardUrl({
      q: next.q || null,
      status: next.status === 'all' ? null : next.status,
      milestone: next.milestone ?? null,
      label: next.label ?? null,
    });
    boardEntry.current = historyEntry();
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    applyFilter(queryInput, filter.status, filter.milestone, filter.label);
  }

  // Drawer open, close and related-task navigation share this shallow URL and focus boundary.
  const selectTask = useCallback((id: string | null, origin?: HTMLButtonElement) => {
    if (origin) taskOpener.current = origin;
    setActiveTaskId(id);
    updateBoardUrl({ taskId: id });
    boardEntry.current = historyEntry();
    if (id === null) {
      const opener = taskOpener.current;
      taskOpener.current = null;
      requestAnimationFrame(() =>
        (opener?.isConnected ? opener : heading.current)?.focus({ preventScroll: true }),
      );
    }
  }, []);

  function openTask(id: string, origin: HTMLButtonElement) {
    const open = () => selectTask(id, origin);
    const guard = navigationGuard.current;
    if (guard) guard(open);
    else open();
  }

  function refreshAfterSave({ before, after }: TaskSaved) {
    const terminal = (status: string) =>
      status === TaskStatus.DONE || status === TaskStatus.ARCHIVED;
    const blockersMayChange = terminal(before.status) !== terminal(after.status);
    setFeedRevisions((previous) => {
      const revision = previous.search + 1;
      const columns = new Map(previous.columns);
      columns.set(before.listId, revision);
      columns.set(after.listId, revision);
      return { all: blockersMayChange ? revision : previous.all, search: revision, columns };
    });
    setBoardRevision((revision) => revision + 1);
  }

  if (accessDenied) return <UnavailableBoard page={directoryPage} />;

  // Do not append again using a stale tail position while the previous write is being read back.
  const newColumn = canWrite && (
    <Button
      size="sm"
      icon="plus"
      variant="primary"
      disabled={boardRead.revision !== boardRevision}
      onClick={() => setCreatingColumn(true)}
    >
      {tr('boards.newColumn')}
    </Button>
  );

  return (
    <>
      <PageHeader
        ref={heading}
        left={<PageBack href={directoryHref(directoryPage)} label={tr('boards.backToBoards')} />}
        title={board.name}
        description={
          board.visibility &&
          tr(board.visibility === Visibility.PRIVATE ? 'common.private' : 'common.public')
        }
        right={
          <>
            <BoardCompletion
              taskCount={board.taskCount}
              completedTaskCount={board.completedTaskCount}
            />
            <div className="hidden lg:block">
              <BoardMemberAvatars members={board.members} />
            </div>
            <Button size="sm" icon="users" onClick={() => setPanel('members')}>
              {tr('docs.membersWithCount', {
                value: board.members.length ? ' ' + board.members.length : '',
              })}
            </Button>
            {canWrite && (
              <Button size="sm" icon="settings" onClick={() => setPanel('settings')}>
                {tr('docs.settings')}
              </Button>
            )}
            <Button size="sm" icon="folder" onClick={() => setPanel('spaces')}>
              {tr('boards.linkedSpaces')}
            </Button>
            {description && (
              <Button size="sm" icon="file" onClick={() => setShowDescription(true)}>
                {tr('boards.boardDescription')}
              </Button>
            )}
            {(filtered || board.lists.length > 0) && newColumn}
          </>
        }
      />
      <div className="space-y-2">
        <form
          role="search"
          aria-label={tr('boards.findBoardTasks')}
          onSubmit={submitSearch}
          className="grid min-w-0 grid-cols-3 items-center gap-2 sm:flex sm:flex-wrap"
        >
          <Input
            aria-label={tr('boards.searchTasks')}
            placeholder={tr('common.searchDetails')}
            type="search"
            maxLength={200}
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
            wrapperClassName="col-span-3 w-full min-w-0 gap-1 pr-0 sm:w-60"
            trailing={
              <IconButton
                type="submit"
                name="search"
                size={16}
                title={tr('common.searchAction')}
                aria-label={tr('common.searchAction')}
                className="composite-control border-0 sm:size-10 enabled:hover:bg-teal/10 enabled:hover:text-teal-d focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-4 focus-visible:outline-teal-d"
              />
            }
          />
          <Select
            aria-label={tr('boards.taskStatus')}
            value={filter.status}
            className="min-w-0 px-2 sm:w-28"
            onChange={(event) =>
              applyFilter(queryInput, event.target.value, filter.milestone, filter.label)
            }
          >
            <option value="all">{tr('common.allStatuses')}</option>
            {Object.entries(TASK_STATUS_LABELS).map(([status, label]) => (
              <option key={status} value={status}>
                {label}
              </option>
            ))}
          </Select>
          <Select
            aria-label={tr('boards.milestone')}
            aria-busy={milestones.status === 'loading' || undefined}
            value={filter.milestone ?? ''}
            className="min-w-0 px-2 sm:w-40"
            onChange={(event) =>
              applyFilter(queryInput, filter.status, event.target.value, filter.label)
            }
          >
            <option value="">{tr('boards.allMilestones')}</option>
            <option value="none">{tr('boards.noMilestone')}</option>
            {filter.milestone &&
              filter.milestone !== 'none' &&
              !milestoneOptions.some(({ id }) => id === filter.milestone) && (
                <option value={filter.milestone} disabled>
                  {milestones.status === 'loading'
                    ? tr('boards.loadingMilestones')
                    : tr('boards.unavailableMilestone')}
                </option>
              )}
            {milestoneOptions.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
          <Select
            aria-label={tr('boards.taskLabels')}
            value={filter.label ?? ''}
            className="min-w-0 px-2 sm:w-36"
            onChange={(event) =>
              applyFilter(queryInput, filter.status, filter.milestone, event.target.value)
            }
          >
            <option value="">{tr('boards.allLabels')}</option>
            {filter.label && !board.taskLabels.includes(filter.label) && (
              <option value={filter.label} disabled>
                {tr('boards.unavailable', { value: filter.label })}
              </option>
            )}
            {board.taskLabels.map((label) => (
              <option key={label} value={label}>
                {label}
              </option>
            ))}
          </Select>
          {filtered && (
            <Button
              size="sm"
              variant="ghost"
              className="col-span-3 justify-self-start"
              onClick={() => applyFilter('', 'all')}
            >
              {tr('common.clearFilters')}
            </Button>
          )}
        </form>
        {milestones.status === 'error' && (
          <div role="alert" className="flex flex-wrap items-center gap-x-2 text-caption text-rose">
            <span>{tr('boards.milestonesFailed')}</span>
            <Button variant="ghost" size="sm" onClick={retryMilestones}>
              {tr('boards.retryMilestones')}
            </Button>
          </div>
        )}
        {owner.state.status === 'error' && (
          <div role="alert" className="flex flex-wrap items-center gap-x-2 text-caption text-rose">
            {tr(canWrite ? 'common.managementCheckFailed' : 'docs.writeCheckFailed', {
              value: owner.state.message,
            })}
            <Button variant="ghost" size="sm" onClick={owner.retry}>
              {tr('common.checkPermission')}
            </Button>
          </div>
        )}
        {boardRead.failed && (
          <div role="alert" className="flex flex-wrap items-center gap-x-2 text-caption text-rose">
            <span>{tr('boards.summaryStale')}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setBoardRevision((revision) => revision + 1)}
            >
              {tr('boards.reloadSummary')}
            </Button>
          </div>
        )}
      </div>
      {filtered ? (
        <BoardTaskFeed
          key={JSON.stringify(filter)}
          boardId={board.id}
          filter={filter}
          members={members}
          refreshRevision={feedRevisions.search}
          activeTaskId={activeTaskId}
          onOpenTask={openTask}
          onAccessDenied={denyAccess}
        />
      ) : board.lists.length ? (
        <div
          role="region"
          aria-label={tr('boards.taskColumns')}
          tabIndex={0}
          className="relative flex min-w-0 gap-4 overflow-x-auto overscroll-x-contain pb-3"
        >
          {board.lists.map((column) => (
            <BoardTaskFeed
              key={column.id}
              boardId={board.id}
              column={column}
              filter={filter}
              members={members}
              refreshRevision={Math.max(
                feedRevisions.all,
                feedRevisions.columns.get(column.id) ?? 0,
              )}
              activeTaskId={activeTaskId}
              onOpenTask={openTask}
              onAccessDenied={denyAccess}
            />
          ))}
        </div>
      ) : (
        <EmptyState
          title={tr('boards.noColumns')}
          description={tr('boards.noColumnsDescription')}
          action={newColumn}
        />
      )}
      {panel === 'members' && (
        <ResourceMembers
          resource={resource}
          canManage={canManage}
          onChanged={reloadBoard}
          onClose={closePanel}
        />
      )}
      {panel === 'settings' && canWrite && (
        <ResourceSettings
          resource={resource}
          canManage={canManage}
          onChanged={reloadBoard}
          onClose={closePanel}
          onDeleted={() => router.replace(directoryHref(directoryPage))}
        />
      )}
      {panel === 'spaces' && (
        <BoardSpaces board={board} canManage={canManage} onClose={closePanel} />
      )}
      {creatingColumn && canWrite && (
        <CreateResourceDialog
          kind="column"
          boardId={board.id}
          position={(board.lists.at(-1)?.position ?? -1) + 1}
          onClose={() => setCreatingColumn(false)}
          onCreated={() => {
            setCreatingColumn(false);
            setBoardRevision((revision) => revision + 1);
            // The empty-state trigger disappears after the first successful creation.
            requestAnimationFrame(() => {
              if (document.activeElement === document.body)
                heading.current?.focus({ preventScroll: true });
            });
          }}
        />
      )}
      {description && (
        <Modal
          open={showDescription}
          onClose={() => setShowDescription(false)}
          title={tr('boards.boardDescription')}
        >
          <Suspense fallback={<Loading label={tr('boards.loadingDescription')} />}>
            <BoardTaskDescription>{description}</BoardTaskDescription>
          </Suspense>
        </Modal>
      )}
      <BoardTaskDrawer
        board={board}
        taskId={activeTaskId}
        onSelect={selectTask}
        milestones={milestoneOptions}
        navigationGuard={navigationGuard}
        onSaved={refreshAfterSave}
      />
    </>
  );
}

export default function BoardScene({
  boardId,
  directoryPage,
  initialFilter,
  initialTaskId,
}: BoardSceneProps) {
  const tr = useUiText();
  const { user } = useAuth();
  const read = useCallback(
    (token: string, signal: AbortSignal) => readBoardWorkspace(token, boardId, signal),
    [boardId],
  );
  const { state, retry } = useAuthenticatedRead(read);
  return (
    <section className="min-w-0 space-y-3">
      {state.status !== 'ready' && (
        <PageBack href={directoryHref(directoryPage)} label={tr('boards.backToBoards')} />
      )}
      {state.status === 'loading' && (
        <Panel>
          <Loading label={tr('boards.loadingBoard')} />
        </Panel>
      )}
      {state.status === 'error' && (
        <ErrorState
          title={tr('boards.boardTemporarilyUnavailable')}
          description={state.message}
          onRetry={retry}
        />
      )}
      {state.status === 'ready' &&
        (state.data ? (
          <BoardWorkspaceContent
            key={`${user?.id}:${user?.role}:${state.data.id}`}
            board={state.data}
            directoryPage={directoryPage}
            initialFilter={initialFilter}
            initialTaskId={initialTaskId}
          />
        ) : (
          <UnavailableBoard page={directoryPage} />
        ))}
    </section>
  );
}
