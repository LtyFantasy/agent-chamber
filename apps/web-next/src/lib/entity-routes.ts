/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/users` 实体目录的深链参数：`?entity=<uuid>` 指向单个 Human/Agent，
 *            目录默认态不带任何参数。
 * [代码职责] 只解析/生成 URL 参数；不读实体、不发请求、不持有 UI 状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities
 *           （§1 数据层、§2 页面与交互合同）；Next 16 `searchParams` 为 Promise。
 * [关键不变量] ① 三态显式：缺参数 = none、合法 UUID = id、其余非空值 = invalid——
 *              invalid 不能静默降级成 none，否则非法深链会退化成「目录第一行」；
 *            ② 链接只由白名单字段重建，不转发任意查询串；
 *            ③ UUID 只做形状校验，是否存在/有无权限由单实体读取（404/403）回答；
 *              形状校验大小写不敏感，但 `id` 必须归一成小写——后端与 entities-api 一律返回小写，
 *              大写深链会让详情读取回「详情 ID 与所选实体不符」。
 * [关联代码] src/app/users/page.tsx — 服务端解析入口；
 *            src/scenes/entities/EntitiesScene.tsx — 深链覆盖、清除与 Drawer；
 *            src/scenes/overview/sections.tsx — Overview 行链接生成。
 * [修改检查]
 *   □ 新增参数时是否仍只重建白名单字段
 *   □ invalid 是否仍有独立的不可用反馈与清除出口
 * =============================================================================
 */

/** 实体目录的固定路径；清除深链时回到这里。 */
export const ENTITY_DIRECTORY_PATH = '/users';

/** 深链实体的三种状态；`invalid` 携带原始值，供界面原样说明。 */
export type EntityLink =
  | { status: 'none' }
  | { status: 'id'; id: string }
  | { status: 'invalid'; raw: string };

type QueryRecord = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** UUID 形状校验（大小写不敏感、不锁版本号）：合法才发单实体读取。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 解析服务端传入的 searchParams；空值视为「没有请求深链」。 */
export function parseEntityLink(params: QueryRecord): EntityLink {
  const value = first(params.entity)?.trim();
  if (!value) return { status: 'none' };
  // 后端与 entities-api 的小写契约：形状校验宽进，但深链 id 统一小写后再请求与比对。
  return UUID_PATTERN.test(value) ? { status: 'id', id: value.toLowerCase() } : { status: 'invalid', raw: value };
}

/** Overview 等入口生成实体深链；`entity` 是唯一允许的参数。 */
export function entityDetailHref(id: string): string {
  return `${ENTITY_DIRECTORY_PATH}?entity=${encodeURIComponent(id)}`;
}
