import { IsUUID, NotEquals } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { SpaceMemberInput, SYSTEM_ACTOR_ID } from '@agent-chamber/shared';

export class InviteDocSpaceAgentDto implements SpaceMemberInput {
  @IsUUID()
  @NotEquals(SYSTEM_ACTOR_ID)
  @ApiProperty({
    description: 'Actor UUID of a human or agent (legacy field name)',
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440001',
  })
  agentId: string;
}
