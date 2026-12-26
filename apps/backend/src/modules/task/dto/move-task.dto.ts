/**
 * AGENT-CODE-HOOK | docs/api-definition.md §7.9；plans/board-large-scale-ux.md §5。
 * Position/order are legacy absolute indices; anchors/end are mutually exclusive placement modes.
 * Validate optional anchors when present, including null, before the service resolves UUID identity.
 */
import { IsUUID, IsOptional, IsInt, Min, IsBoolean, ValidateIf } from 'class-validator';
import { MoveTaskInput } from '@agent-chamber/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class MoveTaskDto implements MoveTaskInput {
  @IsUUID()
  @ApiProperty({ description: 'List ID', example: '550e8400-e29b-41d4-a716-446655440004' })
  listId: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @ApiPropertyOptional({ description: 'Sort position', example: 1 })
  order?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @ApiPropertyOptional({ description: 'Position order', example: 1 })
  position?: number;

  /** Stable task anchor in the target column; placement modes are checked by taskPlacement. */
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsUUID()
  @ApiPropertyOptional({ description: 'Place before this task UUID in the target column' })
  beforeTaskId?: string;

  /** Stable task anchor in the target column; not an index in a filtered page. */
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsUUID()
  @ApiPropertyOptional({ description: 'Place after this task UUID in the target column' })
  afterTaskId?: string;

  /** True explicitly chooses the real column end rather than the last loaded card. */
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({ description: 'Append to the end of the complete target column' })
  appendToEnd?: boolean;
}
