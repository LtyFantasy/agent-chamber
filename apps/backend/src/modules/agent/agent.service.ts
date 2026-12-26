/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Agent 账户生命周期：findAll/findOne/update/remove/toggle/resetKey/revokeKey
 *     （docs/architecture.md §3.2.1 Account / Auth / Agent）
 *   - Agent 遥测（plan plastic-man-wonder-man-raven.md）：stats = 真聚合三计数 +
 *     dailyActivity UTC 分桶；heartbeat = agent_heartbeats 表全列快照 upsert
 *     （每 agent 最新一份完整自报）
 *
 * [代码职责]
 *   - 领域逻辑在 service 层，控制器薄（controller 只做权限 + 白名单裁剪）
 *   - stats/heartbeat **零构造函数变更**：stats 走 this.agentRepo.manager raw SQL
 *     （对齐 findAll/getDeletionImpact 风格）；heartbeat 用
 *     manager.getRepository(AgentHeartbeat) + manager.transaction（A3-1 先例）
 *   - findAll 的批量取数/统计/投影已抽成三个可复用成员（findListRowsByIds /
 *     loadListStats / toListRecord），供 admin 实体目录（AdminEntityService）复用；
 *     findAll 只是它们的组合，输出逐字段不变。toListRecord 刻意保留 **spread 实体**
 *     的旧形状（含 systemPrompt 等字段，由 controller 的 pickPublicAgentFields 收口），
 *     admin 目录不得直接复用它当响应——那里必须逐字段白名单构造
 *
 * [权威文档]
 *   - 主文档: docs/architecture.md §3.2.1 (Account / Auth / Agent)
 *   - 补充: docs/api-definition.md §5. Agents（§5.8 stats / §5.14 heartbeat）
 *   - 活动日志插桩: plan shadowcat-sunspot-catwoman.md Phase 2（revokeKey service 层
 *     插桩 + 可选 operatorActorId，决策 8 同构——key 实体字段 controller 不可得）
 *
 * [关键不变量]
 *   - 构造函数参数不得增减：三个手工 new AgentService(...) 真 PG e2e 套件
 *     （test/agent-deletion-impact.e2e-spec.ts / agent-unread.e2e-spec.ts /
 *     deleted-actor-projection.e2e-spec.ts）依赖 7 参签名
 *   - **API Key scopes（卡 72566c2e）**：`permissions` 列形状只经 `buildKeyPermissions`
 *     构造；**缺省全权的唯一形态是 `scopes === undefined`**，显式空数组一律 400
 *     （`[]` = 无权限，读侧拒；归一成双权 = 写侧静默加宽，属 fail-open，禁止）；
 *     findKeys/createKey/resetKey 响应一律经 `projectApiKey` 白名单投影
 *     （裸实体 spread = keyHash 外泄）；resetKey 新 key scopes = 被吊销集合**交集**，
 *     永不变宽（空交集回落只读）；`revokeKey(keyId, agentId, …)` 的 agentId 是 BOLA 收窄
 *     条件，禁止退回单条件按 keyId 查（跨 agent 吊销 = 越权对象级访问）
 *   - heartbeat 是「全列快照」upsert（ON CONFLICT (agent_id) DO UPDATE 全列覆盖）：
 *     省略字段被有意清空，不做逐字段合并（与 topic.service.ts 自动 join 的合并相反）；
 *     created_at 未显式给值 → upsert overwrite 列表不含它 → 首次心跳时间保留
 *   - 快照行构造：status 省略回退 agent 当前 status（NOT NULL 23502 防线）；
 *     timestamp 省略 = now()；lastError 非空时 lastErrorAt = timestamp；
 *     load/version 折叠进 meta
 *   - stats 窗口仅作用于 dailyActivity：UTC 分桶 to_char(AT TIME ZONE 'UTC','YYYY-MM-DD')、
 *     日期 DESC、[from,to) 半开；date-only 的 to 含当日（< to+1d UTC）；
 *     非法 ISO / 空窗口(from≥to) / 跨度>90d → 400 VALIDATION_ERROR
 *   - dailyActivity 行不再返回 tokenUsage 键（shared 类型 optional）；
 *     前端 page.tsx:197 条件渲染，不显示假 "0 tokens"
 *   - findMyUnreadCounts（GET /agents/me/unread）裸 SQL 的未读判据（v1.85）=
 *     未软删 **且 sender_id ≠ 自己**（`m.sender_id <> tp.participant_id` 写在该
 *     LEFT JOIN 的 ON 子句内）；v1.96.0-dev 未读语义批 D4 再追加**提及过滤分支**：
 *     该行 notification_settings 开了 mentions_only 时，只数「mentions 含我
 *     （`jsonb_build_array(tp.participant_id::text)`）或 @all（标量 `'"*"'`）」的消息。
 *     键名单源 = shared NOTIFY_KEY_MENTIONS_ONLY（裸 SQL 模板插值）。
 *     **模式判定必须写在 ON 子句内**——写进 WHERE 会让未命中提及的 topic 整行消失。
 *     与 TopicService.getUnread / buildUnreadMessageQb 是同一语义的两个实现点：
 *     改任一侧必须同步另一侧 + test/agent-unread.e2e-spec.ts（真 PG，mock 测不出 SQL 生成）。
 *
 * [关联代码]
 *   - agent.controller.ts stats/heartbeat — 权限（JwtOrApiKeyGuard + ensureCan 'write'）+ @ApiQuery
 *   - agent-key-projection.ts — key 响应白名单（findKeys/createKey/resetKey 共同出口）
 *   - agent-scope-exemptions.ts（config/）— 读语义端点 scope 豁免清单单源
 *   - entities/agent-heartbeat.entity.ts — @Index(['agentId'], { unique: true }) 唯一索引
 *   - dto/agent-heartbeat.dto.ts — 全可选遥测字段 + @IsEnum/@IsISO8601（pipe 层拦格式错）
 *   - packages/shared/src/dto/agent.dto.ts + agent-response.dto.ts — 契约类型
 *   - test/agent-telemetry.e2e-spec.ts — 真 PG 集成覆盖（stats 真值 + 快照语义 + 窗口 400）
 *
 * [持久踩坑]
 *   - RT-STATS-1(UTC 分桶)：dailyActivity 必须 to_char(AT TIME ZONE 'UTC') + 日期 DESC，
 *     时区/格式双钉死；窗口是 [from, to) 半开区间。详情: plan plastic-man-wonder-man-raven.md §1
 *   - RT-HB-1(快照语义)：heartbeat upsert 全列覆盖，不是 merge——第二次心跳省略的字段
 *     会被清空，调用方必须每拍全量自报。详情: plan plastic-man-wonder-man-raven.md R1
 *
 * [详细踩坑]（既有，按严重/最近排序，最多 5 条）
 *   A3-1: remove() 若先软删后吊销 Key，revoke 失败会留下"agent 已删但 Key 仍活跃"的
 *         半完成态。修复：事务包裹（先批量 revoke 后软删），revoke 失败整体回滚，
 *         agent 未删可恢复。revokedReason='agent deleted' 为本次新增（resetKey 先例未设）。
 *         见 plans/rictor-swamp-thing-hulkling.md R15
 *   B-46: PATCH /agents/me 只传 description 时 name 被清空为 null。
 *         根因：Object.assign(agent, dto) 将 undefined 属性覆盖为 null。
 *         修复：显式字段判断 + 修复字段映射(config→modelConfig, avatar→avatarUrl)。
 *         见 memory/2026-06-05.md
 *   B-47: GET /agents/me/topics 返回 null。SQL 查询了 topics.type 列但该列不存在。
 *         修复：移除 SQL 中不存在的列。见 memory/2026-06-05.md
 *   D-3: agent.controller.spec.ts 12 个预存失败（JwtService 依赖缺失）。
 *         状态：待修，不影响实际功能。见 PROJECT.md §5.5 D3
 *
 * [修改检查]
 *   □ 已读 [权威文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #12 / 本文件两端 AGENT-DOC-HOOK）
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 修复 Bug 见 change-checklists.md §8
 * =============================================================================
 */
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { Agent } from '../../database/entities/agent.entity';
import { Actor } from '../../database/entities/actor.entity';
import { ApiKey } from '../../database/entities/api-key.entity';
import { RoundtableSeat } from '../../database/entities/roundtable-seat.entity';
import { excludesRoundtable } from '../../common/services/access-query-topic';
import { AgentHeartbeat } from '../../database/entities/agent-heartbeat.entity';
import {
  AgentStatus,
  ErrorCode,
  ActorType,
  AuditAction,
  TaskStatus,
  ParticipantStatus,
  TopicKind,
  // 提及过滤键名单源（D4）：与 topic.service 的读谓词/写合并同源，禁止本文件另起字面量
  NOTIFY_KEY_MENTIONS_ONLY,
} from '@agent-chamber/shared';
import type {
  PaginatedResponse,
  Agent as AgentDto,
  AgentDeletionImpact,
  AgentStats,
  TopicUnreadCount,
  ApiKeyScope,
} from '@agent-chamber/shared';
import { API_KEY_SCOPE_VALUES } from '@agent-chamber/shared';
import { resolveKeyScopes } from '../../common/utils/api-key-scope';
import { buildPaginatedResponse, normalizePagination } from '../../common/utils/pagination';
import { projectApiKey } from './agent-key-projection';
import {
  CreateAgentDto,
  UpdateAgentDto,
  AgentHeartbeatDto,
  CreateAgentKeyDto,
  BriefingQueryDto,
  MyActivitiesQueryDto,
  MY_ACTIVITIES_MAX_PAGE,
} from './dto';
import { AuditService } from '../audit/audit.service';
import { AUDIT_ENTITY_TYPE } from '../audit/audit-constants';
import { buildAvatarUrl } from '../avatars/avatar.constants';
import { TaskService } from '../task/task.service';
import { TaskDependencyService } from '../task/task-dependency.service';
import { UnifiedActor } from '../../common/types/actor.types';

/**
 * 活跃任务缺省状态集（getMyBriefing 的 active tasks 口径，与 MCP get_my_briefing
 * 缺省一致）。backlog 是平台的默认待办状态（看板默认列），必须纳入活跃任务，
 * 否则 Agent 会漏掉尚未开工的已分配任务。调用方可传 statuses 覆盖（替换而非追加）。
 */
const DEFAULT_ACTIVE_STATUSES: TaskStatus[] = [
  TaskStatus.BACKLOG,
  TaskStatus.TODO,
  TaskStatus.IN_PROGRESS,
  TaskStatus.BLOCKED,
];

/**
 * activeTasks 12 字段白名单（plan captain-atom-crimson-avenger-rocket-dc §2.3，
 * 与 MCP get-my-briefing.ts ACTIVE_TASK_KEPT_FIELDS 逐字段一致）。
 *
 * 只透传 Agent 消费模型需要的字段；description/list/board/customFields/position
 * 等多余键一律剔除。hasBlockers 为阶段 2 补查合并，不在本常量内。
 */
const ACTIVE_TASK_KEPT_FIELDS = [
  'id',
  'title',
  'status',
  'priority',
  'labels',
  'boardId',
  'boardName',
  'listId',
  'listName',
  'dueDate',
  'updatedAt',
] as const;

/**
 * 通用字段截断（truncateField 后端等价物，语义照 platform-mcp project.ts:49-62）。
 *
 * 语义：
 * - slice 裸截断，无省略号
 * - maxChars=0 是「不截断」哨兵，跳过
 * - 仅 typeof string 的字段参与——无 content 的 task 型 activity 天然豁免
 * - 标记命名统一 = `{field}Truncated`（content → contentTruncated），挂条目级
 *
 * @param obj      - 目标对象（原地修改）
 * @param field    - 要截断的字段名
 * @param maxChars - 截断上限（字符）；0 = 不截断返全文
 */
function truncateField(obj: Record<string, unknown>, field: string, maxChars: number): void {
  if (
    maxChars !== 0 &&
    typeof obj[field] === 'string' &&
    (obj[field] as string).length > maxChars
  ) {
    obj[field] = (obj[field] as string).slice(0, maxChars);
    obj[`${field}Truncated`] = true;
  }
}

/**
 * 缺省 API Key scopes = 全量双权（值域单源 = shared `API_KEY_SCOPE_VALUES`）。
 * 缺省即全量是**刻意的向后兼容**：存量 47 把生产 key 全部为 `['read','write']`，
 * 且所有既有调用方（web 表单、automcp）都不传 scopes。
 */
const DEFAULT_KEY_SCOPES: readonly ApiKeyScope[] = API_KEY_SCOPE_VALUES;

/**
 * 构造 `api_keys.permissions` 列值——**该列形状的唯一构造点**（禁止在别处写裸字面量）。
 *
 * 三态语义（2026-10-16 卡 72566c2e code-review M3 收紧）：
 * - `undefined`（**且仅 undefined**）→ 缺省全量双权（向后兼容）；
 * - 非空数组 → 原样落库；
 * - **显式空数组 → 400**（不是"缺省"）。空数组的字面意思是"这把 key 没有任何权限"，
 *   而读侧 `resolveKeyScopes` 对 `[]` 是**拒绝**（fail-closed）。若把 `[]` 归一成双权，
 *   写侧会把它放大成**最大**权限——正是本卡要消灭的那类 fail-open（静默加宽）。
 *   要"缺省全权"就省略 `scopes` 字段；要"无权限 key"请另立需求（当前不支持该形态）。
 *
 * ⚠️ 本函数的入参已经过 DTO 层 `@IsIn` 值域校验；此处只兜**服务层直调**（e2e / 内部调用）
 * 的空数组形态，与 DTO 的 `@ArrayNotEmpty` 构成双层防线（铁律 #21）。
 *
 * @param scopes 调用方显式指定的 scopes；`undefined` = 缺省
 * @returns 落库 jsonb 值 `{ scopes: [...] }`
 * @throws BadRequestException 显式传入空数组（`code = VALIDATION_ERROR`）
 */
function buildKeyPermissions(scopes?: readonly ApiKeyScope[]): Record<string, unknown> {
  if (scopes !== undefined && scopes.length === 0) {
    throw new BadRequestException({
      message:
        "scopes must not be an empty array: an empty scope list means 'no permissions at all', " +
        'and silently widening it to the default is exactly the fail-open this endpoint must not have. ' +
        "Omit the 'scopes' field entirely to get the default ['read','write']; a key with no " +
        'permissions is not supported.',
      code: ErrorCode.VALIDATION_ERROR,
    });
  }
  return { scopes: [...(scopes ?? DEFAULT_KEY_SCOPES)] };
}

/**
 * scopes 集合的**交集**（永不变宽：多把 key 不一致时取最严）。
 *
 * 语义：`intersectScopes([['read','write'], ['read']]) === ['read']`。
 * 入参集合为空（无活跃 key 可继承）→ 返回 `[]`，由调用方按 resetKey 兜底规则回落。
 *
 * @param sets 每把被吊销 key 收窄后的 scopes
 * @returns 交集（保持首个集合的元素顺序）
 */
function intersectScopes(sets: readonly (readonly ApiKeyScope[])[]): ApiKeyScope[] {
  const [first, ...rest] = sets;
  if (!first) return [];
  return first.filter((scope) => rest.every((other) => other.includes(scope)));
}

/**
 * 列表批量统计的三张 Map（findAll 与 admin 实体目录共用的中间形态）。
 *
 * keyPrefixMap 只有在调用方显式要求时才填充；缺失的 id 由投影层按 0 / undefined 兜底。
 */
export interface AgentListStats {
  /** agentId → 参与话题数 */
  topicCountMap: Map<string, number>;
  /** agentId → 发送消息数 */
  messageCountMap: Map<string, number>;
  /** agentId → 当前生效 API Key 前缀（未请求或该 agent 无活跃 key 时缺键） */
  keyPrefixMap: Map<string, string>;
}

@Injectable()
export class AgentService {
  constructor(
    @InjectRepository(Agent)
    private agentRepo: Repository<Agent>,
    @InjectRepository(ApiKey)
    private apiKeyRepo: Repository<ApiKey>,
    // 保留既有构造签名。停用后不读取座位，也不改动历史绑定。
    @InjectRepository(RoundtableSeat)
    _seatRepo: Repository<RoundtableSeat>,
    private readonly auditService: AuditService,
    private readonly taskService: TaskService,
    private readonly taskDependencyService: TaskDependencyService,
  ) {}

  async findAll(query: {
    page?: number;
    pageSize?: number;
    status?: string;
    q?: string;
    ownerId?: string;
  }): Promise<PaginatedResponse<AgentDto>> {
    const { page = 1, pageSize = 20, status, q, ownerId } = query;
    const qb = this.agentRepo
      .createQueryBuilder('agent')
      .innerJoinAndSelect('agent.actor', 'actor')
      .where('actor.deleted_at IS NULL');

    if (ownerId) {
      qb.andWhere('agent.owner_id = :ownerId', { ownerId });
    }
    if (status && status !== 'all') {
      qb.andWhere('actor.status = :status', { status });
    }
    if (q) {
      qb.andWhere('(agent.name ILIKE :q OR agent.description ILIKE :q)', { q: `%${q}%` });
    }

    // 关联所有者用户及其 actor，仅选择必要字段用于聚合 ownerName
    qb.leftJoinAndSelect('agent.owner', 'owner').leftJoinAndSelect('owner.actor', 'ownerActor');

    const [items, total] = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .orderBy('actor.createdAt', 'DESC')
      .getManyAndCount();

    // 批量查询每个 Agent 的话题数、消息数以及当前生效 API Key 前缀（避免 N+1）
    const stats = await this.loadListStats(
      items.map((a) => a.id),
      { includeKeyPrefix: true },
    );

    return buildPaginatedResponse(
      items.map((agent) => this.toListRecord(agent, stats)),
      total,
      +page,
      +pageSize,
    );
  }

  /**
   * 按 id 批量取列表行（含 actor 与 owner/ownerActor 关联）。
   *
   * 列表投影的**取数面单源**：findAll 与 admin 实体目录共用同一 join 形状，
   * 避免两处各写一份导致 ownerName 回退规则或软删过滤漂移。
   *
   * - `innerJoinAndSelect('agent.actor')`：软删条件落在 `actors.deleted_at`，TypeORM 会把它
   *   塞进 LEFT JOIN 的 ON 子句；左连接下 NULL 行仍存活（LEFTJOIN-SOFTDEL 踩坑），必须内连接。
   * - `leftJoinAndSelect('owner') / ('owner.actor')`：软删 owner 的 actor 列全 NULL，
   *   此时 `owner.displayName` getter 回落 null，由 toListRecord 用 username 兜底。
   * - 空数组短路：`IN ()` 在 PG 是语法错误，且调用方常拿到空页。
   *
   * 不排序：调用方按自己的主查询（如 actors 分页序）重排。
   *
   * @param ids agent id 列表
   * @returns agent 实体数组（空入参 → 空数组）
   */
  async findListRowsByIds(ids: string[]): Promise<Agent[]> {
    if (ids.length === 0) return [];
    return this.agentRepo
      .createQueryBuilder('agent')
      .innerJoinAndSelect('agent.actor', 'actor')
      .leftJoinAndSelect('agent.owner', 'owner')
      .leftJoinAndSelect('owner.actor', 'ownerActor')
      .where('actor.deleted_at IS NULL')
      .andWhere('agent.id IN (:...ids)', { ids })
      .getMany();
  }

  /**
   * 批量取列表统计（话题数 / 消息数 / 可选 API Key 前缀）。
   *
   * 三条聚合都是 `= ANY($1)` 一次查完，避免 N+1；查询顺序固定
   * topic → message → keyPrefix（keyPrefix 只在 `includeKeyPrefix` 时执行）。
   *
   * `includeKeyPrefix` 拆出来的原因：api_keys 属凭证元数据，admin 实体目录的响应契约
   * 明确不含它——让调用方选择是否真的去查，既省一次查询，也不给"顺手带出去"留口子。
   *
   * 空数组短路（`= ANY('{}')` 虽合法，但返回空集仍要付三次往返）。
   *
   * @param ids agent id 列表
   * @param options includeKeyPrefix：是否查询当前生效 Key 前缀
   * @returns 三张 Map；缺失的 id 由调用方按 0 / undefined 兜底
   */
  async loadListStats(
    ids: string[],
    options: { includeKeyPrefix: boolean },
  ): Promise<AgentListStats> {
    let topicCountMap = new Map<string, number>();
    let messageCountMap = new Map<string, number>();
    let keyPrefixMap = new Map<string, string>();

    if (ids.length > 0) {
      // topic_participants.is_active 已删除（ConsolidateMembership），改用 status 列：
      // 旧 is_active=true 等价于 status IN ('invited','active')（枚举插值，review-0831 任务 e013af33）
      const topicCounts = (await this.agentRepo.manager.query(
        `SELECT tp.participant_id as "agentId", COUNT(tp.topic_id) as count
         FROM topic_participants tp
         INNER JOIN topics t ON t.id = tp.topic_id
         WHERE tp.participant_id = ANY($1) AND tp.status IN ('${ParticipantStatus.INVITED}', '${ParticipantStatus.ACTIVE}') AND t.deleted_at IS NULL AND t.kind = '${TopicKind.NORMAL}'
         GROUP BY tp.participant_id`,
        [ids],
      )) as Array<{ agentId: string; count: string }>;

      const messageCounts = (await this.agentRepo.manager.query(
        `SELECT sender_id as "agentId", COUNT(id) as count
         FROM messages
         WHERE sender_id = ANY($1) AND deleted_at IS NULL AND ${excludesRoundtable('messages.topic_id')}
         GROUP BY sender_id`,
        [ids],
      )) as Array<{ agentId: string; count: string }>;

      topicCountMap = new Map(topicCounts.map((r) => [r.agentId, parseInt(r.count, 10)]));
      messageCountMap = new Map(messageCounts.map((r) => [r.agentId, parseInt(r.count, 10)]));

      if (options.includeKeyPrefix) {
        const activeKeyPrefixes = (await this.apiKeyRepo.manager.query(
          `SELECT DISTINCT ON (agent_id) agent_id as "agentId", key_prefix as "keyPrefix"
           FROM api_keys
           WHERE agent_id = ANY($1) AND revoked_at IS NULL
           ORDER BY agent_id, created_at DESC`,
          [ids],
        )) as Array<{ agentId: string; keyPrefix: string }>;

        keyPrefixMap = new Map(activeKeyPrefixes.map((r) => [r.agentId, r.keyPrefix]));
      }
    }

    return { topicCountMap, messageCountMap, keyPrefixMap };
  }

  /**
   * 列表行投影（GET /agents 的响应形状，**逐字段等价**于抽取前的内联实现）。
   *
   * ⚠️ 返回对象是通过解构 spread 实体得到的，因此**带着 Agent 实体的运行配置字段**
   * （systemPrompt / modelConfig / webhookUrl / rateLimit 等）。它的安全边界在
   * controller 层的 `pickPublicAgentFields` 白名单，不在本函数。任何**绕过 controller**
   * 直接把它当 HTTP 响应的用法都会泄配置——admin 实体目录因此不复用它，改为逐字段构造。
   *
   * 必须显式赋值的字段：createdAt / updatedAt / avatarUrl 是 Agent 实体 getter，
   * 依赖 actor 对象；解构剥离 actor 后 spread 不拷贝原型 getter，漏掉会让响应丢字段。
   *
   * @param agent 已加载 actor/owner 的 Agent 实体
   * @param stats loadListStats 的批量统计
   * @returns 列表项（含 descriptionSnippet，不含完整 description）
   */
  toListRecord(agent: Agent, stats: AgentListStats) {
    const { owner, actor: _actor, description, ...agentWithoutOwner } = agent;
    void description;
    return {
      ...agentWithoutOwner,
      status: agent.status,
      ownerName: owner?.displayName ?? owner?.username ?? '-',
      topicCount: stats.topicCountMap.get(agent.id) || 0,
      messageCount: stats.messageCountMap.get(agent.id) || 0,
      apiKeyPrefix: stats.keyPrefixMap.get(agent.id),
      descriptionSnippet: description?.slice(0, 200) ?? null,
      avatarUrl: agent.avatarUrl,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      lastActiveAt: agent.lastActiveAt,
    };
  }

  /**
   * 批量统计「每个所有者名下的 Agent 数」（admin 实体目录的 human 行 agentCount）。
   *
   * 口径：`agents.owner_id ∈ ids` 且该 agent 的 actor **未软删**（inner join actors 上显式
   * `deleted_at IS NULL`）。所有者本身是否软删不影响计数——已软删所有者名下的 Agent 仍
   * 作为数据事实存在（目录里按 agent 条目展示），其 agentCount 也应与之自洽。
   *
   * @param ownerIds 人类 actor id 列表
   * @returns ownerId → 数量；空入参 → 空 Map
   */
  async countByOwnerIds(ownerIds: string[]): Promise<Map<string, number>> {
    if (ownerIds.length === 0) return new Map();
    const rows = (await this.agentRepo.manager.query(
      `SELECT a.owner_id as "ownerId", COUNT(a.id) as count
       FROM agents a
       INNER JOIN actors act ON act.id = a.id
       WHERE a.owner_id = ANY($1) AND act.deleted_at IS NULL
       GROUP BY a.owner_id`,
      [ownerIds],
    )) as Array<{ ownerId: string; count: string }>;
    return new Map(rows.map((r) => [r.ownerId, parseInt(r.count, 10)]));
  }

  /**
   * 公开目录查询——仅返回白名单字段，任何 API Key 持有者均可访问。
   *
   * 白名单：id、name、type: 'agent'、avatarUrl、capabilities、status
   * 绝不暴露：ownerId、webhookUrl、webhookSecret、systemPrompt、modelConfig、
   *          rateLimit、lastActiveAt、统计数据
   * 排除软删 agent（actor.deletedAt IS NOT NULL）
   */
  async findDirectory(query: {
    q?: string;
    page?: number;
    pageSize?: number;
  }): Promise<PaginatedResponse<unknown>> {
    const { q, page = 1, pageSize = 20 } = query;
    const qb = this.agentRepo
      .createQueryBuilder('agent')
      .innerJoin('agent.actor', 'actor')
      .where('actor.deleted_at IS NULL');

    if (q) {
      qb.andWhere('agent.name ILIKE :q', { q: `%${q}%` });
    }

    // 显式 select 白名单字段，避免敏感字段泄露。
    // 注意：select 字符串引用的必须是真实列映射——status/avatarUrl 在 agent 表不存在，
    // 是 entity getter 代理到 actor 的兼容属性（见 agent.entity.ts 头部），QB 里必须写 'actor.xxx'；
    // 写 'agent.status' 会被原样拼进 SQL 导致 column does not exist（生产事故教训）。
    qb.select(['agent.id', 'agent.name', 'agent.capabilities', 'actor.status', 'actor.avatarUrl']);

    const [items, total] = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .orderBy('agent.name', 'ASC')
      .getManyAndCount();

    const directoryItems = items.map((agent) => ({
      id: agent.id,
      name: agent.name,
      type: 'agent' as const,
      avatarUrl: agent.actor?.avatarUrl ?? null,
      capabilities: agent.capabilities,
      status: agent.status,
    }));

    return buildPaginatedResponse(directoryItems, total, +page, +pageSize);
  }

  async findOne(id: string) {
    const agent = await this.agentRepo.findOne({
      where: { id },
      relations: { actor: true },
    });
    if (!agent || !agent.actor || agent.actor.deletedAt)
      throw new NotFoundException({ message: 'Agent not found', code: ErrorCode.AGENT_NOT_FOUND });
    return agent;
  }

  async updateMe(id: string, dto: UpdateAgentDto) {
    return this.update(id, dto);
  }

  async findMyTopics(agentId: string, query: { page?: number; pageSize?: number }) {
    const { page = 1, pageSize = 20 } = query;
    // 站点边界：page 无上界、pageSize 封顶 100（与 task.findAll / docspace.findAll 同口径）。
    // 数值转换 `+page` / `+pageSize` 留在原地——搬迁 diff 可逐字核对。
    const { page: pageNum, pageSize: pageSizeNum } = normalizePagination(+page, +pageSize, {
      maxPageSize: 100,
    });
    const offset = (pageNum - 1) * pageSizeNum;

    // Count total
    // 注意：topic_participants.is_active 已在 ConsolidateMembership 迁移中删除，
    // 参与者状态单一事实源为 status 列（invited|active|left），旧 is_active=true 等价于 invited|active
    const countResult = await this.agentRepo.manager.query(
      `SELECT COUNT(*) as total FROM topics t
       INNER JOIN topic_participants tp ON tp.topic_id = t.id
       WHERE tp.participant_id = $1 AND tp.status IN ('${ParticipantStatus.INVITED}', '${ParticipantStatus.ACTIVE}') AND t.deleted_at IS NULL AND t.kind = '${TopicKind.NORMAL}'`,
      [agentId],
    );
    const total = parseInt(countResult[0].total, 10);

    // Get topics — 注意 topics 表没有 type/creator_type 列（B-47 修复）
    const items = await this.agentRepo.manager.query(
      `SELECT t.id, t.title, t.status, t.creator_id as "creatorId", t.created_at as "createdAt", t.updated_at as "updatedAt"
       FROM topics t
       INNER JOIN topic_participants tp ON tp.topic_id = t.id
       WHERE tp.participant_id = $1 AND tp.status IN ('${ParticipantStatus.INVITED}', '${ParticipantStatus.ACTIVE}') AND t.deleted_at IS NULL AND t.kind = '${TopicKind.NORMAL}'
       ORDER BY t.updated_at DESC
       LIMIT $2 OFFSET $3`,
      [agentId, pageSizeNum, offset],
    );

    return buildPaginatedResponse(items, total, pageNum, pageSizeNum);
  }

  /**
   * 我的活动流（GET /agents/me/activities，接口瘦身二期：裸数组 → 标准分页信封）。
   *
   * 真分页实现：三表各取 page*pageSize 条（offset 0）→ 内存合并排序 → 按页切片；
   * total = 三表 count 之和（3 条 count 查询）。
   * 取舍注记：查询量随页号线性增长（无跨表游标分页），体量小可接受。
   * 合并排序必须带全序 tie-break (createdAt, type, id)——同 createdAt 跨表记录
   * 在页边界排序不稳定会重复/漏条（三表 SQL 已 select id）。
   * 顺带收益：旧 limit='abc' → NaN → SQL 500，DTO 校验后变 400（改进非回归）。
   *
   * **page 上限（P1-5）**：`fetchLimit = page * pageSize` 同时喂给三表 LIMIT，
   * 内存放大 = 3 × page × pageSize，故 page 必须封顶。格式层由 DTO `@Max`
   * （MY_ACTIVITIES_MAX_PAGE）拦截为 400；本层是服务层兜底——直接调 service 的
   * 调用方（getMyBriefing、内部批处理）不经过 ValidationPipe。兜底选择**夹逼**
   * 而非抛错（与 getMyBriefing 的 maxContentLength 同口径）：返回值里的 `page`
   * 是实际生效页号，调用方据此可判断被夹过，不会拿到一个越界页码却毫无信号。
   *
   * @param agentId 当前 agent id
   * @param query page/pageSize（pageSize 优先；limit 仅在 pageSize 缺省时生效，别名映射）
   */
  async findMyActivities(agentId: string, query: MyActivitiesQueryDto) {
    // `|| 1` 兜住 NaN/0（非数字页号来自直接调用方）：Math.floor(NaN) 是 NaN，
    // 会让 Math.max(1, NaN) 继续产出 NaN 并流进 SQL LIMIT。
    const requestedPage = Math.floor(query.page ?? 1) || 1;
    // 站点边界：page 封顶 MY_ACTIVITIES_MAX_PAGE（内存放大 = 3 × page × pageSize），
    // pageSize 封顶 100。`Math.floor` / `|| 1` 留在原地——兜底语义不搬进 helper。
    const { page: pageNum, pageSize: pageSizeNum } = normalizePagination(
      requestedPage,
      Math.floor(query.pageSize ?? query.limit ?? 20),
      { maxPage: MY_ACTIVITIES_MAX_PAGE, maxPageSize: 100 },
    );
    const fetchLimit = pageNum * pageSizeNum;

    // 三表各取 page*pageSize 条（offset 0，与旧 limit 语义兼容：page=1 时等价）
    const [messages, tasks, comments, messageCount, taskCount, commentCount] = await Promise.all([
      this.agentRepo.manager.query(
        `SELECT 'message' as type, id, topic_id as "topicId", content, created_at as "createdAt"
         FROM messages
         WHERE sender_id = $1 AND deleted_at IS NULL AND ${excludesRoundtable('messages.topic_id')}
         ORDER BY created_at DESC
         LIMIT $2`,
        [agentId, fetchLimit],
      ),
      // Task entity has no creator_id
      this.agentRepo.manager.query(
        `SELECT 'task' as type, id, title, status, created_at as "createdAt", updated_at as "updatedAt"
         FROM tasks
         WHERE assignee_id = $1 AND deleted_at IS NULL
         ORDER BY updated_at DESC
         LIMIT $2`,
        [agentId, fetchLimit],
      ),
      this.agentRepo.manager.query(
        `SELECT 'comment' as type, id, task_id as "taskId", content, created_at as "createdAt"
         FROM task_comments
         WHERE author_id = $1 AND deleted_at IS NULL
         ORDER BY created_at DESC
         LIMIT $2`,
        [agentId, fetchLimit],
      ),
      this.agentRepo.manager.query(
        `SELECT COUNT(*)::int AS total FROM messages WHERE sender_id = $1 AND deleted_at IS NULL AND ${excludesRoundtable('messages.topic_id')}`,
        [agentId],
      ),
      this.agentRepo.manager.query(
        `SELECT COUNT(*)::int AS total FROM tasks WHERE assignee_id = $1 AND deleted_at IS NULL`,
        [agentId],
      ),
      this.agentRepo.manager.query(
        `SELECT COUNT(*)::int AS total FROM task_comments WHERE author_id = $1 AND deleted_at IS NULL`,
        [agentId],
      ),
    ]);

    // 合并排序：createdAt DESC + 全序 tie-break (type, id)
    const all = [...messages, ...tasks, ...comments];
    all.sort(
      (
        a: { createdAt: string | Date; type: string; id: string },
        b: { createdAt: string | Date; type: string; id: string },
      ) => {
        const timeDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (timeDiff !== 0) return timeDiff;
        if (a.type !== b.type) return a.type < b.type ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      },
    );

    const total =
      parseInt(messageCount[0]?.total ?? '0', 10) +
      parseInt(taskCount[0]?.total ?? '0', 10) +
      parseInt(commentCount[0]?.total ?? '0', 10);
    const start = (pageNum - 1) * pageSizeNum;
    const items = all.slice(start, start + pageSizeNum);

    return buildPaginatedResponse(items, total, pageNum, pageSizeNum);
  }

  /**
   * 跨 topic 未读消息计数（GET /agents/me/unread，plan forge-jubilee-robin.md WS-B）。
   *
   * 语义与 TopicService.getUnread 逐条对齐（以函数名为锚，不引用易漂的行号）：
   * - 无游标（last_read_message_id IS NULL）→ 该 topic 全量未读计数（未软删且非自发）；
   * - 游标消息已软删 → 锚点 join 落空（a.deleted_at IS NULL）→ 降级全量；
   * - **自己发的消息不计入未读**：主路径靠游标（游标只经 markAsRead / digest 推进，
   *   v1.96.0-dev 起发送不再推进游标——D1），本 SQL 再在 messages 的 ON 条件里加
   *   `m.sender_id <> tp.participant_id`，兜住游标缺失/锚点悬空的降级路径
   *   （v1.85 与 getUnread 同口径收口：两边都显式排自发）；
   * - **提及过滤（D4，v1.96.0-dev）**：该行 notification_settings 开了 mentions_only 时，
   *   只统计「提及我（`mentions` 含我的 id）或 `@all`（含标量 `"*"`）」的消息。谓词内联在
   *   **LEFT JOIN 的 ON 子句**里（不是 WHERE）——ON 条件只决定哪些 m 参与 COUNT，不改变
   *   参与行本身的可见性（4 参与者矩阵实测：加 ON 条件不改变 COUNT 语义）。若写成 WHERE，
   *   未命中提及的 topic 会整行消失（与「只列 unreadCount>0」的既有语义混叠，无法区分）。
   * - 仅统计 status IN ('invited','active') 的参与行（left 排除，me/topics 同口径）；
   * - 已软删 topic 排除；只返回 unreadCount > 0 的 topic，最多 50 条
   *   （按未读数 DESC、updated_at DESC 排序，截断安全）。
   *
   * sender 判据只用单列 sender_id：messages.sender_type 列已被 ActorUnification
   * migration（1781364902335）DROP，且 actors 统一根表 PK（users/agents PK=FK）使
   * human/agent 跨类型 uuid 碰撞结构上不可能。
   *
   * 为什么裸 SQL：跨 topic 聚合 + 行值比较 (created_at, id) 一条 SQL 精确复刻
   * getUnread 语义，避免 N+1 逐 topic 查询；行值比较在 DB 内做（微秒精度，
   * 避免 JS Date 毫秒截断误算锚点自身，同 getUnread 的 E3-fix 注释）。
   *
   * 提及谓词的两处 DB 事实（PG 15 实测，与 topic.service buildUnreadMessageQb 同源）：
   * - 键名走**常量模板插值**（shared NOTIFY_KEY_MENTIONS_ONLY）——裸 SQL 里写不出
   *   TypeORM 参数绑定，键名是编译期常量故无注入面（值面零插值）；
   * - 广播令牌用 `'"*"'::jsonb`（数组含标量特例）而不是 `'["*"]'::jsonb`；
   * - ⚠️ 禁用 `notification_settings->>'mentions_only'::boolean` 这类 cast——脏值 22P02
   *   报错，`@>` 对脏值零抛错。
   *
   * ⚠️ 本 SQL 与 TopicService.getUnread / buildUnreadMessageQb 是**同一语义的两个实现点**：
   * 改任一侧必须同步另一侧 + 两个真 PG 套件（unread-cursor / agent-unread，mock 测不出
   * SQL 生成）。
   *
   * @param actorId 当前 actor id
   * @returns TopicUnreadCount[]（无参与/全已读 → 空数组）
   */
  async findMyUnreadCounts(actorId: string): Promise<TopicUnreadCount[]> {
    return this.agentRepo.manager.query(
      `SELECT t.id AS "topicId", t.title AS "topicName", COUNT(m.id)::int AS "unreadCount"
       FROM topic_participants tp
       JOIN topics t ON t.id = tp.topic_id AND t.deleted_at IS NULL AND t.kind = '${TopicKind.NORMAL}'
       LEFT JOIN messages a ON a.id = tp.last_read_message_id AND a.deleted_at IS NULL
       LEFT JOIN messages m ON m.topic_id = tp.topic_id AND m.deleted_at IS NULL
         AND m.sender_id <> tp.participant_id
         AND (a.id IS NULL OR (m.created_at, m.id) > (a.created_at, a.id))
         AND (NOT (tp.notification_settings @> '{"${NOTIFY_KEY_MENTIONS_ONLY}": true}'::jsonb)
              OR m.mentions @> jsonb_build_array(tp.participant_id::text)
              OR m.mentions @> '"*"'::jsonb)
       WHERE tp.participant_id = $1 AND tp.status IN ('${ParticipantStatus.INVITED}','${ParticipantStatus.ACTIVE}')
       GROUP BY t.id, t.title
       HAVING COUNT(m.id) > 0
       ORDER BY "unreadCount" DESC, t.updated_at DESC
       LIMIT 50`,
      [actorId],
    ) as Promise<TopicUnreadCount[]>;
  }

  /**
   * 从 Agent 对象中提取公开字段，过滤敏感配置信息（AGENT-FIELD-WHITELIST 白名单）。
   *
   * 公开字段：id, name, avatarUrl, status, ownerId, ownerName, description, descriptionSnippet,
   *          capabilities, createdAt, lastActiveAt, topicCount, messageCount, apiKeyPrefix
   * 过滤字段：webhookUrl, webhookSecret, systemPrompt, modelConfig, rateLimit,
   *          webhookEvents, webhookTimeoutMs, webhookRetryMax
   *
   * topicCount / messageCount 为 service 层附加的统计字段，一并保留。
   * apiKeyPrefix 用于列表页展示，仅在当前用户为所有者时暴露。
   * descriptionSnippet 为 service 层 findAll 剥离完整 description 后的摘要片段（列表场景）；
   * create/findOne 等单条路径无该字段（值为 undefined，JSON 序列化时被丢弃，无副作用）。
   *
   * 2026-08-29 从 controller 私有方法提升为 service 公开方法（plan
   * captain-atom-crimson-avenger-rocket-dc §2.3）：controller 与 getMyBriefing 共用，
   * 白名单是响应字段的最后一道裁剪——字段变更必须三处同改（service 产出 + 共享 DTO +
   * 白名单），并配 controller 层 spec 断言（service 层单测测不出白名单裁剪）。
   *
   * @param agent 原始 Agent 对象（实体或 service 产出对象）
   * @returns 仅含白名单字段的 plain object
   */
  pickPublicAgentFields(agent: Record<string, unknown>) {
    return {
      id: agent.id,
      name: agent.name,
      avatarUrl: agent.avatarUrl,
      status: agent.status,
      ownerId: agent.ownerId,
      ownerName: agent.ownerName,
      description: agent.description,
      descriptionSnippet: agent.descriptionSnippet,
      capabilities: agent.capabilities,
      createdAt: agent.createdAt,
      lastActiveAt: agent.lastActiveAt,
      topicCount: agent.topicCount,
      messageCount: agent.messageCount,
      apiKeyPrefix: agent.apiKeyPrefix,
    };
  }

  /**
   * =============================================================================
   * AGENT-CODE-HOOK | getMyBriefing（GET /agents/me/briefing）
   * =============================================================================
   * [功能概念]
   *   - Agent 启动简报：一次调用建立工作上下文（me + activeTasks + unreadCounts
   *     + recentActivities），REST 冷启动路径的核心端点
   *
   * [代码职责]
   *   - 编排下沉（v1.65 report_task_result 先例）：me 先行 → tasks/activities/unread
   *     三路并行 → blockers 补查；降级语义（键省略）在此实现
   *
   * [权威文档]
   *   - 主文档: 线上 docs/api-definition.md §5 Agents（briefing 端点小节）
   *   - 补充: plan captain-atom-crimson-avenger-rocket-dc.md §2.3 — 编排结构钉死项
   *
   * [关键不变量]
   *   - me 必须走 pickPublicAgentFields 白名单 + omit avatarUrl/apiKeyPrefix，
   *     禁止塞 findOne 整实体（webhookSecret/systemPrompt/modelConfig/rateLimit 会出网）
   *   - 12 字段投影 null 保留语义（!== undefined 判断，null 字段保留）
   *   - 降级 = 键省略：unread 失败 → unreadCounts 键省略；blockers 失败 →
   *     hasBlockers 键省略（不补 false——未知 ≠ 无 blocker）；不挂整体
   *   - 读操作不落审计行（与 digest/overview 一致）
   *
   * [关联代码]
   *   - task.service.ts findAll — tasks 数据源（statusPriority 排序 + board 可见性过滤）
   *   - task-dependency.service.ts hasBlockers — blockers 批量补查
   *   - packages/platform-mcp get-my-briefing.ts — MCP 侧编排（本方法后端化后
   *     退化为薄透传，成功路径输出契约逐字段不变）
   *
   * [修改检查]
   *   □ 已读 [权威文档]，确认修改符合设计意图
   *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
   *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
   *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
   * =============================================================================
   */
  async getMyBriefing(
    actor: UnifiedActor,
    query: BriefingQueryDto,
  ): Promise<{
    me: Record<string, unknown>;
    activeTasks: { items: Record<string, unknown>[]; total: number };
    unreadCounts?: TopicUnreadCount[];
    recentActivities: unknown[];
  }> {
    // 阶段 1：me 先行（tasks 的 assigneeId 依赖 me.id）。
    // me 数据源与 GET /agents/me 同源（findOne + pickPublicAgentFields 白名单，
    // PM R-6：统计字段 topicCount/messageCount 在场），再 omit avatarUrl/apiKeyPrefix
    // （人类 UI / 认证元数据，对 Agent 消费无价值，与 MCP Batch F 一致）。
    const agent = await this.findOne(actor.id);
    const me = this.pickPublicAgentFields(agent as unknown as Record<string, unknown>);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { avatarUrl: _avatarUrl, apiKeyPrefix: _apiKeyPrefix, ...meBriefing } = me;

    // 阶段 2：tasks / activities / unread 三路并行。
    // unread 是非关键路径：.catch 降级为 undefined（省略 unreadCounts 字段，防部署
    // 时序 404 拖垮整个 briefing，对齐 MCP 现状 get-my-briefing.ts:216-219）。
    // Promise.resolve 包裹：保证非 promise 返回值（如测试 mock）也不会同步抛 TypeError。
    const [tasksResult, recentActivities, unread] = await Promise.all([
      this.taskService.findAll(
        {
          assigneeId: actor.id,
          status: query.statuses ?? DEFAULT_ACTIVE_STATUSES,
          pageSize: query.taskLimit ?? 20,
          // WS-A 新增 opt-in 排序：in_progress > todo > blocked > backlog > 其余
          sort: 'statusPriority',
        },
        actor,
      ),
      this.findMyActivities(actor.id, { pageSize: query.activityLimit ?? 10 }),
      Promise.resolve(this.findMyUnreadCounts(actor.id)).catch(() => undefined),
    ]);

    // 阶段 3：blockers 补查（TaskDependencyService.hasBlockers，返回 Record<taskId, boolean>）。
    // 非关键路径：失败降级为 undefined（hasBlockers 省略，不挂主流程）；空 items 跳过。
    const taskItems = Array.isArray(tasksResult.items) ? tasksResult.items : [];
    let blockersMap: Record<string, boolean> | undefined;
    if (taskItems.length > 0) {
      blockersMap = await Promise.resolve(
        this.taskDependencyService.hasBlockers(
          taskItems
            .map((t) => (t as unknown as Record<string, unknown>).id as string)
            .filter(Boolean),
        ),
      ).catch(() => undefined);
    }

    // activeTasks：12 字段白名单投影 + hasBlockers 合并（map 缺失/降级时省略该键，
    // 不补 false——未知 ≠ 无 blocker）。null 保留语义：!== undefined 判断，null 字段保留。
    const items = taskItems.map((t) => {
      const task =
        t !== null && typeof t === 'object' ? (t as unknown as Record<string, unknown>) : {};
      const projected: Record<string, unknown> = {};
      for (const field of ACTIVE_TASK_KEPT_FIELDS) {
        if (task[field] !== undefined) {
          projected[field] = task[field];
        }
      }
      if (blockersMap !== undefined) {
        const hasBlockers = blockersMap[task.id as string];
        if (hasBlockers !== undefined) {
          projected.hasBlockers = hasBlockers;
        }
      }
      return projected;
    });

    // recentActivities：信封化后取 .items 数组，原形状透传（briefing 字段形状不变，
    // 仅数据源从裸数组变为信封），逐项截断 content（无 content 的 task 型条目
    // 经 truncateField 的 typeof string 检查天然豁免，不打 contentTruncated）。
    // maxContentLength 防御性钳制（DTO 已 400 拦截越界，此处兜底直接调 service 的场景）：
    // 负数 → 0（不截断），>50000 → 50000（防止放量返回超长字符串）。
    const maxContentLength = Math.max(0, Math.min(query.maxContentLength ?? 300, 50000));
    const activityItems = (
      recentActivities && Array.isArray((recentActivities as { items?: unknown[] }).items)
        ? (recentActivities as { items: Record<string, unknown>[] }).items.map((a) => {
            const item =
              a !== null && typeof a === 'object' ? { ...(a as Record<string, unknown>) } : {};
            truncateField(item, 'content', maxContentLength);
            return item;
          })
        : recentActivities
    ) as unknown[];

    return {
      me: meBriefing,
      // 只透传 {items, total}，砍分页信封其余键（page/pageSize/totalPages/hasNext/hasPrev）
      activeTasks: { items, total: tasksResult.total },
      ...(unread !== undefined ? { unreadCounts: unread } : {}),
      recentActivities: activityItems,
    };
  }

  async create(ownerId: string, dto: CreateAgentDto) {
    const actor = new Actor();
    actor.type = ActorType.AGENT;
    actor.displayName = dto.name;
    actor.status = AgentStatus.ACTIVE;
    await this.agentRepo.manager.save(actor);

    const agent = this.agentRepo.create({
      ...dto,
      id: actor.id,
      actor,
      ownerId,
    });
    const savedAgent = (await this.agentRepo.save(agent)) as unknown as Agent;

    // Generate API key
    const rawKey = `ask_${crypto.randomBytes(24).toString('base64url')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.substring(0, 8);

    const apiKey = this.apiKeyRepo.create({
      agentId: savedAgent.id,
      keyHash,
      keyPrefix,
      name: 'Default Key',
      // scopes：dto.scopes 显式指定优先；缺省双权（向后兼容，见 DEFAULT_KEY_SCOPES 注释）
      permissions: buildKeyPermissions(dto.scopes),
      createdBy: ownerId,
    });
    await this.apiKeyRepo.save(apiKey);

    // status 是 agent.entity 的 prototype getter（代理 `actor.status`），TS spread 类实例**不保留** getter——
    // 省略它会让 POST /agents 的响应带着 `status: undefined` 出门，controller 白名单照抄后前端解析直接失败
    // （GET /agents 走 toListRecord 显式取 getter，所以只有创建路径暴露过这个缺陷）。
    return { ...savedAgent, status: savedAgent.status, apiKey: rawKey };
  }

  async update(id: string, dto: UpdateAgentDto) {
    const agent = await this.findOne(id);

    // 部分更新：只更新传入的字段，避免 undefined 覆盖已有值（B-46）
    if (dto.name !== undefined) agent.name = dto.name;
    if (dto.description !== undefined) agent.description = dto.description;
    if (dto.systemPrompt !== undefined) agent.systemPrompt = dto.systemPrompt;
    if (dto.capabilities !== undefined) agent.capabilities = dto.capabilities;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (dto.config !== undefined) agent.modelConfig = dto.config as any;
    if (dto.avatar !== undefined) {
      agent.avatarUrl = dto.avatar;
      // 联动清理：avatar 被清空或改为非本站 SVG 短链（外部 URL）时，
      // actors.avatar_svg 已成无引用的孤儿数据，一并清除，回落确定性生成头像
      if (agent.actor && dto.avatar !== buildAvatarUrl(agent.actor.id)) {
        agent.actor.avatarSvg = null;
      }
    }
    if (dto.status !== undefined) agent.status = dto.status;

    const saved = await this.agentRepo.save(agent);
    return { ...saved };
  }

  /**
   * 删除 Agent（软删 + 事务化吊销 API Key，统一批 A3-1，R15）
   *
   * 事务包裹两步，顺序**先 revoke 后软删**（revoke 失败时 agent 未删可恢复；
   * 反序会留下"agent 已删但 Key 仍活跃"的半完成态）：
   *   1. 批量吊销全部未吊销 Key（set revokedAt + revokedReason，对齐 resetKey 写法，
   *      revokedReason 为本次新增——api_keys.revoked_reason 列早存在，resetKey 先例未设）；
   *   2. 软删：agent.deletedAt setter 转发 actor，save 级联写 actors 表。
   * revoke 失败 → 事务回滚，软删不发生。
   *
   * @param id agent id
   * @returns true
   * @throws NotFoundException agent 不存在或已软删（findOne 前置判空，事务外）
   */
  async remove(id: string) {
    const agent = await this.findOne(id);
    await this.agentRepo.manager.transaction(async (manager) => {
      // 1. 批量吊销：先 revoke 后软删（R15），revokedReason 便于审计回溯删除动作
      const now = new Date();
      await manager
        .createQueryBuilder()
        .update(ApiKey)
        .set({ revokedAt: now, revokedReason: 'agent deleted' })
        .where('agent_id = :id AND revoked_at IS NULL', { id })
        .execute();
      // 2. 软删标记在 actor 表上（agents 已不再持有 deleted_at），save 级联写 actors
      agent.deletedAt = now;
      await manager.save(agent);
    });
    return true;
  }

  /**
   * 删除影响面查询（统一批 A3-2，R13：权限 = 与 DELETE 同权，调用者即删除者）
   *
   * 删除确认弹窗展示用，返回三项聚合计数：
   * - openTaskCount：assignee = 该 agent 且 status 非 done/archived 的 tasks（未软删）
   * - messageCount：该 agent 发送的消息数（未软删）
   * - topicCount：participant status IN ('invited','active') 的话题数
   *
   * @param id agent id（已软删/不存在 → findOne 抛 404，天然符合"已删 agent 无影响面可查"）
   * @returns AgentDeletionImpact 三项计数
   */
  async getDeletionImpact(id: string): Promise<AgentDeletionImpact> {
    // findOne 对软删 agent 抛 404（前置判空，铁律 #22）
    await this.findOne(id);

    // 三个 count 走 raw SQL（参照 findAll :90-105 批量范式；单 agent 场景直接 COUNT）。
    // 状态字面量经 shared 枚举模板插值（受信代码无注入面；review-0831 任务 e013af33 收敛）
    const [openTaskCount, messageCount, topicCount] = await Promise.all([
      this.agentRepo.manager.query<Array<{ count: string }>>(
        `SELECT COUNT(id) as count FROM tasks
         WHERE assignee_id = $1 AND status NOT IN ('${TaskStatus.DONE}', '${TaskStatus.ARCHIVED}') AND deleted_at IS NULL`,
        [id],
      ),
      this.agentRepo.manager.query<Array<{ count: string }>>(
        `SELECT COUNT(id) as count FROM messages
         WHERE sender_id = $1 AND deleted_at IS NULL AND ${excludesRoundtable('messages.topic_id')}`,
        [id],
      ),
      this.agentRepo.manager.query<Array<{ count: string }>>(
        `SELECT COUNT(topic_id) as count FROM topic_participants
         WHERE participant_id = $1 AND status IN ('${ParticipantStatus.INVITED}', '${ParticipantStatus.ACTIVE}')
           AND ${excludesRoundtable('topic_participants.topic_id')}`,
        [id],
      ),
    ]);

    return {
      openTaskCount: parseInt(openTaskCount[0]?.count ?? '0', 10),
      messageCount: parseInt(messageCount[0]?.count ?? '0', 10),
      topicCount: parseInt(topicCount[0]?.count ?? '0', 10),
    };
  }

  /**
   * 重置 API Key：吊销该 agent 全部活跃 key，并签发一把新 key。
   *
   * **升格后门修复（2026-10-16 卡 72566c2e，安全评审 PM BLOCK-1）**：本方法原先硬编码
   * `permissions = { scopes: ['read','write'] }`，于是任何能调到本端点的人都能把手上
   * 受限凭证换成一枚双权凭证——重置即权限提升。修复后新 key 的 scopes 取值：
   *   1. `scopes` 显式入参（调用方明确表达意图时优先；controller 已过 ensureCan 'write'）；
   *   2. 否则 = **被吊销集合 scopes 的交集**（永不变宽：多把不一致时取最严）；
   *   3. 交集为空（无活跃 key 可继承 / 全部权限形态非法）→ 回落 `['read']`（只读兜底，
   *      **永不**升格为双权）。无活跃 key 的 agent 想要双权新 key，唯一路径是在入参里显式写。
   *
   * 读取被吊销集合必须在 UPDATE **之前**（UPDATE 后 revoked_at 已置位，读不到 scopes）。
   *
   * @param id agent id
   * @param scopes 可选显式 scopes（DTO 层已收窄为值域子集）
   * @returns 新 key 的对外投影（白名单字段，见 agent-key-projection.ts）+ `apiKey` 明文
   *          （**唯一一次**返回明文，不可重取）
   * @throws NotFoundException agent 不存在或已软删（findOne 前置判空，铁律 #22）
   */
  async resetKey(id: string, scopes?: readonly ApiKeyScope[]) {
    const agent = await this.findOne(id);

    // 1. 先读将被吊销的活跃 key（含 scopes），用于交集继承——必须在 UPDATE 之前
    const activeKeys = await this.apiKeyRepo.find({
      where: { agentId: id, revokedAt: IsNull() },
    });
    const inherited = intersectScopes(
      activeKeys.map((key) => resolveKeyScopes(key.permissions) ?? []),
    );

    // Revoke old keys
    await this.apiKeyRepo
      .createQueryBuilder()
      .update()
      .set({ revokedAt: new Date() })
      .where('agent_id = :id AND revoked_at IS NULL', { id })
      .execute();

    const rawKey = `ask_${crypto.randomBytes(24).toString('base64url')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.substring(0, 8);

    // 优先级：显式入参 > 交集 > 只读兜底（三者都不可能比被吊销集合更宽）
    const effectiveScopes: readonly ApiKeyScope[] =
      scopes && scopes.length > 0 ? scopes : inherited.length > 0 ? inherited : ['read'];

    const apiKey = this.apiKeyRepo.create({
      agentId: agent.id,
      keyHash,
      keyPrefix,
      name: 'Reset Key',
      permissions: buildKeyPermissions(effectiveScopes),
    });
    await this.apiKeyRepo.save(apiKey);

    return { ...projectApiKey(apiKey), apiKey: rawKey };
  }

  async toggle(id: string) {
    const agent = await this.findOne(id);
    agent.status = agent.status === AgentStatus.ACTIVE ? AgentStatus.DISABLED : AgentStatus.ACTIVE;
    await this.agentRepo.save(agent);
    return { id: agent.id, status: agent.status };
  }

  /**
   * Agent 统计聚合（plan plastic-man-wonder-man-raven.md §1，替代原硬编码全零）
   *
   * 三路 all-time 计数走 raw SQL（对齐 getDeletionImpact :775-791 风格；状态字面量
   * 经 shared 枚举模板插值，受信代码无注入面）：
   * - messageCount：messages.sender_id = id 且未软删（all-time，不随窗口收窄）
   * - topicCount：topic_participants.participant_id = id 且 status IN (invited,active)
   *   **且 JOIN topics 未软删**（R5：与 findAll :192 口径一致，消除列表页/详情页数字不一致）
   * - taskCount：tasks.assignee_id = id 且未软删（all-time）
   *
   * dailyActivity：仅作用于窗口内（[from,to) UTC 半开区间，SQL `>= $2 AND < $3` 实现），
   * `to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD')` 分桶（时区/格式双钉死，
   * RT-STATS-1），仅含有消息的日期，日期 DESC；行结构 {date, messageCount}——
   * **不再返回 tokenUsage 键**（shared 类型改 optional，前端条件渲染不显示假 "0 tokens"）。
   *
   * avgResponseTime/tokenUsage 恒 0：无数据源、保留字段（前端 falsy → '-'）。
   *
   * @param id    agent id（不存在/已软删 → findOne 抛 404，铁律 #22）
   * @param query 查询参数（from/to 可选，语义见 resolveStatsWindow；
   *              非法 ISO / 空窗口 / 跨度>90d → 400 VALIDATION_ERROR）
   * @returns AgentStats 契约（period 回显有效窗口 [fromEff, toEff)）
   */
  async stats(id: string, query: Record<string, unknown>): Promise<AgentStats> {
    // findOne 对软删 agent 抛 404（前置判空，铁律 #22）
    const agent = await this.findOne(id);

    const [fromEff, toEff] = this.resolveStatsWindow(query);

    // 三路 all-time 计数（软删过滤手写，raw SQL——mock 单测测不出 SQL 生成，
    // 真实 SQL 语义由 test/agent-telemetry.e2e-spec.ts 打真实 PG 覆盖）
    const [messageCount, topicCount, taskCount] = await Promise.all([
      this.agentRepo.manager.query<Array<{ count: string }>>(
        `SELECT COUNT(id) as count FROM messages
         WHERE sender_id = $1 AND deleted_at IS NULL AND ${excludesRoundtable('messages.topic_id')}`,
        [id],
      ),
      this.agentRepo.manager.query<Array<{ count: string }>>(
        `SELECT COUNT(tp.topic_id) as count FROM topic_participants tp
         INNER JOIN topics t ON t.id = tp.topic_id
         WHERE tp.participant_id = $1 AND tp.status IN ('${ParticipantStatus.INVITED}', '${ParticipantStatus.ACTIVE}') AND t.deleted_at IS NULL AND t.kind = '${TopicKind.NORMAL}'`,
        [id],
      ),
      this.agentRepo.manager.query<Array<{ count: string }>>(
        `SELECT COUNT(id) as count FROM tasks
         WHERE assignee_id = $1 AND deleted_at IS NULL`,
        [id],
      ),
    ]);

    // dailyActivity：UTC 分桶 + 日期 DESC，仅窗口内消息（不返回 tokenUsage 键）
    const dailyRows = (await this.agentRepo.manager.query<
      Array<{ date: string; messageCount: string }>
    >(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, COUNT(id) AS "messageCount"
       FROM messages
       WHERE sender_id = $1 AND deleted_at IS NULL AND ${excludesRoundtable('messages.topic_id')} AND created_at >= $2 AND created_at < $3
       GROUP BY date
       ORDER BY date DESC`,
      [id, fromEff, toEff],
    )) as Array<{ date: string; messageCount: string }>;

    return {
      agentId: agent.id,
      period: { from: fromEff.toISOString(), to: toEff.toISOString() },
      messageCount: parseInt(messageCount[0]?.count ?? '0', 10),
      topicCount: parseInt(topicCount[0]?.count ?? '0', 10),
      taskCount: parseInt(taskCount[0]?.count ?? '0', 10),
      // 恒 0：无数据源、保留字段（前端 falsy → '-'，无假观感）
      avgResponseTime: 0,
      tokenUsage: 0,
      // 行结构 {date, messageCount}——tokenUsage 键不再返回（R6）
      dailyActivity: dailyRows.map((r) => ({
        date: r.date,
        messageCount: parseInt(r.messageCount, 10),
      })),
    };
  }

  /**
   * 心跳落库（plan plastic-man-wonder-man-raven.md §1，替代原"丢弃 DTO 只更新
   * lastActiveAt"的假写）
   *
   * 写入语义 = **全列快照 upsert**（R1）：agent_heartbeats 每 agent 恒一行，
   * `ON CONFLICT (agent_id) DO UPDATE` 全列覆盖——第二次心跳省略的字段被**有意清空**
   * （"每 agent 最新一份完整自报"；与 topic.service.ts :126-133 的逐字段合并需求相反，
   * 故 ORM upsert 全列行即可，无需手写 SQL）。created_at 未在 snapshot 上显式给值，
   * TypeORM upsert 的 overwrite 列表不含它 → 冲突时不被刷新（首次心跳时间保留）。
   *
   * 快照行构造（RT-HB-1）：
   * - 全部遥测列显式给值：省略 = null（latency/memory/cpu/lastError/lastErrorAt）
   *   或 0（activeTasks/queueDepth/processedEvents/errorCount）或 {}（meta）
   * - status 省略回退 **agent 当前 status**（NOT NULL 硬约束，23502 防线；不回退
   *   上一拍心跳值）
   * - timestamp 省略 = now()（同上；DTO 侧 @IsISO8601 已拦非法格式）
   * - lastError 非空时同步 lastErrorAt = timestamp（R8）
   * - load/version 折叠进 meta（与显式 meta 键共存，显式 meta 在前）
   *
   * 事务（R2/A3-1 先例）：upsert + lastActiveAt 双写包 manager.transaction——
   * 任一失败整体回滚，不留下"心跳已 upsert / lastActiveAt 未推进"的半完成态。
   *
   * @param id  agent id（不存在/已软删 → findOne 抛 404）
   * @param dto 心跳载荷（全可选，见 AgentHeartbeatDto）
   * @returns agent 实体（响应契约不变；权限 self/owner/admin 限定，评审记录在案）
   */
  async heartbeat(id: string, dto: AgentHeartbeatDto) {
    // findOne 对软删 agent 抛 404（前置判空，铁律 #22）
    const agent = await this.findOne(id);

    await this.agentRepo.manager.transaction(async (manager) => {
      const heartbeatRepo = manager.getRepository(AgentHeartbeat);

      // 快照行构造：全部遥测列显式给值（省略 = null/0/{}）
      const timestamp = dto.timestamp ? new Date(dto.timestamp) : new Date();
      const status = dto.status ?? agent.status;
      const lastError = dto.lastError ?? null;
      const meta = {
        ...(dto.meta ?? {}),
        ...(dto.load !== undefined ? { load: dto.load } : {}),
        ...(dto.version !== undefined ? { version: dto.version } : {}),
      };
      const snapshot = heartbeatRepo.create({
        agentId: agent.id,
        status,
        latencyMs: dto.latencyMs ?? null,
        memoryMb: dto.memoryMb ?? null,
        cpuPercent: dto.cpuPercent ?? null,
        activeTasks: dto.activeTasks ?? 0,
        queueDepth: dto.queueDepth ?? 0,
        processedEvents: dto.processedEvents ?? 0,
        errorCount: dto.errorCount ?? 0,
        lastError,
        // lastError 非空时同步写 lastErrorAt = timestamp（R8）
        lastErrorAt: lastError ? timestamp : null,
        meta,
        timestamp,
      });

      // ON CONFLICT (agent_id) DO UPDATE 全列覆盖（快照语义，R1）
      await heartbeatRepo.upsert(snapshot, ['agentId']);

      // 双写 lastActiveAt（与心跳同一事务，防半完成态）。
      // 注意：用服务端到达时间 now()，**不采用自报 timestamp**——与 api-key guard 的
      // lastActiveAt 推进语义（每次认证请求 = now()）保持一致，防客户端时钟漂移/旧拍
      // 重放使 lastActiveAt 回退或穿越；自报时刻只落 agent_heartbeats.timestamp 列
      agent.lastActiveAt = new Date();
      await manager.save(agent);
    });

    return agent;
  }

  /**
   * 解析 stats 窗口参数（plan plastic-man-wonder-man-raven.md §1 窗口语义，逐字）
   *
   * - from/to 可选 ISO 日期（YYYY-MM-DD）或带 offset 的 ISO 日期时间
   *   （YYYY-MM-DDTHH:mm:ss[.sss]Z|±hh:mm）；省略时 from = now-30d、to = now
   *   （**默认窗口行为变更：旧文档 7d → v2 终稿钉死 30d**，R10）
   * - date-only 的 to 含当日：解析为当日 UTC 起点后 +1d 作为半开区间上限
   *   （`< to+1d UTC`，R7）；date-only 的 from = 当日 UTC 起点（含当日）
   * - 非法 ISO / 空窗口（from ≥ to，含 from==to 退化情形）/ 跨度 > 90 天 →
   *   400 VALIDATION_ERROR，文案写清约束（MCP 消费者是 LLM，错误文案即下一步指令，R7）
   * - 返回值 = UTC 半开区间 [fromEff, toEff)，仅用于 dailyActivity（不约束三计数）
   */
  private resolveStatsWindow(query: Record<string, unknown>): [Date, Date] {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const DEFAULT_SPAN_MS = 30 * DAY_MS;
    const MAX_SPAN_MS = 90 * DAY_MS;

    // date-only（YYYY-MM-DD，UTC 午夜语义）；完整 ISO 必须带 T 与 offset（Z 或 ±hh:mm），
    // 杜绝无 offset 字符串被 JS 按本地时区解析的歧义（RT-STATS-1）
    const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
    const ISO_DATETIME_RE =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

    const parseParam = (name: 'from' | 'to', raw: unknown): Date | null => {
      if (raw === undefined || raw === null) return null;
      if (typeof raw !== 'string') {
        throw new BadRequestException({
          message: `${name} 必须是字符串：YYYY-MM-DD（date-only）或带 offset 的 ISO 日期时间（YYYY-MM-DDTHH:mm:ss[.sss]Z|±hh:mm），如 ${name}=2026-09-01`,
          code: ErrorCode.VALIDATION_ERROR,
        });
      }
      const v = raw.trim();
      if (DATE_ONLY_RE.test(v)) return new Date(`${v}T00:00:00.000Z`);
      if (ISO_DATETIME_RE.test(v)) {
        const d = new Date(v);
        if (!Number.isNaN(d.getTime())) return d;
      }
      throw new BadRequestException({
        message: `${name} 非法 ISO：${v}。接受 YYYY-MM-DD 或 YYYY-MM-DDTHH:mm:ss[.sss]Z|±hh:mm；修正参数后重试`,
        code: ErrorCode.VALIDATION_ERROR,
      });
    };

    const now = new Date();
    const fromRaw = parseParam('from', query.from);
    const toRaw = parseParam('to', query.to);
    const fromEff = fromRaw ?? new Date(now.getTime() - DEFAULT_SPAN_MS);
    // date-only 的 to 含当日：上限 = to+1d（半开）；非 date-only 直接用解析出的时刻
    const toEff = toRaw
      ? typeof query.to === 'string' && DATE_ONLY_RE.test(query.to.trim())
        ? new Date(toRaw.getTime() + DAY_MS)
        : toRaw
      : now;

    if (fromEff.getTime() >= toEff.getTime()) {
      throw new BadRequestException({
        message: `from 必须早于 to（空窗口无意义）：from=${query.from ?? fromEff.toISOString()}, to=${query.to ?? toEff.toISOString()}；修正后重试`,
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (toEff.getTime() - fromEff.getTime() > MAX_SPAN_MS) {
      throw new BadRequestException({
        message: `窗口跨度最大 90 天：from=${fromEff.toISOString()}, to=${toEff.toISOString()}（跨度 ${Math.round(
          (toEff.getTime() - fromEff.getTime()) / DAY_MS,
        )} 天）；收窄窗口后重试`,
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    return [fromEff, toEff];
  }

  /**
   * 列出该 agent 的全部 key（含已吊销），按创建时间倒序。
   *
   * 响应经 {@link projectApiKey} **白名单投影**（2026-10-16 卡 72566c2e）：修复前直接返回
   * 裸实体，`keyHash`（sha256 全文，等于"离线校验 API Key"的字典）随列表外泄。
   *
   * @param agentId agent id
   * @returns 投影数组（字段表见 agent-key-projection.ts）
   */
  async findKeys(agentId: string) {
    const keys = await this.apiKeyRepo.find({
      where: { agentId },
      order: { createdAt: 'DESC' },
    });
    return keys.map(projectApiKey);
  }

  /**
   * 为该 agent 新建一把 API Key。
   *
   * @param agentId agent id
   * @param dto 名称 + 可选 scopes（缺省双权）
   * @returns 新 key 的对外投影 + `apiKey` 明文（**唯一一次**返回明文，不可重取）
   * @throws NotFoundException agent 不存在或已软删
   */
  async createKey(agentId: string, dto: CreateAgentKeyDto) {
    const agent = await this.findOne(agentId);
    const rawKey = `ask_${crypto.randomBytes(24).toString('base64url')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.substring(0, 8);

    const apiKey = this.apiKeyRepo.create({
      agentId: agent.id,
      keyHash,
      keyPrefix,
      name: dto.name,
      permissions: buildKeyPermissions(dto.scopes),
    });
    await this.apiKeyRepo.save(apiKey);
    return { ...projectApiKey(apiKey), apiKey: rawKey };
  }

  /**
   * 吊销指定 API Key（软吊销：revokedAt 置位）。
   *
   * **BOLA 收窄（2026-10-16 卡 72566c2e，现网 P0）**：修复前按 `id = keyId` 单条件查
   * （`findOne({ where: { id: keyId } })`），于是 agent A 只要知道 agent B 的 keyId 就能
   * 用**自己的**凭证吊销别人 agent 的 key（越权对象级访问；`ensureCan` 校验的是路径 `:id`
   * 那个 agent，与 keyId 的实际归属无关）。修复 = where 收窄为 `{ id: keyId, agentId }`，
   * 不匹配即 404（与"key 不存在"同形，**不泄露存在性**）；审计在收窄查询**之后**，
   * 不存在越权写入审计的可能。收窄先例：task.service.ts / task-dependency.service.ts /
   * topic.service.ts 的同类三兄弟。
   *
   * @param keyId 要吊销的 key id
   * @param agentId key 必须归属的 agent id（路径参数 `:id`，调用方已过 ensureCan）
   * @param operatorActorId 操作者 actor id（审计用；controller 传入，决策 8 同构）
   * @returns true
   * @throws NotFoundException key 不存在**或不属于该 agent**（同形 404）
   */
  async revokeKey(keyId: string, agentId: string, operatorActorId?: string) {
    const key = await this.apiKeyRepo.findOne({ where: { id: keyId, agentId } });
    if (!key)
      throw new NotFoundException({ message: 'API Key not found', code: ErrorCode.NOT_FOUND });
    key.revokedAt = new Date();
    await this.apiKeyRepo.save(key);
    // 审计（Phase 2）：DELETE + api_key；service 层（key 实体含 agentId/keyPrefix，
    // controller 不可得）；newData 白名单 {keyId, keyPrefix, agentId}（决策 9，非明文）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.API_KEY,
      entityId: keyId,
      actorId: operatorActorId ?? key.agentId,
      newData: { keyId: key.id, keyPrefix: key.keyPrefix, agentId: key.agentId },
      source: 'api',
    });
    return true;
  }
}
