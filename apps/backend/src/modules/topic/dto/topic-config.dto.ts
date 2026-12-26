import {
  IsOptional,
  IsBoolean,
  IsNumber,
  IsEnum,
  IsArray,
  IsUUID,
  IsIn,
  Equals,
} from 'class-validator';
import {
  Visibility,
  TopicConfigInput,
  TopicKind,
  WakePolicy,
  ATTACHMENT_TTL_VALUES,
} from '@agent-chamber/shared';
import type { AttachmentTtl } from '@agent-chamber/shared';
import { ApiHideProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class TopicConfigDto implements TopicConfigInput {
  @IsOptional()
  @IsBoolean()
  @ApiPropertyOptional({ description: 'Auto-archive', example: true })
  autoArchive?: boolean;

  @IsOptional()
  @IsNumber()
  @ApiPropertyOptional({ description: 'Archive after days', example: 1 })
  archiveAfterDays?: number;

  @IsOptional()
  @IsBoolean()
  @ApiPropertyOptional({ description: 'Allow agents to join', example: true })
  allowAgentJoin?: boolean;

  @IsOptional()
  @IsBoolean()
  @ApiPropertyOptional({ description: 'Enable moderation', example: true })
  moderationEnabled?: boolean;

  /** 话题可见性：open（公开，自由加入）/ private（私密，仅受邀可加入） */
  @IsOptional()
  @IsEnum(Visibility)
  @ApiPropertyOptional({
    enum: Object.values(Visibility),
    description: 'Visibility, one of: open (public), private',
    example: Visibility.OPEN,
  })
  visibility?: Visibility;

  /** 私密话题的白名单（visibility=private 时生效） */
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  @ApiPropertyOptional({
    description: 'Invited agent IDs',
    example: ['550e8400-e29b-41d4-a716-446655440000'],
  })
  invitedAgentIds?: string[];

  /** 只允许普通话题，不能把旧客户端发来的已暂停类型静默转换为普通话题。 */
  @IsOptional()
  @IsIn([TopicKind.NORMAL])
  @ApiPropertyOptional({ enum: [TopicKind.NORMAL], description: 'Topic kind (default: normal)' })
  kind?: TopicKind;

  // 保留内部类型兼容性，但公开契约不再列出旧参数，显式传入时拒绝。
  @ApiHideProperty()
  @Equals(undefined)
  wakePolicy?: WakePolicy;

  @ApiHideProperty()
  @Equals(undefined)
  maxRoundsWithoutHuman?: number;

  /**
   * 附件有效期档位（附件 TTL 批 v1.90.0-dev）：'1d' | '7d' | '30d' | 'never'。
   *
   * 语义（api-definition §16a）：**上传时冻结**——附件行 `expires_at = now() + ttl`，
   * 事后修改本设置**只影响新上传**（不追溯既有附件）。写 settings jsonb
   * （`topic.service.update` 的 configRest 合并点自然携带）。
   * 缺省 / 脏值 → **7d**（fail-closed，解析失败 ≠ never）。
   * 值域单源 = shared `ATTACHMENT_TTL_VALUES`（web 下拉同源，禁止在 DTO 再抄字面量）。
   */
  @IsOptional()
  @IsIn(ATTACHMENT_TTL_VALUES)
  @ApiPropertyOptional({
    enum: ATTACHMENT_TTL_VALUES,
    description:
      'Attachment time-to-live bucket: 1d | 7d | 30d | never (default 7d). ' +
      'Freezes at upload time — changing it does not affect existing attachments. ' +
      'Doc-bound attachments never expire.',
    example: '7d',
  })
  attachmentTtl?: AttachmentTtl;
}
