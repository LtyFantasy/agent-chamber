'use client';

import { localFormatter, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
const numbers = localFormatter((locale) => new Intl.NumberFormat(locale));
const utc = localFormatter(
  (locale) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }),
);

function amount(value: number | null): string {
  return value === null ? uiText('common.unknown') : numbers().format(value);
}

function time(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? utc().format(ms) : value;
}

function windowFor(days: number) {
  const now = Date.now();
  return { since: new Date(now - days * DAY_MS).toISOString(), until: new Date(now).toISOString() };
}

function modelBasis(value: string): string {
  switch (value) {
    case 'requested':
      return uiText('memory.requestedModel');
    case 'resolved':
      return uiText('memory.selectedModel');
    case 'unknown':
      return uiText('memory.unknownBasis');
    default:
      return value;
  }
}

function unavailable(reason?: string | null): string {
  switch (reason) {
    case 'engine_version_unsupported':
      return uiText('memory.usageUnsupported');
    case 'engine_data_incompatible':
      return uiText('memory.usageDataUnsupported');
    case 'engine_identity_invalid':
    case 'project_engine_unbound':
      return uiText('memory.checkHumentBinding');
    case 'not_configured':
      return uiText('memory.humentNotConfigured');
    case 'engine_unreachable':
      return uiText('memory.humentOffline');
    case 'engine_timeout':
      return uiText('memory.humentTimeout');
    default:
      return uiText('memory.humentUsageFailed');
  }
}

function UsageFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const tr = useUiText();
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
        title={tr('memory.projectUsageUnavailable')}
        description={tr('memory.checkProjectAccess')}
      />
    );
  if (status === 401)
    return (
      <ErrorState title={tr('memory.sessionExpired')} description={tr('memory.signInForUsage')} />
    );
  if (status === 409 && code === ErrorCode.MEMORY_USAGE_CONFLICT)
    return (
      <ErrorState title={tr('memory.sharedBinding')} description={tr('memory.sharedBindingHint')} />
    );
  if (status === 503 && code === ErrorCode.MEMORY_UNAVAILABLE) {
    const retryable = ['engine_unreachable', 'engine_timeout', 'engine_error'].includes(
      meta?.reason ?? '',
    );
    return (
      <ErrorState
        title={tr('memory.humentUsageUnavailable')}
        description={unavailable(meta?.reason)}
        onRetry={retryable ? onRetry : undefined}
      />
    );
  }
  if (status === 429)
    return (
      <ErrorState
        title={tr('memory.usageRateLimited')}
        description={
          waiting
            ? tr('memory.retryInSeconds', { value: meta?.retryAfterSeconds ?? 60 })
            : tr('memory.retryNow')
        }
        onRetry={waiting ? undefined : onRetry}
      />
    );
  return (
    <ErrorState
      title={tr('memory.usageFailed')}
      description={
        status === 400 ? tr('memory.checkUsageFilters') : tr('memory.usageQueryUnavailable')
      }
      onRetry={status === 400 ? undefined : onRetry}
    />
  );
}

function UsageSummary({ data }: { data: MemoryUsageSummary }) {
  const tr = useUiText();
  const { totals, groups, coverage } = data;
  const metrics = [
    {
      title: tr('memory.logicalCalls'),
      value: amount(totals.logicalCalls),
      note:
        totals.physicalCalls === null
          ? tr('memory.physicalCoverage', {
              value: amount(totals.knownPhysicalCalls),
              value2: amount(totals.unknownPhysicalUnits),
            })
          : tr('memory.physicalCalls', { value: amount(totals.physicalCalls) }),
    },
    {
      title: tr('memory.totalTokens'),
      value: amount(totals.totalTokens),
      note: totals.unknownTokenRows
        ? tr('memory.recordedUnknown', {
            value: amount(totals.knownTokens),
            value2: amount(totals.unknownTokenRows),
          })
        : undefined,
    },
    { title: tr('memory.actualCost'), value: amount(totals.actualCost) },
    {
      title: tr('memory.estimatedCost'),
      value: amount(totals.estimatedCost),
      note: totals.unknownCostRows
        ? tr('memory.estimatedUnknown', {
            value: amount(totals.knownEstimatedCost),
            value2: amount(totals.unknownCostRows),
          })
        : undefined,
    },
  ];
  return (
    <>
      <dl
        aria-label={tr('memory.usageSummary')}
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
        <p>{tr('memory.usageScope')}</p>
        <p className="mono break-words text-mute-strong">
          {tr('memory.usageTimeRange', {
            value: time(data.filter.since),
            value2: time(data.filter.until),
            value3: time(data.asOf),
          })}
        </p>
        {coverage.excludedUntimedRows > 0 && (
          <p className="text-amber">
            {tr('memory.untimedRows', { value: amount(coverage.excludedUntimedRows) })}
          </p>
        )}
        <details>
          <summary className="w-fit cursor-pointer py-1 text-teal-d hover:underline">
            {tr('memory.coverage', { value: coverage.status })}
          </summary>
          {coverage.sources.length ? (
            <ul className="space-y-1 pl-4">
              {coverage.sources.map((source, index) => (
                <li key={index} className="break-words">
                  {source.name} · {source.status}
                  {source.reasons.length > 0 && ` · ${source.reasons.join(' · ')}`}
                </li>
              ))}
            </ul>
          ) : (
            <p className="pl-4">{tr('memory.noSourceDetails')}</p>
          )}
        </details>
      </div>
      {groups.length > 0 && (
        <Panel
          title={tr('memory.modelsAndOperations')}
          bodyClass="pb-2"
          right={
            <span className="mono text-caption text-mute-strong">
              {tr('memory.groupCount', { value: amount(groups.length) })}
            </span>
          }
        >
          <table
            aria-label={tr('memory.modelsAndOperations')}
            className="w-full table-fixed text-left text-body-small"
          >
            <thead className="border-b border-line text-caption text-mute-strong">
              <tr>
                <th scope="col" className="py-2 pr-3">
                  {tr('common.model')}
                </th>
                <th scope="col" className="hidden w-1/4 py-2 pr-3 md:table-cell">
                  {tr('memory.operation')}
                </th>
                <th scope="col" className="w-20 py-2 text-right md:w-24 md:pr-3">
                  {tr('memory.logicalCalls')}
                </th>
                <th scope="col" className="hidden w-24 py-2 pr-3 text-right md:table-cell">
                  Token
                </th>
                <th scope="col" className="hidden w-32 py-2 text-right md:table-cell">
                  {tr('memory.estimatedCost')}
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group, index) => (
                <tr key={index} className="border-b border-line last:border-b-0">
                  <th scope="row" className="py-2.5 pr-3 text-left font-normal">
                    <span className="block break-all text-ink">
                      {group.model || tr('memory.unknownModel')}
                    </span>
                    <span className="block break-words text-caption text-mute-strong">
                      {modelBasis(group.modelBasis)}
                    </span>
                    <span className="mt-1 block break-all text-caption text-ink2 md:hidden">
                      {group.operation} · {group.providerOperation}
                    </span>
                    <span className="mt-1 block text-caption text-ink2 md:hidden">
                      {tr('memory.tokensAndCost', {
                        value: amount(group.totals.totalTokens),
                        value2: amount(group.totals.estimatedCost),
                      })}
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
  const tr = useUiText();
  const fields = [
    [tr('memory.recordId'), row.id],
    [tr('common.source'), row.source],
    [tr('memory.evidenceType'), row.kind],
    [tr('memory.relatedEntity'), row.entityId],
    [tr('memory.operation'), row.operation],
    [tr('memory.providerOperation'), row.providerOperation],
    [tr('ops.provider'), row.provider],
    [tr('memory.requestedModel'), row.requestedModel],
    [tr('memory.selectedModel'), row.resolvedModel],
    [tr('memory.modelBasis'), modelBasis(row.modelBasis)],
    [tr('common.status'), row.state],
    [tr('memory.httpStatus'), row.httpStatus],
    [tr('memory.startTime'), row.startedAt],
    [tr('memory.endTime'), row.finishedAt],
    [tr('memory.durationMs'), row.elapsedMs],
    [tr('memory.inputTokens'), row.inputTokens],
    [tr('memory.outputTokens'), row.outputTokens],
    [tr('memory.tokenTotal'), row.totalTokens],
    [tr('memory.tokenBasis'), row.tokenBasis],
    [tr('memory.usageSource'), row.usageSource],
    [tr('memory.actualMicros'), row.actualCost],
    [tr('memory.estimatedMicros'), row.estimatedCost],
    [tr('memory.costStatus'), row.costStatus],
    [tr('memory.costSource'), row.costSource],
    [tr('memory.requestBytes'), row.requestBytes],
    [tr('memory.responseBytes'), row.responseBytes],
    [tr('memory.responseComplete'), row.responseComplete ? tr('memory.yes') : tr('memory.no')],
    [tr('memory.logicalCallId'), row.logicalCallId],
    [tr('memory.generationId'), row.generationId],
    [tr('memory.batchId'), row.batchId],
    [tr('memory.requestId'), row.callId],
    [tr('memory.attemptId'), row.attemptId],
    [tr('memory.requestDigest'), row.requestDigest],
    [tr('memory.responseDigest'), row.responseDigest],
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
  const tr = useUiText();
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
          {tr('memory.snapshotUpdated')}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-caption text-ink2">
          {trace.state.status === 'ready'
            ? tr('memory.evidencePage', {
                value: amount(trace.state.data.totalRows),
                value2: amount(cursors.length + 1),
              })
            : tr('memory.callEvidence')}
        </p>
        <Select
          aria-label={tr('memory.detailPageSize')}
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
              {tr('memory.perPage', { value: size })}
            </option>
          ))}
        </Select>
      </div>
      {(trace.state.status === 'loading' || expired) && (
        <Loading label={tr('memory.loadingCallDetails')} />
      )}
      {trace.state.status === 'error' && !expired && (
        <UsageFailure error={trace.state.error} onRetry={trace.retry} />
      )}
      {trace.state.status === 'ready' && (
        <>
          {trace.state.data.rows.length ? (
            <ul
              aria-label={tr('memory.callEvidence')}
              className="divide-y divide-line border-y border-line"
            >
              {trace.state.data.rows.map((row) => (
                <li
                  key={row.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_minmax(0,8rem)_auto]"
                >
                  <div className="min-w-0">
                    <p className="break-all text-body-small text-ink">
                      {row.model || tr('memory.unknownModel')}
                    </p>
                    <p className="break-all text-caption text-mute-strong">
                      {row.operation} · {row.providerOperation}
                    </p>
                  </div>
                  <p className="mono col-start-1 row-start-2 text-caption text-ink2 md:col-start-2 md:row-start-1">
                    {row.startedAt ? time(row.startedAt) : tr('memory.unknownStartTime')}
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
                    aria-label={tr('memory.viewCallDetails', { value: row.id })}
                    onClick={() => setSelected(row)}
                  >
                    {tr('memory.details')}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-body-small text-ink2">{tr('memory.noCalls')}</p>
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
                {tr('common.previous')}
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
                {tr('common.next')}
              </Button>
            )}
          </div>
        </>
      )}
      <Drawer
        open={!!selected}
        onClose={() => setSelected(null)}
        title={tr('memory.modelCallDetails')}
        className="max-w-xl"
      >
        {selected && <TraceDetails row={selected} />}
      </Drawer>
    </div>
  );
}

function ProjectUsage({ projectId }: { projectId: string }) {
  const tr = useUiText();
  const [range, setRange] = useState<Range>(7);
  const [filter, setFilter] = useState<MemoryUsageFilter>(() => windowFor(7));
  const [advanced, setAdvanced] = useState(false);
  const [filterError, setFilterError] = useState(false);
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
    setFilterError(false);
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
      setFilterError(true);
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
    <section aria-label={tr('memory.modelUsage')} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-title text-ink">{tr('memory.modelUsage')}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <FilterGroup
            label={tr('memory.usageTimeFilter')}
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
              ...RANGES.map((days) => ({
                id: String(days),
                label: tr('memory.lastDays', { value: days }),
              })),
              { id: 'custom', label: tr('common.custom') },
            ]}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={advanced}
            aria-controls="memory-usage-filters"
            onClick={() => {
              setAdvanced(!advanced);
              setFilterError(false);
            }}
          >
            {tr('memory.filters', {
              value: activeFilters.length > 0 && ` · ${activeFilters.length}`,
            })}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={summary.state.status !== 'ready'}
            onClick={() =>
              apply(range === 'custom' ? { ...filter } : { ...filter, ...windowFor(range) }, range)
            }
          >
            {tr('common.refresh')}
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
            <Field label={tr('memory.startTime')}>
              <Input required type="datetime-local" name="since" defaultValue={from} />
            </Field>
            <Field label={tr('memory.endTime')}>
              <Input required type="datetime-local" name="until" defaultValue={to} />
            </Field>
            <Field label={tr('common.model')}>
              <Input
                name="model"
                maxLength={200}
                defaultValue={filter.model}
                placeholder={tr('memory.exactModel')}
              />
            </Field>
            <Field label={tr('memory.operation')}>
              <Input
                name="operation"
                maxLength={128}
                defaultValue={filter.operation}
                placeholder={tr('memory.formationExample')}
              />
            </Field>
            <Field label={tr('memory.providerOperation')}>
              <Input
                name="providerOperation"
                maxLength={128}
                defaultValue={filter.providerOperation}
                placeholder={tr('memory.embeddingExample')}
              />
            </Field>
          </div>
          {filterError && (
            <p role="alert" className="text-caption text-rose">
              {tr('memory.invalidTimeRange')}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" type="submit" variant="primary">
              {tr('memory.apply')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => apply(windowFor(7), 7)}>
              {tr('common.restoreDefaults')}
            </Button>
          </div>
        </form>
      )}
      {activeFilters.length > 0 && (
        <div aria-label={tr('memory.activeFilters')} className="flex flex-wrap gap-2">
          {filter.model && (
            <Tag tone="line">{tr('memory.modelFilter', { value: filter.model })}</Tag>
          )}
          {filter.operation && (
            <Tag tone="line">{tr('memory.operationFilter', { value: filter.operation })}</Tag>
          )}
          {filter.providerOperation && (
            <Tag tone="line">
              {tr('memory.providerFilter', { value: filter.providerOperation })}
            </Tag>
          )}
        </div>
      )}
      {summary.state.status === 'loading' && <Loading label={tr('memory.loadingUsage')} />}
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
                  ? tr('memory.noCountableUsage')
                  : activeFilters.length
                    ? tr('memory.noMatchingUsage')
                    : tr('memory.noUsageInPeriod')
              }
              description={
                data.coverage.excludedUntimedRows
                  ? tr('memory.missingStartTime')
                  : tr('memory.adjustFilters')
              }
            />
          ) : (
            <Panel
              title={tr('memory.callDetails')}
              right={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={traceOpen}
                  aria-controls="memory-usage-trace"
                  onClick={() => setTraceOpen(!traceOpen)}
                >
                  {traceOpen ? tr('memory.hideDetails') : tr('memory.showDetails')}
                </Button>
              }
            >
              <div id="memory-usage-trace">
                {traceOpen ? (
                  <UsageTrace projectId={projectId} filter={data.filter} />
                ) : (
                  <p className="text-body-small text-ink2">{tr('memory.callDetailsHint')}</p>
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
  const tr = useUiText();
  if (project.engine !== 'hument')
    return (
      <EmptyState
        title={tr('memory.noHumentUsage')}
        description={tr('memory.humentProjectsOnly')}
      />
    );
  if (!project.canReadUsage)
    return (
      <EmptyState
        title={tr('memory.usageRestricted')}
        description={tr('memory.usageRequiresAccess')}
      />
    );
  if (!project.engineAvailability.available)
    return (
      <EmptyState
        title={tr('memory.humentUsageUnavailable')}
        description={unavailable(project.engineAvailability.reason)}
      />
    );
  return <ProjectUsage projectId={project.id} />;
}
