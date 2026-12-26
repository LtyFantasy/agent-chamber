/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Board列与板内查找的共同筛选合同
 * [代码职责] 当前Board页面的局部实现，保持既有查询和共享详情边界。
 * [权威文档] DocSpace Agent Chamber docs/frontend/frontend-architecture.md §8.2–8.3、§12。
 * [关键不变量] Active显式传状态；withoutMilestone与milestoneId互斥。
 * [修改检查]
 *   □ 已读权威文档，确认设计意图
 *   □ 已核对不变量与关联代码影响面
 *   □ 合同或归属变化同步文档侧Hook
 *   □ 已完成风险匹配验证
 * =============================================================================
 */
/** Shared Board/search predicates; default Active must be explicit on the generic task endpoint. */
export interface BoardTaskFilters {
  /** Empty means the existing Active view. */
  status: string;
  /** Empty is all; none is an unassigned milestone. */
  milestone: string;
  /** One selected label, from Board.taskLabels. */
  label: string;
}

/** Build mutually exclusive milestone inputs once for both read surfaces. */
export function boardTaskFilters(filters: BoardTaskFilters) {
  return {
    status: filters.status || 'backlog,in_progress',
    ...(filters.milestone === 'none'
      ? { withoutMilestone: true }
      : filters.milestone
        ? { milestoneId: filters.milestone }
        : {}),
    ...(filters.label ? { labels: [filters.label] } : {}),
  };
}
