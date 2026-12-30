import {
  IsString,
  IsOptional,
  IsUUID,
  IsEnum,
  IsArray,
  NotEquals,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  Visibility,
  UpdateBoardInput,
  BOARD_DESCRIPTION_MAX_LENGTH,
  SYSTEM_ACTOR_ID,
} from '@agent-chamber/shared';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateBoardDto implements UpdateBoardInput {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @ApiPropertyOptional({ description: 'Name', example: 'TestAgent' })
  name?: string;

  // description=null 必须 400（不能落库/触发 length 异常）；用 ValidateIf 而非 IsOptional
  @ValidateIf((o: UpdateBoardDto) => o.description !== undefined)
  @IsString()
  // v1.41 项目图例：description 升格为 board 图例（长 markdown，随 digest 全量送达），cap 20000
  @MaxLength(BOARD_DESCRIPTION_MAX_LENGTH)
  @ApiPropertyOptional({ description: 'Description', example: 'A description' })
  description?: string;

  @ValidateIf(
    (o: UpdateBoardDto) => o.description !== undefined || o.expectedDescriptionHash !== undefined,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @ApiPropertyOptional({
    description:
      'REQUIRED when description is present: descriptionHash from GET /boards/:id or digest. ' +
      'Missing → 400; mismatch → 409 with currentDescriptionHash. Must not be sent without description.',
    example: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  })
  expectedDescriptionHash?: string;

  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ description: 'Topic ID', example: '550e8400-e29b-41d4-a716-446655440005' })
  topicId?: string;

  @IsOptional()
  @IsEnum(Visibility)
  @ApiPropertyOptional({
    enum: Object.values(Visibility),
    description: 'Visibility, one of: open (public), private',
    example: Visibility.OPEN,
  })
  visibility?: Visibility;

  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  @NotEquals(SYSTEM_ACTOR_ID, { each: true })
  @ApiPropertyOptional({
    description: 'Replace invited agents. Preserve human members, editors and the creator.',
    example: ['550e8400-e29b-41d4-a716-446655440000'],
  })
  invitedAgentIds?: string[];
}
