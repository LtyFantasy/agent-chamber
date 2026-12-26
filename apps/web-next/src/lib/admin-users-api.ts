/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Admin 用户**写操作**端点（`/admin/users`）的唯一读写层：创建、更新、软删，以及写结果的投影校验。
 * [代码职责] 拼路径、经 lib/http.ts 发包、对每个载荷逐字段运行时校验；不做权限判定、不持有 UI 状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities；
 *           apps/backend/src/modules/user/user.service.ts 的 toProfile() 与本文件 parseAdminUser 是同一份字段事实；
 *           admin-user.controller.ts 是权限（@Roles(ADMIN)）与 400/403/404/409 语义的唯一来源。
 * [关键不变量] ① 目录**读取**已迁到 lib/entities-api.ts（`GET /admin/entities`，含 Agent）；本文件不再提供列表读取，
 *              避免同一个「目录」维护两套分页与筛选口径；
 *            ② 只消费 toProfile 的字段子集（id/email/name/role/status/createdAt/lastLoginAt）——
 *              `avatar` 与 `preferences` 本层不消费、不参与校验；
 *            ③ 载荷缺字段/类型不符一律 HttpError('invalid-response')，绝不补默认值；
 *            ④ 不做状态码翻译：400/403/404/409 原样上抛，由 use-admin-users 映射文案。
 * [关联代码] src/lib/http.ts — 唯一传输边界；src/lib/entities-api.ts — 目录读取；src/lib/use-admin-users.ts — 取数与提交编排；
 *            tests/admin-users-api.test.ts — 写操作请求形状与投影校验。
 * [修改检查]
 *   □ 新增字段前先确认后端 toProfile 真的返回它（本文件只是消费者）
 *   □ 是否仍没有把列表读取重新塞回本文件
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { UserRole } from '@agent-chamber/shared';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

/**
 * 端点根路径。只写相对 `/admin/users`：版本前缀由 lib/http.ts 的 API_ROOT 统一提供，
 * 这里再写一遍就是第二份事实源（style-guard 也会拦任何字面 API 前缀）。
 */
export const ADMIN_USERS_PATH = '/admin/users';

/** 账号角色闭集：直接取 shared 的 UserRole 枚举值，运行期再收窄一次。 */
const ROLES: readonly string[] = Object.values(UserRole);

const fields = fieldsFor(() => uiText('common.user'));

/** 用户在写操作结果里需要的字段子集（`toProfile` 的投影）。 */
export interface AdminUserRecord {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  /** `active` / `disabled`；后端列是自由字符串，本层只要求非空，不擅自收窄。 */
  status: string;
  /** 账号创建时间；actor 行必然存在（列表用 innerJoin 过滤软删），但 getter 无兜底，按可空处理。 */
  createdAt: string | null;
  /** 最后登录时间；从未登录为 null。 */
  lastLoginAt: string | null;
}

/**
 * 创建输入**不含 role**：web 端只有 admin 能调这个端点，而单管理员策略下
 * `hasOtherAdmin()` 恒真（当前操作者自己就是 active admin），传入 admin 必回 409；
 * 因此角色交给后端缺省值（`CreateUserByAdminDto.role` 可选 → editor），
 * 前端不再复制一份「默认 editor」的事实。
 */
export interface CreateAdminUserInput {
  email: string;
  name: string;
  password: string;
}

export interface UpdateAdminUserInput {
  name?: string;
  role?: UserRole;
  status?: string;
}

/** 校验单个用户投影；`label` 只用于把失败定位到「创建结果.name」这样的具体字段。 */
export function parseAdminUser(value: unknown, label = ''): AdminUserRecord {
  const raw = requireRecord(value, uiText('common.user'), label ? `${label} ` : '');
  /** 字段定位前缀：带标签时是 `创建结果.role`，单条校验则只报字段名。 */
  const at = (key: string) => (label ? `${label}.${key}` : key);
  const role = fields.string(raw, 'role', at('role'));
  if (!ROLES.includes(role)) throw fields.invalid(uiText('api.invalidRole', { value: at('role') }));
  return {
    id: fields.string(raw, 'id', at('id')),
    email: fields.string(raw, 'email', at('email')),
    name: fields.string(raw, 'name', at('name')),
    role: role as UserRole,
    status: fields.string(raw, 'status', at('status')),
    createdAt: fields.nullableIso(raw, 'createdAt', at('createdAt')),
    lastLoginAt: fields.nullableIso(raw, 'lastLoginAt', at('lastLoginAt')),
  };
}

/**
 * 三个写操作。共同语义：Bearer 只进请求头；401/403 等原 status 与 code 由 HttpError 原样带出，
 * 由 use-admin-users 决定「轮换重试」还是「权限不足」——本层不做任何状态码翻译。
 */
export async function createAdminUser(
  input: CreateAdminUserInput,
  accessToken: string,
): Promise<AdminUserRecord> {
  const data = await httpRequest({
    method: 'POST',
    path: ADMIN_USERS_PATH,
    body: input,
    accessToken,
  });
  return parseAdminUser(data, uiText('api.created'));
}

export async function updateAdminUser(
  id: string,
  input: UpdateAdminUserInput,
  accessToken: string,
): Promise<AdminUserRecord> {
  const data = await httpRequest({
    method: 'PATCH',
    path: `${ADMIN_USERS_PATH}/${encodeURIComponent(id)}`,
    body: input,
    accessToken,
  });
  return parseAdminUser(data, uiText('api.updated'));
}

/** 软删成功时后端回 `true`（deleteByAdmin 的返回值），本层不消费该值，只要求请求成功。 */
export async function deleteAdminUser(id: string, accessToken: string): Promise<void> {
  await httpRequest({
    method: 'DELETE',
    path: `${ADMIN_USERS_PATH}/${encodeURIComponent(id)}`,
    accessToken,
  });
}
