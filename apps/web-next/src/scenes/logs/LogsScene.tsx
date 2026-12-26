/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/logs` 活动日志场景：筛选（操作者 / 实体类型 / 动作 / 时间窗）→ 分页表格 → 行内展开审计载荷。
 * [代码职责] 编排 URL 状态、鉴权取数与展开态；契约在 lib/audit-api.ts，URL 语义在 lib/logs-routes.ts。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Logs；
 *           docs/api-definition.md §10a.1 GET /activity-logs（三层权限 + scope 回声）。
 * [关键不变量]
 *   ① URL 是唯一状态：筛选与页码全部落 query，刷新/分享/前进后退都能复现同一视图；
 *      任一筛选变化回第 1 页（不变量：不停在越界页）；
 *   ② 时间窗只在 URL 变化时计算一次（useMemo on serialized），否则 Date.now() 会让每次渲染
 *      都换一个 from，进而无限重读；
 *   ③ IP 列**只按字段存在性渲染**：非 admin 响应被服务端剔除该字段（决策 7），
 *      不能因为"我是 admin"就假定字段在；
 *   ④ 操作者三态必须区分：actorId=null 是系统行（仅 admin），actorName=null 是孤儿（R12），
 *      actorDeletedAt 非空是"已删除的执行者"（历史归因保留）——三者文案不同；
 *   ⑤ 展开只对确有 payload 的行开放：diff/newData/oldData 全空的行不显示箭头。
 * [关联代码] src/lib/{audit-api,logs-routes,logs-actors}.ts；src/components/ActorPicker.tsx；
 *            tests/logs.test.tsx — URL 解析、载荷矩阵、展开与可见性。
 * =============================================================================
 */
'use client';

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type { ActivityLogItem } from '@agent-chamber/shared';
import { AuditAction } from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import ActorPicker from '../../components/ActorPicker';
import { withAuthRetry } from '../../lib/auth-retry';
import { readActivityLogs, buildActivityQuery } from '../../lib/audit-api';
import {
  LOGS_PAGE_SIZE,
  parseLogsQuery,
  resolveTimeRange,
  serializeLogsQuery,
  type LogsPreset,
  type LogsQueryState,
} from '../../lib/logs-routes';
import { searchActors, type ActorOption } from '../../lib/logs-actors';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { auditActionLabel, auditEntityLabel, visibleAuditTypes } from '../../lib/audit-labels';
import {
  Button,
  Divider,
  ErrorState,
  FilterGroup,
  Loading,
  Panel,
  SectionTitle,
  Select,
  Tag,
  useToast,
} from '../../ui';

/** 时间档中文标签：顺序与 URL 值一一对应。 */
const PRESET_ITEMS: readonly { id: LogsPreset; label: string }[] = [
  {
    id: '1h',
    get label() {
      return uiText('logs.oneHour');
    },
  },
  {
    id: '24h',
    get label() {
      return uiText('logs.oneDay');
    },
  },
  {
    id: '7d',
    get label() {
      return uiText('logs.oneWeek');
    },
  },
  {
    id: 'custom',
    get label() {
      return uiText('common.custom');
    },
  },
];

/** 仅翻译展示名称，查询仍传 shared 中的原值。 */
const ACTION_OPTIONS = Object.values(AuditAction);

/** 时间展示：本地时区、秒级；不可解析显式说「未知」而不是 Invalid Date。 */
function formatLogTime(value: string | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return uiText('logs.unknownTime');
  return date.toLocaleString(uiLocale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/** 实体标识：类型 + id 前 8 位，够辨识又不占满一行。 */
function entityLabel(log: ActivityLogItem): string {
  return `${auditEntityLabel(log.entityType)} · ${log.entityId.slice(0, 8)}`;
}

/** 展开区：三份 JSON 快照按 diff → newData → oldData 顺序渲染，缺失段不出现。 */
function LogDetail({ log }: { log: ActivityLogItem }) {
  const tr = useUiText();
  const sections = [
    { key: 'diff', label: tr('logs.diff'), value: log.diff },
    { key: 'newData', label: tr('logs.newData'), value: log.newData },
    { key: 'oldData', label: tr('logs.oldData'), value: log.oldData },
  ].filter((section) => section.value != null);
  return (
    <div className="space-y-3 border-t border-line px-3 py-3">
      {sections.map((section) => (
        <div key={section.key}>
          <div className="label text-step-9 text-mute-strong">{section.label}</div>
          <pre className="mt-1 max-h-64 overflow-auto border border-line bg-paper-raised/50 p-3 mono text-step-10 whitespace-pre-wrap break-all">
            {JSON.stringify(section.value, null, 2)}
          </pre>
        </div>
      ))}
    </div>
  );
}

export default function LogsScene() {
  const tr = useUiText();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const isAdmin = user?.role === 'admin';

  const query = parseLogsQuery(searchParams.toString());
  const serialized = serializeLogsQuery(query);

  /** 已选操作者的本地投影：URL 只存 id，刷新后本地没有对象就显示短 id。 */
  const [selectedActor, setSelectedActor] = useState<ActorOption | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  /**
   * 时间窗只在 URL 变化时算一次（不变量 ②）：`Date.now()` 进依赖会让 read 每次渲染都变。
   */
  const apiQuery = useMemo(() => {
    const range = resolveTimeRange(query, Date.now());
    return buildActivityQuery({
      actorId: query.actorId,
      entityType: query.entityType,
      action: query.action,
      ...range,
      page: query.page,
    });
    // query 的字段全部由 serialized 决定，用它当唯一依赖即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serialized]);

  const read = useCallback(
    (token: string, signal: AbortSignal) => readActivityLogs(token, apiQuery, signal),
    [apiQuery],
  );
  const { state, retry } = useAuthenticatedRead(read);

  /** 写回 URL：任一筛选变化都回第 1 页（不变量 ①）。 */
  const apply = useCallback(
    (patch: Partial<LogsQueryState>, keepPage = false) => {
      const next: LogsQueryState = { ...query, ...patch, ...(keepPage ? {} : { page: 1 }) };
      const search = serializeLogsQuery(next);
      router.replace(search ? `/logs?${search}` : '/logs', { scroll: false });
      setExpandedId(null);
    },
    [query, router],
  );

  const identity = useMemo(
    () => ({
      isAdmin,
      self: user ? { id: user.id, name: user.name, email: user.email } : null,
    }),
    [isAdmin, user],
  );

  const search = useCallback(
    (keyword: string, signal: AbortSignal) =>
      withAuthRetry(
        { getAccessToken, refreshAccessToken },
        (token) => searchActors(token, identity, keyword, signal),
        signal,
      ).catch((error: unknown) => {
        toast(error instanceof Error ? error.message : tr('logs.actorLookupFailed'), 'error');
        return [];
      }),
    [tr, getAccessToken, refreshAccessToken, identity, toast],
  );

  /** URL 里有 actorId 但没有本地对象时，用短 id 兜底，避免选择器显示空白。 */
  const actorValue: ActorOption | null =
    selectedActor ??
    (query.actorId
      ? {
          id: query.actorId,
          label: `…${query.actorId.slice(0, 8)}`,
          hint: tr('logs.actorIdFilter'),
          kind: 'human',
        }
      : null);

  /**
   * IP 列：只按身份判断，不按值判断。
   *
   * 服务端契约是「非 admin 响应剔除 ipAddress 字段」，所以 admin 一定有该列；
   * 而解析层把「字段缺失」与「值为 null」都归一成 null，用值判断会让整列在
   * 「admin 但所有记录都没记 IP」时被永久隐藏——那正好掩盖了契约是否生效。
   */
  const canShowIp = isAdmin;

  const reset = () => {
    setSelectedActor(null);
    setExpandedId(null);
    router.replace('/logs', { scroll: false });
  };

  return (
    <div className="space-y-5">
      <SectionTitle
        title={tr('nav.activityLog')}
        right={
          <Button size="sm" variant="ghost" onClick={reset}>
            {tr('common.resetFilters')}
          </Button>
        }
      />

      <Panel title={tr('common.filters')}>
        <div className="flex flex-wrap items-end gap-3">
          <ActorPicker
            value={actorValue}
            onChange={(next) => {
              setSelectedActor(next);
              apply({ actorId: next?.id });
            }}
            search={search}
          />

          <div className="min-w-40">
            <label className="mb-1.5 block label text-step-10" htmlFor="logs-entity">
              {tr('common.entityType')}
            </label>
            <Select
              id="logs-entity"
              value={query.entityType ?? ''}
              onChange={(event) => apply({ entityType: event.target.value || undefined })}
            >
              <option value="">{tr('common.allTypes')}</option>
              {visibleAuditTypes.map((value) => (
                <option key={value} value={value}>
                  {auditEntityLabel(value)}
                </option>
              ))}
            </Select>
          </div>

          <div className="min-w-40">
            <label className="mb-1.5 block label text-step-10" htmlFor="logs-action">
              {tr('common.action')}
            </label>
            <Select
              id="logs-action"
              value={query.action ?? ''}
              onChange={(event) => apply({ action: event.target.value || undefined })}
            >
              <option value="">{tr('common.allActions')}</option>
              {ACTION_OPTIONS.map((value) => (
                <option key={value} value={value}>
                  {auditActionLabel(value)}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <div className="mb-1.5 label text-step-10">{tr('logs.timeRange')}</div>
            <FilterGroup
              label={tr('logs.timeRange')}
              items={PRESET_ITEMS.map((item) => ({ id: item.id, label: item.label }))}
              value={query.preset}
              onChange={(id) => apply({ preset: id as LogsPreset })}
            />
          </div>

          {query.preset === 'custom' && (
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <label className="mb-1.5 block label text-step-10" htmlFor="logs-from">
                  {tr('logs.from')}
                </label>
                <input
                  id="logs-from"
                  type="datetime-local"
                  value={query.from ?? ''}
                  onChange={(event) => apply({ from: event.target.value || undefined })}
                  className="border border-line2 bg-paper px-2 py-1.5 mono text-step-11 text-ink"
                />
              </div>
              <div>
                <label className="mb-1.5 block label text-step-10" htmlFor="logs-to">
                  {tr('logs.to')}
                </label>
                <input
                  id="logs-to"
                  type="datetime-local"
                  value={query.to ?? ''}
                  onChange={(event) => apply({ to: event.target.value || undefined })}
                  className="border border-line2 bg-paper px-2 py-1.5 mono text-step-11 text-ink"
                />
              </div>
            </div>
          )}
        </div>

        <Divider className="my-4" />

        <p className="text-step-11 text-mute">
          {isAdmin ? tr('logs.adminVisibility') : tr('logs.userVisibility')}
        </p>
      </Panel>

      <Panel
        title={tr('logs.logs')}
        code={
          state.status === 'ready'
            ? tr('logs.total', { value: state.data.total })
            : tr('logs.activity')
        }
        right={
          <Button size="sm" variant="ghost" onClick={retry}>
            {tr('common.refresh')}
          </Button>
        }
      >
        {state.status === 'loading' && <Loading label={tr('common.loadingLogs')} />}
        {state.status === 'error' && <ErrorState description={state.message} onRetry={retry} />}

        {state.status === 'ready' && (
          <>
            {state.data.scope && (
              <div className="mb-3 border border-amber/40 bg-amber/5 px-3 py-2">
                <p className="text-step-11 text-ink2">
                  {tr('logs.restrictedActors', { value: state.data.scope.length })}
                </p>
              </div>
            )}

            {state.data.items.length === 0 ? (
              <p className="py-6 text-center text-step-11 text-mute">{tr('logs.emptyRange')}</p>
            ) : (
              <div className="border-y border-line">
                <div className="hidden md:flex items-center gap-4 py-1.5">
                  <span className="w-6" />
                  <span className="w-40 label text-step-9 text-mute">{tr('logs.time')}</span>
                  <span className="flex-1 label text-step-9 text-mute">{tr('logs.actor')}</span>
                  <span className="w-28 label text-step-9 text-mute">{tr('logs.action')}</span>
                  <span className="w-40 label text-step-9 text-mute">
                    {tr('entities.entityLabel')}
                  </span>
                  {canShowIp && <span className="w-32 label text-step-9 text-mute">IP</span>}
                </div>

                {state.data.items.map((log) => {
                  const hasDetail =
                    log.diff !== null || log.newData !== null || log.oldData !== null;
                  const open = expandedId === log.id;
                  return (
                    <div key={log.id} className="border-b border-line last:border-0">
                      <button
                        type="button"
                        disabled={!hasDetail}
                        aria-expanded={hasDetail ? open : undefined}
                        onClick={() => setExpandedId(open ? null : log.id)}
                        className={`flex w-full flex-wrap items-center gap-x-4 gap-y-1 py-2 text-left ${hasDetail ? 'cursor-pointer group' : 'cursor-default'}`}
                      >
                        <span
                          className={`w-6 shrink-0 mono text-caption ${hasDetail ? (open ? 'text-teal-d' : 'text-mute group-hover:text-ink') : ''}`}
                        >
                          {hasDetail ? (open ? '−' : '+') : ''}
                        </span>
                        <span className="w-40 shrink-0 mono text-caption text-ink2">
                          {formatLogTime(log.createdAt)}
                        </span>
                        <span className="min-w-40 flex-1 flex flex-wrap items-center gap-2">
                          {log.actorId === null ? (
                            <span className="text-step-11 text-mute-strong">
                              {tr('common.system')}
                            </span>
                          ) : (
                            <>
                              <span className="text-step-11 text-ink break-words">
                                {log.actorName ?? tr('logs.unknownActor')}
                              </span>
                              {log.actorDeletedAt && <Tag tone="rose">{tr('common.deleted')}</Tag>}
                            </>
                          )}
                        </span>
                        <span className="w-28 shrink-0 break-words text-caption text-teal-d">
                          {auditActionLabel(log.action)}
                        </span>
                        <span className="w-40 shrink-0 mono text-caption text-mute-strong break-all">
                          {entityLabel(log)}
                        </span>
                        {canShowIp && (
                          <span className="w-32 shrink-0 mono text-caption text-mute">
                            {log.ipAddress ?? '—'}
                          </span>
                        )}
                      </button>
                      {open && hasDetail && <LogDetail log={log} />}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <span className="mono text-caption text-mute">
                {tr('logs.pageSummary', {
                  value: state.data.page,
                  value2: Math.max(1, state.data.totalPages),
                  value3: state.data.total,
                  value4: LOGS_PAGE_SIZE,
                })}
              </span>
              <span className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!state.data.hasPrev}
                  onClick={() => apply({ page: Math.max(1, query.page - 1) }, true)}
                >
                  {tr('common.previous')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!state.data.hasNext}
                  onClick={() => apply({ page: query.page + 1 }, true)}
                >
                  {tr('common.next')}
                </Button>
              </span>
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}
