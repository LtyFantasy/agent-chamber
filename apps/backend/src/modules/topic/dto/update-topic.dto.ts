/**
 * AGENT-CODE-HOOK | 修改本文件前必读
 * [功能概念] 话题编辑与状态请求。
 * [代码职责] 区分未提供状态和无效状态，枚举以 shared 为准。
 * [关键不变量] 显式 null 不代表缺省。合法枚举之间的流转交给服务层在行锁内判断。
 * [关联代码] topic.controller.ts update、topic.service.ts applyStatusChange。
 * [权威文档] docs/api-definition.md §6.4，docs/architecture.md §3.2.2。
 * [修改检查] 核对未传、显式 null、非法枚举、结构字段授权和状态矩阵，同步上述契约。
 */
import {
  IsString,
  IsOptional,
  IsArray,
  IsEnum,
  ValidateNested,
  MaxLength,
  IsUUID,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Visibility, TopicStatus, UpdateTopicInput } from '@agent-chamber/shared';
import { AgendaItemDto } from './agenda-item.dto';
import { TopicConfigDto } from './topic-config.dto';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateTopicDto implements UpdateTopicInput {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @ApiPropertyOptional({ description: 'Title', example: 'Example title' })
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @ApiPropertyOptional({ description: 'Description', example: 'A description' })
  description?: string;

  // 显式 null 先走控制器的结构字段授权，获授权后仍按格式错误拒绝。
  @IsOptional()
  @IsEnum(TopicStatus)
  @ApiPropertyOptional({
    enum: Object.values(TopicStatus),
    description: 'Topic status, one of: open, active, paused, closed, archived',
    example: TopicStatus.ACTIVE,
  })
  status?: TopicStatus;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AgendaItemDto)
  @ApiPropertyOptional({ description: 'Agenda items', example: ['Agenda Item 1', 'Agenda Item 2'] })
  agenda?: AgendaItemDto[];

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
  @ApiPropertyOptional({
    description: 'Invited agent IDs',
    example: ['550e8400-e29b-41d4-a716-446655440000'],
  })
  invitedAgentIds?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => TopicConfigDto)
  @ApiPropertyOptional({ description: 'Configuration', example: { visibility: 'open' } })
  config?: TopicConfigDto;
}
