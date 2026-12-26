/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 的平台仪表盘读取层（四个 admin 端点）。
 * [代码职责] 拼端点路径、经 lib/http.ts 发包、对每个载荷做运行时校验后返回带类型的 DTO。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md（§0 开工必读、§5 公共组件合同）；
 *           packages/shared/src/dto/dashboard-response.dto.ts 与
 *           apps/backend/src/modules/dashboard/dashboard.service.ts 是字段形状唯一来源。
 * [关键不变量] 前端不得发明字段：形状以 shared DTO 与 backend service 为准，载荷缺字段/类型不符一律
 *            HttpError('invalid-response')，绝不补默认值把缺失伪装成 0；端点路径只写相对 /dashboard/*，
 *            绝不手写版本化 API 前缀；401（会话失效）与 403（非 admin）原样上抛，不降级成空数据。
 * [关联代码] src/lib/http.ts — 唯一传输边界；src/lib/overview-metrics.ts — 本层输出的指标映射；
 *            src/lib/use-platform-data.ts — 取数与刷新编排；tests/platform-api.test.ts — 载荷校验矩阵。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 新增字段前先改 packages/shared 的 DTO 与 backend service（本文件只是消费者）
 *   □ 已核对 401/403 语义未被改写，且 overview-metrics 的 provenance 仍可追溯
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  TopicStatus,
  type AgentActivity,
  type AgentLeaderboardItem,
  type DashboardStats,
} from '@agent-chamber/shared';
import { HttpError, httpRequest, isRecord } from './http';

/**
 * 四个 admin 仪表盘端点的相对路径。只写 `/dashboard/*`：前缀由 lib/http.ts 的 API_ROOT 统一提供，
 * 这里再写一遍就是第二份事实源（style-guard 也会拦任何字面 API 前缀）。
 */
export const DASHBOARD_PATHS = {
  stats: '/dashboard/stats',
  agentActivity: '/dashboard/agent-activity',
  leaderboard: '/dashboard/leaderboard',
  recentTopics: '/dashboard/recent-topics',
} as const;

/**
 * 最近活跃话题的投影。后端 `recentTopics()` 只返回五个字段（瘦身二期投影），
 * 不是完整 Topic 实体——本接口刻意不声明 agenda/settings 等实体列。
 */
export interface DashboardRecentTopic {
  id: string;
  title: string;
  status: TopicStatus;
  /** 最后一次消息时间；从未发言时为 null（后端 Topic.lastMessageAt 可空）。 */
  lastMessageAt: string | null;
  updatedAt: string;
}

/** 载荷不可信的统一出口：kind=invalid-response，携带定位到具体字段的中文说明。 */
function invalidPayload(detail: string): HttpError {
  return new HttpError('invalid-response', uiText('api.invalidDashboard', { value: detail }));
}

/** 取有限数字字段；`undefined`、字符串数字与 NaN/Infinity 都不接受，避免把缺失当 0。 */
function numberField(raw: Record<string, unknown>, key: string): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw invalidPayload(uiText('common.expectedNumber', { value: key }));
  return value;
}

/**
 * 取非负整数字段。仪表盘上这些值全是计数：负数或小数说明契约漂移，
 * 与其在页面上显示一个不可能的负数，不如在边界处显式失败。
 */
function countField(raw: Record<string, unknown>, key: string): number {
  const value = numberField(raw, key);
  if (!Number.isInteger(value) || value < 0)
    throw invalidPayload(uiText('common.expectedCount', { value: key }));
  return value;
}

/** 取非空字符串字段；空串视为无效，因为它无法区分"没有"与"空"。 */
function stringField(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value)
    throw invalidPayload(uiText('common.expectedText', { value: key }));
  return value;
}

/** 取 ISO 时间字符串（后端 Date 经 JSON 序列化后的形态）；不校验时钟可解析性之外的语义。 */
function isoTimeField(raw: Record<string, unknown>, key: string): string {
  const value = stringField(raw, key);
  if (Number.isNaN(Date.parse(value)))
    throw invalidPayload(uiText('common.expectedDate', { value: key }));
  return value;
}

/**
 * 取可为空串的 ISO 时间。`dashboard.service.ts` 在 Agent 从未活跃时返回 `''`（`?? ''` 兜底），
 * 空串是后端的合法取值而非缺失，因此这里必须放行；非空的串仍要求可解析。
 */
function isoTimeOrEmptyField(raw: Record<string, unknown>, key: string): string {
  return raw[key] === '' ? '' : isoTimeField(raw, key);
}

/**
 * 校验 `GET /dashboard/stats` 的 12 个计数字段。
 * 逐字段显式列出（而非遍历键名数组），让 TS 在本函数上承担"DTO 增删字段"的完整性检查：
 * 少写一个字段会直接编译失败，写错字段名会触发多余属性检查。
 */
export function parseDashboardStats(value: unknown): DashboardStats {
  if (!isRecord(value)) throw invalidPayload(uiText('api.invalidStats'));
  return {
    totalAgents: countField(value, 'totalAgents'),
    activeAgents: countField(value, 'activeAgents'),
    totalTopics: countField(value, 'totalTopics'),
    activeTopics: countField(value, 'activeTopics'),
    totalTasks: countField(value, 'totalTasks'),
    completedTasks: countField(value, 'completedTasks'),
    totalMessages: countField(value, 'totalMessages'),
    totalBoards: countField(value, 'totalBoards'),
    boardTaskCount: countField(value, 'boardTaskCount'),
    boardCompletedTaskCount: countField(value, 'boardCompletedTaskCount'),
    docSpaceCount: countField(value, 'docSpaceCount'),
    docCount: countField(value, 'docCount'),
  };
}

/** 校验 `GET /dashboard/agent-activity` 的数组与其每一条投影。 */
export function parseAgentActivityList(value: unknown): AgentActivity[] {
  if (!Array.isArray(value)) throw invalidPayload(uiText('api.invalidActivity'));
  return value.map((item, index) => {
    if (!isRecord(item)) throw invalidPayload(uiText('api.invalidActivityEntry', { value: index }));
    return {
      agentId: stringField(item, 'agentId'),
      agentName: stringField(item, 'agentName'),
      messageCount: countField(item, 'messageCount'),
      taskCount: countField(item, 'taskCount'),
      lastActiveAt: isoTimeOrEmptyField(item, 'lastActiveAt'),
    };
  });
}

/**
 * 校验 `GET /dashboard/leaderboard`。`avatarUrl` 显式允许 null——后端在 Agent 未设头像时返回 null，
 * 前端据此回落确定性生成头像，不接受 undefined（那是字段缺失，属不同语义）。
 */
export function parseLeaderboard(value: unknown): AgentLeaderboardItem[] {
  if (!Array.isArray(value)) throw invalidPayload(uiText('api.invalidLeaderboard'));
  return value.map((item, index) => {
    if (!isRecord(item)) throw invalidPayload(uiText('api.invalidRank', { value: index }));
    const avatarUrl = item.avatarUrl;
    if (avatarUrl !== null && typeof avatarUrl !== 'string')
      throw invalidPayload(uiText('api.invalidAvatar', { value: index }));
    return {
      id: stringField(item, 'id'),
      name: stringField(item, 'name'),
      avatarUrl,
      messageCount: countField(item, 'messageCount'),
      completedTaskCount: countField(item, 'completedTaskCount'),
      activityScore: countField(item, 'activityScore'),
    };
  });
}

/** 话题状态闭集；后端投影直接透传 TopicStatus，出现集外值说明契约漂移。 */
const TOPIC_STATUSES: readonly string[] = Object.values(TopicStatus);

/** 校验 `GET /dashboard/recent-topics` 的五字段投影，并收窄 status 到 TopicStatus 闭集。 */
export function parseRecentTopics(value: unknown): DashboardRecentTopic[] {
  if (!Array.isArray(value)) throw invalidPayload(uiText('api.invalidRecent'));
  return value.map((item, index) => {
    if (!isRecord(item)) throw invalidPayload(uiText('api.invalidRecentTopic', { value: index }));
    const status = stringField(item, 'status');
    if (!TOPIC_STATUSES.includes(status))
      throw invalidPayload(uiText('api.invalidRecentStatus', { value: index }));
    const lastMessageAt = item.lastMessageAt;
    if (
      lastMessageAt !== null &&
      (typeof lastMessageAt !== 'string' || Number.isNaN(Date.parse(lastMessageAt)))
    ) {
      throw invalidPayload(uiText('api.invalidLastMessageTime', { value: index }));
    }
    return {
      id: stringField(item, 'id'),
      title: stringField(item, 'title'),
      status: status as TopicStatus,
      lastMessageAt,
      updatedAt: isoTimeField(item, 'updatedAt'),
    };
  });
}

/**
 * 四个读取器。共同语义：Bearer 只进请求头；401/403 的原 status 与 code 由 HttpError 原样带出，
 * 由 use-platform-data 决定是「轮换重试」还是「权限不足」——本层不做任何状态码翻译。
 */
export async function fetchDashboardStats(
  accessToken: string,
  signal?: AbortSignal,
): Promise<DashboardStats> {
  return parseDashboardStats(
    await httpRequest({ method: 'GET', path: DASHBOARD_PATHS.stats, accessToken, signal }),
  );
}

export async function fetchAgentActivity(
  accessToken: string,
  signal?: AbortSignal,
): Promise<AgentActivity[]> {
  return parseAgentActivityList(
    await httpRequest({ method: 'GET', path: DASHBOARD_PATHS.agentActivity, accessToken, signal }),
  );
}

export async function fetchLeaderboard(
  accessToken: string,
  signal?: AbortSignal,
): Promise<AgentLeaderboardItem[]> {
  return parseLeaderboard(
    await httpRequest({ method: 'GET', path: DASHBOARD_PATHS.leaderboard, accessToken, signal }),
  );
}

export async function fetchRecentTopics(
  accessToken: string,
  signal?: AbortSignal,
): Promise<DashboardRecentTopic[]> {
  return parseRecentTopics(
    await httpRequest({ method: 'GET', path: DASHBOARD_PATHS.recentTopics, accessToken, signal }),
  );
}
