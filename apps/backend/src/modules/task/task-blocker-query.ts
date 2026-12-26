/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 当前任务页的阻塞标记
 * [代码职责] 仅查询有活跃 blocks 关系的任务 ID，不水合依赖或任务正文。
 * [权威文档] DocSpace Agent Chamber: docs/api-definition.md §7.3b、§7.10、§7.29；docs/spec.md TaskStatus。
 * [关键不变量] done/archived 与软删前置任务不阻塞；输入应为已授权任务集合。
 * [关联代码] task.service.ts；task-dependency.service.ts；test/task-list-projection.e2e-spec.ts。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { Repository } from 'typeorm';
import { TaskDependencyType, TaskStatus } from '@agent-chamber/shared';
import { TaskDependency } from '../../database/entities/task-dependency.entity';

/** Return IDs with an unfinished, non-deleted blocker; perform no query for an empty page. */
export async function findTaskIdsWithBlockers(
  repository: Repository<TaskDependency>,
  taskIds: string[],
): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const rows = await repository
    .createQueryBuilder('dep')
    .select('DISTINCT dep.taskId', 'taskId')
    .innerJoin('dep.dependsOnTask', 'blocker')
    .where('dep.taskId IN (:...taskIds)', { taskIds })
    .andWhere('dep.type = :type', { type: TaskDependencyType.BLOCKS })
    .andWhere('blocker.status NOT IN (:...doneStatuses)', {
      doneStatuses: [TaskStatus.DONE, TaskStatus.ARCHIVED],
    })
    .andWhere('blocker.deletedAt IS NULL')
    .getRawMany<{ taskId: string }>();
  return new Set(rows.map((row) => row.taskId));
}
