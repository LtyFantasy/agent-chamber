import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useId, useRef, useState } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  readBoardColumnTasks,
  searchBoardTasks,
  type BoardTaskFilter,
  type BoardTaskPage,
  type BoardWorkspace,
} from '../../lib/board-workspace-api';
import { HttpError } from '../../lib/http';
import { Button, EmptyState, Loading } from '../../ui';
import { cn } from '../../utils/cn';
import { BoardTaskCard, statusColor, taskStatusLabel } from './BoardTaskCard';

interface BoardTaskFeedProps {
  boardId: string;
  column?: BoardWorkspace['lists'][number];
  filter: BoardTaskFilter;
  members: Map<string, BoardWorkspace['members'][number]>;
  activeTaskId: string | null;
  refreshRevision: number;
  onOpenTask: (id: string, origin: HTMLButtonElement) => void;
  onAccessDenied: () => void;
}

type TaskPageRequest = { page: number };
type TaskPageResult = {
  request: TaskPageRequest;
  revision: number;
  error?: string;
  data?: BoardTaskPage;
};

/** Reread the loaded window from page one. A moved or filtered-out task must disappear. */
async function readTaskWindow(
  read: (page: number) => Promise<BoardTaskPage>,
  lastPage: number,
  signal: AbortSignal,
) {
  const items = new Map<string, BoardTaskPage['items'][number]>();
  let page = await read(1);
  for (let index = 1; ; index += 1) {
    for (const task of page.items) items.set(task.id, task);
    if (index >= lastPage || !page.hasNext) return { ...page, items: [...items.values()] };
    if (signal.aborted) throw new HttpError('aborted', uiText('common.canceled'));
    page = await read(index + 1);
  }
}

export function BoardTaskFeed({
  boardId,
  column,
  filter,
  members,
  activeTaskId,
  refreshRevision,
  onOpenTask,
  onAccessDenied,
}: BoardTaskFeedProps) {
  const tr = useUiText();
  const columnId = column?.id;
  const { q, status, milestone, label } = filter;
  const { getAccessToken, refreshAccessToken } = useAuth();
  const headingId = useId();
  const [request, setRequest] = useState<TaskPageRequest>({ page: 1 });
  const [result, setResult] = useState<TaskPageResult>();
  const acceptedRevision = useRef(refreshRevision);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const replacing = acceptedRevision.current !== refreshRevision;
    const read = (token: string, page: number) =>
      columnId
        ? readBoardColumnTasks(token, boardId, columnId, page, signal)
        : searchBoardTasks(token, boardId, { q, status, milestone, label }, page, signal);

    void withAuthRetry(
      { getAccessToken, refreshAccessToken },
      (token) =>
        replacing
          ? readTaskWindow((page) => read(token, page), request.page, signal)
          : read(token, request.page),
      signal,
    ).then(
      (page) => {
        if (signal.aborted) return;
        acceptedRevision.current = refreshRevision;
        setResult((previous) => {
          // Preserve first appearance and refresh repeated cards if tasks move between requests.
          const items = new Map(
            replacing ? undefined : previous?.data?.items.map((task) => [task.id, task]),
          );
          for (const task of page.items) items.set(task.id, task);
          return {
            request,
            revision: refreshRevision,
            data: { ...page, items: [...items.values()] },
          };
        });
      },
      (error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof HttpError && error.status === 403) {
          onAccessDenied();
          return;
        }
        const missing = error instanceof HttpError && error.status === 404;
        const message = missing
          ? tr('boards.taskListUnavailable')
          : error instanceof HttpError
            ? error.message
            : tr('boards.taskLoadFailed');
        setResult((previous) => ({
          request,
          revision: refreshRevision,
          data: missing ? undefined : previous?.data,
          error: replacing && !missing ? tr('boards.staleTaskList', { value: message }) : message,
        }));
      },
    );
    return () => controller.abort();
  }, [
    boardId,
    columnId,
    q,
    status,
    milestone,
    label,
    request,
    refreshRevision,
    getAccessToken,
    refreshAccessToken,
    onAccessDenied,
  ]);

  const pending = result?.request !== request || result.revision !== refreshRevision;
  const data = result?.data;
  const error = pending ? undefined : result?.error;
  const heading = column?.name ?? tr('boards.filterResults');
  const count = data?.total ?? column?.taskCount;
  return (
    <section
      aria-labelledby={headingId}
      className={
        column
          ? 'flex min-w-0 shrink-0 grow basis-[min(13.5rem,80vw)] flex-col sm:max-w-[23rem]'
          : 'min-w-0'
      }
    >
      <header className="flex items-start gap-2 border-b border-line2 px-2 pb-2.5">
        {column && (
          <span
            role="img"
            aria-label={
              column.mappedStatus
                ? tr('boards.mappedStatus', { value: taskStatusLabel(column.mappedStatus) })
                : tr('boards.noMappedStatus')
            }
            className={cn('mt-1 size-1.5 shrink-0', statusColor(column.mappedStatus))}
          />
        )}
        <h2
          id={headingId}
          className="min-w-0 text-label font-medium tracking-label text-ink [overflow-wrap:anywhere]"
        >
          {heading}
        </h2>
        {count !== undefined && (
          <span
            className="mono ml-auto shrink-0 text-caption text-ink2"
            aria-label={tr('boards.taskCount', { value: count })}
          >
            {String(count).padStart(2, '0')}
          </span>
        )}
      </header>
      <div
        role={column ? 'region' : undefined}
        aria-label={column ? tr('boards.tasksInColumn', { value: column.name }) : undefined}
        tabIndex={column ? 0 : undefined}
        className={cn(
          'min-w-0 px-1 pt-3 pb-2',
          column && 'max-h-[max(20rem,calc(100dvh-19rem))] overflow-y-auto overscroll-y-contain',
        )}
      >
        {!!data?.items.length && (
          <ul
            aria-label={column ? undefined : tr('boards.matchingTasks')}
            className={cn('grid gap-3', !column && 'sm:grid-cols-2 xl:grid-cols-3')}
          >
            {data.items.map((task) => (
              <li key={task.id} className="min-w-0">
                <BoardTaskCard
                  task={task}
                  member={task.assigneeId ? members.get(task.assigneeId) : undefined}
                  active={task.id === activeTaskId}
                  showList={!column}
                  onOpen={onOpenTask}
                />
              </li>
            ))}
          </ul>
        )}
        {!pending &&
          data?.total === 0 &&
          (column ? (
            <p className="border border-dashed border-line2 py-4 text-center text-caption text-ink2">
              {tr('boards.emptyColumn')}
            </p>
          ) : (
            <EmptyState
              title={tr('boards.noMatchingTasks')}
              description={tr('boards.searchHint')}
            />
          ))}
        {error && (
          <div
            role="alert"
            className="mt-2 space-y-2 border border-rose/40 px-3 py-2 text-caption text-ink2"
          >
            <p>{error}</p>
            <Button size="sm" onClick={() => setRequest({ page: data ? request.page : 1 })}>
              {tr('common.retry')}
            </Button>
          </div>
        )}
        {pending && <Loading variant="dots" className="my-3" label={tr('boards.loadingColumnTasks', { value: heading })} />}
        {!pending && !error && data?.hasNext && (
          <Button
            size="sm"
            className="mt-3"
            aria-label={column ? tr('boards.loadMoreColumnTasks', { value: column.name }) : tr('boards.loadMoreMatchingTasks')}
            onClick={() => setRequest({ page: data.page + 1 })}
          >
            {tr('common.loadMore')}
          </Button>
        )}
      </div>
    </section>
  );
}
