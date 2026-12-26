/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/logs` 的操作者筛选候选：按身份类型走不同数据源，供 ActorPicker 搜索。
 * [代码职责] 只做「一次搜索 → 候选列表」；不发请求以外的副作用、不缓存、不排序（后端已按创建时间）。
 * [权威文档] DocSpace Agent Chamber / docs/api-definition.md §10a.1（actorId 越权由服务端收窄）；
 *           docs/frontend/frontend-architecture.md — Web Next Logs。
 * [关键不变量]
 *   ① **非 admin 绝不触碰 `/admin/entities`**（该端点 @Roles(ADMIN)，会 403）：
 *      非 admin 的候选 = 自己 + 名下 Agent，只走 `/agents?ownerId=me`；
 *   ② admin 的候选 = 人类目录 + Agent 目录并行取，任一失败整次搜索失败（不静默少一半）；
 *   ③ 候选只保留 id/name/身份标签——日志筛选只用到 id，多余字段不进内存；
 *   ④ 搜索词为空时仍返回一页默认候选（打开选择器立刻可用），不退化成空列表。
 * [关联代码] src/components/ActorPicker.tsx — 唯一消费方；src/lib/entities-api.ts — admin 目录契约。
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const suggestionFields = fieldsFor(() => uiText('api.actorOptions'));

/** 每类候选的取数上限：与老 Web 一致（20），够翻一屏且不拖慢键盘搜索。 */
export const ACTOR_SUGGESTION_LIMIT = 20;

export type ActorKind = 'self' | 'human' | 'agent';

export interface ActorOption {
  id: string;
  label: string;
  /** 次要说明（邮箱 / 角色 / Agent 状态），用于区分同名实体。 */
  hint: string;
  kind: ActorKind;
}

/** 调用方身份；`self` 缺省时非 admin 分支只会返回名下 Agent。 */
export interface ActorSearchIdentity {
  isAdmin: boolean;
  self: { id: string; name: string; email: string } | null;
}

interface DirectoryItem {
  id: string;
  label: string;
  hint: string;
}

function parseDirectoryItems(payload: unknown, subject: string, hintOf: (raw: Record<string, unknown>) => string): DirectoryItem[] {
  const raw = requireRecord(payload, subject);
  if (!Array.isArray(raw.items)) throw suggestionFields.invalid(uiText('common.invalidList', { value: subject }));
  return raw.items.map((item, index) => {
    const record = requireRecord(item, subject, `${subject}.items[${index}] `);
    return {
      id: suggestionFields.string(record, 'id', `${subject}.items[${index}].id`),
      label: suggestionFields.string(record, 'name', `${subject}.items[${index}].name`),
      hint: hintOf(record),
    };
  });
}

/** `/agents` 的读出字段：status 可能缺失（历史行），只做展示，不参与筛选。 */
function agentHint(raw: Record<string, unknown>): string {
  const status = raw.status;
  const agent = uiText('common.agent');
  return typeof status === 'string' ? `${agent} · ${status}` : agent;
}

function humanHint(raw: Record<string, unknown>): string {
  const email = raw.email;
  const role = raw.role;
  const parts = [typeof email === 'string' ? email : null, typeof role === 'string' ? role : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : uiText('common.human');
}

/**
 * 搜索操作者候选。
 *
 * @param token 访问令牌（JWT）
 * @param identity 调用方身份（决定数据源，不变量 ①）
 * @param keyword 搜索词；空串表示"打开选择器时的默认一页"
 * @param signal 取消信号（输入变化时中断上一次请求）
 * @throws HttpError 任一数据源失败即整体失败（不变量 ②）
 */
export async function searchActors(
  token: string,
  identity: ActorSearchIdentity,
  keyword: string,
  signal: AbortSignal,
): Promise<ActorOption[]> {
  const q = keyword.trim();
  const query = new URLSearchParams({ pageSize: String(ACTOR_SUGGESTION_LIMIT) });
  if (q) query.set('q', q);

  if (identity.isAdmin) {
    const [humans, agents] = await Promise.all([
      httpRequest({
        method: 'GET',
        path: `/admin/entities?kind=human&pageSize=${ACTOR_SUGGESTION_LIMIT}${q ? `&q=${encodeURIComponent(q)}` : ''}`,
        accessToken: token,
        signal,
      }),
      httpRequest({
        method: 'GET',
        path: `/agents?status=all&${query.toString()}`,
        accessToken: token,
        signal,
      }),
    ]);
    return [
      ...parseDirectoryItems(humans, uiText('api.people'), humanHint).map((item) => ({ ...item, kind: 'human' as const })),
      ...parseDirectoryItems(agents, uiText('api.agentDirectory'), agentHint).map((item) => ({ ...item, kind: 'agent' as const })),
    ];
  }

  // 非 admin：自己（本地身份）+ 名下 Agent（后端按 caller 收窄，ownerId 仍显式传以防策略变化）。
  const selfOption: ActorOption[] = identity.self
    ? [{ id: identity.self.id, label: identity.self.name, hint: identity.self.email, kind: 'self' }]
    : [];
  if (identity.self) query.set('ownerId', identity.self.id);
  const agents = await httpRequest({
    method: 'GET',
    path: `/agents?status=all&${query.toString()}`,
    accessToken: token,
    signal,
  });
  return [
    ...selfOption,
    ...parseDirectoryItems(agents, uiText('api.agentDirectory'), agentHint).map((item) => ({ ...item, kind: 'agent' as const })),
  ];
}
