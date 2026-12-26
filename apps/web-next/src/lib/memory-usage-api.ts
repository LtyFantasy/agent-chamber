/**
 * Web Next 项目用量的只读投影。合同见线上 docs/api-definition.md §19.23–19.24。
 * 外层身份由 Chamber 解析，浏览器只发送项目 ID、过滤器和引擎给出的游标。
 */
import { uiText } from '../i18n/format';
import { ErrorCode } from '@agent-chamber/shared';
import { HttpError, httpRequest, isRecord } from './http';

export interface MemoryUsageWindow {
  since: string;
  until: string;
}

export interface MemoryUsageFilter extends MemoryUsageWindow {
  operation?: string;
  providerOperation?: string;
  model?: string;
}

function invalid(field: string): never {
  throw new HttpError('invalid-response', uiText('memory.unknownUsageField', { value: field }));
}

function record(value: unknown, field: string) {
  return isRecord(value) ? value : invalid(field);
}

function list(value: unknown, field: string): unknown[] {
  return Array.isArray(value) ? value : invalid(field);
}

function string(value: unknown, field: string): string {
  return typeof value === 'string' ? value : invalid(field);
}

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : string(value, field);
}

function number(value: unknown, field: string): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : invalid(field);
}

function measured(value: unknown, field: string): number | null {
  return value === null ? null : number(value, field);
}

function boolean(value: unknown, field: string): boolean {
  return typeof value === 'boolean' ? value : invalid(field);
}

function parseTotals(value: unknown) {
  const totals = record(value, 'totals');
  const counts = record(totals.counts, 'counts');
  const tokens = record(totals.tokens, 'tokens');
  const cost = record(totals.cost, 'cost');
  return {
    evidenceRows: number(counts.evidence_rows, 'evidence_rows'),
    logicalCalls: number(counts.logical_calls, 'logical_calls'),
    physicalCalls: measured(counts.physical_calls, 'physical_calls'),
    knownPhysicalCalls: number(counts.known_physical_calls, 'known_physical_calls'),
    unknownPhysicalUnits: number(counts.unknown_physical_units, 'unknown_physical_units'),
    totalTokens: measured(tokens.total_tokens, 'total_tokens'),
    knownTokens: number(tokens.known_total_tokens, 'known_total_tokens'),
    unknownTokenRows: number(tokens.unknown_total_rows, 'unknown_total_rows'),
    actualCost: measured(cost.actual_micros, 'actual_micros'),
    estimatedCost: measured(cost.estimated_micros, 'estimated_micros'),
    knownEstimatedCost: number(cost.known_estimated_micros, 'known_estimated_micros'),
    unknownCostRows: number(cost.unknown_estimated_rows, 'unknown_estimated_rows'),
  };
}

function parseCoverage(value: unknown) {
  const coverage = record(value, 'coverage');
  return {
    status: string(coverage.status, 'coverage.status'),
    excludedUntimedRows: number(coverage.excluded_untimed_rows, 'excluded_untimed_rows'),
    sources: list(coverage.sources, 'coverage.sources').map((value) => {
      const source = record(value, 'coverage.source');
      return {
        name: string(source.source, 'coverage.source'),
        status: string(source.status, 'coverage.status'),
        reasons: list(source.reasons, 'coverage.reasons').map((reason) =>
          string(reason, 'coverage.reason'),
        ),
      };
    }),
  };
}

function parseGroup(value: unknown) {
  const group = record(value, 'group');
  return {
    operation: string(group.operation, 'operation'),
    providerOperation: string(group.provider_operation, 'provider_operation'),
    model: optionalString(group.model, 'model'),
    modelBasis: string(group.model_basis, 'model_basis'),
    totals: parseTotals(group.totals),
  };
}

function parseRow(value: unknown) {
  const row = record(value, 'trace.row');
  return {
    id: string(row.id, 'id'),
    kind: string(row.evidence_kind, 'evidence_kind'),
    source: string(row.source, 'source'),
    operation: string(row.operation, 'operation'),
    providerOperation: string(row.provider_operation, 'provider_operation'),
    entityId: string(row.entity_id, 'entity_id'),
    provider: optionalString(row.provider, 'provider'),
    model: optionalString(row.model, 'model'),
    requestedModel: optionalString(row.requested_model, 'requested_model'),
    resolvedModel: optionalString(row.resolved_model, 'resolved_model'),
    modelBasis: string(row.model_basis, 'model_basis'),
    startedAt: optionalString(row.started_at, 'started_at'),
    finishedAt: optionalString(row.finished_at, 'finished_at'),
    state: optionalString(row.state, 'state'),
    httpStatus: row.http_status === undefined ? undefined : number(row.http_status, 'http_status'),
    elapsedMs: measured(row.elapsed_ms, 'elapsed_ms'),
    inputTokens: measured(row.input_tokens, 'input_tokens'),
    outputTokens: measured(row.output_tokens, 'output_tokens'),
    totalTokens: measured(row.total_tokens, 'total_tokens'),
    tokenBasis: string(row.token_basis, 'token_basis'),
    usageSource: string(row.usage_source, 'usage_source'),
    actualCost: measured(row.actual_cost_micros, 'actual_cost_micros'),
    estimatedCost: measured(row.estimated_cost_micros, 'estimated_cost_micros'),
    costStatus: string(row.cost_status, 'cost_status'),
    costSource: optionalString(row.cost_source, 'cost_source'),
    requestBytes: measured(row.request_bytes, 'request_bytes'),
    responseBytes: measured(row.response_bytes, 'response_bytes'),
    responseComplete: boolean(row.response_complete, 'response_complete'),
    requestDigest: optionalString(row.request_digest, 'request_digest'),
    responseDigest: optionalString(row.response_digest, 'response_digest'),
    logicalCallId: optionalString(row.logical_call_id, 'logical_call_id'),
    generationId: optionalString(row.generation_id, 'generation_id'),
    batchId: optionalString(row.batch_id, 'batch_id'),
    callId: optionalString(row.call_id, 'call_id'),
    attemptId: optionalString(row.attempt_id, 'attempt_id'),
  };
}

export type MemoryUsageRow = ReturnType<typeof parseRow>;

function queryString(filter: MemoryUsageFilter) {
  const params = new URLSearchParams({ since: filter.since, until: filter.until });
  if (filter.operation) params.set('operation', filter.operation);
  if (filter.providerOperation) params.set('providerOperation', filter.providerOperation);
  if (filter.model) params.set('model', filter.model);
  return params;
}

async function readUsage(
  projectId: string,
  kind: 'summary' | 'trace',
  params: URLSearchParams,
  accessToken: string,
  signal: AbortSignal,
) {
  const response = record(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encodeURIComponent(projectId)}/usage/${kind}?${params}`,
      accessToken,
      signal,
    }),
    kind,
  );
  return record(response.engine, 'engine');
}

export async function readMemoryUsageSummary(
  projectId: string,
  filter: MemoryUsageFilter,
  token: string,
  signal: AbortSignal,
) {
  const engine = await readUsage(projectId, 'summary', queryString(filter), token, signal);
  const echo = record(engine.filter, 'filter');
  return {
    // 翻页复用服务端回声原值，保留小数精度和偏移量。
    filter: {
      since: string(echo.since, 'filter.since'),
      until: string(echo.until, 'filter.until'),
      operation: optionalString(echo.operation, 'filter.operation'),
      providerOperation: optionalString(echo.provider_operation, 'filter.provider_operation'),
      model: optionalString(echo.model, 'filter.model'),
    },
    asOf: string(engine.as_of, 'as_of'),
    totals: parseTotals(engine.totals),
    groups: list(engine.groups, 'groups').map(parseGroup),
    coverage: parseCoverage(engine.coverage),
  };
}

export type MemoryUsageSummary = Awaited<ReturnType<typeof readMemoryUsageSummary>>;

export async function readMemoryUsageTrace(
  projectId: string,
  filter: MemoryUsageFilter,
  limit: number,
  cursor: string | null,
  token: string,
  signal: AbortSignal,
) {
  const params = queryString(filter);
  params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  const engine = await readUsage(projectId, 'trace', params, token, signal);
  const hasMore = boolean(engine.has_more, 'has_more');
  const nextCursor = optionalString(engine.next_cursor, 'next_cursor');
  if (hasMore && (!nextCursor || nextCursor === cursor)) invalid('next_cursor');
  return {
    rows: list(engine.rows, 'rows').map(parseRow),
    totalRows: number(engine.total_rows, 'total_rows'),
    nextCursor: hasMore ? nextCursor : undefined,
  };
}

export function memoryUsageCursorExpired(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === 502 &&
    error.code === ErrorCode.MEMORY_ENGINE_ERROR &&
    error.metadata?.hintCode === 'cursor_reset_required'
  );
}
