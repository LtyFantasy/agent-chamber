/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * [功能概念] 话题编辑者降级。
 * [代码职责] 校验兼容键 agentId，目标可为人类或 Agent。
 * [权威文档] docs/api-definition.md §6.20、docs/architecture.md §7.2。
 * [关键不变量] 允许清理已退出或已软删除的编辑者角色，不改变参与状态。
 * [修改检查] 核对 TopicService.removeEditor、HTTP 校验及契约，覆盖历史人类编辑者。
 * =============================================================================
 */
import { IsUUID, NotEquals } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { SYSTEM_ACTOR_ID } from '@agent-chamber/shared';

export class RemoveTopicEditorDto {
  @IsUUID()
  @NotEquals(SYSTEM_ACTOR_ID)
  @ApiProperty({
    description: 'Actor UUID of a human or agent (legacy field name)',
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440001',
  })
  agentId: string;
}
