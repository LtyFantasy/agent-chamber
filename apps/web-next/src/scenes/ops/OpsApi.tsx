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

import { uiText } from '../../i18n/format';
import { auditActionLabel, auditEntityLabel } from '../../lib/audit-labels';
import { useUiText } from '../../i18n/client';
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
  get route() { return uiText('ops.restRoute'); },
  get tool() { return uiText('ops.mcpTool'); },
  get actor() { return uiText('ops.caller'); },
};
const SORT_LABEL: Record<OpsUsageSortBy, string> = {
  get callCount() { return uiText('ops.callCount'); },
  get avgLatencyMs() { return uiText('ops.averageDuration'); },
  get errorRate() { return uiText('ops.errorRate'); },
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
  const tr = useUiText();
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
      <Panel title={tr('ops.apiUsage')}>
        <p className="text-body-small text-ink2">
          {tr('ops.adminApiOnly')}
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
        toast(tr('ops.logsExported', { value: result.count }), 'success');
      })
      .catch((cause: unknown) => {
        toast(cause instanceof Error ? cause.message : tr('ops.exportFailed'), 'error');
      })
      .finally(() => setExporting(false));
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        {[
          { label: tr('ops.todayLogs'), value: logs.state.status === 'ready' ? logs.state.data.todayCount : '—' },
          { label: tr('ops.totalLogs'), value: logs.state.status === 'ready' ? logs.state.data.total : '—' },
          { label: tr('ops.uniqueActors'), value: logs.state.status === 'ready' ? logs.state.data.uniqueActors : '—' },
        ].map((card) => (
          <Panel key={card.label} title={card.label}>
            <div className="mono text-heading-sm text-ink">{card.value}</div>
          </Panel>
        ))}
      </div>

      <Panel
        title={tr('ops.aggregate')}
        right={
          <Button variant="ghost" size="sm" icon="retry" onClick={() => { usage.retry(); logs.retry(); }}>
            {tr('common.refresh')}
          </Button>
        }
      >
        <div className="mb-4 flex flex-wrap items-end gap-3">
          <Field label={tr('ops.groupBy')} className="w-36">
            <Select
              value={filter.groupBy}
              onChange={(event) => onChange({ groupBy: event.target.value as OpsUsageGroupBy })}
            >
              {OPS_USAGE_GROUP_BY.map((value) => <option key={value} value={value}>{GROUP_BY_LABEL[value]}</option>)}
            </Select>
          </Field>
          <Field label={tr('ops.window')} className="w-28">
            <Select
              value={filter.window}
              onChange={(event) => onChange({ window: event.target.value as OpsUsageWindow })}
            >
              {OPS_USAGE_WINDOWS.map((value) => <option key={value} value={value}>{tr('ops.lastWindow', { value: Number.parseInt(value, 10) })}</option>)}
            </Select>
          </Field>
          <Field label={tr('common.sort')} className="w-32">
            <Select
              value={filter.sortBy}
              onChange={(event) => onChange({ sortBy: event.target.value as OpsUsageSortBy })}
            >
              {OPS_USAGE_SORT.map((value) => <option key={value} value={value}>{SORT_LABEL[value]}</option>)}
            </Select>
          </Field>
          <Field label={tr('ops.sortOrder')} className="w-24">
            <Select value={filter.order} onChange={(event) => onChange({ order: event.target.value as 'asc' | 'desc' })}>
              <option value="desc">{tr('ops.descending')}</option>
              <option value="asc">{tr('ops.ascending')}</option>
            </Select>
          </Field>
          <Field label={tr('ops.limit')} className="w-24">
            <Select
              value={String(filter.limit)}
              onChange={(event) => onChange({ limit: Number(event.target.value) as OpsUsageLimit })}
            >
              {OPS_USAGE_LIMITS.map((value) => <option key={value} value={value}>{tr('ops.top')} {value}</option>)}
            </Select>
          </Field>
        </div>

        {usage.state.status === 'loading' ? (
          <Skeleton lines={6} label={tr('ops.loadingUsageTotals')} />
        ) : usage.state.status === 'error' ? (
          <ErrorState title={tr('ops.usageTotalsUnavailable')} description={usage.state.message} onRetry={usage.retry} />
        ) : usage.state.data.items.length === 0 ? (
          <EmptyState
            title={tr('ops.noCalls')}
            description={tr('ops.usageEmptyHint')}
          />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2 text-step-11 text-mute-strong">
              <Tag tone="teal">{GROUP_BY_LABEL[usage.state.data.meta.groupBy]}</Tag>
              <span>{tr('ops.windowRange', { value: formatTime(usage.state.data.meta.windowFrom), value2: formatTime(usage.state.data.meta.windowTo) })}</span>
              <span>{tr('ops.dataCoverage', { value: usage.state.data.meta.dataCoverageDays === null ? tr('common.unknown') : tr('ops.dayCount', { value: usage.state.data.meta.dataCoverageDays }) })}</span>
              <span>{tr('ops.toolMetric', { value: usage.state.data.meta.metric ?? tr('ops.notApplicable') })}</span>
            </div>
            <div className={USAGE_HEAD + ' label text-step-9 text-mute-strong'}>
              <span>{tr('ops.key')}</span><span className="text-right">{tr('ops.calls')}</span><span className="hidden md:block text-right">{tr('ops.actor')}</span>
              <span className="hidden md:block text-right">{tr('ops.average')}</span><span className="hidden md:block text-right">{tr('ops.peak')}</span>
              <span className="hidden md:block text-right">{tr('ops.errorRate')}</span>
            </div>
            <div>
              {usage.state.data.items.map((item, index) => (
                <div key={`${item.key ?? 'anonymous'}-${index}`} className={USAGE_ROW}>
                  <span className="min-w-0">
                    <span className="mono block truncate text-step-11 text-ink" title={item.key ?? tr('ops.anonymous')}>
                      {item.key ?? tr('ops.anonymous')}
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
              {tr('ops.topKeysHint', { value: filter.limit })}
            </p>
          </>
        )}
      </Panel>

      <Panel
        title={tr('ops.apiLog')}
        right={
          <Button variant="ghost" size="sm" icon="download" loading={exporting} loadingLabel={tr('ops.exporting')} onClick={handleExport}>
            {tr('ops.exportJson')}
          </Button>
        }
      >
        {logs.state.status === 'loading' ? (
          <Skeleton lines={6} label={tr('ops.loadingApiLogs')} />
        ) : logs.state.status === 'error' ? (
          <ErrorState title={tr('ops.apiLogsUnavailable')} description={logs.state.message} onRetry={logs.retry} />
        ) : logs.state.data.items.length === 0 ? (
          <EmptyState title={tr('ops.noApiLogs')} description={tr('ops.apiLogsHint')} />
        ) : (
          <>
            <div className={LOG_HEAD + ' label text-step-9 text-mute-strong'}>
              <span>{tr('ops.time')}</span><span>{tr('common.action')}</span><span>{tr('ops.entity')}</span><span>{tr('ops.actor')}</span><span>IP</span>
            </div>
            <div>
              {logs.state.data.items.map((log) => (
                <div key={log.id} className={LOG_ROW}>
                  <time className="mono text-step-10 text-mute-strong" dateTime={log.createdAt}>{formatTime(log.createdAt)}</time>
                  <span className="mono text-step-10 text-teal-d">{auditActionLabel(log.action)}</span>
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <Tag tone="line">{auditEntityLabel(log.entityType)}</Tag>
                    <span className="mono truncate text-step-10 text-mute-strong" title={log.entityId}>{log.entityId}</span>
                  </span>
                  <span className="truncate text-step-11 text-ink2" title={log.actorId ?? tr('ops.system')}>{log.actorId ?? tr('ops.system')}</span>
                  <span className="mono text-step-10 text-ink2">{log.ipAddress ?? '—'}</span>
                </div>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <span className="mono text-step-11 text-mute-strong">
                {tr('entities.showing')} {logs.state.data.items.length} / {logs.state.data.total}
              </span>
              <div className="flex items-center gap-2">
                <IconButton
                  name="back"
                  aria-label={tr('common.previous')}
                  disabled={!logs.state.data.hasPrev}
                  onClick={() => onChange({ logPage: Math.max(1, filter.logPage - 1) })}
                />
                <span className="mono text-step-11 text-ink2" aria-live="polite">
                  {tr('common.pageOf', { value: logs.state.data.page, value2: Math.max(1, logs.state.data.totalPages) })}
                </span>
                <IconButton
                  name="arrow"
                  aria-label={tr('common.next')}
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
