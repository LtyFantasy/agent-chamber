import { IsOptional, IsString, Min, Max, IsInt, IsIn, IsISO8601, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  DOC_SEARCH_HINT_FORMATS,
  DOC_SEARCH_SORT_VALUES,
  type DocSearchHintFormat,
  type DocSearchSort,
} from '@agent-chamber/shared';

/**
 * 文档搜索查询 DTO
 *
 * GET /doc-spaces/:id/search
 *
 * 双层校验（铁律 #21）层 1 格式正确性：本 DTO 全部 class-validator 约束；
 * 层 2 业务存在性（空间存在 + 读权限）在 controller（findById + ensureCan）。
 *
 * v1.55 新增 offset/sort/createdAfter/createdBefore（穷尽式调研翻页 +
 * 「读最近 N 天日记」时间序场景）；排序语义见 DocSearchService.search 注释。
 */
export class DocSearchDto {
  @IsString()
  /**
   * ⚠️ 上限 200 字符（v1.85.0 批次 3）：查询词会作为**重排出境体的第一段**（q + state + questions
   * ≤16KB），无上限的长 q 能单独把出境预算吃光。**不设下限**（空 q 是合法形态，语义由
   * service 的空查询短路承担——加 `@MinLength` 会改变既有契约）。
   */
  @MaxLength(200)
  @ApiProperty({
    description:
      'Search query string (max 200 characters). When model-assisted ranking is enabled, the ' +
      'query text leaves your network together with a byte-bounded excerpt of the candidates.',
    example: 'architecture design',
    maxLength: 200,
  })
  q: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({
    description: 'Filter by document type',
    example: 'architecture',
  })
  type?: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({
    description: 'Filter by tag',
    example: 'overview',
  })
  tag?: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({
    description: 'Filter by category slug',
    example: 'architecture',
  })
  category?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  @ApiPropertyOptional({
    description: 'Max number of hits to return (1-20, default 5)',
    default: 5,
    minimum: 1,
    maximum: 20,
  })
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  @ApiPropertyOptional({
    description:
      'Pagination offset — number of hits to skip (paired with limit for exhaustive pagination, default 0). ' +
      'Upper bound 100000 guards against unbounded OFFSET scan cost.',
    default: 0,
    minimum: 0,
    maximum: 100000,
  })
  offset?: number;

  @IsOptional()
  @IsIn([...DOC_SEARCH_SORT_VALUES])
  @ApiPropertyOptional({
    description:
      'Sort mode. "relevance" (default): dual-scoring + intent fusion boost ranking. ' +
      '"createdAt_desc"/"createdAt_asc": ORDER BY docs.created_at takes over — boost fusion ' +
      'is skipped entirely (score stays the raw composite, no boosts key). ' +
      'Use with createdAfter/createdBefore for time-window queries (e.g. recent diaries).',
    enum: DOC_SEARCH_SORT_VALUES,
    default: 'relevance',
  })
  sort?: DocSearchSort;

  @IsOptional()
  @IsISO8601()
  @ApiPropertyOptional({
    description: 'Only include docs created at or after this ISO 8601 time (inclusive boundary)',
    example: '2026-08-01T00:00:00.000Z',
  })
  createdAfter?: string;

  @IsOptional()
  @IsISO8601()
  @ApiPropertyOptional({
    description: 'Only include docs created at or before this ISO 8601 time (inclusive boundary)',
    example: '2026-08-15T23:59:59.999Z',
  })
  createdBefore?: string;

  /**
   * legacy hint 投影格式（v1.102.0-dev，显式版本协商）。
   *
   * 缺省 = `v1`（历史行为逐字节保持）；`v2` 仅在 `hint` / `hintCode` 的同码条目已存在于
   * `hints[]` 时省略这两个 legacy 键。非法值由 `@IsIn` 在 DTO 层直接 400（铁律 #21 层 1），
   * 不落库、不改变任何检索/排序/hints 内核语义。
   */
  @IsOptional()
  @IsIn([...DOC_SEARCH_HINT_FORMATS])
  @ApiPropertyOptional({
    description:
      'Legacy hint projection format (default "v1"). "v2" omits the legacy hint/hintCode keys ' +
      'only when the same code is already mirrored in hints[]; otherwise it fails open and keeps ' +
      'them. hints[] content, ordering, dedup and the ≤3 cap are unchanged. Never affects ' +
      'retrieval/ranking and is not stored.',
    enum: DOC_SEARCH_HINT_FORMATS,
    default: 'v1',
  })
  hintFormat?: DocSearchHintFormat;
}
