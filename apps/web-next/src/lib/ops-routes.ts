/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 运维监控的 URL 状态层：Tab、活动日志过滤器、用量聚合参数与时间窗物化。
 * [代码职责] 解析 / 序列化 `/ops` 查询参数；把「1h/24h/7d/custom」「7d/30d/90d」物化成绝对 ISO 时间对。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Ops」；
 *           docs/frontend/web-next-foundation.md — URL 是唯一状态（§4/§6）。
 * [关键不变量]
 *   ① URL 是唯一结果状态：刷新、后退、分享必须复原同一视图；组件本地只存草稿；
 *   ② 时间窗是**绝对区间**：同一 URL 在任意时刻重新打开都请求同一窗口，
 *      不允许每次渲染用 `Date.now()` 漂移（只在显式交互时重算）；
 *   ③ usage 窗口硬上限 90 天（后端 400 边界），词表外取值一律回落默认；
 *   ④ `page`（活动日志）与 `logPage`（API 日志）是两个独立分页，互不覆盖。
 * [关联代码] src/lib/ops-api.ts — 查询类型与端点；src/scenes/ops/OpsScene.tsx — 消费方；
 *           tests/ops.test.tsx — 解析/构造矩阵。
 * [修改检查]
 *   □ 新增 URL 参数必须同时更新解析、序列化与场景三处
 *   □ 时间窗参数变更必须保持「绝对区间」不变量
 * =============================================================================
 */

/** 一级 Tab 词表。 */
export const OPS_TABS = ['status', 'activity', 'api'] as const;
export type OpsTab = (typeof OPS_TABS)[number];
export const OPS_DEFAULT_TAB: OpsTab = 'status';

/** 活动日志时间预设。 */
export const OPS_RANGES = ['1h', '24h', '7d', 'custom'] as const;
export type OpsRange = (typeof OPS_RANGES)[number];
export const OPS_DEFAULT_RANGE: OpsRange = '24h';

/** 用量聚合窗口词表（后端上限 90 天）。 */
export const OPS_USAGE_WINDOWS = ['7d', '30d', '90d'] as const;
export type OpsUsageWindow = (typeof OPS_USAGE_WINDOWS)[number];
export const OPS_DEFAULT_USAGE_WINDOW: OpsUsageWindow = '7d';

/** 用量聚合维度 / 排序 / 条数词表（与后端 api-usage DTO 对齐）。 */
export const OPS_USAGE_GROUP_BY = ['route', 'tool', 'actor'] as const;
export type OpsUsageGroupBy = (typeof OPS_USAGE_GROUP_BY)[number];
export const OPS_USAGE_SORT = ['callCount', 'avgLatencyMs', 'errorRate'] as const;
export type OpsUsageSortBy = (typeof OPS_USAGE_SORT)[number];
export const OPS_USAGE_LIMITS = [20, 50, 100] as const;
export type OpsUsageLimit = (typeof OPS_USAGE_LIMITS)[number];

/** 活动日志每页条数（后端 1–100；固定 20 与老版一致，URL 不暴露）。 */
export const OPS_ACTIVITY_PAGE_SIZE = 20;
/** API 日志每页条数。 */
export const OPS_API_LOG_PAGE_SIZE = 20;

const RANGE_SPANS_MS: Record<Exclude<OpsRange, 'custom'>, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
};
const WINDOW_SPANS_MS: Record<OpsUsageWindow, number> = {
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
};

/** 活动日志的 URL 过滤状态（原始字面量，时间未物化）。 */
export interface OpsActivityFilter {
  actorId: string;
  /** 选中执行者的展示名（仅展示用，权威过滤仍以 actorId 为准）。 */
  actorName: string;
  entityType: string;
  action: string;
  range: OpsRange;
  /** datetime-local 原始值（仅 range=custom 有意义）。 */
  from: string;
  to: string;
  page: number;
}

/** 用量聚合的 URL 状态（时间窗未物化）。 */
export interface OpsApiFilter {
  groupBy: OpsUsageGroupBy;
  window: OpsUsageWindow;
  sortBy: OpsUsageSortBy;
  order: 'asc' | 'desc';
  limit: OpsUsageLimit;
  logPage: number;
}

export interface OpsUrlState {
  tab: OpsTab;
  activity: OpsActivityFilter;
  api: OpsApiFilter;
}

function oneOf<T extends string>(value: string | null, values: readonly T[], fallback: T): T {
  return value !== null && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

function positiveInt(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

/** 解析 `/ops` 的全部 URL 状态；任何词表外取值都回落默认，不抛错（坏链接也要能打开）。 */
export function parseOpsSearchParams(params: URLSearchParams): OpsUrlState {
  const limitValue = positiveInt(params.get('limit'), 20);
  const limit = (OPS_USAGE_LIMITS as readonly number[]).includes(limitValue)
    ? (limitValue as OpsUsageLimit)
    : 20;
  return {
    tab: oneOf(params.get('tab'), OPS_TABS, OPS_DEFAULT_TAB),
    activity: {
      actorId: params.get('actorId') ?? '',
      actorName: params.get('actorName') ?? '',
      entityType: params.get('entityType') ?? '',
      action: params.get('action') ?? '',
      range: oneOf(params.get('range'), OPS_RANGES, OPS_DEFAULT_RANGE),
      from: params.get('from') ?? '',
      to: params.get('to') ?? '',
      page: positiveInt(params.get('page'), 1),
    },
    api: {
      groupBy: oneOf(params.get('groupBy'), OPS_USAGE_GROUP_BY, 'route'),
      window: oneOf(params.get('window'), OPS_USAGE_WINDOWS, OPS_DEFAULT_USAGE_WINDOW),
      sortBy: oneOf(params.get('sortBy'), OPS_USAGE_SORT, 'callCount'),
      order: params.get('order') === 'asc' ? 'asc' : 'desc',
      limit,
      logPage: positiveInt(params.get('logPage'), 1),
    },
  };
}

/**
 * 把活动日志时间筛选物化成绝对 ISO 区间。
 *
 * 预设档以 `now` 为终点反推起点；custom 档直接解析 datetime-local（按浏览器本地时区），
 * 无法解析的一端忽略。`to` 缺省表示「到当前」，由服务端按查询时刻截断。
 */
export function activityTimeWindow(
  filter: Pick<OpsActivityFilter, 'range' | 'from' | 'to'>,
  now: Date,
): { from?: string; to?: string } {
  if (filter.range !== 'custom') {
    return { from: new Date(now.getTime() - RANGE_SPANS_MS[filter.range]).toISOString() };
  }
  const from = parseLocalDateTime(filter.from);
  const to = parseLocalDateTime(filter.to);
  return {
    ...(from ? { from: from.toISOString() } : {}),
    ...(to ? { to: to.toISOString() } : {}),
  };
}

/** 把用量窗口物化成绝对 `[from, to)` 对；两端都由同一个 `now` 推导，保证跨度精确。 */
export function usageTimeWindow(
  window: OpsUsageWindow,
  now: Date,
): { from: string; to: string } {
  return {
    from: new Date(now.getTime() - WINDOW_SPANS_MS[window]).toISOString(),
    to: now.toISOString(),
  };
}

/** datetime-local 值（`YYYY-MM-DDTHH:mm[:ss]`）按本地时区解析；空值/坏值返回 null。 */
function parseLocalDateTime(value: string): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** 构造 `/ops` 链接；只写与默认值不同的参数，保持 URL 可读。 */
export function opsHref(state: OpsUrlState): string {
  const params = new URLSearchParams();
  if (state.tab !== OPS_DEFAULT_TAB) params.set('tab', state.tab);
  const { activity, api } = state;
  if (activity.actorId) params.set('actorId', activity.actorId);
  if (activity.actorId && activity.actorName) params.set('actorName', activity.actorName);
  if (activity.entityType) params.set('entityType', activity.entityType);
  if (activity.action) params.set('action', activity.action);
  if (activity.range !== OPS_DEFAULT_RANGE) params.set('range', activity.range);
  if (activity.range === 'custom') {
    if (activity.from) params.set('from', activity.from);
    if (activity.to) params.set('to', activity.to);
  }
  if (activity.page > 1) params.set('page', String(activity.page));
  if (api.groupBy !== 'route') params.set('groupBy', api.groupBy);
  if (api.window !== OPS_DEFAULT_USAGE_WINDOW) params.set('window', api.window);
  if (api.sortBy !== 'callCount') params.set('sortBy', api.sortBy);
  if (api.order !== 'desc') params.set('order', api.order);
  if (api.limit !== 20) params.set('limit', String(api.limit));
  if (api.logPage > 1) params.set('logPage', String(api.logPage));
  const query = params.toString();
  return query ? `/ops?${query}` : '/ops';
}

/** 便捷构造：在现有状态上覆盖局部字段（活动日志过滤 / 分页）。 */
export function activityState(
  state: OpsUrlState,
  patch: Partial<OpsActivityFilter>,
): OpsUrlState {
  return { ...state, tab: 'activity', activity: { ...state.activity, ...patch } };
}

/** 便捷构造：在现有状态上覆盖用量参数。 */
export function apiState(state: OpsUrlState, patch: Partial<OpsApiFilter>): OpsUrlState {
  return { ...state, tab: 'api', api: { ...state.api, ...patch } };
}
