'use client';

import { useLocale, useTranslations } from 'next-intl';
import type { PaginatedResponse, TaskSummary } from '@/types';
import { Button } from '@/components/ui/button';
import { Loading } from '@/components/ui/loading';
import { QueryFeedback } from '@/components/ui/query-feedback';
import { errorMessageOf } from '@/lib/error-message';
import { TaskCardBadges } from '@/components/tasks/task-card-badges';

/** Compact paginated search results; task editing stays in the existing shared panel. */
export function BoardTaskResults({
  data,
  error,
  pending,
  page,
  onPage,
  onRetry,
  onSelect,
  onAllStatuses,
  onClearFilters,
  listNames,
}: {
  /** The current scoped page, never a previous scope's placeholder. */
  data?: PaginatedResponse<TaskSummary>;
  /** Current page error; a successful cached page remains visible. */
  error: unknown;
  /** Read busy state. */
  pending: boolean;
  /** Current ordinary page number. */
  page: number;
  /** Page selection does not reset query predicates. */
  onPage: (page: number) => void;
  /** Retry only this result page. */
  onRetry: () => void;
  /** Open the same detail panel used by cards. */
  onSelect: (id: string) => void;
  /** Widen status scope without losing the search text. */
  onAllStatuses: () => void;
  /** Clear predicates without clearing the search text. */
  onClearFilters: () => void;
  /** Current column names enrich older task summary responses. */
  listNames: Record<string, string>;
}) {
  const t = useTranslations('boards');
  const common = useTranslations('common');
  const locale = useLocale();
  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border/60 bg-card/30 p-3"
      data-task-results
      tabIndex={-1}
    >
      {error != null && (
        <QueryFeedback
          compact={data !== undefined}
          message={errorMessageOf(
            error,
            common(data === undefined ? 'loadFailed' : 'refreshFailed'),
          )}
          onRetry={onRetry}
          busy={pending}
        />
      )}
      {data === undefined && pending && <Loading />}
      {data && (
        <>
          <p className="mb-3 text-sm text-muted-foreground">
            {t('search.resultCount', { count: data.total })}
          </p>
          {data.items.length === 0 ? (
            <div className="space-y-3 py-6">
              <p>{t('search.empty')}</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={onAllStatuses}>
                  {t('search.allStatuses')}
                </Button>
                <Button variant="ghost" size="sm" onClick={onClearFilters}>
                  {t('search.clearFilters')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {data.items.map((task) => (
                <div
                  key={task.id}
                  data-task-card={task.id}
                  className="rounded-md border border-border/60 bg-card/60 p-3"
                >
                  <button
                    type="button"
                    data-task-title={task.id}
                    title={task.title}
                    className="block w-full break-words text-left text-sm font-medium line-clamp-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onSelect(task.id)}
                  >
                    {task.title}
                  </button>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                    <div>
                      <span className="text-xs text-muted-foreground">
                        {task.listName || listNames[task.listId ?? '']}
                      </span>
                      <TaskCardBadges task={task} hasBlockers={task.hasBlockers} />
                    </div>
                    {task.updatedAt && (
                      <time
                        dateTime={new Date(task.updatedAt).toISOString()}
                        className="text-xs text-muted-foreground"
                      >
                        {t('search.updated', {
                          date: new Date(task.updatedAt).toLocaleString(locale),
                        })}
                      </time>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="mt-4 flex items-center justify-between gap-3">
            <Button
              size="sm"
              variant="outline"
              disabled={page <= 1 || pending}
              onClick={() => onPage(page - 1)}
            >
              {t('search.previous')}
            </Button>
            <span className="text-xs text-muted-foreground">
              {t('search.page', { page, pages: Math.max(1, data.totalPages) })}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={!data.hasNext || pending}
              onClick={() => onPage(page + 1)}
            >
              {t('search.next')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
