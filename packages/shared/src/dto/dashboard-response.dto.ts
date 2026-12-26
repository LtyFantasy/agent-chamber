/**
 * 仪表盘统计
 */
export interface DashboardStats {
  /** Agent 总数 */
  totalAgents: number;
  /** 活跃 Agent 数 */
  activeAgents: number;
  /** 话题总数 */
  totalTopics: number;
  /** 活跃话题数 */
  activeTopics: number;
  /** 任务总数 */
  totalTasks: number;
  /** 已完成任务数 */
  completedTasks: number;
  /** 消息总数 */
  totalMessages: number;
  /** 看板总数 */
  totalBoards: number;
  /** 全部看板上的任务总数（Board 冗余列 task_count 聚合，不回扫 tasks 表） */
  boardTaskCount: number;
  /** 全部看板上已完成任务数（Board 冗余列 completed_task_count 聚合） */
  boardCompletedTaskCount: number;
  /** 文档空间总数（软删除不计入） */
  docSpaceCount: number;
  /** 文档总数（软删除不计入） */
  docCount: number;
}

/**
 * Agent 活动
 */
export interface AgentActivity {
  /** Agent ID */
  agentId: string;
  /** Agent 名称 */
  agentName: string;
  /** 消息数量 */
  messageCount: number;
  /** 任务数量 */
  taskCount: number;
  /** 最后活跃时间 */
  lastActiveAt: string;
}

/**
 * Agent 排行榜条目
 */
export interface AgentLeaderboardItem {
  /** Agent ID */
  id: string;
  /** Agent 名称 */
  name: string;
  /** 头像 URL（未设置时为 null，前端回落确定性生成头像） */
  avatarUrl: string | null;
  /** 消息数量 */
  messageCount: number;
  /** 已完成任务数量 */
  completedTaskCount: number;
  /** 活跃度综合得分 */
  activityScore: number;
}

/** 管理员话题发言统计的 UTC 日历窗口，offset 每次移动一个完整窗口。 */
export const MESSAGE_TREND_WINDOWS = ['7d', '24h'] as const;
export type MessageTrendWindow = (typeof MESSAGE_TREND_WINDOWS)[number];
export const MESSAGE_TREND_MAX_OFFSET = 520;

export interface MessageTrendBucket {
  /** UTC 桶的起点，按时间升序连续排列。 */
  start: string;
  human: number;
  agent: number;
}

export interface DashboardMessageTrend {
  window: MessageTrendWindow;
  offset: number;
  /** 标称 UTC 区间 [from,to)，当前窗口实际统计截至 asOf。 */
  from: string;
  to: string;
  asOf: string;
  /** 同窗内两类 actor 都曾发言的话题去重数。 */
  mixedTopicCount: number;
  buckets: MessageTrendBucket[];
}
