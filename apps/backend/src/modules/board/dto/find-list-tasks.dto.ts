/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 看板列的完整筛选
 * [代码职责] 复用任务查询格式校验，仅暴露列路径允许的筛选和分页参数。
 * [权威文档] DocSpace Agent Chamber: docs/api-definition.md §7.3b、§7.10；docs/spec.md Task。
 * [关键不变量] boardId/listId 由路径确定；列缺省状态仍为 backlog/in_progress。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { IsOptional, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { QueryTaskDto, TASK_STATUS_FILTER_PATTERN } from '../../task/dto/query-task.dto';

/** Board/list ownership and ordering are fixed by the service, never caller-supplied fields. */
export class FindListTasksQueryDto extends PickType(QueryTaskDto, [
  'status',
  'milestoneId',
  'withoutMilestone',
  'labels',
  'q',
] as const) {
  /** Column reads retain their own default while sharing the status format validation. */
  @ApiPropertyOptional({
    type: String,
    pattern: TASK_STATUS_FILTER_PATTERN,
    description:
      'Filter by a single status or comma-separated statuses; omitted/empty defaults to backlog,in_progress; all includes every status',
  })
  status?: QueryTaskDto['status'];

  /** Preserve the existing first-page default. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Page number', example: 1 })
  page?: number = 1;

  /** Preserve the 20-item API default and maximum page size of 100. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Items per page', example: 20 })
  pageSize?: number = 20;
}
