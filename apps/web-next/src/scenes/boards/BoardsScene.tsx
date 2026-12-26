'use client';

import { useCallback, useId } from 'react';
import Link from 'next/link';
import { TaskStatus, type BoardDirectorySummary } from '@agent-chamber/shared';
import { readBoardDirectory, type BoardPreview } from '../../lib/boards-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  EmptyState,
  ErrorState,
  Icon,
  Loading,
  Panel,
  Progress,
  Ring,
  SectionTitle,
} from '../../ui';
import { cn } from '../../utils/cn';

const boardDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
const boardNumber = new Intl.NumberFormat('zh-CN');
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
  const completion =
    summary && summary.taskCount > 0
      ? (summary.completedTaskCount / summary.taskCount) * 100
      : undefined;
  const metrics = [{ label: '看板', value: boardNumber.format(total) }];
  if (summary) {
    metrics.push(
      { label: '全部任务', value: boardNumber.format(summary.taskCount) },
      { label: '已完成任务', value: boardNumber.format(summary.completedTaskCount) },
      { label: '完成率', value: completion === undefined ? '—' : formatCompletion(completion) },
    );
  }

  return (
    <dl
      aria-label="看板目录统计"
      className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-4 sm:gap-x-5"
    >
      {metrics.map(({ label, value }) => (
        <div key={label} className="min-w-0 border-l border-line2 py-1 pl-4">
          <dt className="label text-caption text-ink2">{label}</dt>
          <dd className="mt-1 font-display font-light text-heading text-ink">
            {value}
            {label === '完成率' && completion !== undefined && (
              <div aria-hidden="true" className="mt-2 max-w-32">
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
  const maximum = columns.reduce((largest, column) => Math.max(largest, column.taskCount), 1);
  return (
    <ul
      aria-label="各列任务数"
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
                title="看板更新时间"
              >
                {boardDate.format(new Date(board.updatedAt))}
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
                {completedTaskCount} / {taskCount} 项任务已完成
              </span>
              <div aria-hidden="true">
                <Ring
                  value={completion}
                  label={formatCompletion(completion)}
                  size={88}
                  sub={taskCount === 0 ? '暂无任务' : '已完成'}
                />
              </div>
            </div>
          )}
        </div>
        {!!board.lists?.length && <ColumnDistribution columns={board.lists} />}
        <footer className="mt-auto pt-4">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-line pt-3 text-caption text-ink2">
            {board.memberCount !== undefined && (
              <span className="inline-flex items-center gap-1.5">
                <Icon name="users" size={14} />
                {board.memberCount} 位成员
              </span>
            )}
            <span className="ml-auto inline-flex items-center gap-2 group-hover:text-teal-d">
              {taskCount !== undefined && `${taskCount} 项任务`}
              <Icon name="arrow" size={14} />
            </span>
          </div>
        </footer>
      </Panel>
    </Link>
  );
}

export default function BoardsScene({ page }: { page: number }) {
  const readPage = useCallback(
    (token: string, signal: AbortSignal) => readBoardDirectory(token, page, signal),
    [page],
  );
  const { state, retry } = useAuthenticatedRead(readPage);
  const directory = state.status === 'ready' ? state.data : undefined;

  return (
    <section className="space-y-6">
      <SectionTitle seq="项目目录" title="Boards 项目看板" />
      {state.status === 'loading' && (
        <Panel>
          <Loading label="正在读取看板目录" />
        </Panel>
      )}
      {state.status === 'error' && (
        <ErrorState title="看板目录暂不可用" description={state.message} onRetry={retry} />
      )}
      {directory && (
        <>
          <DirectorySummary total={directory.total} summary={directory.summary} />
          {directory.items.length ? (
            <ul aria-label="看板目录" className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
              {directory.items.map((board) => (
                <li className="min-w-0" key={board.id}>
                  <BoardCard board={board} page={directory.page} />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title={directory.total > 0 ? '本页没有看板' : '没有可查看的看板'}
              description={
                directory.total > 0
                  ? '返回第一页查看当前可用的看板。'
                  : '可访问的项目看板会在这里显示。'
              }
              action={
                directory.page > 1 ? (
                  <Link className={pagerLinkClass} href="/boards">
                    返回第一页
                  </Link>
                ) : undefined
              }
            />
          )}
          {directory.totalPages > 1 && directory.items.length > 0 && (
            <nav
              aria-label="看板目录分页"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2"
            >
              <span className="mono text-caption text-ink2" role="status">
                第 {directory.page} / {directory.totalPages} 页
              </span>
              <div className="flex flex-wrap gap-2">
                {directory.hasPrev && (
                  <Link
                    className={pagerLinkClass}
                    href={`/boards${pageSearch(directory.page - 1)}`}
                    prefetch={false}
                  >
                    <Icon name="back" size={14} />
                    上一页
                  </Link>
                )}
                {directory.hasNext && (
                  <Link
                    className={pagerLinkClass}
                    href={`/boards${pageSearch(directory.page + 1)}`}
                    prefetch={false}
                  >
                    下一页
                    <Icon name="arrow" size={14} />
                  </Link>
                )}
              </div>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
