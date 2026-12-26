'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ErrorCode } from '@agent-chamber/shared';
import { HttpError } from '../../lib/http';
import type { MemoryProject } from '../../lib/memory-api';
import {
  memoryUsageCursorExpired,
  readMemoryUsageSummary,
  readMemoryUsageTrace,
  type MemoryUsageFilter,
  type MemoryUsageRow,
  type MemoryUsageSummary,
} from '../../lib/memory-usage-api';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Button,
  Drawer,
  EmptyState,
  ErrorState,
  Field,
  FilterGroup,
  Input,
  Loading,
  Panel,
  Select,
  Tag,
} from '../../ui';

const DAY_MS = 86_400_000;
const RANGES = [7, 28, 90] as const;
type Range = (typeof RANGES)[number] | 'custom';
const PAGE_SIZES = [50, 100, 200];
const numbers = new Intl.NumberFormat('zh-CN');
const utc = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function amount(value: number | null): string {
  return value === null ? '未知' : numbers.format(value);
}

function time(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? utc.format(ms) : value;
}

function windowFor(days: number) {
  const now = Date.now();
  return { since: new Date(now - days * DAY_MS).toISOString(), until: new Date(now).toISOString() };
}

function modelBasis(value: string): string {
  switch (value) {
    case 'requested':
      return '请求模型';
    case 'resolved':
      return '实际选用模型';
    case 'unknown':
      return '依据未知';
    default:
      return value;
  }
}

function unavailable(reason?: string | null): string {
  switch (reason) {
    case 'engine_version_unsupported':
      return '当前 Hument 版本不支持用量读取。请联系管理员升级引擎。';
    case 'engine_data_incompatible':
      return '当前 Hument 数据版本无法读取用量。请联系管理员检查引擎数据。';
    case 'engine_identity_invalid':
    case 'project_engine_unbound':
      return '请联系管理员检查当前项目的 Hument 绑定。';
    case 'not_configured':
      return '当前环境尚未配置 Hument 引擎。';
    case 'engine_unreachable':
      return '暂时无法连接 Hument 引擎，请稍后重试。';
    case 'engine_timeout':
      return 'Hument 引擎响应超时，请稍后重试。';
    default:
      return '当前无法从 Hument 引擎读取用量。';
  }
}

function UsageFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const status = error instanceof HttpError ? error.status : undefined;
  const code = error instanceof HttpError ? error.code : undefined;
  const meta = error instanceof HttpError ? error.metadata : undefined;
  const [waiting, setWaiting] = useState(status === 429);
  useEffect(() => {
    if (status !== 429) return;
    const timer = setTimeout(() => setWaiting(false), (meta?.retryAfterSeconds ?? 60) * 1000);
    return () => clearTimeout(timer);
  }, [status, meta]);
  if (status === 403 || status === 404)
    return (
      <ErrorState
        title="无法读取项目用量"
        description="请确认项目仍可访问，并且你能读取它的全部绑定资源。"
      />
    );
  if (status === 401)
    return <ErrorState title="会话已失效" description="请重新登录后查看项目用量。" />;
  if (status === 409 && code === ErrorCode.MEMORY_USAGE_CONFLICT)
    return (
      <ErrorState
        title="Hument 绑定被多个项目共用"
        description="请联系管理员检查绑定归属。共享身份的用量无法准确归到这一个项目。"
      />
    );
  if (status === 503 && code === ErrorCode.MEMORY_UNAVAILABLE) {
    const retryable = ['engine_unreachable', 'engine_timeout', 'engine_error'].includes(
      meta?.reason ?? '',
    );
    return (
      <ErrorState
        title="Hument 用量暂不可用"
        description={unavailable(meta?.reason)}
        onRetry={retryable ? onRetry : undefined}
      />
    );
  }
  if (status === 429)
    return (
      <ErrorState
        title="用量查询过于频繁"
        description={
          waiting ? `请等待 ${meta?.retryAfterSeconds ?? 60} 秒后重试。` : '现在可以重试本次查询。'
        }
        onRetry={waiting ? undefined : onRetry}
      />
    );
  return (
    <ErrorState
      title="用量读取失败"
      description={status === 400 ? '请检查时间范围与筛选条件。' : '暂时无法读取当前查询的用量。'}
      onRetry={status === 400 ? undefined : onRetry}
    />
  );
}

function UsageSummary({ data }: { data: MemoryUsageSummary }) {
  const { totals, groups, coverage } = data;
  const metrics = [
    {
      title: '逻辑调用',
      value: amount(totals.logicalCalls),
      note:
        totals.physicalCalls === null
          ? `物理调用已记录 ${amount(totals.knownPhysicalCalls)} · ${amount(totals.unknownPhysicalUnits)} 个单位未知`
          : `物理调用 ${amount(totals.physicalCalls)}`,
    },
    {
      title: 'Token 总量',
      value: amount(totals.totalTokens),
      note: totals.unknownTokenRows
        ? `已记录 ${amount(totals.knownTokens)} · ${amount(totals.unknownTokenRows)} 条未知`
        : undefined,
    },
    { title: '实际成本 · micros', value: amount(totals.actualCost) },
    {
      title: '估计成本 · micros',
      value: amount(totals.estimatedCost),
      note: totals.unknownCostRows
        ? `已估计 ${amount(totals.knownEstimatedCost)} · ${amount(totals.unknownCostRows)} 条未知`
        : undefined,
    },
  ];
  return (
    <>
      <dl
        aria-label="用量汇总"
        data-testid="memory-usage-totals"
        className="grid grid-cols-2 border-y border-line lg:grid-cols-4"
      >
        {metrics.map(({ title, value, note }) => (
          <div
            key={title}
            className="min-w-0 border-line px-3 py-3 odd:border-r nth-[-n+2]:border-b lg:border-b-0 lg:border-r lg:last:border-r-0 lg:px-5"
          >
            <dt className="label text-step-10-5 text-ink2">{title}</dt>
            <dd className="mono mt-1 break-words text-title tabular-nums text-ink">{value}</dd>
            {note && <dd className="mt-1 text-caption text-mute-strong">{note}</dd>}
          </div>
        ))}
      </dl>
      <div className="space-y-1 text-caption text-ink2">
        <p>统计范围为当前 Hument 绑定已记录的模型调用。成本以 micros 显示，币种未标注。</p>
        <p className="mono break-words text-mute-strong">
          {time(data.filter.since)} — {time(data.filter.until)} UTC · 更新于 {time(data.asOf)} UTC
        </p>
        {coverage.excludedUntimedRows > 0 && (
          <p className="text-amber">
            另有 {amount(coverage.excludedUntimedRows)} 条证据缺少开始时间，未计入此时间段。
          </p>
        )}
        <details>
          <summary className="w-fit cursor-pointer py-1 text-teal-d hover:underline">
            采集覆盖 · {coverage.status}
          </summary>
          {coverage.sources.length ? (
            <ul className="space-y-1 pl-4">
              {coverage.sources.map((source, index) => (
                <li key={index} className="break-words">
                  {source.name} · {source.status}
                  {source.reasons.length > 0 && ` · ${source.reasons.join('、')}`}
                </li>
              ))}
            </ul>
          ) : (
            <p className="pl-4">当前响应未提供来源明细。</p>
          )}
        </details>
      </div>
      {groups.length > 0 && (
        <Panel
          title="模型与操作"
          bodyClass="pb-2"
          right={
            <span className="mono text-caption text-mute-strong">{amount(groups.length)} 组</span>
          }
        >
          <table aria-label="模型与操作" className="w-full table-fixed text-left text-body-small">
            <thead className="border-b border-line text-caption text-mute-strong">
              <tr>
                <th scope="col" className="py-2 pr-3">
                  模型
                </th>
                <th scope="col" className="hidden w-1/4 py-2 pr-3 md:table-cell">
                  操作
                </th>
                <th scope="col" className="w-20 py-2 text-right md:w-24 md:pr-3">
                  逻辑调用
                </th>
                <th scope="col" className="hidden w-24 py-2 pr-3 text-right md:table-cell">
                  Token
                </th>
                <th scope="col" className="hidden w-32 py-2 text-right md:table-cell">
                  估计成本 · micros
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group, index) => (
                <tr key={index} className="border-b border-line last:border-b-0">
                  <th scope="row" className="py-2.5 pr-3 text-left font-normal">
                    <span className="block break-all text-ink">{group.model || '未知模型'}</span>
                    <span className="block break-words text-caption text-mute-strong">
                      {modelBasis(group.modelBasis)}
                    </span>
                    <span className="mt-1 block break-all text-caption text-ink2 md:hidden">
                      {group.operation} · {group.providerOperation}
                    </span>
                    <span className="mt-1 block text-caption text-ink2 md:hidden">
                      Token {amount(group.totals.totalTokens)} · 估计成本{' '}
                      {amount(group.totals.estimatedCost)} micros
                    </span>
                  </th>
                  <td className="hidden py-2.5 pr-3 md:table-cell">
                    <span className="block break-all">{group.operation}</span>
                    <span className="block break-all text-caption text-mute-strong">
                      {group.providerOperation}
                    </span>
                  </td>
                  <td className="mono break-all py-2.5 text-right tabular-nums md:pr-3">
                    {amount(group.totals.logicalCalls)}
                  </td>
                  <td className="mono hidden break-all py-2.5 pr-3 text-right tabular-nums md:table-cell">
                    {amount(group.totals.totalTokens)}
                  </td>
                  <td className="mono hidden break-all py-2.5 text-right tabular-nums md:table-cell">
                    {amount(group.totals.estimatedCost)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}
    </>
  );
}

function TraceDetails({ row }: { row: MemoryUsageRow }) {
  const fields = [
    ['记录 ID', row.id],
    ['来源', row.source],
    ['证据类型', row.kind],
    ['关联实体', row.entityId],
    ['操作', row.operation],
    ['Provider 操作', row.providerOperation],
    ['Provider', row.provider],
    ['请求模型', row.requestedModel],
    ['实际选用模型', row.resolvedModel],
    ['模型依据', modelBasis(row.modelBasis)],
    ['状态', row.state],
    ['HTTP 状态', row.httpStatus],
    ['开始时间（UTC）', row.startedAt],
    ['结束时间（UTC）', row.finishedAt],
    ['耗时（ms）', row.elapsedMs],
    ['输入 Token', row.inputTokens],
    ['输出 Token', row.outputTokens],
    ['总 Token', row.totalTokens],
    ['Token 依据', row.tokenBasis],
    ['用量来源', row.usageSource],
    ['实际成本（micros）', row.actualCost],
    ['估计成本（micros）', row.estimatedCost],
    ['成本状态', row.costStatus],
    ['成本来源', row.costSource],
    ['请求字节', row.requestBytes],
    ['响应字节', row.responseBytes],
    ['响应完整', row.responseComplete ? '是' : '否'],
    ['逻辑调用 ID', row.logicalCallId],
    ['生成 ID', row.generationId],
    ['批次 ID', row.batchId],
    ['请求 ID', row.callId],
    ['尝试 ID', row.attemptId],
    ['请求摘要', row.requestDigest],
    ['响应摘要', row.responseDigest],
  ] as const;
  return (
    <dl className="grid gap-x-5 gap-y-3 sm:grid-cols-2">
      {fields
        .filter(([, value]) => value !== undefined)
        .map(([label, value]) => (
          <div key={label} className="min-w-0 border-b border-line pb-2">
            <dt className="text-caption text-mute-strong">{label}</dt>
            <dd className="mono mt-1 break-all text-body-small text-ink">
              {typeof value === 'string' ? value : amount(value ?? null)}
            </dd>
          </div>
        ))}
    </dl>
  );
}

function UsageTrace({ projectId, filter }: { projectId: string; filter: MemoryUsageFilter }) {
  const [limit, setLimit] = useState(100);
  const [cursors, setCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<MemoryUsageRow | null>(null);
  const [reset, setReset] = useState(false);
  const cursor = cursors.at(-1) ?? null;
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readMemoryUsageTrace(projectId, filter, limit, cursor, token, signal),
    [projectId, filter, limit, cursor],
  );
  const trace = useAuthenticatedRead(read);
  const expired =
    trace.state.status === 'error' &&
    memoryUsageCursorExpired(trace.state.error) &&
    cursor !== null;
  useEffect(() => {
    if (!expired) return;
    // 清除失效快照上的所有翻页起点，保持原时间窗和过滤器，只复位一次。
    setCursors([]);
    setSelected(null);
    setReset(true);
  }, [expired]);

  return (
    <div className="space-y-3">
      {reset && (
        <p role="status" className="text-caption text-amber">
          明细快照已更新，已回到首页。
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-caption text-ink2">
          {trace.state.status === 'ready'
            ? `共 ${amount(trace.state.data.totalRows)} 条证据 · 第 ${amount(cursors.length + 1)} 页`
            : '调用证据'}
        </p>
        <Select
          aria-label="明细每页条数"
          className="w-auto"
          value={limit}
          onChange={(event) => {
            setLimit(Number(event.target.value));
            setCursors([]);
            setReset(false);
          }}
        >
          {PAGE_SIZES.map((size) => (
            <option key={size} value={size}>
              每页 {size} 条
            </option>
          ))}
        </Select>
      </div>
      {(trace.state.status === 'loading' || expired) && <Loading label="正在读取调用明细" />}
      {trace.state.status === 'error' && !expired && (
        <UsageFailure error={trace.state.error} onRetry={trace.retry} />
      )}
      {trace.state.status === 'ready' && (
        <>
          {trace.state.data.rows.length ? (
            <ul aria-label="调用证据" className="divide-y divide-line border-y border-line">
              {trace.state.data.rows.map((row) => (
                <li
                  key={row.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_minmax(0,8rem)_auto]"
                >
                  <div className="min-w-0">
                    <p className="break-all text-body-small text-ink">{row.model || '未知模型'}</p>
                    <p className="break-all text-caption text-mute-strong">
                      {row.operation} · {row.providerOperation}
                    </p>
                  </div>
                  <p className="mono col-start-1 row-start-2 text-caption text-ink2 md:col-start-2 md:row-start-1">
                    {row.startedAt ? time(row.startedAt) : '开始时间未知'}
                  </p>
                  <p className="mono col-start-1 text-caption text-ink2 md:col-start-3 md:row-start-1">
                    {amount(row.totalTokens)} Token
                    {row.httpStatus !== undefined && ` · HTTP ${row.httpStatus}`}
                  </p>
                  <Button
                    className="col-start-2 row-start-1 row-span-3 self-center md:col-start-4 md:row-span-1"
                    size="sm"
                    variant="ghost"
                    aria-haspopup="dialog"
                    aria-label={`查看调用明细 ${row.id}`}
                    onClick={() => setSelected(row)}
                  >
                    详情
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-body-small text-ink2">当前时间范围内没有匹配的调用证据。</p>
          )}
          <div className="flex justify-end gap-2">
            {cursors.length > 0 && (
              <Button
                size="sm"
                onClick={() => {
                  setReset(false);
                  setCursors(cursors.slice(0, -1));
                }}
              >
                上一页
              </Button>
            )}
            {trace.state.data.nextCursor && (
              <Button
                size="sm"
                onClick={() => {
                  const next = trace.state.status === 'ready' && trace.state.data.nextCursor;
                  if (next) {
                    setReset(false);
                    setCursors([...cursors, next]);
                  }
                }}
              >
                下一页
              </Button>
            )}
          </div>
        </>
      )}
      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        title="模型调用明细"
        className="max-w-xl"
      >
        {selected && <TraceDetails row={selected} />}
      </Drawer>
    </div>
  );
}

function ProjectUsage({ projectId }: { projectId: string }) {
  const [range, setRange] = useState<Range>(7);
  const [filter, setFilter] = useState<MemoryUsageFilter>(() => windowFor(7));
  const [advanced, setAdvanced] = useState(false);
  const [filterError, setFilterError] = useState('');
  const [traceOpen, setTraceOpen] = useState(false);
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readMemoryUsageSummary(projectId, filter, token, signal),
    [projectId, filter],
  );
  const summary = useAuthenticatedRead(read);
  const activeFilters = [filter.model, filter.operation, filter.providerOperation].filter(Boolean);
  const from = new Date(filter.since).toISOString().slice(0, 16);
  const to = new Date(filter.until).toISOString().slice(0, 16);

  function apply(next: MemoryUsageFilter, nextRange: Range) {
    setRange(nextRange);
    setFilter(next);
    setFilterError('');
  }

  function applyForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const since = String(values.get('since'));
    const until = String(values.get('until'));
    const start = Date.parse(since + 'Z');
    const end = Date.parse(until + 'Z');
    const nextSince =
      since === from ? filter.since : Number.isFinite(start) ? new Date(start).toISOString() : '';
    const nextUntil =
      until === to ? filter.until : Number.isFinite(end) ? new Date(end).toISOString() : '';
    const span = Date.parse(nextUntil) - Date.parse(nextSince);
    if (!(span > 0 && span <= 90 * DAY_MS)) {
      setFilterError('结束时间需晚于开始时间，范围最长 90 天。');
      return;
    }
    apply(
      {
        since: nextSince,
        until: nextUntil,
        model: String(values.get('model')).trim(),
        operation: String(values.get('operation')).trim(),
        providerOperation: String(values.get('providerOperation')).trim(),
      },
      since === from && until === to ? range : 'custom',
    );
  }

  const data = summary.state.status === 'ready' ? summary.state.data : null;
  const empty =
    data &&
    !data.groups.length &&
    !data.totals.evidenceRows &&
    !data.totals.logicalCalls &&
    !data.totals.knownTokens;
  return (
    <section aria-label="Hument 模型用量" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-title text-ink">Hument 模型用量</h2>
        <div className="flex flex-wrap items-center gap-2">
          <FilterGroup
            label="用量时间范围"
            value={String(range)}
            onChange={(value) => {
              if (value === 'custom') {
                setAdvanced(true);
                return;
              }
              const days = RANGES.find((item) => String(item) === value);
              if (days && days !== range) apply({ ...filter, ...windowFor(days) }, days);
            }}
            items={[
              ...RANGES.map((days) => ({ id: String(days), label: `近 ${days} 天` })),
              { id: 'custom', label: '自定义' },
            ]}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={advanced}
            aria-controls="memory-usage-filters"
            onClick={() => {
              setAdvanced(!advanced);
              setFilterError('');
            }}
          >
            筛选{activeFilters.length > 0 && ` · ${activeFilters.length}`}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={summary.state.status !== 'ready'}
            onClick={() =>
              apply(range === 'custom' ? { ...filter } : { ...filter, ...windowFor(range) }, range)
            }
          >
            刷新
          </Button>
        </div>
      </div>
      {advanced && (
        <form
          id="memory-usage-filters"
          key={JSON.stringify(filter)}
          onSubmit={applyForm}
          className="space-y-3 border-y border-line py-3"
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-5">
            <Field label="开始时间（UTC）">
              <Input required type="datetime-local" name="since" defaultValue={from} />
            </Field>
            <Field label="结束时间（UTC）">
              <Input required type="datetime-local" name="until" defaultValue={to} />
            </Field>
            <Field label="模型">
              <Input
                name="model"
                maxLength={200}
                defaultValue={filter.model}
                placeholder="精确模型名"
              />
            </Field>
            <Field label="操作">
              <Input
                name="operation"
                maxLength={128}
                defaultValue={filter.operation}
                placeholder="例如 formation"
              />
            </Field>
            <Field label="Provider 操作">
              <Input
                name="providerOperation"
                maxLength={128}
                defaultValue={filter.providerOperation}
                placeholder="例如 embedding"
              />
            </Field>
          </div>
          {filterError && (
            <p role="alert" className="text-caption text-rose">
              {filterError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" type="submit" variant="primary">
              应用
            </Button>
            <Button size="sm" variant="ghost" onClick={() => apply(windowFor(7), 7)}>
              恢复默认
            </Button>
          </div>
        </form>
      )}
      {activeFilters.length > 0 && (
        <div aria-label="当前筛选" className="flex flex-wrap gap-2">
          {filter.model && <Tag tone="line">模型 · {filter.model}</Tag>}
          {filter.operation && <Tag tone="line">操作 · {filter.operation}</Tag>}
          {filter.providerOperation && (
            <Tag tone="line">Provider 操作 · {filter.providerOperation}</Tag>
          )}
        </div>
      )}
      {summary.state.status === 'loading' && <Loading label="正在读取用量汇总" />}
      {summary.state.status === 'error' && (
        <UsageFailure error={summary.state.error} onRetry={summary.retry} />
      )}
      {data && (
        <>
          <UsageSummary data={data} />
          {empty ? (
            <EmptyState
              title={
                data.coverage.excludedUntimedRows
                  ? '没有可计入的用量记录'
                  : activeFilters.length
                    ? '没有匹配筛选的用量'
                    : '此时间范围暂无用量记录'
              }
              description={
                data.coverage.excludedUntimedRows
                  ? '缺少开始时间的证据无法归入所选时间段。'
                  : '可调整时间范围和筛选条件后再查看。'
              }
            />
          ) : (
            <Panel
              title="调用明细"
              right={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={traceOpen}
                  aria-controls="memory-usage-trace"
                  onClick={() => setTraceOpen(!traceOpen)}
                >
                  {traceOpen ? '收起明细' : '查看明细'}
                </Button>
              }
            >
              <div id="memory-usage-trace">
                {traceOpen ? (
                  <UsageTrace projectId={projectId} filter={data.filter} />
                ) : (
                  <p className="text-body-small text-ink2">
                    查看单条调用的模型、Token、成本和请求证据。
                  </p>
                )}
              </div>
            </Panel>
          )}
        </>
      )}
    </section>
  );
}

export default function MemoryUsage({ project }: { project: MemoryProject }) {
  if (project.engine !== 'hument')
    return (
      <EmptyState
        title="当前项目没有 Hument 用量"
        description="模型用量可在使用 Hument 引擎的项目中查看。"
      />
    );
  if (!project.canReadUsage)
    return (
      <EmptyState
        title="当前账号无法查看模型用量"
        description="查看项目用量需要能够读取该项目的全部绑定资源。"
      />
    );
  if (!project.engineAvailability.available)
    return (
      <EmptyState
        title="Hument 用量暂不可用"
        description={unavailable(project.engineAvailability.reason)}
      />
    );
  return <ProjectUsage projectId={project.id} />;
}
