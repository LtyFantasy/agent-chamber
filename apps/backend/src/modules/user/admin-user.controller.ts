/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 用户管理 API
 * [代码职责] 绑定管理员权限、请求校验与响应状态。
 * [权威文档] docs/api-definition.md §4.3–4.6，尤其 §4.4 POST /admin/users
 * [关键不变量] 保留操作者身份、管理员唯一性与资源冲突的 409 语义。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图
 *   □ 核对关键不变量与关联代码
 *   □ 合同或归属变化时同步 AGENT-DOC-HOOK
 *   □ 缺陷修复先分析根因、影响面，再补回归与验证
 * =============================================================================
 */
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiParam, ApiResponse } from '@nestjs/swagger';
import { UserService } from './user.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '@agent-chamber/shared';
import { CreateUserByAdminDto, UpdateUserByAdminDto } from './dto';

@ApiTags('Admin Users')
@Controller('admin/users')
export class AdminUserController {
  constructor(private readonly userService: UserService) {}

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'List all users (admin only)',
    description:
      'Returns a paginated list of all users except soft-deleted ones (soft deletion lives on the actor row). Supports keyword search via `q`. Only accessible by ADMIN.',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    description: 'Page number (default: 1)',
    type: Number,
  })
  @ApiQuery({
    name: 'pageSize',
    required: false,
    description: 'Items per page, max 100 (default: 20)',
    type: Number,
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Search keyword for email or display name',
    type: String,
  })
  @ApiResponse({ status: 200, description: 'Paginated user list' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — admin only' })
  async findAll(
    @Query() query: { page?: string | number; pageSize?: string | number; q?: string },
  ) {
    return this.userService.findAll(query);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Create user by admin',
    description: 'Creates a new user account with specified role. Only accessible by ADMIN.',
  })
  @ApiResponse({ status: 201, description: 'User created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid email, name, password or role' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — admin only' })
  @ApiResponse({ status: 409, description: 'Email already registered or admin already exists' })
  async createByAdmin(
    @Body() dto: CreateUserByAdminDto,
    @CurrentUser('userId') currentAdminId: string,
  ) {
    // 审计 actor=操作 admin（决策 8，从 controller 传入 service）
    return this.userService.createByAdmin(dto, currentAdminId);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Update user by admin',
    description:
      "Updates a user's profile, role, or status. Admin cannot downgrade or delete themselves. Only accessible by ADMIN.",
  })
  @ApiParam({ name: 'id', description: 'Target user ID', type: String })
  @ApiResponse({ status: 200, description: 'User updated successfully' })
  @ApiResponse({ status: 400, description: 'Cannot downgrade yourself' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — admin only' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'An admin already exists' })
  async updateByAdmin(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserByAdminDto,
    @CurrentUser('userId') currentAdminId: string,
  ) {
    return this.userService.updateByAdmin(id, dto, currentAdminId);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Delete user by admin (soft delete)',
    description:
      'Soft-deletes a user account. Admin cannot delete themselves. Only accessible by ADMIN.',
  })
  @ApiParam({ name: 'id', description: 'Target user ID', type: String })
  @ApiResponse({ status: 200, description: 'User deleted successfully' })
  @ApiResponse({ status: 400, description: 'Cannot delete yourself' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — admin only' })
  @ApiResponse({ status: 404, description: 'User not found' })
  async deleteByAdmin(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') currentAdminId: string,
  ) {
    return this.userService.deleteByAdmin(id, currentAdminId);
  }
}
