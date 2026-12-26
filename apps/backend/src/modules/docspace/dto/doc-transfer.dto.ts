/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 持久传输 HTTP 输入边界。
 * [代码职责] 只校验格式；当前权限、文件字节和状态由服务校验。
 * [权威文档] 线上 Agent Chamber plans/docspace-unified-zip.md §3；docs/api-definition.md §16。
 * [关键不变量] 原始分片是 Readable；不使用整包 JSON/raw parser。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';

export class CreateDocExportDto {
  /** Stable actor-scoped request identity. */
  @ApiProperty({ maxLength: 64 })
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,64}$/)
  clientRequestId: string;
}

export class CreateDocImportDto extends CreateDocExportDto {
  /** Display name chooses the ZIP or historical JSON validator, never a filesystem path. */
  @ApiProperty({ maxLength: 255 })
  @IsString()
  @MaxLength(255)
  @Matches(/\.(zip|json)$/i)
  fileName: string;

  /** Declared total must equal actual registered upload bytes before assembly. */
  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  sizeBytes: number;
}

export class ConfirmDocTransferDto {
  /** Privileged opt-in; omission freezes false. */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  overwriteSpaceMeta?: boolean;
}

export class QueryDocTransferItemsDto {
  /** One-based page. */
  @ApiPropertyOptional({ type: Number, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;
  /** Bounded page size; no parent item arrays. */
  @ApiPropertyOptional({ type: Number, default: 50, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 50;
  /** Optional receipt outcome filter. */
  @ApiPropertyOptional({ enum: ['pending', 'succeeded', 'failed', 'skipped'] })
  @IsOptional()
  @IsIn(['pending', 'succeeded', 'failed', 'skipped'])
  status?: string;
}
