/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - `GET /admin/entities`：admin-only 的统一实体目录（人类 + Agent），
 *     Web Next `/users` 的 Tabs / 搜索 / 分页数据源。
 *
 * [代码职责]
 *   - 薄控制器：只挂认证+角色守卫、声明查询参数与响应，业务在 AdminEntityService。
 *
 * [权威文档]
 *   - 主文档: docs/api-definition.md §4.7 — 目录分页与同口径详情
 *   - 契约: packages/shared/src/dto/admin-entity-response.dto.ts — 响应字段单一事实源
 *
 * [关键不变量]
 *   - 必须是**方法级** `@UseGuards(JwtAuthGuard, RolesGuard)` + `@Roles(UserRole.ADMIN)`，
 *     与 AdminUserController 的 GET 同形；test/guard-mount.e2e-spec.ts 会按真实源码
 *     断言 `@Roles` 恰好为 `[ADMIN]` 且 403 来自 RolesGuard。
 *   - 查询参数经 AdminEntityQueryDto 校验（kind 词表 / q ≤ 200 / pageSize ≤ 100）；
 *     不要改回裸 `@Query() string` 形态，否则非法 kind 会被静默当成 all。
 *
 * [关联代码]
 *   - admin-entity.service.ts — 行集谓词、批量取数、白名单投影
 *   - dto/admin-entity-query.dto.ts — 参数校验与默认值
 *   - test/admin-entities.e2e-spec.ts / test/guard-mount.e2e-spec.ts — 真实路由验证
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认权限与响应合同
 *   □ 新增参数/字段时同步 DTO、service 与真 PG e2e
 * =============================================================================
 */
import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ADMIN_ENTITY_KIND_FILTERS, UserRole } from '@agent-chamber/shared';
import { AdminEntityService } from './admin-entity.service';
import { AdminEntityQueryDto } from './dto/admin-entity-query.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';

@ApiTags('Admin Entities')
@Controller('admin/entities')
export class AdminEntityController {
  constructor(private readonly adminEntityService: AdminEntityService) {}

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'List humans and agents as one directory (admin only)',
    description:
      'Paginated directory of real actors (human + agent) with a single stable order ' +
      '(`createdAt DESC, id DESC`). `kind` filters the page, `q` searches kind-specific fields, ' +
      'and `kindCounts` always reports all three counts with the same `q` and `ownerId` scope. ' +
      'Excludes SYSTEM actors, soft-deleted actors and actors whose type/profile rows do not pair. ' +
      'Never returns API key material, prompts, model config, webhook config or rate limits. ' +
      'Only accessible by ADMIN.',
  })
  @ApiQuery({
    name: 'kind',
    required: false,
    enum: [...ADMIN_ENTITY_KIND_FILTERS],
    description: 'Entity kind filter: all (default) | human | agent',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Search keyword (max 200); human: name/email/username, agent: name/description',
    type: String,
  })
  @ApiQuery({
    name: 'ownerId',
    required: false,
    schema: { type: 'string', format: 'uuid' },
    description: 'Only agents owned by this human',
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
  @ApiResponse({ status: 200, description: 'Paginated entity directory with kindCounts' })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (kind / q / ownerId / page / pageSize)',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — admin only' })
  async list(@Query() query: AdminEntityQueryDto) {
    return this.adminEntityService.list(query);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Read one directory entity using the list field allowlist (admin only)',
  })
  @ApiResponse({ status: 200, description: 'One directory item (human or agent)' })
  @ApiResponse({ status: 400, description: 'Invalid entity UUID' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — admin only' })
  @ApiResponse({ status: 404, description: 'Entity is missing or excluded from the directory' })
  async detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminEntityService.detail(id);
  }
}
