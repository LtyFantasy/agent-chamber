'use client';

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useCallback, useState } from 'react';
import type { MemoryFormationState, MemoryNominationStatus } from '@agent-chamber/shared';
import {
  MEMORY_AGGREGATE_PAGE_SIZE,
  MEMORY_LEDGER_PAGE_SIZE,
  readMemoryNominations,
  type MemoryNomination,
  type MemoryNominationPage,
  type MemoryProject,
} from '../../lib/memory-api';
import { HttpError } from '../../lib/http';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  MEMORY_FORMATION_FILTERS,
  MEMORY_FORMATION_LABEL,
  MEMORY_STATUS_LABEL,
  memoryDetailFrom,
  memoryDetailHref,
  memoryLiteralMatch,
  memoryMergeByCreatedAt,
  memoryPagination,
  memoryTabForRow,
  type MemoryTab,
  type MemoryWorkbenchQuery,
} from '../../lib/memory-routes';
import { Button, EmptyState, ErrorState, FilterGroup, Loading, Tabs, Tag } from '../../ui';

interface AggregateRoute {
  id: string;
  filter: { status: MemoryNominationStatus; formationState?: MemoryFormationState };
  data: MemoryNominationPage | null;
  failed: boolean;
}
interface AggregateResult {
  routes: AggregateRoute[];
}

function routeTotal(route: AggregateRoute, tab: MemoryTab): number | undefined {
  if (route.failed || !route.data) return undefined;
  if (route.data.items.some((row) => memoryTabForRow(row) !== tab)) return undefined;
  return route.data.total;
}

const NOMINATION_ROUTES = MEMORY_FORMATION_FILTERS.map((state) => ({
  id: state,
  filter: { status: 'active' as const, formationState: state },
}));
const INACTIVE_ROUTES: Array<{ id: string; filter: { status: MemoryNominationStatus } }> = [
  { id: 'superseded', filter: { status: 'superseded' } },
  { id: 'withdrawn', filter: { status: 'withdrawn' } },
];

function routeLabel({ filter }: Pick<AggregateRoute, 'filter'>) {
  return filter.formationState
    ? MEMORY_FORMATION_LABEL[filter.formationState]
    : MEMORY_STATUS_LABEL[filter.status];
}

function useMemoryLedger(projectId: string, page: number) {
  const [revision, setRevision] = useState(0);
  const rememberedRead = useCallback(
    (token: string, signal: AbortSignal) =>
      readMemoryNominations(
        token,
        projectId,
        { page, pageSize: MEMORY_LEDGER_PAGE_SIZE, status: 'active', formationState: 'committed' },
        signal,
      ),
    [page, projectId],
  );
  const remembered = useAuthenticatedRead(rememberedRead, revision);
  const aggregateRead = useCallback(
    async (token: string, signal: AbortSignal): Promise<AggregateResult> => {
      const definitions = [...NOMINATION_ROUTES, ...INACTIVE_ROUTES];
      const settled = await Promise.allSettled(
        definitions.map((route) =>
          readMemoryNominations(
            token,
            projectId,
            { page: 1, pageSize: MEMORY_AGGREGATE_PAGE_SIZE, ...route.filter },
            signal,
          ),
        ),
      );
      if (signal.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
      // A 401 must escape allSettled so withAuthRetry can rotate once; other failures stay route-local.
      const unauthorized = settled.find(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof HttpError &&
          result.reason.status === 401,
      );
      if (unauthorized?.status === 'rejected') throw unauthorized.reason;
      return {
        routes: settled.map((result, index) => ({
          ...definitions[index],
          data: result.status === 'fulfilled' ? result.value : null,
          failed: result.status === 'rejected',
        })),
      };
    },
    [projectId],
  );
  const aggregate = useAuthenticatedRead(aggregateRead, revision);
  return { remembered, aggregate, retry: () => setRevision((value) => value + 1) };
}

function Nominator({ row }: { row: MemoryNomination }) {
  const tr = useUiText();
  const name =
    row.nominatorName ??
    (row.nominatorType === 'system' ? tr('common.system') : row.nominatorId.slice(0, 8));
  return (
    <>
      {name}
      {row.nominatorDeletedAt && (
        <span className="ml-1 text-mute-strong">{tr('common.deletedSuffix')}</span>
      )}
    </>
  );
}

function MetadataTable({
  rows,
  projectId,
  from,
}: {
  rows: MemoryNomination[];
  projectId: string;
  from: string | null;
}) {
  const tr = useUiText();
  return (
    <div className="max-w-full" role="region" aria-label={tr('memory.metadataLedger')}>
      <ul className="space-y-3 md:hidden">
        {rows.map((row) => (
          <li key={row.id} className="border border-line bg-paper/60 p-3 text-body-small text-ink2">
            <div className="flex flex-wrap gap-2">
              <Tag>{row.category}</Tag>
              <Tag>{MEMORY_STATUS_LABEL[row.status]}</Tag>
              <Tag>{MEMORY_FORMATION_LABEL[row.formationState]}</Tag>
            </div>
            <p className="mt-2">
              {tr('memory.nominatorLabel')}
              <Nominator row={row} />
            </p>
            <p className="mt-1">
              <time dateTime={row.createdAt}>
                {new Date(row.createdAt).toLocaleString(uiLocale(), { hour12: false })}
              </time>
            </p>
            <Link
              prefetch={false}
              className="mt-2 inline-flex min-h-11 items-center text-teal-d hover:underline"
              href={memoryDetailHref(row.id, projectId, null, from)}
            >
              {tr('memory.viewMetadata')}
            </Link>
          </li>
        ))}
      </ul>
      <div className="hidden max-w-full overflow-x-auto md:block" tabIndex={0}>
        <table className="w-full min-w-[44rem] border-collapse text-left text-caption">
          <thead>
            <tr className="border-b border-line text-mute-strong">
              <th className="p-2">{tr('memory.category')}</th>
              <th className="p-2">{tr('memory.ledgerStatus')}</th>
              <th className="p-2">{tr('memory.formationStatus')}</th>
              <th className="p-2">{tr('memory.nominator')}</th>
              <th className="p-2">{tr('common.createdAt')}</th>
              <th className="p-2">{tr('memory.details')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-line">
                <td className="p-2">{row.category}</td>
                <td className="p-2">{MEMORY_STATUS_LABEL[row.status]}</td>
                <td className="p-2">{MEMORY_FORMATION_LABEL[row.formationState]}</td>
                <td className="p-2">
                  <Nominator row={row} />
                </td>
                <td className="p-2">
                  <time dateTime={row.createdAt}>
                    {new Date(row.createdAt).toLocaleString(uiLocale(), { hour12: false })}
                  </time>
                </td>
                <td className="p-2">
                  <Link
                    prefetch={false}
                    className="inline-flex min-h-11 items-center text-teal-d hover:underline"
                    href={memoryDetailHref(row.id, projectId, null, from)}
                  >
                    {tr('memory.viewMetadata')}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LedgerRow({
  row,
  projectId,
  from,
  onOpenDetail,
}: {
  row: MemoryNomination;
  projectId: string;
  from: string | null;
  onOpenDetail: (id: string) => void;
}) {
  const tr = useUiText();
  if (row.projection === 'metadata')
    return (
      <li className="border border-line bg-input p-3" data-testid="memory-metadata-row">
        <div className="flex flex-wrap items-center gap-2">
          <Tag tone="amber">{tr('memory.sourceHidden')}</Tag>
          <Tag>{row.category}</Tag>
          <span className="text-caption">
            {MEMORY_STATUS_LABEL[row.status]} / {MEMORY_FORMATION_LABEL[row.formationState]}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption text-ink2">{tr('memory.contentHidden')}</span>
          <Link
            prefetch={false}
            className="inline-flex min-h-11 items-center text-teal-d hover:underline"
            href={memoryDetailHref(row.id, projectId, null, from)}
          >
            {tr('memory.viewMetadata')}
          </Link>
        </div>
      </li>
    );
  return (
    <li className="min-w-0">
      <Link
        prefetch={false}
        href={memoryDetailHref(row.id, projectId, null, from)}
        onClick={(event) => {
          // 普通左键留在工作台开抽屉；修饰键/中键仍走真实链接（新标签页、分享、无 JS 兜底）。
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            event.button !== 0
          )
            return;
          event.preventDefault();
          onOpenDetail(row.id);
        }}
        className="flex h-full min-w-0 flex-col border border-line bg-paper/60 p-4 transition-colors hover:border-teal focus-visible:border-teal"
      >
        <span className="flex flex-wrap items-center gap-2">
          <Tag tone="teal">{row.category}</Tag>
          <Tag>{MEMORY_STATUS_LABEL[row.status]}</Tag>
          <Tag>{MEMORY_FORMATION_LABEL[row.formationState]}</Tag>
          {row.deferred && <Tag tone="amber">{tr('memory.engineDeferred')}</Tag>}
        </span>
        <span className="mt-3 block break-words font-display text-subtitle leading-snug text-ink">
          {row.subject}
        </span>
        <span className="mt-1 block text-caption text-ink2">
          {tr('memory.scopeLabel', { value: row.scope })}
        </span>
        <span className="mt-3 line-clamp-3 block whitespace-pre-wrap break-words text-body-small text-ink2">
          {row.contentExcerpt || tr('memory.summaryUnavailable')}
        </span>
        <span className="mt-auto flex flex-wrap gap-x-3 gap-y-1 pt-3 text-caption text-mute-strong">
          <span>
            {tr('memory.nominatorLabel')}
            <Nominator row={row} />
          </span>
          <time dateTime={row.createdAt}>
            {new Date(row.createdAt).toLocaleString(uiLocale(), { hour12: false })}
          </time>
        </span>
      </Link>
    </li>
  );
}

function PageControls({
  page,
  total,
  pageSize,
  onPage,
}: {
  page: number;
  total: number;
  pageSize: number;
  onPage: (page: number) => void;
}) {
  const tr = useUiText();
  const pagination = memoryPagination(total, page, pageSize);
  if (pagination.totalPages <= 1) return null;
  return (
    <nav
      aria-label={tr('memory.savedPages')}
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"
    >
      <Button
        size="sm"
        variant="ghost"
        icon="back"
        disabled={!pagination.hasPrev}
        onClick={() => onPage(page - 1)}
      >
        {tr('common.previous')}
      </Button>
      <span className="mono text-caption">
        {tr('common.paginationTotal', {
          value: page,
          value2: pagination.totalPages,
          value3: total,
        })}
      </span>
      <Button
        size="sm"
        variant="ghost"
        icon="arrow"
        disabled={!pagination.hasNext}
        onClick={() => onPage(page + 1)}
      >
        {tr('common.next')}
      </Button>
    </nav>
  );
}

export function MemoryLedger({
  project,
  query,
  onNavigate,
  onOpenDetail,
}: {
  project: MemoryProject;
  query: MemoryWorkbenchQuery;
  onNavigate: (next: MemoryWorkbenchQuery, push?: boolean) => void;
  onOpenDetail: (id: string) => void;
}) {
  const tr = useUiText();
  const ledger = useMemoryLedger(project.id, query.page);
  const literalQuery = query.mode === 'literal' ? query.q : '';
  const from = memoryDetailFrom({ ...query, project: project.id });
  const aggregate = ledger.aggregate.state.status === 'ready' ? ledger.aggregate.state.data : null;
  const routesFor = useCallback(
    (tab: MemoryTab) =>
      aggregate?.routes.filter((route) =>
        tab === 'nominations'
          ? MEMORY_FORMATION_FILTERS.some((state) => state === route.id)
          : tab === 'inactive'
            ? route.id === 'superseded' || route.id === 'withdrawn'
            : false,
      ) ?? [],
    [aggregate],
  );
  const countFor = useCallback(
    (tab: MemoryTab) => {
      if (tab === 'committed')
        return ledger.remembered.state.status === 'ready'
          ? ledger.remembered.state.data.total
          : undefined;
      const routes = routesFor(tab);
      const totals = routes.map((route) => routeTotal(route, tab));
      return totals.length > 0 && totals.every((total) => total !== undefined)
        ? totals.reduce<number>((sum, total) => sum + (total ?? 0), 0)
        : undefined;
    },
    [ledger.remembered.state, routesFor],
  );

  function body(tab: MemoryTab) {
    if (tab === 'committed') {
      if (ledger.remembered.state.status === 'loading')
        return <Loading label={tr('memory.loadingSaved')} />;
      if (ledger.remembered.state.status === 'error')
        return (
          <ErrorState
            title={tr('memory.savedLoadFailed')}
            description={ledger.remembered.state.message}
            onRetry={ledger.retry}
          />
        );
      const page = ledger.remembered.state.data;
      const rows = literalQuery
        ? page.items.filter((row) => memoryLiteralMatch(row, literalQuery))
        : page.items;
      return (
        <div className="space-y-4">
          {literalQuery && (
            <p role="status" className="text-caption text-ink2">
              {tr('memory.literalPageHint', { value: page.page, value2: page.items.length })}
            </p>
          )}
          {!rows.length ? (
            <EmptyState
              title={literalQuery ? tr('memory.noLiteralMatches') : tr('memory.noSavedClaims')}
              description={literalQuery ? tr('memory.filterHint') : tr('memory.savedHint')}
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {literalQuery && (
                    <Button size="sm" onClick={() => onNavigate({ ...query, q: '', page: 1 })}>
                      {tr('memory.clearKeyword')}
                    </Button>
                  )}
                  {page.total > 0 && page.items.length === 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onNavigate({ ...query, page: 1 })}
                    >
                      {tr('memory.firstPage')}
                    </Button>
                  )}
                </div>
              }
            />
          ) : project.canReadContent ? (
            <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {rows.map((row) => (
                <LedgerRow
                  key={row.id}
                  row={row}
                  projectId={project.id}
                  from={from}
                  onOpenDetail={onOpenDetail}
                />
              ))}
            </ul>
          ) : (
            <MetadataTable rows={rows} projectId={project.id} from={from} />
          )}
          <PageControls
            page={page.page}
            total={page.total}
            pageSize={page.pageSize}
            onPage={(next) => onNavigate({ ...query, page: next })}
          />
        </div>
      );
    }
    if (ledger.aggregate.state.status === 'loading')
      return <Loading label={tr('memory.loadingLedger')} />;
    if (ledger.aggregate.state.status === 'error')
      return (
        <ErrorState
          title={tr('memory.aggregateFailed')}
          description={ledger.aggregate.state.message}
          onRetry={ledger.retry}
        />
      );
    const routes = routesFor(tab);
    const relevantRoutes =
      tab === 'nominations' && query.formation !== 'all'
        ? routes.filter((route) => route.id === query.formation)
        : routes;
    const failed = relevantRoutes.filter((route) => route.failed);
    if (relevantRoutes.length > 0 && failed.length === relevantRoutes.length) {
      return (
        <ErrorState
          title={
            query.formation !== 'all'
              ? tr('memory.categoryUnavailable')
              : tr('memory.ledgerCategoryUnavailable')
          }
          description={tr('memory.allSectionsFailed')}
          onRetry={ledger.retry}
        />
      );
    }
    const capped = routes.filter(
      (route) => route.data && route.data.total > route.data.items.length,
    );
    let rows = memoryMergeByCreatedAt(routes.map((route) => route.data?.items ?? [])).filter(
      (row) => memoryTabForRow(row) === tab,
    );
    if (tab === 'nominations' && query.formation !== 'all')
      rows = rows.filter((row) => row.formationState === query.formation);
    if (literalQuery) rows = rows.filter((row) => memoryLiteralMatch(row, literalQuery));
    return (
      <div className="space-y-4">
        {failed.length > 0 && (
          <div
            role="alert"
            className="border border-amber/50 bg-amber/5 p-3 text-body-small text-ink2"
          >
            <p>
              {tr('memory.failedSections', { value: failed.length })}
              {failed.map((route) => routeLabel(route)).join(' · ')}
            </p>
            <Button size="sm" variant="ghost" className="mt-2" onClick={ledger.retry}>
              {tr('memory.retrySections')}
            </Button>
          </div>
        )}
        {capped.length > 0 && (
          <p role="status" className="text-caption text-ink2">
            {tr('memory.sectionLimit')}
            {capped
              .map((route) =>
                tr('memory.sectionTotals', {
                  value: routeLabel(route),
                  value2: route.data?.total,
                  value3: route.data?.items.length,
                }),
              )
              .join(' · ')}
            {tr('memory.partialPagination')}
          </p>
        )}
        <p className="text-caption text-ink2">
          {tr('memory.loadedCount', {
            value: rows.length,
            value2: literalQuery && tr('memory.loadedOnly'),
          })}
        </p>
        {tab === 'nominations' && (
          <FilterGroup
            label={tr('memory.filterFormation')}
            value={query.formation}
            onChange={(formation) =>
              onNavigate({ ...query, formation: formation as MemoryWorkbenchQuery['formation'] })
            }
            items={[
              { id: 'all', label: tr('common.all'), count: countFor('nominations') },
              ...NOMINATION_ROUTES.map((route) => {
                const loaded = aggregate?.routes.find((item) => item.id === route.id);
                return {
                  id: route.id,
                  label: routeLabel(route),
                  count: loaded ? routeTotal(loaded, 'nominations') : undefined,
                };
              }),
            ]}
          />
        )}
        {!rows.length ? (
          failed.length > 0 ? (
            <div
              role="status"
              className="border border-amber/60 p-4 text-body text-ink2"
              data-testid="memory-partial-empty"
            >
              <p>{tr('memory.partialEmpty')}</p>
              <p className="mt-1 text-body-small">{tr('memory.partialEmptyHint')}</p>
            </div>
          ) : (
            <EmptyState
              title={
                literalQuery || query.formation !== 'all'
                  ? tr('memory.noLoadedMatches')
                  : tab === 'nominations'
                    ? tr('memory.noNominations')
                    : tr('memory.noInactiveClaims')
              }
              description={
                literalQuery ? tr('memory.loadedSearchHint') : tr('memory.tabMembership')
              }
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {literalQuery && (
                    <Button size="sm" onClick={() => onNavigate({ ...query, q: '' })}>
                      {tr('memory.clearKeyword')}
                    </Button>
                  )}
                  {query.formation !== 'all' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onNavigate({ ...query, formation: 'all' })}
                    >
                      {tr('memory.clearFormationFilter')}
                    </Button>
                  )}
                </div>
              }
            />
          )
        ) : project.canReadContent ? (
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {rows.map((row) => (
              <LedgerRow
                key={row.id}
                row={row}
                projectId={project.id}
                from={from}
                onOpenDetail={onOpenDetail}
              />
            ))}
          </ul>
        ) : (
          <MetadataTable rows={rows} projectId={project.id} from={from} />
        )}
      </div>
    );
  }

  return (
    <section aria-label={tr('memory.ledgerViews')}>
      {!project.canReadContent && (
        <p
          role="status"
          className="mb-4 border-l-2 border-amber bg-amber/5 px-3 py-2 text-body-small text-ink2"
        >
          {tr('memory.observerHint')}
        </p>
      )}
      <Tabs
        label={tr('memory.ledgerCategory')}
        value={query.tab}
        onChange={(id) =>
          onNavigate({ ...query, tab: id as MemoryTab, page: 1, formation: 'all' }, true)
        }
        items={(['committed', 'nominations', 'inactive'] as const).map((tab) => ({
          id: tab,
          label:
            tab === 'committed'
              ? tr('memory.saved')
              : tab === 'nominations'
                ? tr('memory.nominations')
                : tr('memory.inactive'),
          count: countFor(tab),
          content: body(tab),
        }))}
      />
    </section>
  );
}
