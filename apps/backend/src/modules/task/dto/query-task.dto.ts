/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 任务列表筛选输入
 * [代码职责] 校验完整筛选格式；未设置里程碑与具体里程碑互斥由 Service 判定。
 * [权威文档] DocSpace Agent Chamber: docs/api-definition.md §7.3b、§7.10、§7.29；docs/spec.md Task。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import {
  IsOptional,
  IsString,
  IsBoolean,
  IsUUID,
  IsArray,
  IsInt,
  IsIn,
  Min,
  Max,
  MaxLength,
  ValidationOptions,
  ValidationArguments,
  registerDecorator,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { TaskStatus, QueryTaskInput } from '@agent-chamber/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';

// URL 查询传一个字符串。枚举只限制单项，不能把整个 CSV 限成单选框。
const statusChoice = Object.values(TaskStatus).join('|');
export const TASK_STATUS_FILTER_PATTERN = `^(?:all|(?:${statusChoice})(?:,(?:${statusChoice}))*)?$`;

/**
 * 自定义校验：status 必须是合法 TaskStatus、TaskStatus 数组或特殊值 'all'
 */
function IsTaskStatusOrAll(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isTaskStatusOrAll',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          if (value === 'all') return true;
          const statuses = Array.isArray(value) ? value : [value];
          return statuses.every(
            (s) => typeof s === 'string' && Object.values(TaskStatus).includes(s as TaskStatus),
          );
        },
        defaultMessage(args: ValidationArguments) {
          return `${args.property} must be a valid TaskStatus, an array of TaskStatus, or 'all'`;
        },
      },
    });
  };
}

/**
 * Task 列表查询 DTO
 * 支持多维度过滤、全文搜索、分页
 */
export class QueryTaskDto implements QueryTaskInput {
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ description: 'Board ID', example: '550e8400-e29b-41d4-a716-446655440003' })
  boardId?: string;

  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ description: 'List ID', example: '550e8400-e29b-41d4-a716-446655440004' })
  listId?: string;

  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ description: 'Topic ID', example: '550e8400-e29b-41d4-a716-446655440005' })
  topicId?: string;

  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({
    description: 'Milestone ID',
    example: '550e8400-e29b-41d4-a716-446655440006',
  })
  milestoneId?: string;

  /** Strict parsing avoids treating the query string "false" as true. */
  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @ApiPropertyOptional({
    description: 'Only tasks without a milestone; mutually exclusive with milestoneId',
    type: Boolean,
  })
  withoutMilestone?: boolean;

  @IsOptional()
  @IsTaskStatusOrAll()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    if (value === 'all') return 'all';
    const parts = value.split(',').filter(Boolean);
    return parts.length === 1 ? parts[0] : parts;
  })
  @ApiPropertyOptional({
    type: String,
    pattern: TASK_STATUS_FILTER_PATTERN,
    description:
      'Filter by task status. Supports a single value, comma-separated values, or "all". Accepted values: backlog, todo, in_progress, review, done, blocked, archived, all. Omit to not filter (return all statuses). Note: differs from GET /boards/:id/lists/:listId/tasks which defaults to backlog+in_progress.',
    example: 'todo,in_progress',
  })
  status?: TaskStatus | TaskStatus[] | 'all';

  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({
    description: 'Assignee ID',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  assigneeId?: string;

  // assignee_type 列即将删除，不再按负责人类型过滤

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Transform(({ value }) => {
    if (typeof value === 'string') return value.split(',').filter(Boolean);
    return value;
  })
  @ApiPropertyOptional({ description: 'Label list', example: ['bug', 'urgent'] })
  labels?: string[];

  @IsOptional()
  @IsString()
  // 四消费方查询 DTO 上限对齐 200（DocSearchDto / SearchQueryDto / QueryExperienceDto
  // 同款）——DTO 是闸门，编译器 SEARCH_QUERY_MAX_LENGTH=200 硬截断是闸门被绕过时的
  // 兜底（守卫：test/dto-maxlength-guard.e2e-spec.ts）
  @MaxLength(200)
  @ApiPropertyOptional({ description: 'Search keyword', example: 'Search keyword' })
  q?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Page number', example: 1 })
  page?: number = 1;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Items per page', example: 1 })
  pageSize?: number;

  /** 兼容参数：Agent 客户端常用 limit 而非 pageSize */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Items per page (compatibility alias)', example: 1 })
  limit?: number;

  @IsOptional()
  @Type(() => Boolean)
  @ApiPropertyOptional({ description: 'Show only unblocked tasks', example: true })
  unblocked?: boolean;

  /**
   * 排序方式（opt-in，默认 createdAt 不变）：
   * - createdAt：创建时间倒序（默认），再按 id ASC 稳定分页
   * - position：完整列位置 ASC、createdAt DESC、id ASC（Board 列读取）
   * - statusPriority：状态优先级 in_progress > todo > blocked > backlog > 其余
   *   （review/done/archived 恒末位），次键 updatedAt DESC，第三键 id ASC 兜底稳定分页
   */
  @IsOptional()
  @IsIn(['createdAt', 'statusPriority', 'position'])
  @ApiPropertyOptional({
    enum: ['createdAt', 'statusPriority', 'position'],
    description:
      'createdAt (default): createdAt DESC/id ASC. position: position ASC/createdAt DESC/id ASC. statusPriority: status group, updatedAt DESC/id ASC. Search rank precedes createdAt/statusPriority ordering.',
    example: 'statusPriority',
  })
  sort?: 'createdAt' | 'statusPriority' | 'position';
}
