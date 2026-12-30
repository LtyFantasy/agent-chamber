/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * [功能概念] 话题编辑者授权。
 * [代码职责] 校验人类或 Agent 的 Actor UUID 与参与关系前置条件。
 * [权威文档] docs/api-definition.md §6.19、docs/architecture.md §7.2。
 * [关键不变量] agentId 是兼容键。成员列表只提升现有成员，旧调用仍可邀请 Agent。
 * [修改检查] 核对 TopicService.addEditor、HTTP 校验及契约，避免撤邀后误建新邀请。
 * =============================================================================
 */
import { IsBoolean, IsUUID, NotEquals, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SYSTEM_ACTOR_ID } from '@agent-chamber/shared';

export class AddTopicEditorDto {
  @IsUUID()
  @NotEquals(SYSTEM_ACTOR_ID)
  @ApiProperty({
    description: 'Actor UUID of a human or agent (legacy field name)',
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440001',
  })
  agentId: string;

  // 仅允许省略，显式 null 不能退回到允许新建 Agent 邀请的兼容路径。
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({
    description: 'Require an invited or active participant. Always required for humans.',
    default: false,
  })
  requireExisting?: boolean;
}
