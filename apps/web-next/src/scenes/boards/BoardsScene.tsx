'use client';

import { localFormatter } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useId } from 'react';
import Link from 'next/link';
import { TaskStatus, type BoardDirectorySummary } from '@agent-chamber/shared';
import { ResourceDirectoryAction } from '../../components/ResourceDirectoryAction';
import { useDirectoryCreation } from '../../components/CreateResourceDialog';
import { readBoardDirectory, type BoardPreview } from '../../lib/boards-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { EmptyState, ErrorState, Icon, Loading, Panel, Progress, Ring, PageHeader } from '../../ui';
import { cn } from '../../utils/cn';

const boardDate = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }),
);
const boardNumber = localFormatter((locale) => new Intl.NumberFormat(locale));
const pagerLinkClass =
  'inline-flex min-h-11 items-center gap-2 px-2 text-body-small text-teal-d hover:underline sm:min-h-8';

function pageSearch(page: number): string {
  return page > 1 ? `?page=${page}` : '';
}

function formatCompletion(completion: number): string {
  const rounded = Math.round(completion);
  if (rounded === 0 && completion > 0) return '<1%';
  if (rounded === 100 && completion < 100) return '>99%';
  return `${rounded}%`;
}

function DirectorySummary({ total, summary }: { total: number; summary?: BoardDirectorySummary }) {
  const tr = useUiText();
  const completion =
    summary && summary.taskCount > 0
      ? (summary.completedTaskCount / summary.taskCount) * 100
      : undefined;
  const metrics = [{ id: 'boards', label: tr('common.board'), value: boardNumber().format(total) }];
  if (summary) {
    metrics.push(
      { id: 'tasks', label: tr('boards.allTasks'), value: boardNumber().format(summary.taskCount) },
      {
        id: 'done',
        label: tr('common.completedTasks'),
        value: boardNumber().format(summary.completedTaskCount),
      },
      {
        id: 'completion',
        label: tr('common.completion'),
        value: completion === undefined ? '—' : formatCompletion(completion),
      },
    );
  }

  return (
    <dl
      aria-label={tr('boards.boardStatistics')}
      className="grid grid-cols-2 gap-x-4 gap-y-1 sm:flex sm:flex-wrap sm:items-center sm:justify-end"
    >
      {metrics.map(({ id, label, value }) => (
        <div
          key={id}
          className="flex min-w-0 flex-wrap items-center gap-x-2 sm:border-l sm:border-line2 sm:pl-4"
        >
          <dt className="text-caption text-ink2">{label}</dt>
          <dd className="mono text-body-small text-ink">
            {value}
            {id === 'completion' && completion !== undefined && (
              <div aria-hidden="true" className="mt-0.5">
                <Progress value={completion} thin />
              </div>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ColumnDistribution({ columns }: { columns: NonNullable<BoardPreview['lists']> }) {
  const tr = useUiText();
  const maximum = columns.reduce((largest, column) => Math.max(largest, column.taskCount), 1);
  return (
    <ul
      aria-label={tr('boards.tasksPerColumn')}
      className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(2.75rem,1fr))] gap-x-1.5 gap-y-2"
    >
      {columns.map((column) => (
        <li key={column.id} className="min-w-0">
          <div className="flex h-6 items-end" aria-hidden="true">
            <div
              className={cn(
                'w-full grow-y',
                column.mappedStatus === TaskStatus.DONE ? 'bg-teal' : 'bg-track-strong',
              )}
              style={{ height: `${(column.taskCount / maximum) * 100}%` }}
            />
          </div>
          <div className="mt-1 truncate text-caption text-ink2" title={column.name}>
            {column.name}
          </div>
          <span className="mono text-caption text-ink2">{column.taskCount}</span>
        </li>
      ))}
    </ul>
  );
}

function BoardCard({ board, page }: { board: BoardPreview; page: number }) {
  const tr = useUiText();
  const completionId = useId();
  const { taskCount, completedTaskCount } = board;
  // The ring measures completed tasks across the Board; the bars below only cover visible columns.
  const completion =
    taskCount !== undefined && completedTaskCount !== undefined
      ? taskCount > 0
        ? (completedTaskCount / taskCount) * 100
        : 0
      : undefined;
  return (
    <Link
      href={`/boards/${encodeURIComponent(board.id)}${pageSearch(page)}`}
      aria-label={board.name}
      aria-describedby={completion !== undefined ? completionId : undefined}
      prefetch={false}
      className="group block h-full min-w-0"
    >
      <Panel
        className="relative h-full overflow-hidden hover-lift"
        bodyClass="flex h-full flex-col px-5 pt-5 sm:px-6 sm:pt-6"
      >
        {completion !== undefined && (
          <div aria-hidden="true" className="absolute inset-x-0 top-0">
            <Progress value={completion} thin />
          </div>
        )}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            {board.updatedAt && (
              <time
                className="mono text-caption text-ink2"
                dateTime={board.updatedAt}
                title={tr('boards.boardUpdatedAt')}
              >
                {boardDate().format(new Date(board.updatedAt))}
              </time>
            )}
            <h2 className="mt-1 font-display font-light text-title text-ink [overflow-wrap:anywhere] group-hover:text-teal-d">
              {board.name}
            </h2>
            {board.descriptionSnippet && (
              <p className="mt-1 line-clamp-2 text-body-small text-ink2 [overflow-wrap:anywhere]">
                {board.descriptionSnippet}
              </p>
            )}
          </div>
          {completion !== undefined && (
            <div className="shrink-0">
              <span id={completionId} className="sr-only">
                {tr('boards.completedTasks', { value: completedTaskCount, value2: taskCount })}
              </span>
              <div aria-hidden="true">
                <Ring
                  value={completion}
                  label={formatCompletion(completion)}
                  size={88}
                  sub={taskCount === 0 ? tr('boards.noTasks') : tr('common.done')}
                />
              </div>
            </div>
          )}
        </div>
        {!!board.lists?.length && <ColumnDistribution columns={board.lists} />}
        <footer className="mt-auto pt-4">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line pt-3 pr-11 text-caption text-ink2">
            {board.memberCount !== undefined && (
              <span className="inline-flex items-center gap-1.5">
                <Icon name="users" size={14} />
                {tr('boards.memberCount', { value: board.memberCount })}
              </span>
            )}
            <span className="ml-auto inline-flex items-center gap-2 group-hover:text-teal-d">
              {taskCount !== undefined && tr('boards.taskCount', { value: taskCount })}
              <Icon name="arrow" size={14} />
            </span>
          </div>
        </footer>
      </Panel>
    </Link>
  );
}

export default function BoardsScene({ page }: { page: number }) {
  const tr = useUiText();
  const create = useDirectoryCreation('board');
  const readPage = useCallback(
    (token: string, signal: AbortSignal) => readBoardDirectory(token, page, signal),
    [page],
  );
  const { state, retry } = useAuthenticatedRead(readPage);
  const directory = state.status === 'ready' ? state.data : undefined;

  return (
    <section className="space-y-3">
      <PageHeader
        title={tr('nav.boards')}
        right={
          <>
            {directory && <DirectorySummary total={directory.total} summary={directory.summary} />}
            {create.button}
          </>
        }
      />
      {state.status === 'loading' && (
        <Panel>
          <Loading label={tr('boards.loadingBoards')} />
        </Panel>
      )}
      {state.status === 'error' && (
        <ErrorState
          title={tr('boards.boardsUnavailable')}
          description={state.message}
          onRetry={retry}
        />
      )}
      {directory && (
        <>
          {directory.items.length ? (
            <ul
              aria-label={tr('boards.boardDirectory')}
              className="grid gap-5 md:grid-cols-2 xl:grid-cols-3"
            >
              {directory.items.map((board) => (
                <li className="relative min-w-0" key={board.id}>
                  <BoardCard board={board} page={directory.page} />
                  <ResourceDirectoryAction
                    kind="board"
                    id={board.id}
                    name={board.name}
                    onChanged={retry}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title={
                directory.total > 0 ? tr('boards.emptyBoardPage') : tr('boards.noVisibleBoards')
              }
              description={
                directory.total > 0 ? tr('boards.firstPageHint') : tr('boards.boardsHint')
              }
              action={
                directory.page > 1 ? (
                  <Link className={pagerLinkClass} href="/boards">
                    {tr('common.firstPage')}
                  </Link>
                ) : (
                  create.button
                )
              }
            />
          )}
          {directory.totalPages > 1 && directory.items.length > 0 && (
            <nav
              aria-label={tr('boards.boardPagination')}
              className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2"
            >
              <span className="mono text-caption text-ink2" role="status">
                {tr('common.pageOf', { value: directory.page, value2: directory.totalPages })}
              </span>
              <div className="flex flex-wrap gap-2">
                {directory.hasPrev && (
                  <Link
                    className={pagerLinkClass}
                    href={`/boards${pageSearch(directory.page - 1)}`}
                    prefetch={false}
                  >
                    <Icon name="back" size={14} />
                    {tr('common.previous')}
                  </Link>
                )}
                {directory.hasNext && (
                  <Link
                    className={pagerLinkClass}
                    href={`/boards${pageSearch(directory.page + 1)}`}
                    prefetch={false}
                  >
                    {tr('common.next')}
                    <Icon name="arrow" size={14} />
                  </Link>
                )}
              </div>
            </nav>
          )}
        </>
      )}
      {create.dialog}
    </section>
  );
}
