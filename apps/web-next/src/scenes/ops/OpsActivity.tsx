/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/ops` 活动日志 Tab：三层权限范围内的审计日志（actor / 实体 / 动作 / 时间过滤，
 *           行内展开 diff / newData / oldData）。
 * [代码职责] 呈现过滤器与日志表；actor 搜索仅 admin 走 /admin/entities，非 admin 明示范围受限。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Ops」；
 *           shared dto/audit-response.dto.ts（ActivityLogItem / scope 回声）。
 * [关键不变量]
 *   ① URL 是唯一过滤状态：过滤器变化回到第 1 页，分页写回 URL；
 *   ② `scope === null` = 全量；数组 = 服务端收窄，**页面不回显越权数据、不自行再过滤**；
 *   ③ 非 admin 的响应缺 `ipAddress` / `userAgent`，详情区按字段存在性渲染（缺失不显示，不补 `-`）；
 *   ④ system actor（actorId=null）与真孤儿（actorName=null）是两种语义，分开显示；
 *   ⑤ 非 admin 不请求 /admin/entities（admin-only，会 403）。
 * [关联代码] src/lib/ops-api.ts、src/lib/ops-routes.ts、src/lib/entities-api.ts；
 *           src/scenes/ops/OpsScene.tsx；tests/ops.test.tsx。
 * =============================================================================
 */
'use client';

import { auditActionLabel, auditEntityLabel } from '../../lib/audit-labels';
import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { fetchAdminEntities, type EntityRecord } from '../../lib/entities-api';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  OPS_ACTIONS, OPS_ENTITY_TYPES, readActivityLogs,
  type OpsActivityItem, type OpsActivityQuery,
} from '../../lib/ops-api';
import {
  OPS_ACTIVITY_PAGE_SIZE, activityTimeWindow,
  type OpsActivityFilter, type OpsRange,
} from '../../lib/ops-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, EmptyState, ErrorState, Field, IconButton, Input, Panel, Select, Skeleton, Tag } from '../../ui';
import { formatCompactTime, formatTime } from './ops-format';

/** 行网格：桌面 5 列（时间 / 执行者 / 动作 / 实体 / 展开），移动端自然堆叠。 */
const ROW_GRID = 'grid gap-2 py-3 md:grid-cols-[9rem_minmax(0,10rem)_6.5rem_minmax(0,1fr)_2rem] md:items-center md:gap-3';
const HEAD_GRID = 'hidden md:grid gap-3 border-b border-line pb-2 ' + 'md:grid-cols-[9rem_minmax(0,10rem)_6.5rem_minmax(0,1fr)_2rem]';

/** 执行者展示：system（actorId=null）/ 真孤儿（actorName=null）/ 已软删 三种语义分开。 */
function ActorLabel({ log }: { log: OpsActivityItem }) {
  const tr = useUiText();
  if (log.actorId === null) return <Tag tone="line">{tr('ops.system')}</Tag>;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span className="truncate text-step-11 text-ink2">{log.actorName ?? tr('ops.unknown')}</span>
      {log.actorDeletedAt && <Tag tone="amber">{tr('common.deleted')}</Tag>}
    </span>
  );
}

/** 只读 JSON 块：null 段不渲染；长内容限高滚动，不截断数据。 */
function JsonBlock({ label, value }: { label: string; value: unknown }) {
  if (value === null || value === undefined) return null;
  return (
    <div>
      <div className="label text-step-9 text-mute-strong">{label}</div>
      <pre className="mt-1 max-h-72 overflow-auto border border-line bg-input p-2 mono text-step-10 text-ink2 whitespace-pre-wrap break-all">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}

/** 行内详情：IP / UA 仅在服务端披露时出现；三段 JSON 按存在性渲染。 */
function RowDetail({ log }: { log: OpsActivityItem }) {
  const tr = useUiText();
  const disclosed = log.ipAddress !== undefined || log.userAgent !== undefined;
  return (
    <div className="space-y-3 border-t border-line bg-paper-raised/40 px-3 py-3">
      <div className="grid gap-2 text-step-10 sm:grid-cols-2 lg:grid-cols-4">
        <div><span className="label text-step-9 text-mute">{tr('ops.entityId')}</span><div className="mono break-all text-ink2">{log.entityId}</div></div>
        <div><span className="label text-step-9 text-mute">{tr('ops.source')}</span><div className="mono text-ink2">{log.source}</div></div>
        {disclosed && <div><span className="label text-step-9 text-mute">IP</span><div className="mono text-ink2">{log.ipAddress ?? '—'}</div></div>}
        {disclosed && <div><span className="label text-step-9 text-mute">{tr('ops.userAgent')}</span><div className="mono break-all text-ink2">{log.userAgent ?? '—'}</div></div>}
      </div>
      <JsonBlock label={tr('logs.diff')} value={log.diff} />
      <JsonBlock label={tr('logs.newData')} value={log.newData} />
      <JsonBlock label={tr('logs.oldData')} value={log.oldData} />
      {log.diff === null && log.newData === null && log.oldData === null && (
        <p className="text-step-11 text-mute-strong">{tr('ops.noChangeSnapshot')}</p>
      )}
    </div>
  );
}

/**
 * actor 过滤器。
 *
 * admin：防抖搜索 `/admin/entities`（人类 + Agent 统一目录），选中即写入 actorId + actorName；
 * 非 admin：不渲染搜索框——`/admin/entities` 是 admin-only，且服务端已把范围收窄为
 * 「自己 + 名下 Agent」，页面只陈述这个事实。
 */
function ActorPicker({
  admin, actorId, actorName, onChange,
}: {
  admin: boolean;
  actorId: string;
  actorName: string;
  onChange: (patch: Partial<OpsActivityFilter>) => void;
}) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const [text, setText] = useState('');
  const [options, setOptions] = useState<EntityRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!admin || !open) return;
    const q = text.trim();
    if (!q) { setOptions([]); setError(null); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setBusy(true);
      setError(null);
      void withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => fetchAdminEntities({ kind: 'all', q, page: 1, pageSize: 8 }, token, controller.signal),
        controller.signal,
      )
        .then((page) => { if (!controller.signal.aborted) setOptions(page.items); })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : tr('common.searchFailed'));
        })
        .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [admin, open, text, getAccessToken, refreshAccessToken]);

  if (!admin) {
    return (
      <div className="w-full sm:w-64">
        <div className="label mb-1.5 text-step-10">{tr('ops.actor')}</div>
        <p className="border border-line bg-input px-3 py-2 text-step-11 text-mute-strong min-h-10">
          {tr('ops.ownActors')}
        </p>
      </div>
    );
  }

  return (
    <div className="relative w-full sm:w-64">
      <div className="label mb-1.5 text-step-10">{tr('ops.actor')}</div>
      {actorId ? (
        <div className="flex min-h-10 items-center gap-2 border border-line bg-input px-3">
          <span className="truncate text-step-11 text-ink2">{actorName || actorId}</span>
          <IconButton
            name="close"
            aria-label={tr('ops.clearActor')}
            className="ml-auto"
            onClick={() => onChange({ actorId: '', actorName: '', page: 1 })}
          />
        </div>
      ) : (
        <Input
          icon="search"
          value={text}
          placeholder={tr('ops.searchUsers')}
          aria-label={tr('ops.searchActor')}
          onFocus={() => setOpen(true)}
          onChange={(event) => { setText(event.target.value); setOpen(true); }}
        />
      )}
      {open && !actorId && text.trim() && (
        <div className="absolute left-0 right-0 top-full z-20 mt-1 border border-line bg-paper shadow-lg">
          {busy && <p className="px-3 py-2 text-step-11 text-mute-strong">{tr('ops.searching')}</p>}
          {error && <p role="alert" className="px-3 py-2 text-step-11 text-rose">{error}</p>}
          {!busy && !error && options.length === 0 && (
            <p className="px-3 py-2 text-step-11 text-mute-strong">{tr('common.noEntities')}</p>
          )}
          {options.map((entity) => (
            <button
              key={entity.id}
              type="button"
              className="flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left last:border-0 hover:bg-paper-raised"
              onClick={() => {
                onChange({ actorId: entity.id, actorName: entity.name, page: 1 });
                setText('');
                setOpen(false);
              }}
            >
              <span className="truncate text-step-11 text-ink">{entity.name}</span>
              <Tag tone="line" className="ml-auto">{entity.kind === 'human' ? tr('common.human') : tr('common.agent')}</Tag>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface OpsActivityProps {
  filter: OpsActivityFilter;
  admin: boolean;
  onChange: (patch: Partial<OpsActivityFilter>) => void;
}

export default function OpsActivity({ filter, admin, onChange }: OpsActivityProps) {
  const tr = useUiText();
  const [expanded, setExpanded] = useState<string | null>(null);

  // 时间窗锚点只在筛选档变化时重算：避免每次渲染 Date.now() 漂移导致无限重查。
  const window = useMemo(
    () => activityTimeWindow(filter, new Date()),
    [filter.range, filter.from, filter.to],
  );
  const query = useMemo<OpsActivityQuery>(() => ({
    actorId: filter.actorId || undefined,
    entityType: filter.entityType || undefined,
    action: filter.action || undefined,
    from: window.from,
    to: window.to,
    page: filter.page,
    pageSize: OPS_ACTIVITY_PAGE_SIZE,
  }), [filter.actorId, filter.entityType, filter.action, filter.page, window.from, window.to]);
  const read = useCallback(
    (token: string, signal: AbortSignal) => readActivityLogs(token, signal, query),
    [query],
  );
  const { state, retry } = useAuthenticatedRead(read);

  const reset = () => {
    setExpanded(null);
    onChange({ actorId: '', actorName: '', entityType: '', action: '', range: '24h', from: '', to: '', page: 1 });
  };

  return (
    <div className="space-y-4">
      <Panel title={tr('ops.filters')}>
        <div className="flex flex-wrap items-end gap-3">
          <ActorPicker
            admin={admin}
            actorId={filter.actorId}
            actorName={filter.actorName}
            onChange={onChange}
          />
          <Field label={tr('common.entityType')} className="w-40">
            <Select
              value={filter.entityType}
              onChange={(event) => onChange({ entityType: event.target.value, page: 1 })}
            >
              <option value="">{tr('ops.allEntities')}</option>
              {OPS_ENTITY_TYPES.map((type) => <option key={type} value={type}>{auditEntityLabel(type)}</option>)}
            </Select>
          </Field>
          <Field label={tr('common.action')} className="w-40">
            <Select
              value={filter.action}
              onChange={(event) => onChange({ action: event.target.value, page: 1 })}
            >
              <option value="">{tr('common.allActions')}</option>
              {OPS_ACTIONS.map((action) => <option key={action} value={action}>{auditActionLabel(action)}</option>)}
            </Select>
          </Field>
          <Field label={tr('ops.timeRange')} className="w-36">
            <Select
              value={filter.range}
              onChange={(event) => onChange({ range: event.target.value as OpsRange, page: 1 })}
            >
              <option value="1h">{tr('ops.pastHour')}</option>
              <option value="24h">{tr('common.lastDay')}</option>
              <option value="7d">{tr('common.lastWeek')}</option>
              <option value="custom">{tr('common.custom')}</option>
            </Select>
          </Field>
          {filter.range === 'custom' && (
            <>
              <Field label={tr('ops.start')} className="w-48">
                <Input
                  type="datetime-local"
                  value={filter.from}
                  aria-label={tr('ops.startTime')}
                  onChange={(event) => onChange({ from: event.target.value, page: 1 })}
                />
              </Field>
              <Field label={tr('ops.end')} className="w-48">
                <Input
                  type="datetime-local"
                  value={filter.to}
                  aria-label={tr('ops.endTime')}
                  onChange={(event) => onChange({ to: event.target.value, page: 1 })}
                />
              </Field>
            </>
          )}
          <Button variant="ghost" size="sm" icon="retry" onClick={reset}>{tr('ops.reset')}</Button>
        </div>
      </Panel>

      {state.status === 'ready' && (
        <div className="flex flex-wrap items-center gap-2 text-step-11 text-mute-strong">
          <Tag tone={state.data.scope === null ? 'teal' : 'amber'}>
            {state.data.scope === null ? tr('ops.fullAccess') : tr('ops.restrictedActors', { value: state.data.scope.length })}
          </Tag>
          <span>{tr('ops.scopeHint')}</span>
        </div>
      )}

      <Panel title={tr('ops.activityLog')}>
        {state.status === 'loading' ? (
          <Skeleton lines={8} label={tr('common.loadingLogs')} />
        ) : state.status === 'error' ? (
          <ErrorState title={tr('ops.activityUnavailable')} description={state.message} onRetry={retry} />
        ) : state.data.items.length === 0 ? (
          <EmptyState
            title={tr('ops.noMatchingLogs')}
            description={tr('ops.emptyLogsHint')}
          />
        ) : (
          <>
            <div className={HEAD_GRID + ' label text-step-9 text-mute-strong'}>
              <span>{tr('ops.time')}</span><span>{tr('ops.actor')}</span><span>{tr('common.action')}</span><span>{tr('ops.entity')}</span><span />
            </div>
            <div>
              {state.data.items.map((log) => {
                const hasDetail = log.diff !== null || log.newData !== null || log.oldData !== null
                  || log.ipAddress !== undefined || log.userAgent !== undefined;
                const isOpen = expanded === log.id;
                return (
                  <div key={log.id} className="border-b border-line last:border-0">
                    <div className={ROW_GRID}>
                      <time className="mono text-step-10 text-mute-strong" dateTime={log.createdAt} title={formatTime(log.createdAt)}>
                        {formatCompactTime(log.createdAt)}
                      </time>
                      <ActorLabel log={log} />
                      <span className="mono text-step-10 text-teal-d">{auditActionLabel(log.action)}</span>
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <Tag tone="line">{auditEntityLabel(log.entityType)}</Tag>
                        <span className="mono truncate text-step-10 text-mute-strong" title={log.entityId}>{log.entityId}</span>
                      </span>
                      <IconButton
                        name="arrow"
                        aria-label={isOpen ? tr('ops.collapseDetails') : tr('ops.expandDetails')}
                        aria-expanded={isOpen}
                        disabled={!hasDetail}
                        className={isOpen ? 'rotate-90 transition-transform' : 'transition-transform'}
                        onClick={() => setExpanded(isOpen ? null : log.id)}
                      />
                    </div>
                    {isOpen && <RowDetail log={log} />}
                  </div>
                );
              })}
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <span className="mono text-step-11 text-mute-strong">
                {tr('entities.showing')} {state.data.items.length} / {state.data.total}
              </span>
              <div className="flex items-center gap-2">
                <IconButton
                  name="back"
                  aria-label={tr('common.previous')}
                  disabled={!state.data.hasPrev}
                  onClick={() => onChange({ page: Math.max(1, filter.page - 1) })}
                />
                <span className="mono text-step-11 text-ink2" aria-live="polite">
                  {tr('common.pageOf', { value: state.data.page, value2: Math.max(1, state.data.totalPages) })}
                </span>
                <IconButton
                  name="arrow"
                  aria-label={tr('common.next')}
                  disabled={!state.data.hasNext}
                  onClick={() => onChange({ page: filter.page + 1 })}
                />
                <IconButton name="retry" aria-label={tr('ops.refreshActivity')} onClick={retry} />
              </div>
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}
