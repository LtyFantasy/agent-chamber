/**
 * Admin 实体目录（GET /admin/entities）响应契约
 *
 * 统一人类与 Agent 的**真实目录**：分页根是 `actors`，每行再按 `actor.type` 投影成
 * human / agent 两个 discriminated union 成员。这样「全量目录」只有一个稳定全局序
 * （`created_at DESC, id DESC`），前端不需要分两路拉全量再拼接，也就不存在
 * 「各自分页后拼接导致条数与顺序错乱」的伪全集。
 *
 * 白名单纪律（与 `Agent` 列表 DTO 的差别）：本契约**不含**任何运行时配置或凭证字段
 * （apiKeyPrefix / systemPrompt / modelConfig / webhook* / rateLimit / preferences）。
 */
import type { PaginatedResponse } from '../interfaces';
import type { UserRole } from '../enums';

/** 目录条目的实体类型（运行时单一来源：与 actors.type 的两个业务成员同值） */
export const ADMIN_ENTITY_KINDS = {
  HUMAN: 'human',
  AGENT: 'agent',
} as const;

/** 目录条目的实体类型 */
export type AdminEntityKind = (typeof ADMIN_ENTITY_KINDS)[keyof typeof ADMIN_ENTITY_KINDS];

/** 类型筛选取值（`all` = human + agent），顺序即前端 Tabs 顺序 */
export const ADMIN_ENTITY_KIND_FILTERS = [
  'all',
  ADMIN_ENTITY_KINDS.HUMAN,
  ADMIN_ENTITY_KINDS.AGENT,
] as const;

/** 目录的类型筛选（`all` = human + agent） */
export type AdminEntityKindFilter = (typeof ADMIN_ENTITY_KIND_FILTERS)[number];

/**
 * 三类计数（供 Tabs 展示）。
 *
 * 口径：与同一请求的 `q`、`ownerId` 完全同源，与当前 `kind` **无关**——切 Tab 时计数不变，
 * 否则「切到 human 后 agent 变 0」会被误读成数据消失。恒有 `all = human + agent`
 * （两个 kind 的谓词互斥，见 AdminEntityService 的 profile 谓词）。
 */
export interface AdminEntityKindCounts {
  all: number;
  human: number;
  agent: number;
}

/** 人类账号条目 */
export interface AdminHumanEntityItem {
  /** discriminated union 判别键 */
  kind: 'human';
  /** actor id（= users.id） */
  id: string;
  /** 展示名（displayName，缺省回落 username） */
  name: string;
  email: string;
  role: UserRole;
  /** actors.status */
  status: string;
  /** 头像短链/URL（与 agent 条目统一键名，不再叫 `avatar`） */
  avatarUrl: string | null;
  createdAt: string | Date;
  lastLoginAt: string | Date | null;
  /** 该用户名下未软删的 Agent 数 */
  agentCount: number;
}

/** Agent 条目 */
export interface AdminAgentEntityItem {
  /** discriminated union 判别键 */
  kind: 'agent';
  /** actor id（= agents.id） */
  id: string;
  name: string;
  /** actors.status（active / disabled / pending） */
  status: string;
  avatarUrl: string | null;
  createdAt: string | Date;
  lastActiveAt: string | Date | null;
  /** 所有者用户 id */
  ownerId: string;
  /**
   * 所有者展示名；所有者已软删时按既有回退取 `users.username`，
   * 两者都取不到时为 `'-'`（与 GET /agents 列表同口径）
   */
  ownerName: string;
  /** 描述摘要片段（≤200 字符；无描述时 null） */
  descriptionSnippet: string | null;
  /** 能力标签（DB 为 null 时归一成空数组） */
  capabilities: string[];
  /** 参与话题数（participant status ∈ invited/active 且 topic 未软删） */
  topicCount: number;
  /** 发送消息数（未软删） */
  messageCount: number;
}

/** 目录条目（按 `kind` 判别） */
export type AdminEntityItem = AdminHumanEntityItem | AdminAgentEntityItem;

/**
 * `GET /admin/entities` 响应：标准 7 键分页信封 + `kindCounts`。
 *
 * `total` 与当前 `kind` 同口径（`q`、`ownerId` 都生效），`kindCounts` 则始终是三类全量，
 * 两者用途不同：`total` 驱动分页控件，`kindCounts` 驱动 Tabs 计数。
 */
export interface AdminEntityPage extends PaginatedResponse<AdminEntityItem> {
  kindCounts: AdminEntityKindCounts;
}
