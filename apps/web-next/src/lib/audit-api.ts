/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 活动日志数据层：`GET /activity-logs` 的查询组装与载荷解析。
 * [代码职责] 只用 lib/http.ts 发包并逐字段校验回执；不持有 UI 状态、不派生时间窗（由 logs-routes 负责）。
 * [权威文档] DocSpace Agent Chamber / docs/api-definition.md §10a.1 GET /activity-logs；
 *           packages/shared/src/dto/audit-response.dto.ts — ActivityLogItem / ActivityLogListResponse。
 * [关键不变量]
 *   ① **非 admin 响应没有 ipAddress / userAgent**（服务端最小披露，决策 7）：解析必须可缺省，
 *      绝不能因为字段缺失就判 invalid-response，也不能补空串——展示层按 null 处理；
 *   ② `scope` 是必填键：null = admin 全量，数组 = 实际生效的 actorId 白名单；缺失即契约漂移；
 *   ③ `actorId === null` 是系统行（仅 admin 可见），`actorName === null` 是孤儿 actor（R12）——
 *      两者语义不同，解析层必须保留 null 而不是统一成空串；
 *   ④ oldData / newData / diff 是白名单子集快照，可能为 null；非对象非 null 一律 invalid-response。
 * [关联代码] src/lib/logs-routes.ts — URL 状态与时间窗；src/lib/http.ts — 唯一 fetch 所有者；
 *           src/scenes/logs/LogsScene.tsx — 唯一消费方；tests/logs.test.tsx — 契约矩阵。
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import type {
  ActivityLogItem,
  ActivityLogListResponse,
  ActivityLogQuery,
} from '@agent-chamber/shared';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const logFields = fieldsFor(() => uiText('nav.activityLog'));

/** 每页条数：与后端默认 20 对齐（上限 100，超过会被 DTO 拒）。 */
export const LOGS_PAGE_SIZE = 20;

/** 发往端点的查询输入：时间窗已由 logs-routes 派生，这里只做空值省略与分页口径。 */
export interface ActivityQueryInput {
  actorId?: string;
  entityType?: string;
  action?: string;
  from?: string;
  to?: string;
  page: number;
}

/**
 * 组装查询参数。
 *
 * 空串 / undefined 一律省略键：后端 DTO 对空串是宽松的，但"传了空串"会让请求日志与
 * 缓存键都长出噪声，也容易让人误以为筛了个空值。
 */
export function buildActivityQuery(input: ActivityQueryInput): ActivityLogQuery {
  return {
    ...(input.actorId ? { actorId: input.actorId } : {}),
    ...(input.entityType ? { entityType: input.entityType } : {}),
    ...(input.action ? { action: input.action } : {}),
    ...(input.from ? { from: input.from } : {}),
    ...(input.to ? { to: input.to } : {}),
    page: Math.max(1, input.page),
    pageSize: LOGS_PAGE_SIZE,
  };
}

/** 可空对象快照（白名单子集）；null/undefined 归一 null，其余必须是普通对象。 */
function nullableJsonObject(
  raw: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> | null {
  const value = raw[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value))
    throw logFields.invalid(uiText('common.expectedObject', { value: path }));
  return value as Record<string, unknown>;
}

/** 必填且可解析的时间：解析层拒绝坏时间，展示层不必再为 Invalid Date 兜底。 */
function requireIso(raw: Record<string, unknown>, key: string, path: string): string {
  const value = logFields.string(raw, key, path);
  if (Number.isNaN(Date.parse(value)))
    throw logFields.invalid(uiText('api.invalidTime', { value: path }));
  return value;
}

/** 校验单条活动日志；`label` 用于把失败定位到 `items[3].action`。 */
export function parseActivityLogItem(value: unknown, label: string): ActivityLogItem {
  const raw = requireRecord(value, uiText('nav.activityLog'), `${label} `);
  const at = (key: string) => `${label}.${key}`;
  return {
    id: logFields.string(raw, 'id', at('id')),
    action: logFields.string(raw, 'action', at('action')),
    entityType: logFields.string(raw, 'entityType', at('entityType')),
    entityId: logFields.string(raw, 'entityId', at('entityId')),
    actorId: logFields.nullableString(raw, 'actorId', at('actorId')),
    actorType: logFields.nullableString(raw, 'actorType', at('actorType')),
    actorName: logFields.nullableString(raw, 'actorName', at('actorName')),
    actorDeletedAt: logFields.nullableIso(raw, 'actorDeletedAt', at('actorDeletedAt')),
    // 不变量 ①：非 admin 响应没有这两个键，nullableString 会把 undefined 归一成 null。
    ipAddress: logFields.nullableString(raw, 'ipAddress', at('ipAddress')),
    userAgent: logFields.nullableString(raw, 'userAgent', at('userAgent')),
    createdAt: requireIso(raw, 'createdAt', at('createdAt')),
    oldData: nullableJsonObject(raw, 'oldData', at('oldData')),
    newData: nullableJsonObject(raw, 'newData', at('newData')),
    diff: nullableJsonObject(raw, 'diff', at('diff')),
    source: logFields.string(raw, 'source', at('source')),
  };
}

/** 校验分页信封与 `scope` 回声；`scope` 缺失即契约漂移（不变量 ②）。 */
export function parseActivityLogPage(value: unknown): ActivityLogListResponse {
  const raw = requireRecord(value, uiText('nav.activityLog'));
  if (!Array.isArray(raw.items)) throw logFields.invalid(uiText('api.logItemsInvalid'));
  const scopeRaw = raw.scope;
  let scope: string[] | null;
  if (scopeRaw === null || scopeRaw === undefined) {
    // undefined 与 null 都按"全量"处理有风险：区分它们会掩盖契约漂移，这里只接受显式 null。
    if (scopeRaw === undefined) throw logFields.invalid(uiText('api.logScopeMissing'));
    scope = null;
  } else {
    if (!Array.isArray(scopeRaw)) throw logFields.invalid(uiText('api.logScopeInvalid'));
    scope = scopeRaw.map((item, index) => {
      if (typeof item !== 'string' || !item)
        throw logFields.invalid(uiText('api.logScopeItem', { value: index }));
      return item;
    });
  }
  return {
    items: raw.items.map((item, index) =>
      parseActivityLogItem(item, uiText('api.logItem', { value: index })),
    ),
    total: logFields.count(raw, 'total', uiText('api.logTotal')),
    page: logFields.count(raw, 'page', uiText('api.logPage')),
    pageSize: logFields.count(raw, 'pageSize', uiText('api.logPageSize')),
    totalPages: logFields.count(raw, 'totalPages', uiText('api.logPages')),
    hasNext: logFields.boolean(raw, 'hasNext', uiText('api.logHasNext')),
    hasPrev: logFields.boolean(raw, 'hasPrev', uiText('api.logHasPrev')),
    scope,
  };
}

/** `GET /activity-logs`：三层权限由服务端裁决，前端只按 `scope` 展示生效范围。 */
export async function readActivityLogs(
  token: string,
  query: ActivityLogQuery,
  signal: AbortSignal,
): Promise<ActivityLogListResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  const payload = await httpRequest({
    method: 'GET',
    path: `/activity-logs?${params.toString()}`,
    accessToken: token,
    signal,
  });
  return parseActivityLogPage(payload);
}
