/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/ops` API 用量 Tab（admin-only）：API 调用日志明细 + API/MCP 用量聚合 + JSON 导出。
 * [代码职责] 读取 `/system/api-logs` 与 `/system/api-usage`；导出走既有 export 端点，不改写载荷。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Ops」；
 *           docs/api-definition.md §Usage Stats（统计口径专章）。
 * [关键不变量]
 *   ① 非 admin 不请求任何端点，只显示权限说明（两个端点都是 @Roles(ADMIN)）；
 *   ② 用量窗口是**绝对 [from, to) 区间**，由 URL 词表物化，跨度上限 90 天；
 *   ③ `meta.dataCoverageDays` / `meta.metric` 可为 null——显示「未知 / 不适用」，不补 0；
 *   ④ 用量 `items` 只是 top-N，**页面不做求和**、不把 top-N 冒充全量；
 *   ⑤ 导出载荷逐字段校验后才落盘，失败经 toast 明示，不静默吞。
 * [关联代码] src/lib/ops-api.ts、src/lib/ops-routes.ts；tests/ops.test.tsx。
 * =============================================================================
 */
'use client';

import { useMemo, useState } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  exportApiLogs, readApiLogs, readApiUsage,
  type OpsApiLogPage, type OpsApiLogQuery, type OpsUsage, type OpsUsageQuery,
} from '../../lib/ops-api';
import {
  OPS_API_LOG_PAGE_SIZE, OPS_USAGE_GROUP_BY, OPS_USAGE_LIMITS, OPS_USAGE_SORT,
  OPS_USAGE_WINDOWS, usageTimeWindow,
  type OpsApiFilter, type OpsUsageGroupBy, type OpsUsageLimit, type OpsUsageSortBy,
  type OpsUsageWindow,
} from '../../lib/ops-routes';
import { useAuthenticatedRead, type AuthenticatedRead } from '../../lib/use-authenticated-read';
import { useToast } from '../../ui';
import { Button, EmptyState, ErrorState, Field, IconButton, Panel, Select, Skeleton, Tag } from '../../ui';
import { formatPercent, formatTime } from './ops-format';

const GROUP_BY_LABEL: Record<OpsUsageGroupBy, string> = {
  route: 'REST 路由',
  tool: 'MCP 工具',
  actor: '调用者',
};
const SORT_LABEL: Record<OpsUsageSortBy, string> = {
  callCount: '调用次数',
  avgLatencyMs: '平均耗时',
  errorRate: '错误率',
};

/** 用量表头/行网格：桌面 6 列；移动端只保留 key + calls。 */
const USAGE_HEAD = 'hidden md:grid gap-3 border-b border-line pb-2 md:grid-cols-[minmax(0,1fr)_5rem_5rem_5rem_5rem_6rem]';
const USAGE_ROW = 'grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-2 border-b border-line py-2.5 last:border-0 md:grid-cols-[minmax(0,1fr)_5rem_5rem_5rem_5rem_6rem] md:gap-3';

/** API 日志表头/行网格：桌面 5 列（时间 / 动作 / 实体 / 执行者 / IP）。 */
const LOG_HEAD = 'hidden md:grid gap-3 border-b border-line pb-2 md:grid-cols-[9rem_7rem_minmax(0,1fr)_minmax(0,9rem)_9rem]';
const LOG_ROW = 'grid gap-2 border-b border-line py-2.5 last:border-0 md:grid-cols-[9rem_7rem_minmax(0,1fr)_minmax(0,9rem)_9rem] md:items-center md:gap-3';

/** 触发浏览器下载：导出数据是服务端已验证的投影，不在此处改形状。 */
function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export interface OpsApiProps {
  admin: boolean;
  filter: OpsApiFilter;
  onChange: (patch: Partial<OpsApiFilter>) => void;
}

export default function OpsApi({ admin, filter, onChange }: OpsApiProps) {
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);

  const logQuery = useMemo<OpsApiLogQuery>(() => ({
    page: filter.logPage,
    pageSize: OPS_API_LOG_PAGE_SIZE,
  }), [filter.logPage]);
  const logRead = useMemo<AuthenticatedRead<OpsApiLogPage> | null>(
    () => (admin ? (token, signal) => readApiLogs(token, signal, logQuery) : null),
    [admin, logQuery],
  );
  const logs = useAuthenticatedRead(logRead);

  // 用量窗口与日志分页互相独立：切 groupBy/sort/limit 不重置日志页码。
  const window = useMemo(() => usageTimeWindow(filter.window, new Date()), [filter.window]);
  const usageQuery = useMemo<OpsUsageQuery>(() => ({
    groupBy: filter.groupBy,
    from: window.from,
    to: window.to,
    sortBy: filter.sortBy,
    order: filter.order,
    limit: filter.limit,
  }), [filter.groupBy, filter.sortBy, filter.order, filter.limit, window.from, window.to]);
  const usageRead = useMemo<AuthenticatedRead<OpsUsage> | null>(
    () => (admin ? (token, signal) => readApiUsage(token, signal, usageQuery) : null),
    [admin, usageQuery],
  );
  const usage = useAuthenticatedRead(usageRead);

  if (!admin) {
    return (
      <Panel title="API Usage" code="ADMIN ONLY">
        <p className="text-body-small text-ink2">
          API 调用日志与 API/MCP 用量聚合都是管理员端点（`@Roles(ADMIN)`）。当前账号没有读取权限，
          页面不会发起任何请求。活动日志 Tab 仍按你的权限范围可用。
        </p>
      </Panel>
    );
  }

  const handleExport = () => {
    setExporting(true);
    void withAuthRetry(
      { getAccessToken, refreshAccessToken },
      (token) => exportApiLogs(token, new AbortController().signal),
    )
      .then((result) => {
        downloadJson(`api-logs-${new Date().toISOString().slice(0, 10)}.json`, result.data);
        toast(`已导出 ${result.count} 条 API 日志`, 'success');
      })
      .catch((cause: unknown) => {
        toast(cause instanceof Error ? cause.message : '导出失败', 'error');
      })
      .finally(() => setExporting(false));
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        {[
          { label: '今日日志', value: logs.state.status === 'ready' ? logs.state.data.todayCount : '—' },
          { label: '累计日志', value: logs.state.status === 'ready' ? logs.state.data.total : '—' },
          { label: '唯一执行者', value: logs.state.status === 'ready' ? logs.state.data.uniqueActors : '—' },
        ].map((card) => (
          <Panel key={card.label} title={card.label} code="STAT">
            <div className="mono text-heading-sm text-ink">{card.value}</div>
          </Panel>
        ))}
      </div>

      <Panel
        title="Usage Aggregate"
        code="API.USAGE"
        right={
          <Button variant="ghost" size="sm" icon="retry" onClick={() => { usage.retry(); logs.retry(); }}>
            刷新
          </Button>
        }
      >
        <div className="mb-4 flex flex-wrap items-end gap-3">
          <Field label="聚合维度" className="w-36">
            <Select
              value={filter.groupBy}
              onChange={(event) => onChange({ groupBy: event.target.value as OpsUsageGroupBy })}
            >
              {OPS_USAGE_GROUP_BY.map((value) => <option key={value} value={value}>{GROUP_BY_LABEL[value]}</option>)}
            </Select>
          </Field>
          <Field label="窗口" className="w-28">
            <Select
              value={filter.window}
              onChange={(event) => onChange({ window: event.target.value as OpsUsageWindow })}
            >
              {OPS_USAGE_WINDOWS.map((value) => <option key={value} value={value}>近 {value}</option>)}
            </Select>
          </Field>
          <Field label="排序" className="w-32">
            <Select
              value={filter.sortBy}
              onChange={(event) => onChange({ sortBy: event.target.value as OpsUsageSortBy })}
            >
              {OPS_USAGE_SORT.map((value) => <option key={value} value={value}>{SORT_LABEL[value]}</option>)}
            </Select>
          </Field>
          <Field label="方向" className="w-24">
            <Select value={filter.order} onChange={(event) => onChange({ order: event.target.value as 'asc' | 'desc' })}>
              <option value="desc">降序</option>
              <option value="asc">升序</option>
            </Select>
          </Field>
          <Field label="条数" className="w-24">
            <Select
              value={String(filter.limit)}
              onChange={(event) => onChange({ limit: Number(event.target.value) as OpsUsageLimit })}
            >
              {OPS_USAGE_LIMITS.map((value) => <option key={value} value={value}>Top {value}</option>)}
            </Select>
          </Field>
        </div>

        {usage.state.status === 'loading' ? (
          <Skeleton lines={6} label="正在读取用量聚合" />
        ) : usage.state.status === 'error' ? (
          <ErrorState title="用量聚合不可用" description={usage.state.message} onRetry={usage.retry} />
        ) : usage.state.data.items.length === 0 ? (
          <EmptyState
            title="窗口内没有调用记录"
            description="换一个更大的时间窗；统计数据来自 api_usage_stats_hourly 小时桶，空表时覆盖天数也为空。"
          />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2 text-step-11 text-mute-strong">
              <Tag tone="teal">{GROUP_BY_LABEL[usage.state.data.meta.groupBy]}</Tag>
              <span>窗口 {formatTime(usage.state.data.meta.windowFrom)} → {formatTime(usage.state.data.meta.windowTo)}</span>
              <span>· 数据覆盖 {usage.state.data.meta.dataCoverageDays === null ? '未知' : `${usage.state.data.meta.dataCoverageDays} 天`}</span>
              <span>· 工具口径 {usage.state.data.meta.metric ?? '不适用'}</span>
            </div>
            <div className={USAGE_HEAD + ' label text-step-9 text-mute-strong'}>
              <span>Key</span><span className="text-right">调用</span><span className="hidden md:block text-right">执行者</span>
              <span className="hidden md:block text-right">平均</span><span className="hidden md:block text-right">峰值</span>
              <span className="hidden md:block text-right">错误率</span>
            </div>
            <div>
              {usage.state.data.items.map((item, index) => (
                <div key={`${item.key ?? 'anonymous'}-${index}`} className={USAGE_ROW}>
                  <span className="min-w-0">
                    <span className="mono block truncate text-step-11 text-ink" title={item.key ?? 'anonymous'}>
                      {item.key ?? 'anonymous'}
                    </span>
                    {item.actorName && (
                      <span className="block truncate text-step-10 text-mute-strong">{item.actorName}{item.actorType ? ` · ${item.actorType}` : ''}</span>
                    )}
                  </span>
                  <span className="mono text-right text-step-11 text-ink2">{item.callCount}</span>
                  <span className="hidden md:block mono text-right text-step-11 text-ink2">{item.distinctActors}</span>
                  <span className="hidden md:block mono text-right text-step-11 text-ink2">{Math.round(item.avgLatencyMs)} ms</span>
                  <span className="hidden md:block mono text-right text-step-11 text-ink2">{Math.round(item.maxLatencyMs)} ms</span>
                  <span className="hidden md:block mono text-right text-step-11 text-ink2">{formatPercent(item.errorRate)}</span>
                </div>
              ))}
            </div>
            <p className="mt-3 text-step-10 text-mute-strong">
              这是 Top {filter.limit} 键，不是全量；页面不对 items 求和。`errorRate` 含 4xx + 5xx。
            </p>
          </>
        )}
      </Panel>

      <Panel
        title="API Call Log"
        code="AUDIT.API"
        right={
          <Button variant="ghost" size="sm" icon="download" loading={exporting} loadingLabel="正在导出" onClick={handleExport}>
            导出 JSON
          </Button>
        }
      >
        {logs.state.status === 'loading' ? (
          <Skeleton lines={6} label="正在读取 API 调用日志" />
        ) : logs.state.status === 'error' ? (
          <ErrorState title="API 调用日志不可用" description={logs.state.message} onRetry={logs.retry} />
        ) : logs.state.data.items.length === 0 ? (
          <EmptyState title="还没有 API 调用日志" description="统计拦截器落库后，这里会出现调用明细。" />
        ) : (
          <>
            <div className={LOG_HEAD + ' label text-step-9 text-mute-strong'}>
              <span>时间</span><span>动作</span><span>实体</span><span>执行者</span><span>IP</span>
            </div>
            <div>
              {logs.state.data.items.map((log) => (
                <div key={log.id} className={LOG_ROW}>
                  <time className="mono text-step-10 text-mute-strong" dateTime={log.createdAt}>{formatTime(log.createdAt)}</time>
                  <span className="mono text-step-10 text-teal-d">{log.action}</span>
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <Tag tone="line">{log.entityType}</Tag>
                    <span className="mono truncate text-step-10 text-mute-strong" title={log.entityId}>{log.entityId}</span>
                  </span>
                  <span className="truncate text-step-11 text-ink2" title={log.actorId ?? 'system'}>{log.actorId ?? 'system'}</span>
                  <span className="mono text-step-10 text-ink2">{log.ipAddress ?? '—'}</span>
                </div>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <span className="mono text-step-11 text-mute-strong">
                SHOWING {logs.state.data.items.length} / {logs.state.data.total}
              </span>
              <div className="flex items-center gap-2">
                <IconButton
                  name="back"
                  aria-label="上一页"
                  disabled={!logs.state.data.hasPrev}
                  onClick={() => onChange({ logPage: Math.max(1, filter.logPage - 1) })}
                />
                <span className="mono text-step-11 text-ink2" aria-live="polite">
                  第 {logs.state.data.page} / {Math.max(1, logs.state.data.totalPages)} 页
                </span>
                <IconButton
                  name="arrow"
                  aria-label="下一页"
                  disabled={!logs.state.data.hasNext}
                  onClick={() => onChange({ logPage: filter.logPage + 1 })}
                />
              </div>
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}
