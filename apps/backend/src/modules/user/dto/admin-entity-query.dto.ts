import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { ADMIN_ENTITY_KIND_FILTERS } from '@agent-chamber/shared';
import type { AdminEntityKindFilter } from '@agent-chamber/shared';

/**
 * `GET /admin/entities` 查询参数（admin-only 实体目录）。
 *
 * 校验范式对齐 `AgentDirectoryQueryDto`：page >= 1、pageSize ∈ [1,100]、q ≤ 200。
 * `kind` 在格式层就收窄为三分词表——非法值 400 而不是被静默当成 `all`，
 * 否则前端拼错参数会得到"看起来正常"的全量目录。词表来自 shared 的
 * `ADMIN_ENTITY_KIND_FILTERS`（与响应契约同源，禁止另起字面量）。
 *
 * 默认值用属性初始化器（`transform: true` 下缺省键保留初始化值）；service 侧仍按
 * `kind ?? 'all'` / `page ?? 1` / `pageSize ?? 20` 兜底，供绕过 ValidationPipe 的
 * 直接调用者（测试、内部调用）使用（铁律 #21 双层校验）。
 */
export class AdminEntityQueryDto {
  /** 类型筛选：all（默认）/ human / agent */
  @IsOptional()
  @IsIn([...ADMIN_ENTITY_KIND_FILTERS])
  @ApiPropertyOptional({
    description: 'Entity kind filter: all (default) | human | agent',
    enum: [...ADMIN_ENTITY_KIND_FILTERS],
    example: 'all',
  })
  kind?: AdminEntityKindFilter = 'all';

  /** 搜索关键词（human 搜 display_name/email/username；agent 搜 name/description） */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @ApiPropertyOptional({
    description:
      'Search keyword; human matches name/email/username, agent matches name/description',
    example: 'kimi',
  })
  q?: string;

  /** 限定某人名下的 Agent，列表和分类计数共用这个范围。 */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({
    description: 'Owner UUID; only agents belonging to this owner are included',
    format: 'uuid',
  })
  ownerId?: string;

  /** 页码，>= 1，默认 1 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({ description: 'Page number, starting from 1', example: 1 })
  page?: number = 1;

  /** 每页条数，1~100，默认 20 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @ApiPropertyOptional({ description: 'Items per page, max 100', example: 20 })
  pageSize?: number = 20;
}
