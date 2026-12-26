'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import type { Milestone } from '@/types';
import type { BoardTaskFilters } from './board-task-filters';

/** Controlled workspace header. Queries and management dialogs stay with the Board page. */
export function BoardToolbar({
  title,
  actions,
  boardName,
  filters,
  onFiltersChange,
  keyword,
  onKeywordChange,
  milestones,
  labels,
}: {
  /** Existing identity/legend controls. */
  title: ReactNode;
  /** Existing management actions; no second source of permission rules. */
  actions: ReactNode;
  /** Human-readable query scope. */
  boardName: string;
  /** One predicate selection shared by columns and search. */
  filters: BoardTaskFilters;
  /** Replace only the selected predicates. */
  onFiltersChange: (filters: BoardTaskFilters) => void;
  /** Search text stays intact when the status scope widens. */
  keyword: string;
  /** Empty text returns to the Board scene. */
  onKeywordChange: (value: string) => void;
  /** Undefined means unavailable, not an empty successful option list. */
  milestones?: Milestone[];
  /** Complete server-projected Board label candidates. */
  labels: string[];
}) {
  const t = useTranslations('boards');
  const global = useTranslations();
  const statusName =
    filters.status === 'all'
      ? t('filter.allStatuses')
      : filters.status
        ? global(`tasks.status.${filters.status}` as Parameters<typeof global>[0])
        : t('filter.activeTasks');
  const selectedMilestone =
    filters.milestone === 'none'
      ? t('filter.unassigned')
      : milestones?.find((item) => item.id === filters.milestone)?.name || filters.milestone;
  const selectClass =
    'h-9 min-w-0 max-w-full w-44 rounded-md border border-input bg-background px-3 text-sm';
  return (
    <div className="mb-4 min-w-0 shrink-0 space-y-3">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">{title}</div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input
          aria-label={t('search.label')}
          placeholder={t('search.placeholder')}
          value={keyword}
          maxLength={200}
          onChange={(event) => onKeywordChange(event.target.value)}
          className="h-9 min-w-0 w-full sm:w-72"
        />
        {keyword && (
          <Button size="sm" variant="ghost" onClick={() => onKeywordChange('')}>
            {t('search.clear')}
          </Button>
        )}
        <select
          aria-label={t('search.status')}
          className={selectClass}
          value={filters.status}
          onChange={(event) => onFiltersChange({ ...filters, status: event.target.value })}
        >
          <option value="">{t('filter.activeTasks')}</option>
          {['backlog', 'todo', 'in_progress', 'review', 'done', 'blocked'].map((status) => (
            <option key={status} value={status}>
              {global(`tasks.status.${status}` as Parameters<typeof global>[0])}
            </option>
          ))}
          <option value="all">{t('filter.allStatuses')}</option>
        </select>
        <select
          aria-label={t('search.milestone')}
          className={selectClass}
          value={filters.milestone}
          disabled={milestones === undefined}
          onChange={(event) => onFiltersChange({ ...filters, milestone: event.target.value })}
        >
          <option value="">{t('filter.allMilestones')}</option>
          <option value="none">{t('filter.unassigned')}</option>
          {(milestones ?? []).map((milestone) => (
            <option key={milestone.id} value={milestone.id}>
              {milestone.name}
            </option>
          ))}
        </select>
        <select
          aria-label={t('search.labels')}
          className={selectClass}
          value={filters.label}
          onChange={(event) => onFiltersChange({ ...filters, label: event.target.value })}
        >
          <option value="">{t('filter.allLabels')}</option>
          {Array.from(new Set([...labels, ...(filters.label ? [filters.label] : [])])).map(
            (label) => (
              <option key={label} value={label}>
                {label}
              </option>
            ),
          )}
        </select>
      </div>
      {keyword.trim() && (
        <p className="text-xs text-muted-foreground break-words" role="status">
          {t('search.scope', { board: boardName, status: statusName })}
          {selectedMilestone && ` · ${selectedMilestone}`}
          {filters.label && ` · ${filters.label}`}
        </p>
      )}
    </div>
  );
}
