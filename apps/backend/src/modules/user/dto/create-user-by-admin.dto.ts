/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 管理员创建用户
 * [代码职责] 必填字段、角色枚举与 OpenAPI 请求约束。
 * [权威文档] docs/api-definition.md §4.4 POST /admin/users
 * [关键不变量] 缺省角色由 UserService.createByAdmin 设为 EDITOR，ADMIN 受唯一约束。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图
 *   □ 核对关键不变量与关联代码
 *   □ 合同或归属变化时同步 AGENT-DOC-HOOK
 *   □ 缺陷修复先分析根因、影响面，再补回归与验证
 * =============================================================================
 */
import { IsEmail, IsString, IsEnum, MinLength, MaxLength, IsOptional } from 'class-validator';
import { UserRole } from '@agent-chamber/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * 管理员创建用户的请求 DTO
 */
export class CreateUserByAdminDto {
  /** 用户邮箱 */
  @IsEmail()
  @ApiProperty({ description: 'Email address', example: 'user@example.com' })
  email: string;

  /** 用户显示名称 */
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @ApiProperty({ description: 'Display name', minLength: 1, maxLength: 100, example: 'New User' })
  name: string;

  /** 初始密码 */
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  @ApiProperty({
    description: 'Initial password',
    minLength: 8,
    maxLength: 128,
    example: 'SecurePass123!',
  })
  password: string;

  /** 用户角色，默认为 EDITOR */
  @IsOptional()
  @IsEnum(UserRole)
  @ApiPropertyOptional({
    enum: Object.values(UserRole),
    description: 'Defaults to editor. Only one admin may exist.',
    default: UserRole.EDITOR,
    example: UserRole.EDITOR,
  })
  role?: UserRole;
}
