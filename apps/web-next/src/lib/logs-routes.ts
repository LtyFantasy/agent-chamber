/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/logs` 活动日志页的 URL 状态层：筛选条件的解析、序列化与时间窗派生。
 * [代码职责] 纯函数；不读 window、不发请求、不渲染。`now` 由调用方注入以便测试固定时间。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — URL 是唯一状态；
 *           docs/api-definition.md §10a.1 GET /activity-logs（from/to 闭区间语义）。
 * [关键不变量]
 *   ① 默认时间窗 24h 与老 Web 一致：不带 `preset` 时按 24h 计算，不是"不限时间"——
 *      日志表可能很大，默认全量会让首屏扫全表；
 *   ② `custom` 档的 `from`/`to` 存 **datetime-local 原值**（无时区），派生 ISO 时才按本地时区解释；
 *      存 ISO 会让 URL 里的时间随浏览器时区漂移，同一条链接换机器就变了；
 *   ③ 空筛选一律不写进 URL（`entityType=''` 与不传等价），避免 URL 噪声与"看起来筛选了但没筛"；
 *   ④ 非法值（未知 preset、非 UUID actorId、坏时间）一律丢弃回落默认，不把脏值透传给后端。
 * [关联代码] src/lib/audit-api.ts — 查询组装与载荷解析；src/scenes/logs/LogsScene.tsx — 唯一消费方。
 * =============================================================================
 */
/** 时间预设档；与老 Web 的四档一致（1h / 24h / 7d / custom）。 */
export const LOGS_PRESETS = ['1h', '24h', '7d', 'custom'] as const;
export type LogsPreset = (typeof LOGS_PRESETS)[number];

/** 默认档：24 小时。理由见不变量 ①。 */
export const LOGS_DEFAULT_PRESET: LogsPreset = '24h';

/** 预设档的毫秒跨度（custom 不在此表内）。 */
const PRESET_SPANS_MS: Record<Exclude<LogsPreset, 'custom'>, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
};

/** UUID 校验与后端 `@IsUUID()` 同档；非法值必须丢弃，否则 DTO 直接 400。 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** action 取值闭集（后端 `@IsEnum(AuditAction)`）；从 shared 引入会形成循环依赖，此处只做格式守卫。 */
const ACTION_PATTERN = /^[a-z][a-z0-9_]{0,40}$/;

/** entityType 取值：自由 varchar（后端只做 @IsString），这里只限制形状与长度。 */
const ENTITY_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,40}$/;

/** datetime-local 原值形状（`YYYY-MM-DDTHH:mm` 或带秒）。 */
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

export interface LogsQueryState {
  actorId?: string;
  entityType?: string;
  action?: string;
  preset: LogsPreset;
  /** custom 档的本地时间原值（不含时区）。 */
  from?: string;
  to?: string;
  page: number;
}

export type LogsSearchParams = Record<string, string | string[] | undefined>;

export const EMPTY_LOGS_QUERY: LogsQueryState = { preset: LOGS_DEFAULT_PRESET, page: 1 };

function searchParamsOf(input: string | URLSearchParams | LogsSearchParams): URLSearchParams {
  if (typeof input === 'string') return new URLSearchParams(input);
  if (input instanceof URLSearchParams) return input;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) params.append(key, item);
    }
  }
  return params;
}

function firstValue(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key)?.trim();
  return value ? value : undefined;
}

function pageValue(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
}

/**
 * 解析 URL 参数。
 *
 * 非法值与未知键一律丢弃（不抛错、不阻断渲染）——URL 是用户可编辑的输入面，
 * 一条手改坏的链接应当回落默认视图，而不是白屏。
 */
export function parseLogsQuery(input: string | URLSearchParams | LogsSearchParams): LogsQueryState {
  const params = searchParamsOf(input);
  const presetRaw = firstValue(params, 'preset');
  const preset = presetRaw && (LOGS_PRESETS as readonly string[]).includes(presetRaw)
    ? (presetRaw as LogsPreset)
    : LOGS_DEFAULT_PRESET;

  const actorRaw = firstValue(params, 'actorId');
  const entityRaw = firstValue(params, 'entityType');
  const actionRaw = firstValue(params, 'action');
  const fromRaw = firstValue(params, 'from');
  const toRaw = firstValue(params, 'to');

  return {
    ...(actorRaw && UUID.test(actorRaw) ? { actorId: actorRaw } : {}),
    ...(entityRaw && ENTITY_TYPE_PATTERN.test(entityRaw) ? { entityType: entityRaw } : {}),
    ...(actionRaw && ACTION_PATTERN.test(actionRaw) ? { action: actionRaw } : {}),
    preset,
    // 只有 custom 档才保留时间原值：其余档的 from/to 派生自预设，URL 里存着只会造成两份真值。
    ...(preset === 'custom' && fromRaw && LOCAL_DATETIME.test(fromRaw) ? { from: fromRaw } : {}),
    ...(preset === 'custom' && toRaw && LOCAL_DATETIME.test(toRaw) ? { to: toRaw } : {}),
    page: pageValue(firstValue(params, 'page')),
  };
}

/**
 * 序列化为查询串（不含 `?`）。
 *
 * 默认值不写：`preset=24h` 与 `page=1` 省略后 URL 最短，且与"点进来就是默认视图"一致。
 */
export function serializeLogsQuery(state: LogsQueryState): string {
  const params = new URLSearchParams();
  if (state.actorId) params.set('actorId', state.actorId);
  if (state.entityType) params.set('entityType', state.entityType);
  if (state.action) params.set('action', state.action);
  if (state.preset !== LOGS_DEFAULT_PRESET) params.set('preset', state.preset);
  if (state.preset === 'custom') {
    if (state.from) params.set('from', state.from);
    if (state.to) params.set('to', state.to);
  }
  if (state.page > 1) params.set('page', String(state.page));
  return params.toString();
}

/** 把 datetime-local 原值按**本地时区**解释成 ISO 8601；不可解析返回 undefined。 */
export function localDateTimeToIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

/**
 * 派生发往 `GET /activity-logs` 的时间窗。
 *
 * 预设档只给 `from`（`now - 跨度`），`to` 留空表示"到现在"——补一个 `to=now` 会让
 * 页面在翻页时不刷新就"看不到刚刚发生的事"。
 *
 * @param state 解析后的 URL 状态
 * @param now 当前时刻（测试注入固定值）
 */
export function resolveTimeRange(state: LogsQueryState, now: number = Date.now()): { from?: string; to?: string } {
  if (state.preset === 'custom') {
    return { from: localDateTimeToIso(state.from), to: localDateTimeToIso(state.to) };
  }
  return { from: new Date(now - PRESET_SPANS_MS[state.preset]).toISOString() };
}

/** 每页条数从 audit-api 转发：消费方只 import 本模块即可，分页口径仍归数据层。 */
export { LOGS_PAGE_SIZE } from './audit-api';
