/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 运维监控数据层：健康探针、站点更新、系统脉冲、活动日志、API 调用日志与用量聚合。
 * [代码职责] 拼端点、经 lib/http.ts 发包、逐字段运行时校验后返回类型化投影；不缓存、不降级、不补默认值。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — 「Web Next Ops」；
 *           shared 契约：interfaces#HealthStatus、dto/site-update.dto.ts、dto/system-overview.dto.ts、
 *           dto/audit-response.dto.ts、usage-stats-query.constants.ts + api-usage-query.service.ts。
 * [关键不变量]
 *   ① 圆桌监控（runners / seats / injection）**不进入本层投影**——产品已明确不迁移这部分；
 *   ② `null` 是「未知 / 无可计算样本」，绝不折叠成 0（successRate / avgResponseTimeMs /
 *      dataCoverageDays / latestEventAt）；
 *   ③ 非 admin 的 /activity-logs 响应**缺 ipAddress / userAgent 字段**（服务端最小披露），
 *      本层按字段存在性投影为 undefined，不补 null、不补空串；
 *   ④ 上游 401/403 原样上抛——权限失败必须显示权限态，不得降级成空列表；
 *   ⑤ /health 是 @SkipTransform 裸响应，走 httpReadRaw，不做信封解包。
 * [关联代码] src/lib/http.ts — 唯一传输边界；src/lib/ops-routes.ts — URL 状态解析；
 *           src/scenes/ops/* — 消费方；tests/ops.test.tsx — 载荷校验矩阵与场景合同。
 * [修改检查]
 *   □ 新增字段前先确认后端契约，前端不得发明；缺字段/类型不符一律 invalid-response
 *   □ 圆桌字段若被重新引入，先确认产品决策已变更
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  AuditAction,
  SITE_RELEASE_URL,
  SITE_RELEASE_VERSION,
  SITE_UPDATE_COMPARISONS,
  SITE_UPDATE_STATES,
  type SiteUpdate,
} from '@agent-chamber/shared';
import { HttpError, httpReadRaw, httpRequest, isRecord } from './http';

/** 载荷不可信的统一出口：kind=invalid-response，说明定位到具体字段。 */
function invalid(detail: string): HttpError {
  return new HttpError('invalid-response', uiText('ops.invalidPayload', { value: detail }));
}

/** 取对象；数组与 null 都视为契约漂移。 */
function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(uiText('common.expectedObject', { value: label }));
  return value;
}

/** 取有限数字：undefined、字符串数字、NaN、Infinity 一律拒绝（缺失不得伪装成 0）。 */
function numberField(raw: Record<string, unknown>, key: string): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw invalid(uiText('common.expectedNumber', { value: key }));
  return value;
}

/** 取非负整数计数；负数或小数说明契约漂移。 */
function countField(raw: Record<string, unknown>, key: string): number {
  const value = numberField(raw, key);
  if (!Number.isInteger(value) || value < 0)
    throw invalid(uiText('common.expectedCount', { value: key }));
  return value;
}

/** 取可空数字：`null` 是后端声明的合法取值（无样本 / 无法计算）。 */
function nullableNumberField(raw: Record<string, unknown>, key: string): number | null {
  return raw[key] === null ? null : numberField(raw, key);
}

/** 取非空字符串。 */
function stringField(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value)
    throw invalid(uiText('common.expectedText', { value: key }));
  return value;
}

/** 取可空字符串；缺字段与 null 都投影为 null（文本字段没有「未披露」语义）。 */
function nullableStringField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid(uiText('common.expectedString', { value: key }));
  return value;
}

/** 取可选字符串：字段不存在 → undefined（只有服务端最小披露会缺字段）。 */
function optionalStringField(raw: Record<string, unknown>, key: string): string | null | undefined {
  if (!(key in raw)) return undefined;
  return nullableStringField(raw, key) ?? null;
}

/** 取 ISO 时间字符串。 */
function isoField(raw: Record<string, unknown>, key: string): string {
  const value = stringField(raw, key);
  if (Number.isNaN(Date.parse(value))) throw invalid(uiText('common.expectedDate', { value: key }));
  return value;
}

/** 取可空 ISO 时间。 */
function nullableIsoField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    throw invalid(uiText('ops.expectedNullableTimestamp', { value: key }));
  return value;
}

/** 取数组。 */
function arrayField(raw: Record<string, unknown>, key: string): unknown[] {
  const value = raw[key];
  if (!Array.isArray(value)) throw invalid(uiText('common.expectedArray', { value: key }));
  return value;
}

/** 取 boolean。 */
function booleanField(raw: Record<string, unknown>, key: string): boolean {
  const value = raw[key];
  if (typeof value !== 'boolean') throw invalid(uiText('common.expectedBoolean', { value: key }));
  return value;
}

// ═══════════════════════════════════════════════════════════════════════
// 一、健康探针（GET /health，裸响应，公开）
// ═══════════════════════════════════════════════════════════════════════

/** `/health` 的前端投影；`version` / `commit` 在无 .git 环境下允许缺省。 */
export interface OpsHealth {
  status: 'ok';
  timestamp: string;
  uptime: number;
  version: string | null;
  commit: string | null;
}

export function parseHealth(value: unknown): OpsHealth {
  const raw = recordOf(value, 'health');
  if (raw.status !== 'ok') throw invalid(uiText('ops.invalidHealthStatus'));
  return {
    status: 'ok',
    timestamp: isoField(raw, 'timestamp'),
    uptime: countField(raw, 'uptime'),
    version: nullableStringField(raw, 'version'),
    commit: nullableStringField(raw, 'commit'),
  };
}

/** 读取存活探针。`/health` 无需鉴权，也不接受 Bearer（传了也无害，这里刻意不传）。 */
export async function readHealth(signal: AbortSignal): Promise<OpsHealth> {
  return parseHealth(await httpReadRaw({ path: '/health', signal }));
}

/** 只接受正式版和对应的固定仓库地址。说明是外部原文，不作为 HTML 或链接解析。 */
export function parseSiteUpdate(value: unknown): SiteUpdate {
  const raw = recordOf(value, 'system/update');
  const comparison = SITE_UPDATE_COMPARISONS.find((item) => item === raw.comparison);
  if (!comparison || (comparison === 'unavailable') !== (raw.release === null))
    throw invalid('comparison');
  let release: SiteUpdate['release'] = null;
  if (raw.release !== null) {
    const source = recordOf(raw.release, 'release');
    const version = stringField(source, 'version');
    const url = SITE_RELEASE_URL + version;
    if (
      !SITE_RELEASE_VERSION.test(version) ||
      source.url !== url ||
      typeof source.notes !== 'string'
    ) {
      throw invalid('release');
    }
    release = { version, url, notes: source.notes };
  }
  let host: SiteUpdate['host'] = null;
  if (raw.host !== null) {
    const source = recordOf(raw.host, 'host');
    const state = SITE_UPDATE_STATES.find((item) => item === source.state);
    const version = source.version === null ? null : stringField(source, 'version');
    if (
      !state ||
      (state === 'idle' ? version !== null : !version || !SITE_RELEASE_VERSION.test(version))
    )
      throw invalid('host');
    host = { state, version };
  }
  return {
    currentVersion: stringField(raw, 'currentVersion'),
    checkedAt: isoField(raw, 'checkedAt'),
    comparison,
    release,
    host,
  };
}

/** 只有显式确认才带指定版本。重连与日常状态读取始终使用 GET。 */
export async function requestSiteUpdate(
  accessToken: string,
  signal: AbortSignal,
  action: 'read' | 'check' | { version: string },
): Promise<SiteUpdate> {
  return parseSiteUpdate(
    await httpRequest({
      method: action === 'read' ? 'GET' : 'POST',
      path: action === 'check' ? '/system/update/check' : '/system/update',
      body: typeof action === 'object' ? action : undefined,
      accessToken,
      signal,
    }),
  );
}

// ═══════════════════════════════════════════════════════════════════════
// 二、系统脉冲（GET /system/overview，admin-only；圆桌字段整体剔除）
// ═══════════════════════════════════════════════════════════════════════

/** 事件总线活跃度。 */
export interface OpsEventPulse {
  total: number;
  last24h: number;
  latestEventAt: string | null;
  byTypeLast24h: Array<{ eventType: string; count: number }>;
}

/** Webhook 投递健康；两个可空字段代表「无完结投递 / 无耗时记录」。 */
export interface OpsWebhookPulse {
  total: number;
  pending: number;
  success: number;
  failed: number;
  retrying: number;
  successRate: number | null;
  avgResponseTimeMs: number | null;
}

/** 本层只消费的非圆桌部分 + 服务端生成时间。 */
export interface OpsSystemPulse {
  generatedAt: string;
  events: OpsEventPulse;
  webhooks: OpsWebhookPulse;
  sse: { activeConnections: number };
}

export function parseSystemPulse(value: unknown): OpsSystemPulse {
  const raw = recordOf(value, 'overview');
  const events = recordOf(raw.events, 'overview.events');
  const webhooks = recordOf(raw.webhooks, 'overview.webhooks');
  const sse = recordOf(raw.sse, 'overview.sse');
  return {
    generatedAt: isoField(raw, 'generatedAt'),
    events: {
      total: countField(events, 'total'),
      last24h: countField(events, 'last24h'),
      latestEventAt: nullableIsoField(events, 'latestEventAt'),
      byTypeLast24h: arrayField(events, 'byTypeLast24h').map((item, index) => {
        const row = recordOf(item, `overview.events.byTypeLast24h[${index}]`);
        return { eventType: stringField(row, 'eventType'), count: countField(row, 'count') };
      }),
    },
    webhooks: {
      total: countField(webhooks, 'total'),
      pending: countField(webhooks, 'pending'),
      success: countField(webhooks, 'success'),
      failed: countField(webhooks, 'failed'),
      retrying: countField(webhooks, 'retrying'),
      successRate: nullableNumberField(webhooks, 'successRate'),
      avgResponseTimeMs: nullableNumberField(webhooks, 'avgResponseTimeMs'),
    },
    sse: { activeConnections: countField(sse, 'activeConnections') },
  };
}

/** 读取系统脉冲（admin-only）。圆桌字段（runners / seats / injection）读取后即丢弃。 */
export async function readSystemPulse(
  accessToken: string,
  signal: AbortSignal,
): Promise<OpsSystemPulse> {
  const data = await httpRequest({
    method: 'GET',
    path: '/system/overview',
    accessToken,
    signal,
  });
  return parseSystemPulse(data);
}

// ═══════════════════════════════════════════════════════════════════════
// 三、活动日志（GET /activity-logs，三层权限 scope 由服务端强制）
// ═══════════════════════════════════════════════════════════════════════

/** 活动日志条目的前端投影；JSON 快照保持 unknown，页面只做只读展示。 */
export interface OpsActivityItem {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  actorId: string | null;
  actorType: string | null;
  actorName: string | null;
  actorDeletedAt: string | null;
  /** 非 admin 响应缺字段 → undefined；admin 且服务端存了值 → string；无值 → null。 */
  ipAddress: string | null | undefined;
  userAgent: string | null | undefined;
  createdAt: string;
  oldData: unknown;
  newData: unknown;
  diff: unknown;
  source: string;
}

export interface OpsActivityPage {
  items: OpsActivityItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
  /** 实际生效范围：null = admin 全量；数组 = 非 admin 可见的 actorId 白名单。 */
  scope: string[] | null;
}

/** 活动日志查询（from / to 为绝对 ISO 时间，由场景层物化）。 */
export interface OpsActivityQuery {
  actorId?: string;
  entityType?: string;
  action?: string;
  from?: string;
  to?: string;
  page: number;
  pageSize: number;
}

export function parseActivityPage(value: unknown): OpsActivityPage {
  const raw = recordOf(value, 'activity-logs');
  const scope = raw.scope;
  if (scope !== null && !Array.isArray(scope)) throw invalid(uiText('ops.invalidScope'));
  return {
    items: arrayField(raw, 'items').map((item, index) => {
      const row = recordOf(item, `activity-logs.items[${index}]`);
      return {
        id: stringField(row, 'id'),
        action: stringField(row, 'action'),
        entityType: stringField(row, 'entityType'),
        entityId: stringField(row, 'entityId'),
        actorId: nullableStringField(row, 'actorId'),
        actorType: nullableStringField(row, 'actorType'),
        actorName: nullableStringField(row, 'actorName'),
        actorDeletedAt: nullableIsoField(row, 'actorDeletedAt'),
        ipAddress: optionalStringField(row, 'ipAddress'),
        userAgent: optionalStringField(row, 'userAgent'),
        createdAt: isoField(row, 'createdAt'),
        oldData: row.oldData ?? null,
        newData: row.newData ?? null,
        diff: row.diff ?? null,
        source: stringField(row, 'source'),
      };
    }),
    total: countField(raw, 'total'),
    page: countField(raw, 'page'),
    pageSize: countField(raw, 'pageSize'),
    totalPages: countField(raw, 'totalPages'),
    hasNext: booleanField(raw, 'hasNext'),
    hasPrev: booleanField(raw, 'hasPrev'),
    scope:
      scope === null
        ? null
        : scope.map((id, index) => {
            if (typeof id !== 'string' || !id)
              throw invalid(uiText('ops.invalidScopeEntry', { value: index }));
            return id;
          }),
  };
}

/** 构造 `/activity-logs` 查询串；空过滤不发送，避免服务端把空串当精确匹配。 */
export function activityLogsPath(query: OpsActivityQuery): string {
  const params = new URLSearchParams();
  if (query.actorId) params.set('actorId', query.actorId);
  if (query.entityType) params.set('entityType', query.entityType);
  if (query.action) params.set('action', query.action);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  params.set('page', String(query.page));
  params.set('pageSize', String(query.pageSize));
  return `/activity-logs?${params.toString()}`;
}

export async function readActivityLogs(
  accessToken: string,
  signal: AbortSignal,
  query: OpsActivityQuery,
): Promise<OpsActivityPage> {
  return parseActivityPage(
    await httpRequest({
      method: 'GET',
      path: activityLogsPath(query),
      accessToken,
      signal,
    }),
  );
}

// ═══════════════════════════════════════════════════════════════════════
// 四、API 调用日志（GET /system/api-logs，admin-only）
// ═══════════════════════════════════════════════════════════════════════

/** API 调用日志条目的前端投影（AuditLog 瘦版，无 diff）。 */
export interface OpsApiLogItem {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  actorId: string | null;
  actorType: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface OpsApiLogPage {
  items: OpsApiLogItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
  /** 今日日志数（服务器本地时区当日 0 点起，不受分页影响）。 */
  todayCount: number;
  /** 全表唯一 actor 数（NULL 不计）。 */
  uniqueActors: number;
}

export function parseApiLogPage(value: unknown): OpsApiLogPage {
  const raw = recordOf(value, 'system/api-logs');
  return {
    items: arrayField(raw, 'items').map((item, index) => {
      const row = recordOf(item, `system/api-logs.items[${index}]`);
      return {
        id: stringField(row, 'id'),
        action: stringField(row, 'action'),
        entityType: stringField(row, 'entityType'),
        entityId: stringField(row, 'entityId'),
        actorId: nullableStringField(row, 'actorId'),
        actorType: nullableStringField(row, 'actorType'),
        ipAddress: nullableStringField(row, 'ipAddress'),
        userAgent: nullableStringField(row, 'userAgent'),
        createdAt: isoField(row, 'createdAt'),
      };
    }),
    total: countField(raw, 'total'),
    page: countField(raw, 'page'),
    pageSize: countField(raw, 'pageSize'),
    totalPages: countField(raw, 'totalPages'),
    hasNext: booleanField(raw, 'hasNext'),
    hasPrev: booleanField(raw, 'hasPrev'),
    todayCount: countField(raw, 'todayCount'),
    uniqueActors: countField(raw, 'uniqueActors'),
  };
}

export interface OpsApiLogQuery {
  page: number;
  pageSize: number;
  startDate?: string;
  endDate?: string;
}

/** 构造 `/system/api-logs` 查询串；时间过滤为空时不发送。 */
export function apiLogsPath(query: OpsApiLogQuery): string {
  const params = new URLSearchParams({
    page: String(query.page),
    pageSize: String(query.pageSize),
  });
  if (query.startDate) params.set('startDate', query.startDate);
  if (query.endDate) params.set('endDate', query.endDate);
  return `/system/api-logs?${params.toString()}`;
}

export async function readApiLogs(
  accessToken: string,
  signal: AbortSignal,
  query: OpsApiLogQuery,
): Promise<OpsApiLogPage> {
  return parseApiLogPage(
    await httpRequest({
      method: 'GET',
      path: apiLogsPath(query),
      accessToken,
      signal,
    }),
  );
}

/** 导出载荷：后端最多返回 1000 条，`count` 为实际条数。 */
export interface OpsApiLogExport {
  data: OpsApiLogItem[];
  count: number;
  exportedAt: string;
}

export function parseApiLogExport(value: unknown): OpsApiLogExport {
  const raw = recordOf(value, 'system/api-logs/export');
  return {
    data: arrayField(raw, 'data').map((item, index) => {
      const row = recordOf(item, `system/api-logs/export.data[${index}]`);
      return {
        id: stringField(row, 'id'),
        action: stringField(row, 'action'),
        entityType: stringField(row, 'entityType'),
        entityId: stringField(row, 'entityId'),
        actorId: nullableStringField(row, 'actorId'),
        actorType: nullableStringField(row, 'actorType'),
        ipAddress: nullableStringField(row, 'ipAddress'),
        userAgent: nullableStringField(row, 'userAgent'),
        createdAt: isoField(row, 'createdAt'),
      };
    }),
    count: countField(raw, 'count'),
    exportedAt: isoField(raw, 'exportedAt'),
  };
}

export async function exportApiLogs(
  accessToken: string,
  signal: AbortSignal,
): Promise<OpsApiLogExport> {
  return parseApiLogExport(
    await httpRequest({
      method: 'GET',
      path: '/system/api-logs/export',
      accessToken,
      signal,
      timeoutMs: 30_000,
    }),
  );
}

// ═══════════════════════════════════════════════════════════════════════
// 五、API / MCP 用量聚合（GET /system/api-usage，admin-only）
// ═══════════════════════════════════════════════════════════════════════

/** 聚合维度。 */
export type OpsUsageGroupBy = 'route' | 'tool' | 'actor';
/** 工具口径（仅 groupBy=tool 有意义；其余维度回显 null）。 */
export type OpsUsageMetric = 'invocations' | 'rest_calls';
/** 排序键；distinctActors 刻意不可排（后端 pass2 二次查询）。 */
export type OpsUsageSortBy = 'callCount' | 'avgLatencyMs' | 'errorRate';

export interface OpsUsageItem {
  /** 维度值：route 模板 / tool_name / actor_id；匿名行为 null。 */
  key: string | null;
  callCount: number;
  distinctActors: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  errorRate: number;
  actorName?: string;
  actorType?: string;
}

export interface OpsUsageMeta {
  windowFrom: string;
  windowTo: string;
  earliestBucketStart: string | null;
  dataCoverageDays: number | null;
  groupBy: OpsUsageGroupBy;
  metric: OpsUsageMetric | null;
}

export interface OpsUsage {
  items: OpsUsageItem[];
  meta: OpsUsageMeta;
}

export interface OpsUsageQuery {
  groupBy: OpsUsageGroupBy;
  from: string;
  to: string;
  sortBy: OpsUsageSortBy;
  order: 'asc' | 'desc';
  limit: number;
  metric?: OpsUsageMetric;
}

const GROUP_BY_VALUES: readonly OpsUsageGroupBy[] = ['route', 'tool', 'actor'];
const METRIC_VALUES: readonly OpsUsageMetric[] = ['invocations', 'rest_calls'];

export function parseApiUsage(value: unknown): OpsUsage {
  const raw = recordOf(value, 'system/api-usage');
  const meta = recordOf(raw.meta, 'system/api-usage.meta');
  const groupBy = meta.groupBy;
  if (typeof groupBy !== 'string' || !GROUP_BY_VALUES.includes(groupBy as OpsUsageGroupBy)) {
    throw invalid(uiText('ops.invalidUsageGroup'));
  }
  const metric = meta.metric;
  if (
    metric !== null &&
    (typeof metric !== 'string' || !METRIC_VALUES.includes(metric as OpsUsageMetric))
  ) {
    throw invalid(uiText('ops.invalidUsageMetric'));
  }
  return {
    items: arrayField(raw, 'items').map((item, index) => {
      const row = recordOf(item, `system/api-usage.items[${index}]`);
      return {
        key: nullableStringField(row, 'key'),
        callCount: countField(row, 'callCount'),
        distinctActors: countField(row, 'distinctActors'),
        avgLatencyMs: numberField(row, 'avgLatencyMs'),
        maxLatencyMs: numberField(row, 'maxLatencyMs'),
        errorRate: numberField(row, 'errorRate'),
        actorName: nullableStringField(row, 'actorName') ?? undefined,
        actorType: nullableStringField(row, 'actorType') ?? undefined,
      };
    }),
    meta: {
      windowFrom: isoField(meta, 'windowFrom'),
      windowTo: isoField(meta, 'windowTo'),
      earliestBucketStart: nullableIsoField(meta, 'earliestBucketStart'),
      dataCoverageDays: nullableNumberField(meta, 'dataCoverageDays'),
      groupBy: groupBy as OpsUsageGroupBy,
      metric: metric === null ? null : (metric as OpsUsageMetric),
    },
  };
}

export function apiUsagePath(query: OpsUsageQuery): string {
  const params = new URLSearchParams({
    groupBy: query.groupBy,
    from: query.from,
    to: query.to,
    sortBy: query.sortBy,
    order: query.order,
    limit: String(query.limit),
  });
  if (query.metric) params.set('metric', query.metric);
  return `/system/api-usage?${params.toString()}`;
}

export async function readApiUsage(
  accessToken: string,
  signal: AbortSignal,
  query: OpsUsageQuery,
): Promise<OpsUsage> {
  return parseApiUsage(
    await httpRequest({
      method: 'GET',
      path: apiUsagePath(query),
      accessToken,
      signal,
    }),
  );
}

// ═══════════════════════════════════════════════════════════════════════
// 六、共享词表（与后端同源；页面只从这里取，不就地重抄）
// ═══════════════════════════════════════════════════════════════════════

/** 审计动作下拉（shared `AuditAction` 枚举值）。 */
export const OPS_ACTIONS: readonly string[] = Object.values(AuditAction);

/**
 * 审计实体名下拉（`audit_logs.entityType` 是 varchar 自由取值，后端无枚举）。
 *
 * 新增插桩实体时同步两版 Web。历史圆桌记录保留在审计日志中，不提供专用筛选项。
 * 允许与后端当前取值双向差集：历史字面量（task_description / task_report）仍用于回查存量行。
 */
export const OPS_ENTITY_TYPES: readonly string[] = [
  'user',
  'agent',
  'topic',
  'topic_participant',
  'message',
  'task',
  'task_comment',
  'task_description',
  'task_report',
  'task_dependency',
  'doc_link',
  'board',
  'board_list',
  'board_member',
  'milestone',
  'doc',
  'doc_space',
  'doc_space_member',
  'doc_category',
  'doc_route',
  'api_key',
  'webhook_delivery',
  'experience',
  'experience_space_member',
  'attachment',
];
