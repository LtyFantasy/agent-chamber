/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Admin 实体目录端点（`GET /admin/entities`）的唯一读取层：人类与 Agent 的统一分页目录。
 * [代码职责] 拼查询串、经 lib/http.ts 发包、按 shared discriminated union 逐字段校验；不做权限判定、不持有 UI 状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities（§1 数据层、§3 后端事实）；
 *           packages/shared/src/dto/admin-entity-response.dto.ts 是响应字段的**单一事实源**（本文件只投影，不另立字段）；
 *           apps/backend/src/modules/user/admin-entity.controller.ts 是权限（@Roles(ADMIN)）与 400 语义的来源。
 * [关键不变量] ① 类型直接派生自 shared union，只把 `Date|string` 的时间归一成 `string|null`（JSON 序列化后必为字符串）；
 *            ② 缺字段/类型不符一律 HttpError('invalid-response')，绝不补默认值；
 *            ③ `kind` 恒随请求发送（含 all），`q` 只在非空时发送——切 Tab 与同词搜索必须落在同一查询键口径；
 *            ④ 分页默认 20：目录含 Agent，一页 100 行既拖慢首屏也让「本页」失去可读性。
 * [关联代码] src/lib/payload-fields.ts — 字段校验原语；src/lib/use-admin-users.ts — 取数与失败态编排；
 *            src/scenes/entities/{EntitiesScene,sections}.tsx — 目录与详情消费方；tests/entities-api.test.ts。
 * [修改检查]
 *   □ 新增字段前先确认 shared DTO 与后端 service 真的返回它（这里只是消费者）
 *   □ 校验是否仍拒绝「缺字段」而不是回落默认值
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  ADMIN_ENTITY_KINDS,
  ADMIN_ENTITY_KIND_FILTERS,
  UserRole,
  type AdminAgentEntityItem,
  type AdminEntityKind,
  type AdminEntityKindCounts,
  type AdminEntityKindFilter,
  type AdminEntityPage,
  type AdminHumanEntityItem,
} from '@agent-chamber/shared';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

/** 端点根路径；版本前缀由 lib/http.ts 的 API_ROOT 统一提供。 */
export const ADMIN_ENTITIES_PATH = '/admin/entities';

/** 目录默认每页条数（与后端 DTO 缺省值一致）。 */
export const ADMIN_ENTITIES_PAGE_SIZE = 20;

/** 角色闭集：直接取 shared 的 UserRole 枚举值，运行期再收窄一次。 */
const ROLES: readonly string[] = Object.values(UserRole);

const fields = fieldsFor(() => uiText('api.entities'));

/**
 * 人类条目的前端投影：shared 契约不变，只把序列化后的时间收窄成 `string|null`。
 * 用 Omit + 交叉类型而不是手抄字段，shared 增删字段时这里会先 typecheck 失败。
 */
export type HumanEntityRecord = Omit<AdminHumanEntityItem, 'createdAt' | 'lastLoginAt'> & {
  createdAt: string | null;
  lastLoginAt: string | null;
};

/** Agent 条目的前端投影；同上，只有时间字段被字符串化。 */
export type AgentEntityRecord = Omit<AdminAgentEntityItem, 'createdAt' | 'lastActiveAt'> & {
  createdAt: string | null;
  lastActiveAt: string | null;
};

/** 目录条目（按 `kind` 判别）；列表与详情共用同一联合。 */
export type EntityRecord = HumanEntityRecord | AgentEntityRecord;

/** `GET /admin/entities` 响应的前端投影：分页信封 + kindCounts。 */
export interface EntityPage extends Omit<AdminEntityPage, 'items'> {
  items: EntityRecord[];
}

export interface EntityQuery {
  /** 类型筛选：all / human / agent；由 Tabs 驱动，服务端生效。 */
  kind: AdminEntityKindFilter;
  /** 服务端搜索关键字；空串不发送。 */
  q?: string;
  /** 仅供详情里的归属名单使用，独立于主目录筛选。 */
  ownerId?: string;
  /** 从 1 开始的页码。 */
  page?: number;
  /** 每页条数；缺省 20，后端上限 100。 */
  pageSize?: number;
}

/** 运行时判断任意字符串是否是合法的 kind 筛选（Tabs onChange 只给 string）。 */
export function isEntityKindFilter(value: string): value is AdminEntityKindFilter {
  return (ADMIN_ENTITY_KIND_FILTERS as readonly string[]).includes(value);
}

/** 校验单个目录条目；`label` 只用于把失败定位到 `items[3]`。 */
export function parseEntityRecord(value: unknown, label: string): EntityRecord {
  const raw = requireRecord(value, uiText('api.entities'), `${label} `);
  const at = (key: string) => `${label}.${key}`;
  const kind = fields.string(raw, 'kind', at('kind')) as AdminEntityKind;
  if (kind === ADMIN_ENTITY_KINDS.HUMAN) {
    const role = fields.string(raw, 'role', at('role'));
    if (!ROLES.includes(role))
      throw fields.invalid(uiText('api.invalidRole', { value: at('role') }));
    return {
      kind,
      id: fields.string(raw, 'id', at('id')),
      name: fields.string(raw, 'name', at('name')),
      email: fields.string(raw, 'email', at('email')),
      role: role as UserRole,
      status: fields.string(raw, 'status', at('status')),
      avatarUrl: fields.nullableString(raw, 'avatarUrl', at('avatarUrl')),
      createdAt: fields.nullableIso(raw, 'createdAt', at('createdAt')),
      lastLoginAt: fields.nullableIso(raw, 'lastLoginAt', at('lastLoginAt')),
      agentCount: fields.count(raw, 'agentCount', at('agentCount')),
    };
  }
  if (kind === ADMIN_ENTITY_KINDS.AGENT) {
    return {
      kind,
      id: fields.string(raw, 'id', at('id')),
      name: fields.string(raw, 'name', at('name')),
      status: fields.string(raw, 'status', at('status')),
      avatarUrl: fields.nullableString(raw, 'avatarUrl', at('avatarUrl')),
      createdAt: fields.nullableIso(raw, 'createdAt', at('createdAt')),
      lastActiveAt: fields.nullableIso(raw, 'lastActiveAt', at('lastActiveAt')),
      ownerId: fields.string(raw, 'ownerId', at('ownerId')),
      ownerName: fields.string(raw, 'ownerName', at('ownerName')),
      descriptionSnippet: fields.nullableString(
        raw,
        'descriptionSnippet',
        at('descriptionSnippet'),
      ),
      capabilities: fields.stringArray(raw, 'capabilities', at('capabilities')),
      topicCount: fields.count(raw, 'topicCount', at('topicCount')),
      messageCount: fields.count(raw, 'messageCount', at('messageCount')),
    };
  }
  throw fields.invalid(uiText('api.unknownEntityType', { value: at('kind') }));
}

/** 校验三类计数（Tabs 数据源）；与当前 kind 无关，恒为全量口径。 */
export function parseKindCounts(value: unknown): AdminEntityKindCounts {
  const raw = requireRecord(value, uiText('api.entities'), 'kindCounts ');
  return {
    all: fields.count(raw, 'all', 'kindCounts.all'),
    human: fields.count(raw, 'human', 'kindCounts.human'),
    agent: fields.count(raw, 'agent', 'kindCounts.agent'),
  };
}

/** 校验分页信封（items + 4 个计数 + 2 个布尔 + kindCounts）。 */
export function parseEntityPage(value: unknown): EntityPage {
  const raw = requireRecord(value, uiText('api.entities'), uiText('api.pagination'));
  const items = raw.items;
  if (!Array.isArray(items)) throw fields.invalid(uiText('common.invalidItems'));
  return {
    items: items.map((item, index) => parseEntityRecord(item, `items[${index}]`)),
    total: fields.count(raw, 'total'),
    page: fields.count(raw, 'page'),
    pageSize: fields.count(raw, 'pageSize'),
    totalPages: fields.count(raw, 'totalPages'),
    hasNext: fields.boolean(raw, 'hasNext'),
    hasPrev: fields.boolean(raw, 'hasPrev'),
    kindCounts: parseKindCounts(raw.kindCounts),
  };
}

/** 查询串：kind 恒发（含 all），空 q 不发，避免 `q=` 变成一次全表 ILIKE '%%'。 */
export function entitiesPath(query: EntityQuery): string {
  const params = new URLSearchParams();
  const q = query.q?.trim();
  if (q) params.set('q', q);
  params.set('kind', query.kind);
  if (query.ownerId) params.set('ownerId', query.ownerId);
  params.set('page', String(query.page ?? 1));
  params.set('pageSize', String(query.pageSize ?? ADMIN_ENTITIES_PAGE_SIZE));
  return `${ADMIN_ENTITIES_PATH}?${params.toString()}`;
}

/**
 * 读取一页目录。401/403 的原 status 与 code 由 HttpError 原样带出，
 * 由 use-admin-users 决定「轮换重试」还是「权限不足」——本层不做状态码翻译。
 */
export async function fetchAdminEntities(
  query: EntityQuery,
  accessToken: string,
  signal?: AbortSignal,
): Promise<EntityPage> {
  return parseEntityPage(
    await httpRequest({ method: 'GET', path: entitiesPath(query), accessToken, signal }),
  );
}

/** 跨目录详情只读管理员白名单，继续使用与分页相同的解析器。 */
export async function fetchEntityDetail(
  id: string,
  accessToken: string,
  signal: AbortSignal,
): Promise<EntityRecord> {
  const path = `${ADMIN_ENTITIES_PATH}/${encodeURIComponent(id)}`;
  const entity = parseEntityRecord(
    await httpRequest({ method: 'GET', path, accessToken, signal }),
    'entity',
  );
  if (entity.id !== id) throw fields.invalid(uiText('api.entityMismatch'));
  return entity;
}

/** date-only 的 to 包含当日。统一从 UTC 日历取七个键，不受本地时区或夏令时影响。 */
export function activityWeek(now = new Date()): string[] {
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(now);
    day.setUTCDate(day.getUTCDate() - 6 + i);
    return day.toISOString().slice(0, 10);
  });
}

export async function fetchAgentActivity(
  id: string,
  days: string[],
  accessToken: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ from: days[0], to: days[days.length - 1] });
  const path = `/agents/${encodeURIComponent(id)}/stats?${params}`;
  const raw = requireRecord(
    await httpRequest({ method: 'GET', path, accessToken, signal }),
    uiText('api.agentMessageTrend'),
  );
  if (raw.agentId !== id || !Array.isArray(raw.dailyActivity))
    throw fields.invalid(uiText('api.agentStatsMismatch'));
  const counts = new Map<string, number>();
  for (const item of raw.dailyActivity) {
    const row = requireRecord(item, uiText('api.dailyActivity'));
    const date = fields.string(row, 'date');
    if (!days.includes(date) || counts.has(date))
      throw fields.invalid(uiText('api.dailyRangeInvalid'));
    counts.set(date, fields.count(row, 'messageCount'));
  }
  return days.map((date) => ({ date, messageCount: counts.get(date) ?? 0 }));
}
