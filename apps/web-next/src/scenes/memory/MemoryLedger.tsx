'use client';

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
  label: string;
  filter: { status?: MemoryNominationStatus; formationState?: MemoryFormationState };
  data: MemoryNominationPage | null;
  error: string | null;
}
interface AggregateResult {
  routes: AggregateRoute[];
}

function routeTotal(route: AggregateRoute, tab: MemoryTab): number | undefined {
  if (route.error || !route.data) return undefined;
  if (route.data.items.some((row) => memoryTabForRow(row) !== tab)) return undefined;
  return route.data.total;
}

const NOMINATION_ROUTES = MEMORY_FORMATION_FILTERS.map((state) => ({
  id: state,
  label: MEMORY_FORMATION_LABEL[state],
  filter: { status: 'active' as const, formationState: state },
}));
const INACTIVE_ROUTES: Array<{
  id: string;
  label: string;
  filter: { status: MemoryNominationStatus };
}> = [
  { id: 'superseded', label: '已被更正', filter: { status: 'superseded' } },
  { id: 'withdrawn', label: '未达成', filter: { status: 'withdrawn' } },
];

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
      if (signal.aborted) throw new HttpError('aborted', '请求已取消');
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
          error:
            result.status === 'fulfilled'
              ? null
              : result.reason instanceof HttpError
                ? result.reason.message
                : '读取失败',
        })),
      };
    },
    [projectId],
  );
  const aggregate = useAuthenticatedRead(aggregateRead, revision);
  return { remembered, aggregate, retry: () => setRevision((value) => value + 1) };
}

function Nominator({ row }: { row: MemoryNomination }) {
  const name =
    row.nominatorName ?? (row.nominatorType === 'system' ? '系统' : row.nominatorId.slice(0, 8));
  return (
    <>
      {name}
      {row.nominatorDeletedAt && <span className="ml-1 text-mute-strong">（已删除）</span>}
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
  return (
    <div className="max-w-full" role="region" aria-label="仅元数据账本">
      <ul className="space-y-3 md:hidden">
        {rows.map((row) => (
          <li key={row.id} className="border border-line bg-paper/60 p-3 text-body-small text-ink2">
            <div className="flex flex-wrap gap-2">
              <Tag>{row.category}</Tag>
              <Tag>{MEMORY_STATUS_LABEL[row.status]}</Tag>
              <Tag>{MEMORY_FORMATION_LABEL[row.formationState]}</Tag>
            </div>
            <p className="mt-2">
              提名者：
              <Nominator row={row} />
            </p>
            <p className="mt-1">
              <time dateTime={row.createdAt}>
                {new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}
              </time>
            </p>
            <Link
              prefetch={false}
              className="mt-2 inline-flex min-h-11 items-center text-teal-d hover:underline"
              href={memoryDetailHref(row.id, projectId, null, from)}
            >
              查看账本元数据
            </Link>
          </li>
        ))}
      </ul>
      <div className="hidden max-w-full overflow-x-auto md:block" tabIndex={0}>
        <table className="w-full min-w-[44rem] border-collapse text-left text-caption">
          <thead>
            <tr className="border-b border-line text-mute-strong">
              <th className="p-2">类别</th>
              <th className="p-2">账本状态</th>
              <th className="p-2">形成态</th>
              <th className="p-2">提名者</th>
              <th className="p-2">创建时间</th>
              <th className="p-2">详情</th>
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
                    {new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}
                  </time>
                </td>
                <td className="p-2">
                  <Link
                    prefetch={false}
                    className="inline-flex min-h-11 items-center text-teal-d hover:underline"
                    href={memoryDetailHref(row.id, projectId, null, from)}
                  >
                    查看账本元数据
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
  if (row.projection === 'metadata')
    return (
      <li className="border border-line bg-input p-3" data-testid="memory-metadata-row">
        <div className="flex flex-wrap items-center gap-2">
          <Tag tone="amber">来源不可见 · 仅元数据</Tag>
          <Tag>{row.category}</Tag>
          <span className="text-caption">
            {MEMORY_STATUS_LABEL[row.status]} / {MEMORY_FORMATION_LABEL[row.formationState]}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption text-ink2">
            正文、主题与来源已隐去；权限恢复后才能阅读。
          </span>
          <Link
            prefetch={false}
            className="inline-flex min-h-11 items-center text-teal-d hover:underline"
            href={memoryDetailHref(row.id, projectId, null, from)}
          >
            查看账本元数据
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
          {row.deferred && <Tag tone="amber">引擎延后</Tag>}
        </span>
        <span className="mt-3 block break-words font-display text-subtitle leading-snug text-ink">
          {row.subject}
        </span>
        <span className="mt-1 block text-caption text-ink2">范围：{row.scope}</span>
        <span className="mt-3 line-clamp-3 block whitespace-pre-wrap break-words text-body-small text-ink2">
          {row.contentExcerpt || '后端未能生成摘要；打开账本可阅读冻结正文。'}
        </span>
        <span className="mt-auto flex flex-wrap gap-x-3 gap-y-1 pt-3 text-caption text-mute-strong">
          <span>
            提名者：
            <Nominator row={row} />
          </span>
          <time dateTime={row.createdAt}>
            {new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}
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
  const pagination = memoryPagination(total, page, pageSize);
  if (pagination.totalPages <= 1) return null;
  return (
    <nav
      aria-label="已记住账本分页"
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"
    >
      <Button
        size="sm"
        variant="ghost"
        icon="back"
        disabled={!pagination.hasPrev}
        onClick={() => onPage(page - 1)}
      >
        上一页
      </Button>
      <span className="mono text-caption">
        第 {page} / {pagination.totalPages} 页 · 共 {total} 条
      </span>
      <Button
        size="sm"
        variant="ghost"
        icon="arrow"
        disabled={!pagination.hasNext}
        onClick={() => onPage(page + 1)}
      >
        下一页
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
        return <Loading label="正在读取已记住账本" />;
      if (ledger.remembered.state.status === 'error')
        return (
          <ErrorState
            title="已记住账本读取失败"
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
              字面过滤只匹配当前第 {page.page} 页的 {page.items.length} 条，不是全库搜索。
            </p>
          )}
          {!rows.length ? (
            <EmptyState
              title={literalQuery ? '当前页没有字面匹配' : '还没有已记住的主张'}
              description={
                literalQuery
                  ? '清除关键词或翻页继续查找；当前过滤不会请求引擎。'
                  : '形成完成且仍生效的账本行会出现在这里。'
              }
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {literalQuery && (
                    <Button size="sm" onClick={() => onNavigate({ ...query, q: '', page: 1 })}>
                      清除关键词
                    </Button>
                  )}
                  {page.total > 0 && page.items.length === 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onNavigate({ ...query, page: 1 })}
                    >
                      回第 1 页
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
    if (ledger.aggregate.state.status === 'loading') return <Loading label="正在分路读取账本" />;
    if (ledger.aggregate.state.status === 'error')
      return (
        <ErrorState
          title="聚合账本读取失败"
          description={ledger.aggregate.state.message}
          onRetry={ledger.retry}
        />
      );
    const routes = routesFor(tab);
    const relevantRoutes =
      tab === 'nominations' && query.formation !== 'all'
        ? routes.filter((route) => route.id === query.formation)
        : routes;
    const failed = relevantRoutes.filter((route) => route.error);
    if (relevantRoutes.length > 0 && failed.length === relevantRoutes.length) {
      return (
        <ErrorState
          title={query.formation !== 'all' ? '该分类暂不可读' : '当前账本分类暂不可读'}
          description="相关分路全部读取失败，无法据此判断是否为空。"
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
              {failed.length} 路读取失败，其余结果仍可阅读：
              {failed.map((route) => route.label).join('、')}
            </p>
            <Button size="sm" variant="ghost" className="mt-2" onClick={ledger.retry}>
              重试失败与全部读取
            </Button>
          </div>
        )}
        {capped.length > 0 && (
          <p role="status" className="text-caption text-ink2">
            每路最多加载 100 条：
            {capped
              .map(
                (route) =>
                  `${route.label} 共 ${route.data?.total} 条，当前 ${route.data?.items.length} 条`,
              )
              .join('；')}
            。这里不伪造完整分页。
          </p>
        )}
        <p className="text-caption text-ink2">
          当前窗口 {rows.length} 条；Tab 计数来自各路服务端 total。
          {literalQuery && '字面过滤仅作用于这些已加载行。'}
        </p>
        {tab === 'nominations' && (
          <FilterGroup
            label="提名形成态筛选"
            value={query.formation}
            onChange={(formation) =>
              onNavigate({ ...query, formation: formation as MemoryWorkbenchQuery['formation'] })
            }
            items={[
              { id: 'all', label: '全部', count: countFor('nominations') },
              ...NOMINATION_ROUTES.map((route) => {
                const loaded = aggregate?.routes.find((item) => item.id === route.id);
                return {
                  id: route.id,
                  label: route.label,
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
              <p>部分分类暂不可读；已加载 0 条。</p>
              <p className="mt-1 text-body-small">
                成功的分路没有可显示行，但不能据此断言整个分类为空。
              </p>
            </div>
          ) : (
            <EmptyState
              title={
                literalQuery || query.formation !== 'all'
                  ? '当前窗口没有匹配行'
                  : tab === 'nominations'
                    ? '没有提名记录'
                    : '没有已失效主张'
              }
              description={
                literalQuery
                  ? '这是当前已加载窗口内的零匹配，不是全库检索结果。'
                  : '符合此 Tab 互斥归属条件的账本行会显示在这里。'
              }
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {literalQuery && (
                    <Button size="sm" onClick={() => onNavigate({ ...query, q: '' })}>
                      清除关键词
                    </Button>
                  )}
                  {query.formation !== 'all' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onNavigate({ ...query, formation: 'all' })}
                    >
                      清除形成态筛选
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
    <section aria-label="Chamber 账本三视图">
      {!project.canReadContent && (
        <p
          role="status"
          className="mb-4 border-l-2 border-amber bg-amber/5 px-3 py-2 text-body-small text-ink2"
        >
          当前账号是治理观察者：整页仅显示元数据，正文与召回不可用。
        </p>
      )}
      <Tabs
        label="Memory 账本归属"
        value={query.tab}
        onChange={(id) =>
          onNavigate({ ...query, tab: id as MemoryTab, page: 1, formation: 'all' }, true)
        }
        items={(['committed', 'nominations', 'inactive'] as const).map((tab) => ({
          id: tab,
          label: tab === 'committed' ? '已记住' : tab === 'nominations' ? '提名记录' : '已失效',
          count: countFor(tab),
          content: body(tab),
        }))}
      />
    </section>
  );
}
