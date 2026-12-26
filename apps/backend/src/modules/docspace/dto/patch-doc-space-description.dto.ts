/**
 * AGENT-CODE-HOOK | 修改本文件前必读
 * [功能概念] DocSpace 图例窄写，全文与唯一片段替换互斥。
 * [代码职责] 校验字段格式与条件必填，混传、权限及并发检查归 service。
 * [权威文档] 线上 docs/api-definition.md §16.4、§16.8
 * [关键不变量] null 只允许用于全文清空。不得 trim 片段，空 newString 表示删除。
 * [关联代码] ../docspace-description.service.ts、packages/platform-mcp/src/tools/patch-doc-space-description.ts
 * [铁律关联] #17 #20 #21
 * [修改检查] □ 同步 shared 输入类型、工具 schema 和 HTTP 双模式测试
 */
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, Length, Matches, MaxLength, NotContains, ValidateIf } from 'class-validator';
import {
  DOC_SPACE_DESCRIPTION_MAX_LENGTH,
  type PatchDocSpaceDescriptionInput,
} from '@agent-chamber/shared';

export class PatchDocSpaceDescriptionDto implements PatchDocSpaceDescriptionInput {
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Full text or null to clear. Requires expectedDescriptionHash.',
    minLength: 1,
    maxLength: DOC_SPACE_DESCRIPTION_MAX_LENGTH,
  })
  @ValidateIf((o: PatchDocSpaceDescriptionDto) => o.description != null)
  @IsString()
  @NotContains('\0')
  @Length(1, DOC_SPACE_DESCRIPTION_MAX_LENGTH)
  description?: string | null;

  @ApiPropertyOptional({ description: 'Exact, non-empty, unique substring. Pair with newString.' })
  @ValidateIf((o: PatchDocSpaceDescriptionDto) => o.description === undefined)
  @IsString()
  @NotContains('\0')
  @Length(1, DOC_SPACE_DESCRIPTION_MAX_LENGTH)
  oldString?: string;

  @ApiPropertyOptional({
    description: 'Literal replacement. Empty string removes the matching fragment.',
  })
  @ValidateIf((o: PatchDocSpaceDescriptionDto) => o.description === undefined)
  @IsString()
  @NotContains('\0')
  @MaxLength(DOC_SPACE_DESCRIPTION_MAX_LENGTH)
  newString?: string;

  @ApiPropertyOptional({
    description:
      'Lowercase SHA-256 from get_docs_overview. Required for full text, optional for a fragment.',
  })
  @ValidateIf(
    (o: PatchDocSpaceDescriptionDto) =>
      o.description !== undefined || o.expectedDescriptionHash !== undefined,
  )
  @Matches(/^[0-9a-f]{64}$/)
  expectedDescriptionHash?: string;

  @ApiPropertyOptional({
    description: 'Retry key scoped to the actor. Reuse only with identical input.',
  })
  @ValidateIf((o: PatchDocSpaceDescriptionDto) => o.clientRequestId !== undefined)
  @IsString()
  @NotContains('\0')
  @Length(1, 64)
  clientRequestId?: string;
}
