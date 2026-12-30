/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace资源业务与持久传输内部写面。
 * [代码职责] 保留普通API，transfer内部入口使用同一fenced manager。
 * [权威文档] 线上 docs/api-definition.md §16.4、§16.8（DocSpace 图例窄写与概览 hash）。
 *        成员管理见 docs/api-definition.md §16.6 和 docs/architecture.md §7.2。
 * [传输文档]
 *   - 线上 Agent Chamber docs/modules/docspace-transfer.md；plans/docspace-unified-zip.md v1.1。
 * [设计文档]
 *   - 主文档: docs/architecture.md §3.2 (DocSpace 模块)
 *   - 补充: plan §4.3 (W2 空间/分类/成员 API)
 *   - 活动日志插桩: plan shadowcat-sunspot-catwoman.md Phase 2（space/member 写操作
 *     controller 层插桩决策 2——service 方法均无 actor 参数且仅 controller 调用；
 *     createCategory 在 service 层（importBundle 内部调用）；importBundle 不单独记
 *     （批量回导，构成写各自落行）；entityType=doc_space/doc_space_member）
 *
 * [踩坑索引] OWNER-PROXY(creator硬校验+owner代理) DOCSPACE-PERM(update字段级分权+creator转让)
 *
 * [铁律关联] #17(测试契约) #18(不变量检查) #4(文档优先) #21(双层校验) #22(findOne必须判空)
 *
 *   OWNER-PROXY: v1.37 creator 硬校验（delete/invite/uninvite/add-editor/remove-editor/
 *       transfer-creator）扩展 owner 代理判定（isCreatorOf），人类 owner 对其 agent 创建的
 *       space 视同 creator 全通。
 *   DOCSPACE-PERM: v1.45 update() 不再是纯 creator-only——字段级分权：内容字段
 *       （name/description/overviewFilter）走 policy write（editor 可），结构字段
 *       （visibility/topicId/boardId）creator-only。结构字段存在性判断必须 `!== undefined`
 *       （显式 null = 解绑语义也算出现），403 消息列出具体字段名（R1）。
 *       新端点 POST :id/transfer-creator（creator-only，干净交接，见 service 注释）。
 *   VALIDATION-400: 互斥参数同传（topicId+boardId）是请求格式错误，必须 400
 *       VALIDATION_ERROR——历史上本文件误用 403 Forbidden + RESOURCE_CONFLICT
 *       （2026-08-09 修复 edad7a9）。403 只留给真实权限拒绝。
 *
 * [修改检查]
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #12）
 *   □ 如需修复 bug，先执行完整的根因分析流程（影响面评估 → 测试覆盖 → 验证）
 * =============================================================================
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  ParseBoolPipe,
  ForbiddenException,
  BadRequestException,
  HttpCode,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiParam, ApiResponse } from '@nestjs/swagger';
import { PatchDocSpaceDescriptionDto } from './dto/patch-doc-space-description.dto';
import { DocSpaceService } from './docspace.service';
import { DocSpaceDescriptionService } from './docspace-description.service';
import { DocBundleService } from './doc-bundle.service';
import { PermissionService } from '../../common/services/permission.service';
import { OwnerProxyService } from '../../common/services/owner-proxy.service';
import { BoardService } from '../board/board.service';
import { CurrentActor } from '../../common/decorators/current-actor.decorator';
import { UnifiedActor } from '../../common/types/actor.types';
import {
  CreateDocSpaceDto,
  UpdateDocSpaceDto,
  QueryDocSpaceDto,
  CreateDocCategoryDto,
  InviteDocSpaceAgentDto,
  UninviteDocSpaceAgentDto,
  AddDocSpaceEditorDto,
  RemoveDocSpaceEditorDto,
  TransferCreatorDto,
  DocOverviewQueryDto,
  RepoManifestDto,
  ImportDocBundleDto,
  ExportBundleQueryDto,
} from './dto';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { DocSpace } from '../../database/entities/doc-space.entity';
import { ErrorCode, UserRole, AuditAction } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { AUDIT_ENTITY_TYPE } from '../audit/audit-constants';

@ApiTags('DocSpaces')
@Controller('doc-spaces')
export class DocSpaceController {
  constructor(
    private readonly docSpaceService: DocSpaceService,
    private readonly descriptions: DocSpaceDescriptionService,
    private readonly docBundleService: DocBundleService,
    private readonly boardService: BoardService,
    private readonly permService: PermissionService,
    private readonly ownerProxy: OwnerProxyService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * 判定 actor 是否空间创建者（v1.37 owner 代理：人类 owner 对其 agent 创建的
   * space 视同 creator，读/写/删/成员管理全通）
   */
  private async isCreatorOf(space: DocSpace, actor: UnifiedActor | null): Promise<boolean> {
    if (!actor) return false;
    if (space.creatorId === actor.id) return true;
    return this.ownerProxy.isOwnerProxy(space.creatorId, actor);
  }

  // ─── Space CRUD ─────────────────────────────────────────────

  @UseGuards(JwtOrApiKeyGuard)
  @Post()
  @ApiOperation({
    summary: 'Create a DocSpace',
    description:
      'Create a new DocSpace. topicId and boardId are mutually exclusive (provide at most one). ' +
      'If boardId is given, the actor must have read access to the board.',
  })
  @ApiResponse({ status: 201, description: 'DocSpace created successfully' })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (e.g. both topicId and boardId provided)',
  })
  async create(@CurrentActor() actor: UnifiedActor, @Body() dto: CreateDocSpaceDto) {
    // Mutual exclusivity check (validation layer only catches both via class-validator;
    // service also guards, but controller-level check gives nicer error for edge case)
    if (dto.topicId && dto.boardId) {
      throw new BadRequestException({
        message: 'topicId and boardId are mutually exclusive',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    // If boardId is provided, verify board exists + actor has read access
    if (dto.boardId) {
      const board = await this.boardService.findById(dto.boardId);
      await this.permService.ensureCan(board, actor, 'read');
    }

    const result = await this.docSpaceService.create(actor, dto);
    // 审计（Phase 2）：CREATE + doc_space；controller 层（create 无 actor 参数，
    // 决策 2）；newData 白名单 {spaceId, name}（决策 6——description/settings 不入）
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE,
      entityId: result.id,
      actorId: actor.id,
      newData: { spaceId: result.id, name: result.name },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Get()
  @ApiOperation({
    summary: 'List DocSpaces',
    description: 'List all DocSpaces with pagination and optional boardId/topicId filter.',
  })
  @ApiQuery({ name: 'page', required: false, description: 'Page number', type: Number })
  @ApiQuery({
    name: 'pageSize',
    required: false,
    description: 'Items per page (max 100)',
    type: Number,
  })
  @ApiQuery({
    name: 'boardId',
    required: false,
    description: 'Filter by bound board ID',
    type: String,
  })
  @ApiQuery({
    name: 'topicId',
    required: false,
    description: 'Filter by bound topic ID',
    type: String,
  })
  @ApiResponse({ status: 200, description: 'DocSpaces list returned successfully' })
  async findAll(@Query() query: QueryDocSpaceDto, @CurrentActor() actor: UnifiedActor) {
    return this.docSpaceService.findAll(query, actor);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Get(':id')
  @ApiOperation({
    summary: 'Get DocSpace detail',
    description:
      'Get DocSpace details by ID including members, categories, binding info, and docCount. ' +
      'Private spaces return 404 for unauthorized actors.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 200, description: 'DocSpace details returned successfully' })
  async findOne(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const space = await this.docSpaceService.findById(id);
    await this.permService.ensureCan(space, actor, 'read');
    return this.docSpaceService.enrich(space);
  }

  /** 线上 docs/api-definition.md §16.4。权限与幂等均在服务内使用同一写事务。 */
  @UseGuards(JwtOrApiKeyGuard)
  @Patch(':id/description')
  @ApiOperation({
    summary: 'Patch only the DocSpace legend',
    description:
      'Requires space write access. Provide either description (null clears) with expectedDescriptionHash from the overview, or oldString + newString for one literal match. An optional clientRequestId allows safe retries.',
  })
  @ApiParam({ name: 'id', type: String, description: 'DocSpace ID (UUID)' })
  @ApiResponse({
    status: 200,
    description: 'spaceId, description, descriptionHash, updatedAt and optional idempotentReplay',
  })
  @ApiResponse({ status: 400, description: 'Invalid fields, mode or length' })
  @ApiResponse({ status: 403, description: 'Space write access required' })
  @ApiResponse({ status: 404, description: 'Space or fragment not found' })
  @ApiResponse({ status: 409, description: 'Stale hash, ambiguous match or request key conflict' })
  async patchDescription(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PatchDocSpaceDescriptionDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const result = await this.descriptions.patch(id, dto, actor);
    // 沿用空间 UPDATE 审计白名单，正文与重放均不记入。
    if (!result.idempotentReplay) {
      await this.auditService.log({
        action: AuditAction.UPDATE,
        entityType: AUDIT_ENTITY_TYPE.DOC_SPACE,
        entityId: id,
        actorId: actor.id,
        newData: { spaceId: id },
        source: 'api',
      });
    }
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Patch(':id')
  @ApiOperation({
    summary: 'Update DocSpace',
    description:
      'Update DocSpace by ID. Field-level permission split (v1.45 DOCSPACE-PERM): ' +
      'content fields (name/description/overviewFilter) require write access ' +
      '(creator, editor, owner-proxy, or admin); structural fields ' +
      '(visibility/topicId/boardId) require creator (or admin). ' +
      'An editor request containing any structural field is rejected as a whole (403) ' +
      '— no partial application.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 200, description: 'DocSpace updated successfully' })
  @ApiResponse({
    status: 403,
    description: 'Structural fields require creator permission (PERMISSION_DENIED)',
  })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDocSpaceDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    const isAdmin = actor?.role === UserRole.ADMIN;

    // 字段级分权（D1）：内容字段（name/description/overviewFilter）走 policy write——
    // permService.ensureCan 全覆盖 creator/editor/owner-proxy/admin，不自造 isCreatorOrEditor
    // 判断（实现收敛）；结构字段（visibility/topicId/boardId）creator-only。
    // ⚠️ 结构字段存在性必须 `!== undefined`（显式 null 也算「出现」= 解绑语义）——
    // truthy 判断会漏掉 { visibility: null } 解绑请求，让 editor 绕过结构字段检查。
    const hasStructural =
      dto.visibility !== undefined || dto.topicId !== undefined || dto.boardId !== undefined;
    if (hasStructural) {
      const isCreator = await this.isCreatorOf(space, actor);
      if (!isCreator && !isAdmin) {
        // R1：403 消息列出实际出现的结构字段名（editor 请求含任一结构字段 → 整体 403，不做部分应用），
        // agent 消费者可据消息自修正
        const presentStructural: string[] = [];
        if (dto.visibility !== undefined) presentStructural.push('visibility');
        if (dto.topicId !== undefined) presentStructural.push('topicId');
        if (dto.boardId !== undefined) presentStructural.push('boardId');
        throw new ForbiddenException({
          message: `Structural fields require creator permission: ${presentStructural.join(', ')}`,
          code: ErrorCode.PERMISSION_DENIED,
        });
      }
    } else {
      await this.permService.ensureCan(space, actor, 'write');
    }

    // If boardId is being set, validate board access
    if (dto.boardId) {
      const board = await this.boardService.findById(dto.boardId);
      await this.permService.ensureCan(board, actor, 'read');
    }

    const result = await this.docSpaceService.update(id, dto);
    // 审计（Phase 2）：UPDATE + doc_space；newData 白名单 {spaceId, name?}（决策 6
    // ——description/overviewFilter/settings 不入）
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE,
      entityId: id,
      actorId: actor.id,
      newData: {
        spaceId: id,
        ...(dto.name !== undefined && { name: dto.name }),
      },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Put(':id/repo-manifest')
  @ApiOperation({
    summary: 'Report repository file manifest',
    description:
      'Store the git ls-files manifest (HEAD sha + full relative path list) into ' +
      'doc_spaces.settings.repoManifest (v1.42 batch C2). Atomic jsonb_set merge — only the ' +
      'repoManifest key is touched; visibility and other settings keys are preserved. ' +
      'The only writer is scripts/sync-docs.mjs; route-health recheck consumes the manifest ' +
      'to cascade-check codeEntry existence. reportedAt is generated server-side.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 200, description: 'Repo manifest stored successfully' })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (files limit / absolute path / `..` segment)',
  })
  async updateRepoManifest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RepoManifestDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    await this.permService.ensureCan(space, actor, 'write');
    const result = await this.docSpaceService.updateRepoManifest(id, dto);
    // 审计（Phase 2）：UPDATE + doc_space（repo-manifest）；newData 白名单
    // {spaceId, name}（决策 6——manifest 文件清单不入，可能巨大）
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE,
      entityId: id,
      actorId: actor.id,
      newData: { spaceId: id, name: space.name },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Delete(':id')
  @ApiOperation({
    summary: 'Delete DocSpace',
    description:
      'Delete a DocSpace by ID. Only the creator can delete. Cascade soft-deletes all docs and sections. ' +
      'Returns docCount and linkedTaskCount for frontend confirmation.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 200, description: 'DocSpace deleted successfully with reference counts' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const space = await this.docSpaceService.findById(id);

    const isCreator = await this.isCreatorOf(space, actor);
    const isAdmin = actor?.role === UserRole.ADMIN;
    if (!isCreator && !isAdmin) {
      throw new ForbiddenException({
        message: 'Only the space creator can delete',
        code: ErrorCode.PERMISSION_DENIED,
      });
    }

    const result = await this.docSpaceService.remove(id, actor);
    // 审计（Phase 2）：DELETE + doc_space；newData 白名单 {spaceId, name}
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE,
      entityId: id,
      actorId: actor.id,
      newData: { spaceId: id, name: space.name },
      source: 'api',
    });
    return result;
  }

  // ─── Members ────────────────────────────────────────────────

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/invite-agent')
  @ApiOperation({
    summary: 'Invite a DocSpace member',
    description:
      'Invite a human or agent as a read-only member. Requires creator, owner proxy or admin.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 201, description: 'Member invited successfully' })
  async inviteAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InviteDocSpaceAgentDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    const isCreator = await this.isCreatorOf(space, actor);
    const isAdmin = actor?.role === UserRole.ADMIN;
    if (!isCreator && !isAdmin) {
      throw new ForbiddenException({
        message: 'Only space creator can manage members',
        code: ErrorCode.PERMISSION_DENIED,
      });
    }
    const result = await this.docSpaceService.inviteAgent(id, dto.agentId);
    // 审计（Phase 2）：CREATE + doc_space_member（invite-agent）；controller 层
    // （inviteAgent 无 actor 参数，决策 2）；newData {spaceId, actorId}
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE_MEMBER,
      entityId: dto.agentId,
      actorId: actor.id,
      newData: { spaceId: id, actorId: dto.agentId },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/uninvite-agent')
  @ApiOperation({
    summary: 'Remove a DocSpace member',
    description:
      'Remove a human or agent with the member role. Requires creator, owner proxy or admin.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 201, description: 'Member removed successfully' })
  async uninviteAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UninviteDocSpaceAgentDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    const isCreator = await this.isCreatorOf(space, actor);
    const isAdmin = actor?.role === UserRole.ADMIN;
    if (!isCreator && !isAdmin) {
      throw new ForbiddenException({
        message: 'Only space creator can manage members',
        code: ErrorCode.PERMISSION_DENIED,
      });
    }
    const result = await this.docSpaceService.uninviteAgent(id, dto.agentId);
    // 审计（Phase 2）：DELETE + doc_space_member（uninvite-agent）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE_MEMBER,
      entityId: dto.agentId,
      actorId: actor.id,
      newData: { spaceId: id, actorId: dto.agentId },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/add-editor')
  @ApiOperation({
    summary: 'Add editor to DocSpace',
    description: 'Grant a human or agent editor access. Requires creator, owner proxy or admin.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 201, description: 'Editor added successfully' })
  async addEditor(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddDocSpaceEditorDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    const isCreator = await this.isCreatorOf(space, actor);
    const isAdmin = actor?.role === UserRole.ADMIN;
    if (!isCreator && !isAdmin) {
      throw new ForbiddenException({
        message: 'Only space creator can manage editors',
        code: ErrorCode.PERMISSION_DENIED,
      });
    }
    const result = await this.docSpaceService.addEditor(id, dto.agentId);
    // 审计（Phase 2）：CREATE + doc_space_member（add-editor——新建 editor 行或
    // member→editor 升级均属「授予 editor 角色」写入）
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE_MEMBER,
      entityId: dto.agentId,
      actorId: actor.id,
      newData: { spaceId: id, actorId: dto.agentId },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/remove-editor')
  @ApiOperation({
    summary: 'Remove editor from DocSpace',
    description:
      'Demote a human or agent editor to read-only member. Requires creator, owner proxy or admin.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 201, description: 'Editor demoted to member' })
  async removeEditor(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RemoveDocSpaceEditorDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    const isCreator = await this.isCreatorOf(space, actor);
    const isAdmin = actor?.role === UserRole.ADMIN;
    if (!isCreator && !isAdmin) {
      throw new ForbiddenException({
        message: 'Only space creator can manage editors',
        code: ErrorCode.PERMISSION_DENIED,
      });
    }
    const result = await this.docSpaceService.removeEditor(id, dto.agentId);
    // 审计（Phase 2）：DELETE + doc_space_member（remove-editor）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE_MEMBER,
      entityId: dto.agentId,
      actorId: actor.id,
      newData: { spaceId: id, actorId: dto.agentId },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/transfer-creator')
  // 转让修改既有资源（非新建），语义上 200 而非 POST 默认 201（与 ApiResponse 对齐）
  @HttpCode(200)
  @ApiOperation({
    summary: 'Transfer DocSpace creator',
    description:
      'Transfer the creator role to another actor (human or agent, unified actors table). ' +
      'Creator-only (owner-proxy included). Clean handover: the old creator does not ' +
      'automatically receive any role (loses access to PRIVATE spaces); any existing ' +
      'member row of the new creator is removed (creator identity overrides membership). ' +
      'No event/audit is emitted (consistent with invite/add-editor).',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 200, description: 'Creator transferred successfully' })
  @ApiResponse({
    status: 403,
    description: 'Only the space creator can transfer (PERMISSION_DENIED)',
  })
  @ApiResponse({ status: 404, description: 'Target actor not found (ACTOR_NOT_FOUND)' })
  @ApiResponse({ status: 409, description: 'Target is already the creator (RESOURCE_CONFLICT)' })
  async transferCreator(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TransferCreatorDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);

    // Creator-only 闸门（owner-proxy 含内，照抄 inviteAgent 模式）
    const isCreator = await this.isCreatorOf(space, actor);
    const isAdmin = actor?.role === UserRole.ADMIN;
    if (!isCreator && !isAdmin) {
      throw new ForbiddenException({
        message: 'Only space creator can transfer the creator role',
        code: ErrorCode.PERMISSION_DENIED,
      });
    }

    const updated = await this.docSpaceService.transferCreator(id, dto.newCreatorId);
    // 审计（Phase 2）：UPDATE + doc_space（transfer-creator）；newData 白名单
    // {spaceId, newCreatorId}
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.DOC_SPACE,
      entityId: id,
      actorId: actor.id,
      newData: { spaceId: id, newCreatorId: dto.newCreatorId },
      source: 'api',
    });
    // 返回 enrich 后的 space（与 findOne 同款响应形状，前端 invalidate 后可直读）
    return this.docSpaceService.enrich(updated);
  }

  // ─── Categories ─────────────────────────────────────────────

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/categories')
  @ApiOperation({
    summary: 'Create a category',
    description: 'Create a category in a DocSpace. Requires write access (creator or editor).',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 201, description: 'Category created successfully' })
  @ApiResponse({ status: 409, description: 'Category slug already exists in this space' })
  async createCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateDocCategoryDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    await this.permService.ensureCan(space, actor, 'write');
    return this.docSpaceService.createCategory(id, dto);
  }

  // ─── Overview ───────────────────────────────────────────────

  @UseGuards(JwtOrApiKeyGuard)
  @Get(':id/overview')
  @ApiOperation({
    summary: 'Get DocSpace overview',
    description:
      'Return a compact overview map: categories (sorted by sortOrder) → docs[{path,title,summary,docType,tags,tokenEstimate}] ' +
      '+ uncategorized docs. Total token estimate is capped at ~20000 (overridable via maxTokens, 500–50000); ' +
      'if exceeded, truncation sets `truncated:true`. ' +
      'Always returns descriptionHash for PATCH /doc-spaces/:id/description, even if the legend is omitted. ' +
      'The response includes spaceDescription (space legend) in full by default; legend tokens are reported ' +
      'separately as legendTokenEstimate and do not consume the maxTokens budget (pass includeDescription=false to omit). ' +
      'Configurable filters (v1.38): type/excludeType/category/excludeCategory (comma-separated, include+exclude = ' +
      'include-then-exclude intersection), tag, pathPrefix, applySpaceDefaults=false ignores space-level default ' +
      'filters (settings.overviewFilter). Response echoes the effective filters as `appliedFilters`. ' +
      'Large-space slimming (v1.56): slim=true projects each doc to {path,title,summary,docType,tokenEstimate} ' +
      '(category grouping preserved); embedded routes are always navigation-projected ' +
      '(intent/category/primaryDocId/primaryHeadingPath/codeEntry/health.codeEntryStatus — full fields via ' +
      'GET /doc-spaces/:id/routes). ' +
      'Lean catalog mode (v1.66): catalog=true projects each doc to {path,title,tokenEstimate} and exempts doc ' +
      'entries from maxTokens truncation (directory completeness is the contract; docsReturned === docsTotal), ' +
      'composes orthogonally with the filters above, and wins over slim when both are passed.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiResponse({ status: 200, description: 'Overview returned successfully' })
  async getOverview(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DocOverviewQueryDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const space = await this.docSpaceService.findById(id);
    await this.permService.ensureCan(space, actor, 'read');
    // actor.id 透传下 service（阶段三决策 9）：截断续读码的**去重键** = (actor, code, spaceId)
    // ——不透传会退化成全局 'system'（一个 actor 看过就把所有人压掉），观测面直接失真。
    return this.docSpaceService.getOverview(id, query, actor.id);
  }

  // ─── 空间级全量导出 / 回导（任务 T6）────────────────────────

  @UseGuards(JwtOrApiKeyGuard)
  @Get(':id/export')
  @ApiOperation({
    summary: 'Export a DocSpace as a full bundle (formatVersion 2)',
    description:
      'Space-level full export: single JSON bundle containing curated metadata AND full doc ' +
      'content — space meta (name/description/visibility/settings), categories, intent routes ' +
      '(docs referenced by path, incl. codeEntryType), and every doc with its verbatim markdown ' +
      'content plus summary/docType/tags/category. ' +
      'formatVersion 2 adds a media segment: attachment bytes (original + thumbnail) for ' +
      'attachments bound to docs in this space, so re-imported docs keep their images. ' +
      'Media is packed under a joint request-body budget (10MiB − docs section − 64KiB margin); ' +
      'items beyond the per-item limit (6MiB) or the remaining budget appear as ' +
      '`{skipped: "too_large"|"budget_exceeded"}` markers in the same segment (fetch those ' +
      'separately), and attachments referenced by doc content but bound to a topic are listed ' +
      'in the informational `mediaOmitted` array (their links stay broken after import). ' +
      'Optional ?pathPrefix= exports a PARTIAL snapshot: a literal, case-sensitive prefix (use a ' +
      'trailing "/" for directory semantics; LIKE wildcards are escaped) keeps only docs under ' +
      'the prefix and narrows categories/routes/media to that closure, echoing ' +
      '`appliedFilters: {pathPrefix, matchedDocs}`. A prefix matching nothing returns 200 with an ' +
      'empty bundle (success, NOT an error; re-importing it is a no-op) — read ' +
      'appliedFilters.matchedDocs === 0 to tell "prefix matched nothing" from "space is empty". ' +
      'Routes are kept or dropped by their PRIMARY doc only, so a kept route may carry a ' +
      'secondaryDocPath pointing at a doc NOT in bundle.docs (same-space re-import preserves that ' +
      'link; importing into a new space fails that route per-item, loudly). A bundle fetched WITH ' +
      'pathPrefix is NOT a backup — export without pathPrefix to seed a new space; for a single ' +
      'doc use read_doc. ' +
      'Purpose: version-alignment snapshots + offline backup (pull into git, diff across releases). ' +
      'Permission: same as overview (space read). ' +
      'NOTE: large spaces produce large responses (docs carry full content, no pagination) — ' +
      'this is by design; snapshot integrity is the priority. The output is directly consumable ' +
      'by POST /doc-spaces/:id/import-bundle (roundtrip; formatVersion 1 bundles are still accepted).',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiQuery({
    name: 'pathPrefix',
    required: false,
    type: String,
    description:
      'Literal, case-sensitive path prefix (use a trailing "/" for directory semantics; LIKE ' +
      'wildcards are escaped). Keeps only docs under the prefix AND narrows categories/routes/' +
      'media to that closure — a PARTIAL snapshot, not a backup; use read_doc for a single doc. ' +
      'A prefix matching nothing returns 200 with an empty bundle (not an error; import = no-op).',
  })
  @ApiResponse({ status: 200, description: 'Export bundle returned successfully' })
  @ApiResponse({
    status: 400,
    description:
      'VALIDATION_ERROR — query params rejected. BEHAVIOR CHANGE: with the query DTO attached, ' +
      'unknown query params (e.g. ?foo=1) are now rejected instead of being silently ignored.',
  })
  async exportBundle(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
    @Query() query: ExportBundleQueryDto,
  ) {
    const space = await this.docSpaceService.findById(id);
    await this.permService.ensureCan(space, actor, 'read');
    return this.docBundleService.exportBundle(id, query.pathPrefix);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/import-bundle')
  // 回导是"把 bundle 应用到既有空间"的更新语义（非新建资源），200 而非 POST 默认 201
  @HttpCode(200)
  @ApiOperation({
    summary: 'Import a DocSpace export bundle (formatVersion 1 or 2)',
    description:
      'Restore a bundle produced by GET /doc-spaces/:id/export. Six ordered phases: ' +
      '① categories (idempotent by name) → ② media stage-1 (byte-evidence check of every ' +
      'base64 payload against its declared mimeType, then insert-or-reuse keyed on ' +
      '(importer, sha256, binding state) so re-imports create no duplicate rows or objects) → ' +
      '③ docs (per-doc independent transaction via the batch-upsert pipeline; body attachment ' +
      'URLs are rewritten inline to the new attachment ids — URLs without a mapping keep their ' +
      'old value) → ④ media stage-2 (rebind rows to the new doc ids) → ' +
      '⑤ routes (idempotent by intent + primaryDocPath, write-time validation reused) → ' +
      '⑥ space meta, which is SKIPPED unless overwriteSpaceMeta=true (explicit opt-in to avoid ' +
      'clobbering the target space curation). ' +
      'Returns a `media` section with {created, reused, skipped, failed[{docPath, originalName, ' +
      'reason}]}; failed items are visible as broken links (no rewrite) and a re-import can ' +
      'complete their binding. formatVersion 1 bundles skip media entirely (the media section ' +
      'comes back all-zero); unsupported versions → 400 VALIDATION_ERROR. Re-importing the same ' +
      'bundle is fully idempotent (no duplicate rows, no duplicate objects, docs unchanged). ' +
      'Requires space write permission. NOTE: bundles with media can approach the 10MiB request ' +
      'limit — for very large spaces prefer transferring the bundle as a file.',
  })
  @ApiParam({ name: 'id', description: 'DocSpace ID (UUID)', type: String })
  @ApiQuery({
    name: 'overwriteSpaceMeta',
    required: false,
    description:
      'When true, also overwrite target space name/description/settings from the bundle ' +
      '(default false — space meta is never written implicitly).',
    type: Boolean,
  })
  @ApiResponse({ status: 200, description: 'Bundle imported; per-item statuses returned' })
  @ApiResponse({
    status: 400,
    description: 'formatVersion not supported (VALIDATION_ERROR) or bundle shape invalid',
  })
  async importBundle(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ImportDocBundleDto,
    @CurrentActor() actor: UnifiedActor,
    @Query('overwriteSpaceMeta', new ParseBoolPipe({ optional: true }))
    overwriteSpaceMeta?: boolean,
  ) {
    const space = await this.docSpaceService.findById(id);
    await this.permService.ensureCan(space, actor, 'write');
    // Opt-in import can change visibility: the same creator-equivalent gate as PATCH applies before any stage writes.
    if (
      overwriteSpaceMeta === true &&
      actor.role !== UserRole.ADMIN &&
      !(await this.isCreatorOf(space, actor))
    ) {
      throw new ForbiddenException({
        code: ErrorCode.PERMISSION_DENIED,
        message: 'Space metadata overwrite requires creator permission',
      });
    }
    return this.docBundleService.importBundle(id, dto, actor, overwriteSpaceMeta === true);
  }
}
