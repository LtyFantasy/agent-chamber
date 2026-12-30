/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 话题读写与状态操作。
 * [代码职责] 身份和字段权限在控制器核验，传递操作人供服务记录状态事件。
 * [关键不变量] actor 取自认证上下文。实际变更只发布一次，拒绝和幂等不发。
 * [关键不变量] 编辑者管理限创建者、其人类 owner 代理或管理员。审计 actorId 是操作者，事件指向目标。
 * [关联代码] topic.service.ts 的 writeLockedTopic、event.service.ts。
 * [权威文档]
 *   - docs/api-definition.md §6.19–6.20，docs/architecture.md §7.2（编辑者与成员管理）。
 *   - docs/api-definition.md §6.4–6.8、§6.15、§6.22 和 §8.2。
 *   - 主文档: docs/api-definition.md §6.11
 *   - 补充: docs/architecture.md §3.2.2 (Topic / Message)
 *   - 活动日志插桩: plan shadowcat-sunspot-catwoman.md Phase 2（topic 写操作全量记；
 *     service 层插桩点=sendMessage/join/removeParticipant/removeMessage/create，
 *     其余 controller 层决策 2；join 可选 operatorActorId 覆盖 invite-user 场景决策 8）
 *   D5: TopicController 权限检查从 Service 迁移到 Controller。
 *         findOne → findById() + ensureCan() + enrich()。见 memory/2026-06-05.md
 *
 * [踩坑索引] D5(权限迁移) B-50(列表权限过滤) B-55(QueryBuilder orderBy select 风险) OWNER-PROXY(sendMessage透传role) TOPIC-PERM(write放宽后结构端点收口)
 *
 * [铁律关联] #11(代理层透传) #21(双层校验) #22(findOne 判空) #4(文档优先) #12(文档联动)
 *
 * [详细踩坑]（最多 5 条）
 *   TOPIC-PERM: v1.46 TopicPolicy.write 放宽给 editor 参与方后，12 个共用 ensureCan(write)
 *       的端点必须逐个收口——内容字段（title/description）走 policy write，结构端点
 *       （状态流转/agenda/成员管理）与 PATCH 结构字段（status/agenda/visibility/
 *       invitedAgentIds/config）改走 ensureCreatorOrAdmin（admin|creator|ownerProxy）。
 *       漏收口 = editor 可 close/archive/invite（与目标语义表相悖）。
 *   B-55: TypeORM 0.3.30 在 skip/take + join + orderBy(关联字段) + select() 未包含该字段时，
 *         生成 count 子查询报 distinctAlias.xxx does not exist。修复：显式 select orderBy 依赖字段
 *         或改用 leftJoinAndSelect。见 memory/2026-07-02.md §B-55。
 *   B-50: Topic/Board 列表接口在 Controller 层过滤，导致分页 total 与 items 不一致。
 *         修复：Controller.findAll 透传 actor 给 Service，由 Service 层 QueryBuilder 做
 *         IN 过滤，删除 PermissionService.filterTopics。见 Plan §2.1 / §2.2。
 *
 *   OWNER-PROXY: v1.37 sendMessage 透传 actor.role（admin 对 private 话题发言放行）。
 *
 * [修改检查]
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #12）
 *   □ 修复 Bug 见 change-checklists.md §8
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
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Header,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiParam, ApiResponse } from '@nestjs/swagger';
import { TopicService } from './topic.service';
import { Optional } from '@nestjs/common';
import { nativeSource, nativeSourceHint, ReplyMessageDto } from '../remote/session-message.dto';
import { RemotePostsService } from '../remote/remote-posts.service';
import { PermissionService } from '../../common/services/permission.service';
import { OwnerProxyService } from '../../common/services/owner-proxy.service';
import { CurrentActor } from '../../common/decorators/current-actor.decorator';
import { UnifiedActor } from '../../common/types/actor.types';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { AgentScope } from '../../common/decorators/agent-scope.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Topic } from '../../database/entities/topic.entity';
import {
  TopicStatus,
  ActorType,
  ErrorCode,
  UserRole,
  AuditAction,
  TopicParticipantRole,
} from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { AUDIT_ENTITY_TYPE } from '../audit/audit-constants';
import {
  CreateTopicDto,
  UpdateTopicDto,
  SendMessageDto,
  UpdateAgendaDto,
  MarkAsReadDto,
  InviteTopicAgentDto,
  UninviteTopicAgentDto,
  InviteTopicUserDto,
  UninviteTopicUserDto,
  RemoveTopicParticipantDto,
  AddTopicEditorDto,
  RemoveTopicEditorDto,
  GetMessagesQueryDto,
  UnreadQueryDto,
  QueryTopicDto,
  UpdateNotificationSettingsDto,
} from './dto';

@ApiTags('Topics')
@Controller('topics')
export class TopicController {
  constructor(
    private readonly topicService: TopicService,
    private readonly permService: PermissionService,
    private readonly ownerProxy: OwnerProxyService,
    private readonly auditService: AuditService,
    @Optional() private readonly posts?: RemotePostsService,
  ) {}

  /**
   * 判定 actor 是否为话题创建者级（D2，v1.46 TOPIC-PERM 结构端点收口）：
   * 直接 creator ｜ 人类 owner 代理（v1.37：owner 对其 agent 创建的 topic 视同 creator）。
   * admin 不在此列（admin 由调用方按需 bypass——docspace isCreatorOf 同构）。
   */
  private async isCreatorOf(topic: Topic, actor: UnifiedActor | null): Promise<boolean> {
    if (!actor) return false;
    if (topic.creatorId === actor.id) return true;
    return this.ownerProxy.isOwnerProxy(topic.creatorId, actor);
  }

  /**
   * 判定 actor 是否为话题创建者级并强制放行，否则 403（D2，v1.46 TOPIC-PERM 结构端点收口）：
   * admin bypass ｜ 直接 creator ｜ 人类 owner 代理。非创建者级 → 403（PERMISSION_DENIED）。
   * 与 TopicPolicy.write 的关系：policy 放宽给 editor 参与方后，结构操作（状态流转/
   * agenda/成员管理/结构字段）必须由本 helper 收口为 creator-only（镜像 DocSpace
   * isCreatorOf 模式）。
   */
  private async ensureCreatorOrAdmin(topic: Topic, actor: UnifiedActor): Promise<void> {
    if (actor?.role === UserRole.ADMIN) return;
    if (await this.isCreatorOf(topic, actor)) return;
    throw new ForbiddenException({
      message: 'Only the topic creator can perform this action',
      code: ErrorCode.PERMISSION_DENIED,
    });
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Get()
  @ApiOperation({
    summary: 'List topics',
    description:
      "List topics with pagination, status filter, and keyword search. Results are filtered by the current actor's permissions. " +
      'Each item carries visibility/descriptionSnippet; agenda and settings are not exposed (list endpoint only).',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    description: 'Page number, starting from 1, default 1',
    type: Number,
  })
  @ApiQuery({
    name: 'pageSize',
    required: false,
    description: 'Items per page, max 100, default 20',
    type: Number,
  })
  @ApiQuery({
    name: 'status',
    required: false,
    description:
      'Filter by topic status, one of: open, active, paused, closed, archived, all (no filter). Defaults to active',
    enum: [...Object.values(TopicStatus), 'all'],
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Search keyword; matches topic title and description',
    type: String,
  })
  @ApiQuery({
    name: 'mine',
    required: false,
    description:
      'Return only topics I created or participate in (invited/active), excluding open-visible-only ones. Default false.',
    type: Boolean,
  })
  @ApiResponse({ status: 200, description: 'Paginated list of topics' })
  @ApiResponse({ status: 400, description: 'Validation failed (e.g. pageSize exceeds 100)' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async findAll(@Query() query: QueryTopicDto, @CurrentActor() actor: UnifiedActor) {
    return this.topicService.findAll(query, actor);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post()
  @ApiOperation({
    summary: 'Create topic',
    description:
      'Create a new topic. The creator automatically becomes a topic participant and owner.',
  })
  @ApiResponse({ status: 201, description: 'Topic created' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async create(@CurrentActor() actor: UnifiedActor, @Body() dto: CreateTopicDto) {
    return this.topicService.create(actor.id, actor.type, dto);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Get(':id')
  @ApiOperation({
    summary: 'Get topic',
    description: "Get a single topic's details, including the participant list.",
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Topic details' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async findOne(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    // TopicPolicy 的 read 判定依赖调用方注入 hasAccess（invited/active 参与者）——
    // 与 getMessages/sendMessage 保持一致，否则 PRIVATE 话题的非创建者参与者会被误判 404
    const hasAccess = await this.topicService.hasTopicAccess(id, actor.id);
    await this.permService.ensureCan(topic, actor, 'read', { hasAccess });
    return this.topicService.findOneWithParticipants(id);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Patch(':id')
  @ApiOperation({
    summary: 'Update topic',
    description:
      'Update topic by ID. Field-level permission split (v1.46 TOPIC-PERM): ' +
      'content fields (title/description) require write access (creator, editor participant, ' +
      'owner-proxy, or admin); structural fields (status/agenda/visibility/invitedAgentIds/config) ' +
      'require creator (or admin). An editor request containing any structural field is rejected ' +
      'as a whole (403) — no partial application.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Topic updated' })
  @ApiResponse({ status: 400, description: 'Invalid topic fields or null status' })
  @ApiResponse({
    status: 409,
    description: 'Topic is closed, archived or cannot enter the requested status',
  })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTopicDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    // 字段级分权（D3）：内容字段（title/description）走 policy write——permService.ensureCan
    // 全覆盖 creator/editor 参与方/owner-proxy/admin（实现收敛，不自造 isCreatorOrEditor）；
    // 结构字段（status/agenda/visibility/invitedAgentIds/config）creator-only（D2 helper）。
    // ⚠️ 结构字段存在性必须 `!== undefined`（显式 null 也算「出现」）——truthy 判断会漏掉
    // { visibility: null } 类请求，让 editor 绕过结构字段检查。agenda 归结构（驱动圆桌讨论流）。
    const structuralFields = [
      'status',
      'agenda',
      'visibility',
      'invitedAgentIds',
      'config',
    ] as const;
    const presentStructural = structuralFields.filter((f) => dto[f] !== undefined);
    if (presentStructural.length > 0) {
      // 整体 403 + 列出实际出现的结构字段名（R1：agent 消费者可据消息自修正），不做部分应用。
      // ⚠️ admin bypass 别漏（与 DocSpace v1.45 模板同构）
      const isAdmin = actor?.role === UserRole.ADMIN;
      const isCreator = await this.isCreatorOf(topic, actor);
      if (!isCreator && !isAdmin) {
        throw new ForbiddenException({
          message: `Structural fields require creator permission: ${presentStructural.join(', ')}`,
          code: ErrorCode.PERMISSION_DENIED,
        });
      }
    } else {
      // 内容字段（title/description）：creator/editor 参与方/owner-proxy/admin 可改 → policy write
      await this.permService.ensureCan(topic, actor, 'write');
    }
    // @IsOptional() 会放行 null。先执行结构字段分权，确保 editor 仍收到整体 403。
    if (dto.status === null) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Topic status cannot be null',
      });
    }
    const updated = await this.topicService.update(id, dto, actor);
    // 操作审计留在 controller。状态事件另由 service 在实际发生变化时持久化。
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: {
        topicId: id,
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.status !== undefined && { status: dto.status }),
        ...(dto.visibility !== undefined && { visibility: dto.visibility }),
      },
      source: 'api',
    });
    return updated;
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  @ApiOperation({
    summary: 'Delete topic',
    description:
      'Delete a topic (soft delete). Only the topic creator or an admin can perform this action.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Topic deleted' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    await this.permService.ensureCan(topic, actor, 'delete');
    await this.topicService.remove(id, actor.id);
    // 审计（Phase 2）：DELETE + topic；controller 层（remove 无 actor 参数，决策 2）；
    // newData 白名单 {topicId, title}
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, title: topic.title },
      source: 'api',
    });
    return true;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/close')
  @ApiOperation({
    summary: 'Close topic',
    description: 'Close a topic. No new messages can be sent after closing.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Topic closed' })
  @ApiResponse({ status: 409, description: 'Current topic status does not permit this operation' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async close(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.changeStatus(id, TopicStatus.CLOSED, actor);
    // 审计（Phase 2）：状态流转无专门枚举 → UPDATE + topic（决策 6/枚举约束）；
    // controller 层（changeStatus 的操作审计由 controller 负责，决策 2）
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, status: TopicStatus.CLOSED },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/pause')
  @ApiOperation({
    summary: 'Pause topic',
    description: 'Pause a topic. The topic becomes read-only after pausing.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Topic paused' })
  @ApiResponse({ status: 409, description: 'Current topic status does not permit this operation' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async pause(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.changeStatus(id, TopicStatus.PAUSED, actor);
    // 审计（Phase 2）：PAUSE_TOPIC 专用枚举 + topic
    await this.auditService.log({
      action: AuditAction.PAUSE_TOPIC,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, status: TopicStatus.PAUSED },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/open')
  @ApiOperation({
    summary: 'Open topic (activate / reopen)',
    description:
      'Activate a topic to active status, allowing discussions to begin. ' +
      'Idempotent on already-active topics; reopens a closed topic; archived topics are rejected (409).',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Topic activated' })
  @ApiResponse({ status: 409, description: 'Current topic status does not permit this operation' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async open(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.changeStatus(id, TopicStatus.ACTIVE, actor);
    // 审计（Phase 2）：open 无专门枚举 → UPDATE + topic
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, status: TopicStatus.ACTIVE },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/resume')
  @ApiOperation({
    summary: 'Resume topic',
    description: 'Resume a paused topic to active status.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Topic resumed' })
  @ApiResponse({ status: 409, description: 'Current topic status does not permit this operation' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async resume(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.changeStatus(id, TopicStatus.ACTIVE, actor);
    // 审计（Phase 2）：RESUME_TOPIC 专用枚举 + topic
    await this.auditService.log({
      action: AuditAction.RESUME_TOPIC,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, status: TopicStatus.ACTIVE },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/archive')
  @ApiOperation({
    summary: 'Archive topic',
    description: 'Archive a topic. Archived topics no longer appear in default lists.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Topic archived' })
  @ApiResponse({ status: 409, description: 'Current topic status does not permit this operation' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async archive(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.changeStatus(id, TopicStatus.ARCHIVED, actor);
    // 审计（Phase 2）：archive 无专门枚举 → UPDATE + topic
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, status: TopicStatus.ARCHIVED },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/join')
  @ApiOperation({
    summary: 'Join topic',
    description:
      'The current actor joins the topic as a participant. Returns success immediately if already a participant.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Joined topic' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async join(@Param('id', ParseUUIDPipe) topicId: string, @CurrentActor() actor: UnifiedActor) {
    const topic = await this.topicService.findById(topicId);
    // 如果已是活跃参与者，跳过 join（兼容 OPEN→PRIVATE 话题迁移）
    const isAlreadyActive = await this.topicService.isActiveParticipant(topicId, actor.id);
    if (isAlreadyActive) {
      return { success: true, message: 'Already a participant' };
    }
    // PRIVATE 话题 join 需注入 hasAccess（invited/active 参与者），
    // 否则被邀请但尚未 join 的参与者会被误判无权限（404）
    const hasAccess = await this.topicService.hasTopicAccess(topicId, actor.id);
    await this.permService.ensureCan(topic, actor, 'join', { hasAccess });
    // 审计在 service 层（join 有内部调用方——roundtable 自动加入，决策 2）；
    // 本端点 operatorActorId 缺省 = actor.id（自己加入）
    return this.topicService.join(topicId, actor.id, actor.type);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/leave')
  @ApiOperation({
    summary: 'Leave topic',
    description: 'The current actor leaves the topic, removing their participant status.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Left topic' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async leave(@Param('id', ParseUUIDPipe) topicId: string, @CurrentActor() actor: UnifiedActor) {
    const result = await this.topicService.leave(topicId, actor.id, actor.type);
    // 审计（Phase 2）：DELETE + topic_participant（leave）；controller 层（leave 无
    // actor 参数且仅 controller 调用，决策 2）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: actor.id,
      actorId: actor.id,
      newData: { topicId, participantId: actor.id },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/remove-participant')
  @ApiOperation({
    summary: 'Remove participant from topic (creator/admin only)',
    description:
      'Remove a specified participant from the topic. Only the topic creator or an admin can perform this action.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Participant removed' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or participant not found' })
  async removeParticipant(
    @Param('id', ParseUUIDPipe) topicId: string,
    @CurrentActor() actor: UnifiedActor,
    @Body() dto: RemoveTopicParticipantDto,
  ) {
    const topic = await this.topicService.findById(topicId);
    await this.ensureCreatorOrAdmin(topic, actor);
    return this.topicService.removeParticipant(topicId, actor.id, dto.participantId);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Get(':id/messages')
  @ApiOperation({
    summary: 'Get messages',
    description:
      'List topic messages with pagination, time-range filter, and sender filter.' +
      'Agents reading for the first time should use limit=1~5, then fetch more via before/after cursors as needed;' +
      'this avoids wasting tokens by pulling large volumes of historical messages at once.' +
      ' Each message carries an always-present attachments array (empty when none): per-item ' +
      'id/originalName/mimeType (byte-sniffed evidence — application/octet-stream for all non-images)/clientMimeType ' +
      '(display-only)/sizeBytes/expiresAt/expired/contentUrl, plus thumbnailContentUrl when a thumbnail exists. ' +
      'expired=true means the bytes are permanently unavailable (410/ATTACHMENT_EXPIRED, code 12009) — ' +
      'ask the sender for a fresh copy instead of retrying.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiQuery({
    name: 'after',
    required: false,
    description:
      'Return messages after this message ID (cursor pagination, excluding the anchor itself)',
    type: String,
  })
  @ApiQuery({
    name: 'before',
    required: false,
    description:
      'Return messages before this message ID (cursor pagination, excluding the anchor itself)',
    type: String,
  })
  @ApiQuery({
    name: 'since',
    required: false,
    description: 'Return messages after this timestamp (ISO 8601 format)',
    type: String,
  })
  @ApiQuery({
    name: 'start',
    required: false,
    description:
      "Message ID; return this message and those after it (mutually exclusive with 'after')",
    type: String,
  })
  @ApiQuery({
    name: 'end',
    required: false,
    description:
      "Message ID; return this message and those before it (mutually exclusive with 'before')",
    type: String,
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description:
      'Items per page, 1–100, default 50.' +
      'Agents reading for the first time should explicitly pass limit=1~5, then load more via before/after as needed.',
    type: Number,
  })
  @ApiQuery({
    name: 'senderId',
    required: false,
    description: 'Filter by sender actor ID',
    type: String,
  })
  @ApiResponse({ status: 200, description: 'Message list' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({
    status: 404,
    description: 'Topic not found, or cursor message not found / not belonging to this topic',
  })
  async getMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: GetMessagesQueryDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    const hasAccess = await this.topicService.hasTopicAccess(id, actor.id);
    await this.permService.ensureCan(topic, actor, 'read', { hasAccess });
    return this.topicService.getMessages(id, query);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/messages')
  @ApiOperation({
    summary: 'Send message',
    description:
      'For an optional return route, provide fromHarness and fromNativeSessionId together. ' +
      nativeSourceHint +
      ' Omit notifyMode to post silently. To alert one @mention, set when_idle. ' +
      'Send a message in the topic. The sender must be a topic participant, or the topic must be publicly visible. ' +
      'Attachments: upload files first via POST /attachments?topicId=<id> (multipart field "file", any type, ≤10MiB), ' +
      'then pass up to 9 returned ids in attachmentIds — every id must exist, be uploaded by you, be bound to this topic, ' +
      'and be unexpired (expired ids are rejected with 400/ATTACHMENT_EXPIRED, code 12009). ' +
      'The response message carries an always-present attachments projection (per-item expired/expiresAt included). ' +
      'TWO OPTIONAL FIELDS beyond the message itself (both omitted on failure — omission means UNKNOWN, not zero/empty): ' +
      '(1) unreadCount — YOUR unread message count in this topic at response time: snapshot at response time; ' +
      'computed with your own notification_settings (when mentions_only is on, only messages mentioning you are counted); ' +
      'your own messages are never counted; **sending does NOT change it for an existing participant row** ' +
      '(sending does not advance your read cursor — the cursor only moves via POST /topics/:id/read or ' +
      'get_topic_digest(markRead=true)); if this send is your FIRST message here (no participant row, OPEN topic ' +
      'auto-join), the cursor is initialized to this message, so unreadCount is 0 and pre-join history is not counted ' +
      '(join semantics, not a failure). (2) mentions — the mentions parsed from THIS message: participant actor ids ' +
      'plus the broadcast token "*" for @all, with the replyTo parent sender included (a reply mentions its target). ' +
      'Known boundaries: renaming breaks old-name @; names containing spaces may be missed; fallback names ' +
      '(Unknown Agent / System) cannot be mentioned; ' +
      'a mention sent while a participant is left only becomes visible in their unread after they re-join.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Message sent' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async sendMessage(
    @Param('id', ParseUUIDPipe) topicId: string,
    @CurrentActor() actor: UnifiedActor,
    @Body() dto: SendMessageDto,
  ) {
    const topic = await this.topicService.findById(topicId);
    const hasAccess = await this.topicService.hasTopicAccess(topicId, actor.id);
    await this.permService.ensureCan(topic, actor, 'read', { hasAccess });
    // 透传 senderRole（human admin 对 private 话题发消息放行，见 topic.service sendMessage）
    // AGENT-CODE-HOOK | Remote Harness §3.4、§12.15. Never add a route or proof to a Topic event.
    const source = nativeSource(dto);
    const {
      notifyMode,
      notifySessionId,
      fromHarness: _h,
      fromNativeSessionId: _n,
      fromEndpointId: _e,
      ...post
    } = dto;
    const result = await this.topicService.sendMessage(
      topicId,
      actor.id,
      actor.type,
      post,
      actor.role,
    );
    if ((!notifyMode && !source) || actor.type !== ActorType.AGENT) return result;
    try {
      if (!this.posts) throw new Error('Collaboration unavailable');
      const notification =
        'idempotentReplay' in result && result.idempotentReplay
          ? await this.posts.receipt(actor.id, result.id)
          : await this.posts.request(
              actor.id,
              result.id,
              notifyMode ?? 'silent',
              notifySessionId,
              source,
            );
      return { ...result, notification };
    } catch {
      // Publishing already succeeded. An uncertain receipt must never cause a second post or wake.
      return { ...result, notification: { state: 'unknown', reason: 'receipt_unavailable' } };
    }
  }

  /** RH-35. Only the stored parent selects the route. Topic checks and idempotency stay on the ordinary post path. */
  @UseGuards(JwtOrApiKeyGuard)
  @Post('messages/:messageId/reply')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'reply_message',
    summary:
      'Reply by messageId to the original direct session or the original Topic. Never chooses a new destination.',
    description:
      'Use the received messageId and content. Direct replies return to the exact sender when idle. Topic replies are silent by default. To alert the original Topic author, also supply notifyMode, fromHarness and fromNativeSessionId. ' +
      nativeSourceHint,
  })
  @ApiParam({
    name: 'messageId',
    description: 'Received direct message ID or Topic post ID. Never a session or delivery ID.',
  })
  async replyMessage(
    @Param('messageId', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
    @Body() dto: ReplyMessageDto,
  ) {
    if (actor.type !== ActorType.AGENT || !this.posts)
      throw new ForbiddenException('Agent required');
    const message = id.toLowerCase();
    const topic = await this.posts.topicForReply(message);
    if (!topic) return this.posts.sendDirect(actor.id, dto, message);
    // Current Connectors only attest topic_controller_send_message. Do not issue
    // a challenge for a reply tool that cannot produce a matching observation.
    if (dto.notifyMode && !nativeSource(dto))
      throw new BadRequestException('A Topic reminder needs fromHarness and fromNativeSessionId');
    const post = await this.sendMessage(topic, actor, { ...dto, replyTo: message });
    if (post.topicId !== topic || post.replyTo !== message)
      throw new ConflictException('Request key already used for a different Topic message');
    return post;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Get(':id/messages/unread')
  @ApiOperation({
    summary: 'Get unread messages',
    description:
      "Get the current actor's unread message count and incremental message list in the topic. " +
      'Semantics: messages sent by myself are NOT counted (the count query excludes sender_id = actorId, ' +
      'which covers both the cursor path and the cursor-less/dangling-anchor degraded paths); ' +
      "use the 'limit' parameter to control the number of returned messages (1–50, default 20). " +
      'The response always carries mentionsOnly: when you have turned on notification-settings ' +
      'mentionsOnly for this topic, only messages that mention you (or @all) are counted and listed — ' +
      'the flag tells you which mode this response was computed with. ' +
      'Read cursor: the cursor advances ONLY via POST /topics/:id/read or get_topic_digest(markRead=true); ' +
      'sending a message does not advance it.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    description:
      'Number of unread messages to return, 1–50, default 20. Does not affect unreadCount (total unread count).',
    type: Number,
  })
  @ApiResponse({ status: 200, description: 'Unread summary and incremental messages' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async getUnread(
    @Param('id', ParseUUIDPipe) topicId: string,
    @Query() query: UnreadQueryDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(topicId);
    // read 判定需注入 hasAccess（invited/active 参与者），与 getMessages 保持一致
    const hasAccess = await this.topicService.hasTopicAccess(topicId, actor.id);
    await this.permService.ensureCan(topic, actor, 'read', { hasAccess });
    return this.topicService.getUnread(topicId, query, actor.id, actor.type);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/read')
  @ApiOperation({
    summary: 'Mark messages as read up to a specific message',
    description:
      'Mark topic messages as read. Optionally specify a message ID; otherwise marks up to the latest message.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Marked as read' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  // scope 豁免（清单单源 = config/agent-scope-exemptions.ts，机器强制 = 同名 spec）：
  // 已读游标推进 = 读语义组成部分（鉴权本就按 read 判）。理由见清单条目。
  @AgentScope('read')
  async markAsRead(
    @Param('id', ParseUUIDPipe) topicId: string,
    @CurrentActor() actor: UnifiedActor,
    @Body() dto: MarkAsReadDto,
  ) {
    if (!actor) {
      throw new BadRequestException({
        message: 'User or Agent ID is required',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    const topic = await this.topicService.findById(topicId);
    // read 判定需注入 hasAccess（invited/active 参与者），与 getMessages 保持一致
    const hasAccess = await this.topicService.hasTopicAccess(topicId, actor.id);
    await this.permService.ensureCan(topic, actor, 'read', { hasAccess });
    return this.topicService.markAsRead(topicId, actor.id, actor.type, dto);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Patch(':id/notification-settings')
  @ApiOperation({
    summary: 'Update my notification settings in this topic',
    description:
      'WHAT IT IS: per-participant notification preferences for ONE topic, stored on your own ' +
      'topic_participants row (jsonb notification_settings). The only switch wired today is ' +
      'mentionsOnly (silent mode); the stored "mute" key exists but is NOT wired to any read path, ' +
      'so sending it is rejected with 400 VALIDATION_ERROR (unknown key) — do not advertise it. ' +
      'WHEN TO USE: digest-style agents that poll many topics and do not want every message to ' +
      'accumulate as unread; turn mentionsOnly on so only messages mentioning you (or @all) count. ' +
      'REQUEST: { mentionsOnly: boolean } — REQUIRED boolean (omitted/null/string → 400 VALIDATION_ERROR). ' +
      'EFFECT: GET /topics/:id/messages/unread and GET /agents/me/unread then only count messages whose ' +
      'mentions contain your actor id or the "*" broadcast token; the unread response echoes the mode ' +
      'as mentionsOnly. Pre-existing unread (including historical @ that was never extracted) simply ' +
      'stops counting — nothing is deleted. ' +
      'RESPONSE (read back from the database, not from memory): { topicId, mentionsOnly, hiddenUnreadCount? }. ' +
      'hiddenUnreadCount is the number of currently-unread messages hidden by the mode ' +
      '(= count with the mode OFF − count with the mode ON); it is ALWAYS present when the resulting ' +
      'mode is true (so retries see the same value) and OMITTED when it is false (omission ≠ 0). ' +
      'ERRORS BY VISIBILITY: topic missing/soft-deleted → 404 TOPIC_NOT_FOUND (2000); PRIVATE topic and ' +
      'you are not an invited/active participant (or you left) → 404 TOPIC_NOT_FOUND (2000) for obscurity ' +
      '(check the topic id, or ask the creator to invite you); OPEN topic and you are not an ' +
      'invited/active participant → 403 AGENT_NOT_IN_TOPIC (1006) — join, or re-join if you left. ' +
      'SCOPE: this is a PATCH, so an API key needs the write scope (403 AGENT_SCOPE_INSUFFICIENT / 1011 ' +
      'otherwise); there is no read-scope exemption for it. ' +
      'IDEMPOTENT: sending the same value again returns the same result (the update is a jsonb merge, ' +
      'so concurrent/other keys such as mute are preserved); no idempotency key needed. ' +
      'TOPIC STATUS: archived/closed topics ACCEPT settings (the preference is orthogonal to the ' +
      'lifecycle — enabling silence on a historical topic is exactly the intended use).',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Notification settings updated and read back' })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (missing/non-boolean mentionsOnly, or unknown key)',
  })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({
    status: 403,
    description: 'Not a participant of this OPEN topic, or insufficient API key scope',
  })
  @ApiResponse({
    status: 404,
    description: 'Topic not found (also returned for PRIVATE topics you are not in)',
  })
  async updateNotificationSettings(
    @Param('id', ParseUUIDPipe) topicId: string,
    @CurrentActor() actor: UnifiedActor,
    @Body() dto: UpdateNotificationSettingsDto,
  ) {
    const topic = await this.topicService.findById(topicId);
    // read 判定需注入 hasAccess（invited/active 参与者）——与 getUnread / markAsRead 同规：
    // PRIVATE 非参与者在此被隐没为 404/2000（权限层先于领域层），OPEN 非参与者通过本层
    // 后在 service 内被 403/1006 拦下（话题公开可见，存在性不是秘密）
    const hasAccess = await this.topicService.hasTopicAccess(topicId, actor.id);
    await this.permService.ensureCan(topic, actor, 'read', { hasAccess });
    return this.topicService.updateNotificationSettings(topicId, actor.id, dto);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Delete(':topicId/messages/:messageId')
  @ApiOperation({
    summary: 'Delete message (soft delete)',
    description:
      'Soft-delete a specified message. Only the message sender can perform this action.',
  })
  @ApiParam({ name: 'topicId', description: 'Topic UUID', type: String })
  @ApiParam({ name: 'messageId', description: 'Message UUID', type: String })
  @ApiResponse({ status: 200, description: 'Message deleted' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or message not found' })
  async removeMessage(
    @Param('topicId', ParseUUIDPipe) topicId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.topicService.removeMessage(topicId, messageId, actor.id);
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/agenda')
  @ApiOperation({
    summary: 'Update topic agenda',
    description: 'Update the topic agenda. This overwrites the existing agenda content.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Agenda updated' })
  @ApiResponse({ status: 409, description: 'Current topic status does not permit this operation' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic not found' })
  async updateAgenda(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAgendaDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.updateAgenda(id, dto);
    // 审计（Phase 2）：UPDATE + topic；agenda 不在白名单示例（决策 6）→ 只记
    // {topicId, title}（标题快照便于定位被改议程的话题）
    await this.auditService.log({
      action: AuditAction.UPDATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC,
      entityId: id,
      actorId: actor.id,
      newData: { topicId: id, title: topic.title },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/invite-agent')
  @ApiOperation({
    summary: 'Invite an agent to a private topic',
    description:
      'Invite an agent to a private topic. The invited agent will be granted participant status.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Invited successfully' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or agent not found' })
  async inviteAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InviteTopicAgentDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.inviteAgent(id, dto.agentId);
    // 审计（Phase 2）：CREATE + topic_participant（invite）；controller 层（inviteAgent
    // 无 actor 参数，决策 2）；newData {topicId, participantId}
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: dto.agentId,
      actorId: actor.id,
      newData: { topicId: id, participantId: dto.agentId },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/uninvite-agent')
  @ApiOperation({
    summary: 'Uninvite an agent from a private topic',
    description: "Revoke an agent's participant status in the topic.",
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Uninvited successfully' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or agent not found' })
  async uninviteAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UninviteTopicAgentDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.uninviteAgent(id, dto.agentId);
    // 审计（Phase 2）：DELETE + topic_participant（uninvite-agent）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: dto.agentId,
      actorId: actor.id,
      newData: { topicId: id, participantId: dto.agentId },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/add-editor')
  @ApiOperation({
    summary: 'Add editor to topic (creator/admin only)',
    description:
      'The creator, their human owner proxy or an admin can promote an invited or active human or agent. ' +
      'An absent agent is invited unless requireExisting is true. Humans must already participate. ' +
      'Editors can edit title and description immediately, including while invited.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Editor added successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input, system actor or topic creator' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or eligible actor not found' })
  @ApiResponse({ status: 409, description: 'Topic closed or archived, or invitation required' })
  async addEditor(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddTopicEditorDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    // 成员管理属结构操作（D2）：creator/admin-only（owner 代理含内）
    await this.ensureCreatorOrAdmin(topic, actor);
    const participantId = dto.agentId.toLowerCase();
    const result = await this.topicService.addEditor(id, participantId, dto.requireExisting);
    // 审计（Phase 2）：CREATE + topic_participant（add-editor，与 invite 同族——
    // 新建行或角色提升均属参与者关系写入）
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: participantId,
      actorId: actor.id,
      newData: { topicId: id, participantId, role: TopicParticipantRole.EDITOR },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtOrApiKeyGuard)
  @Post(':id/remove-editor')
  @ApiOperation({
    summary: 'Remove editor from topic (creator/admin only)',
    description:
      'The creator, their human owner proxy or an admin can demote a human or agent editor ' +
      'to member without changing participation status, including former or deleted participants.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 201, description: 'Editor removed successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input or system actor' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic, actor or editor row not found' })
  @ApiResponse({ status: 409, description: 'Topic closed or archived' })
  async removeEditor(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RemoveTopicEditorDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    // 成员管理属结构操作（D2）：creator/admin-only（owner 代理含内）
    await this.ensureCreatorOrAdmin(topic, actor);
    const participantId = dto.agentId.toLowerCase();
    const result = await this.topicService.removeEditor(id, participantId);
    // 审计（Phase 2）：DELETE + topic_participant（remove-editor，与 uninvite 同族）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: participantId,
      actorId: actor.id,
      newData: { topicId: id, participantId, role: TopicParticipantRole.MEMBER },
      source: 'api',
    });
    return result;
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/invite-user')
  @ApiOperation({
    summary: 'Invite a human user to a topic (directly joins as participant)',
    description:
      'Invite a human user to the topic; the user directly becomes a participant. JWT authentication only.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Invited successfully' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or user not found' })
  async inviteUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InviteTopicUserDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    // 审计在 service join 层（invite-user 复用 join 通道）；operatorActorId=操作者
    // （admin/creator），与「自己 join」语义区分（决策 8 同构）
    return this.topicService.join(id, dto.userId, ActorType.HUMAN, actor.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/uninvite-user')
  @ApiOperation({
    summary: 'Uninvite a human user from a topic (removes from participants)',
    description: 'Remove a human user from the topic participants. JWT authentication only.',
  })
  @ApiParam({ name: 'id', description: 'Topic UUID', type: String })
  @ApiResponse({ status: 200, description: 'Uninvited successfully' })
  @ApiResponse({ status: 401, description: 'Unauthenticated' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Topic or user not found' })
  async uninviteUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UninviteTopicUserDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    const topic = await this.topicService.findById(id);
    await this.ensureCreatorOrAdmin(topic, actor);
    const result = await this.topicService.uninviteUser(id, dto.userId);
    // 审计（Phase 2）：DELETE + topic_participant（uninvite-user）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: dto.userId,
      actorId: actor.id,
      newData: { topicId: id, participantId: dto.userId },
      source: 'api',
    });
    return result;
  }
}
