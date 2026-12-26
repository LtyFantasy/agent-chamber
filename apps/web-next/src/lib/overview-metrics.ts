/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Overview 指标口径的唯一来源：把四个 dashboard 响应映射成一张带出处的指标表。
 * [代码职责] 纯函数映射与 provenance 标注；不发请求、不格式化 DOM、不持有状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md（§4 视觉不变量、§0 开工必读）；
 *           指标口径由 M78 计划反证 D1 裁决：provenance 只允许 real 与 derived 两档。
 * [关键不变量] ① 每个指标必须标注 provenance 与来源字段/公式，不允许无出处的数字；
 *            ② derived 指标分母为 0 时 value 为 null（不可计算 ≠ 0），禁止补 0 冒充真实值；
 *            ③ DashboardStats 没有时间序列字段，因此本表不产出任何趋势/环比/时序数据；
 *            ④ 本文件是 Overview 指标口径的单点事实源（M80 不得另立口径）。
 * [关联代码] src/lib/platform-api.ts — 四个读取器与载荷校验；src/lib/use-platform-data.ts — 取数编排；
 *            tests/overview-metrics.test.ts — provenance 与公式矩阵。
 * [修改检查]
 *   □ 新增指标时同时写 provenance 与 source，并补一条断言其公式/来源字段的测试
 *   □ 确认没有引入时间序列指标（stats 端不提供任何时序字段）
 *   □ 已核对 M80 消费方是否需要同步 data-provenance 验收清单
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import type { AgentActivity, AgentLeaderboardItem, DashboardStats } from '@agent-chamber/shared';
import type { DashboardRecentTopic } from './platform-api';

/**
 * 指标出处两档闭集。
 * `real` = 后端字段原值；`derived` = 由 real 值按明确公式算出。没有第三档，任何无法追溯的数字不得上线。
 */
export const OVERVIEW_PROVENANCES = ['real', 'derived'] as const;
export type MetricProvenance = (typeof OVERVIEW_PROVENANCES)[number];

/** 展示单位：count 为计数值，percent 为 0–100 的百分比。 */
export type MetricUnit = 'count' | 'percent';

export interface OverviewIndicator {
  /** 稳定标识，M80 用它挂 `data-metric`，测试据此逐条对账。 */
  id: string;
  label: string;
  /** 数值；`null` 表示不可计算（目前只出现在 derived 且分母为 0 的情况）。 */
  value: number | null;
  unit: MetricUnit;
  /** 建议小数位，由本层统一给出，页面不再各自决定精度。 */
  decimals: number;
  provenance: MetricProvenance;
  /** real → 来源字段名；derived → 公式原文。审计与验收清单直接读这一列。 */
  source: string;
}

export interface OverviewMetricsInput {
  stats: DashboardStats;
  /**
   * 三个列表端点。`null` = 该端点本轮失败（不是"空列表"）：对应的抽样规模指标会被整体省略，
   * 绝不退化成 0——0 是"真的没有"，null 是"没读到"，两者必须在指标表层面可区分。
   */
  agentActivity: AgentActivity[] | null;
  leaderboard: AgentLeaderboardItem[] | null;
  recentTopics: DashboardRecentTopic[] | null;
}

/**
 * 后端列表端点的硬上限（见 dashboard.service.ts 的 slice/take）。
 * 这三个数组是"最近 N 条"抽样，不是全量——标签里必须写明，否则会被读成平台总量。
 */
export const LIST_ENDPOINT_LIMITS = { agentActivity: 10, leaderboard: 5, recentTopics: 5 } as const;

/** 百分比安全除法：分母为 0 返回 null，而不是 0（0% 与"无法计算"是两件事）。 */
function percent(numerator: number, denominator: number): number | null {
  return denominator > 0 ? (numerator / denominator) * 100 : null;
}

/** 计数值安全除法（如人均消息）；分母为 0 同样返回 null。 */
function per(counter: number, denominator: number): number | null {
  return denominator > 0 ? counter / denominator : null;
}

/**
 * 把四份响应映射为 Overview 指标表。
 *
 * 顺序即页面默认阅读序：总量 → 占比 → 派生差值 → 抽样规模。
 * 所有 `real` 指标直接取后端字段，所有 `derived` 指标在 source 里写死公式原文，二者都可被第三方独立复述。
 */
export function buildOverviewMetrics({
  stats,
  agentActivity,
  leaderboard,
  recentTopics,
}: OverviewMetricsInput): OverviewIndicator[] {
  return [
    // —— 后端字段原值（stats）——
    {
      id: 'total-agents',
      get label() {
        return uiText('overview.agentTotalCount');
      },
      value: stats.totalAgents,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.totalAgents',
    },
    {
      id: 'active-agents',
      get label() {
        return uiText('overview.enabledAgents');
      },
      value: stats.activeAgents,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.activeAgents',
    },
    {
      id: 'total-topics',
      get label() {
        return uiText('overview.topicCount');
      },
      value: stats.totalTopics,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.totalTopics',
    },
    {
      id: 'active-topics',
      get label() {
        return uiText('overview.activeTopics');
      },
      value: stats.activeTopics,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.activeTopics',
    },
    {
      id: 'total-tasks',
      get label() {
        return uiText('overview.taskCount');
      },
      value: stats.totalTasks,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.totalTasks',
    },
    {
      id: 'completed-tasks',
      get label() {
        return uiText('common.completedTasks');
      },
      value: stats.completedTasks,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.completedTasks',
    },
    {
      id: 'total-messages',
      get label() {
        return uiText('overview.messagesCount');
      },
      value: stats.totalMessages,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.totalMessages',
    },
    {
      id: 'total-boards',
      get label() {
        return uiText('overview.boardCount');
      },
      value: stats.totalBoards,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.totalBoards',
    },
    {
      id: 'board-task-count',
      get label() {
        return uiText('overview.boardTasks');
      },
      value: stats.boardTaskCount,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.boardTaskCount',
    },
    {
      id: 'board-completed-task-count',
      get label() {
        return uiText('overview.boardTasksDone');
      },
      value: stats.boardCompletedTaskCount,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.boardCompletedTaskCount',
    },
    {
      id: 'doc-space-count',
      get label() {
        return uiText('common.documentSpace');
      },
      value: stats.docSpaceCount,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.docSpaceCount',
    },
    {
      id: 'doc-count',
      get label() {
        return uiText('overview.documentCount');
      },
      value: stats.docCount,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      source: 'stats.docCount',
    },

    // —— 派生占比（分母为 0 时为 null）——
    {
      id: 'agent-active-rate',
      get label() {
        return uiText('overview.enabledShare');
      },
      value: percent(stats.activeAgents, stats.totalAgents),
      unit: 'percent',
      decimals: 1,
      provenance: 'derived',
      source: 'activeAgents / totalAgents × 100',
    },
    {
      id: 'topic-active-rate',
      get label() {
        return uiText('overview.activeTopicShare');
      },
      value: percent(stats.activeTopics, stats.totalTopics),
      unit: 'percent',
      decimals: 1,
      provenance: 'derived',
      source: 'activeTopics / totalTopics × 100',
    },
    {
      id: 'task-completion-rate',
      get label() {
        return uiText('overview.completionRate');
      },
      value: percent(stats.completedTasks, stats.totalTasks),
      unit: 'percent',
      decimals: 1,
      provenance: 'derived',
      source: 'completedTasks / totalTasks × 100',
    },
    {
      id: 'board-task-completion-rate',
      get label() {
        return uiText('overview.boardCompletion');
      },
      value: percent(stats.boardCompletedTaskCount, stats.boardTaskCount),
      unit: 'percent',
      decimals: 1,
      provenance: 'derived',
      source: 'boardCompletedTaskCount / boardTaskCount × 100',
    },

    // —— 派生差值/均值 ——
    {
      id: 'open-tasks',
      get label() {
        return uiText('overview.openTasks');
      },
      value: stats.totalTasks - stats.completedTasks,
      unit: 'count',
      decimals: 0,
      provenance: 'derived',
      source: 'totalTasks - completedTasks',
    },
    {
      id: 'messages-per-agent',
      get label() {
        return uiText('overview.messagesPerAgent');
      },
      value: per(stats.totalMessages, stats.totalAgents),
      unit: 'count',
      decimals: 1,
      provenance: 'derived',
      source: 'totalMessages / totalAgents',
    },

    // —— 列表端点的抽样规模（读到了才有；未读到的端点不给 0）——
    ...sampleIndicators({ agentActivity, leaderboard, recentTopics }),
  ];
}

/**
 * 抽样规模指标：值取数组真实长度，标签写明后端上限，避免被读成平台总量。
 * 入参为 null（端点失败）时整体不产出该条 → 消费方从 snapshot.failures 得到显式失败，而不是一个假的 0。
 */
function sampleIndicators({
  agentActivity,
  leaderboard,
  recentTopics,
}: Pick<
  OverviewMetricsInput,
  'agentActivity' | 'leaderboard' | 'recentTopics'
>): OverviewIndicator[] {
  const indicators: OverviewIndicator[] = [];
  if (agentActivity) {
    indicators.push({
      id: 'agent-activity-sample',
      get label() {
        return uiText('overview.recentAgents', { value: LIST_ENDPOINT_LIMITS.agentActivity });
      },
      value: agentActivity.length,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      get source() {
        return uiText('overview.agentSample');
      },
    });
  }
  if (leaderboard) {
    indicators.push({
      id: 'leaderboard-sample',
      get label() {
        return uiText('overview.leaderSample', { value: LIST_ENDPOINT_LIMITS.leaderboard });
      },
      value: leaderboard.length,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      get source() {
        return uiText('overview.leaderLimit');
      },
    });
  }
  if (recentTopics) {
    indicators.push({
      id: 'recent-topic-sample',
      get label() {
        return uiText('overview.latestTopics', { value: LIST_ENDPOINT_LIMITS.recentTopics });
      },
      value: recentTopics.length,
      unit: 'count',
      decimals: 0,
      provenance: 'real',
      get source() {
        return uiText('overview.topicSample');
      },
    });
  }
  return indicators;
}

/**
 * 按 id 取指标。页面与测试都用它，避免各自 `find` 出拼写漂移。
 * 找不到返回 undefined——不构造占位指标，缺失必须让消费方看见。
 */
export function findIndicator(
  indicators: readonly OverviewIndicator[],
  id: string,
): OverviewIndicator | undefined {
  return indicators.find((indicator) => indicator.id === id);
}
