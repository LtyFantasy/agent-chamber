import { IsUUID } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { SpaceMemberInput } from '@agent-chamber/shared';

export class UninviteDocSpaceAgentDto implements SpaceMemberInput {
  @IsUUID()
  @ApiProperty({
    description: 'Actor UUID of a human or agent (legacy field name)',
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440001',
  })
  agentId: string;
}
