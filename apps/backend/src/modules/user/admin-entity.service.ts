/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - `GET /admin/entities`：admin-only 的**统一实体目录**，把人类账号与 Agent 放进
 *     同一条分页主线（Web Next `/users` 的 Tabs + 搜索 + 分页的数据源）。
 *
 * [代码职责]
 *   - 分页根是 `actors`（唯一身份根表），**不 left join 子表做分页**、不做 UNION：
 *     先按 actor 稳定序取一页 id，再常量次批量取 users / agents / 统计 / ownerCounts。
 *   - 本层只做编排与白名单构造；人类投影委托 UserService.toDirectoryItem，
 *     Agent 取数与统计委托 AgentService.findListRowsByIds / loadListStats。
 *
 * [权威文档]
 *   - 主文档: docs/api-definition.md §4.7 Admin 实体目录、按归属筛选与单条详情（响应契约
 *     以 packages/shared/src/dto/admin-entity-response.dto.ts 为代码侧单一事实源）
 *   - 消费方: docs/frontend/web-next-foundation.md（Web Next 页面消费语义 Token）
 *
 * [关键不变量]
 *   - **行集谓词**：`type` 与子表 profile 必须配对（human↔users、agent↔agents），
 *     且排除 SYSTEM 与软删 actor——profile 用 EXISTS 子查询表达，不用 join。
 *   - **kindCounts 与 q、ownerId 同口径、与当前 kind 无关**，恒有 all = human + agent；
 *     `total` 才跟当前 kind 走。两者混用会让 Tabs 计数在切页时抖动。
 *   - **排序必须有全序 tie-break**：`created_at DESC, id DESC`（同秒创建的行在页边界
 *     不重复、不遗漏）。
 *   - **Agent 条目逐字段白名单构造**：禁止 spread Agent 实体，也不得套用
 *     AgentService.toListRecord（后者刻意保留实体运行配置字段，安全边界在旧 controller）。
 *     apiKeyPrefix / systemPrompt / modelConfig / webhook* / rateLimit 一律不出网。
 *   - human 行不返回 preferences；头像键统一叫 avatarUrl。
 *   - 批量取数后**按 actor 页序重排**：子查询无 ORDER BY，不能依赖返回顺序。
 *
 * [关联代码]
 *   - admin-entity.controller.ts — 方法级 JwtAuthGuard + RolesGuard + @Roles(ADMIN)
 *   - dto/admin-entity-query.dto.ts — kind/q/page/pageSize 的格式层校验
 *   - user.service.ts findDirectoryUsersByIds / toDirectoryItem — 人类取数与投影
 *   - agent.service.ts findListRowsByIds / loadListStats / countByOwnerIds — Agent 侧
 *   - test/admin-entities.e2e-spec.ts — 真 PG 覆盖（EXISTS 谓词、分页序、统计、软删）
 *
 * [铁律关联] #20(设计不可为测试改动) #21(双层校验) #23(ORM/SQL 语义需真 PG 覆盖)
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 新增筛选/字段时同步 shared DTO、controller Swagger 与真 PG e2e
 *   □ 任何让 Agent 侧走 spread 的改动都不接受（敏感配置外泄）
 * =============================================================================
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, Repository } from 'typeorm';
import {
  ADMIN_ENTITY_KIND_FILTERS,
  ADMIN_ENTITY_KINDS,
  ActorType,
  ErrorCode,
} from '@agent-chamber/shared';
import type {
  AdminAgentEntityItem,
  AdminEntityItem,
  AdminEntityKindCounts,
  AdminEntityKindFilter,
  AdminEntityPage,
} from '@agent-chamber/shared';
import { Actor } from '../../database/entities/actor.entity';
import { Agent } from '../../database/entities/agent.entity';
import { buildPaginatedResponse } from '../../common/utils/pagination';
import { UserService } from './user.service';
import { AgentService, type AgentListStats } from '../agent/agent.service';
import type { AdminEntityQueryDto } from './dto/admin-entity-query.dto';

/**
 * 行集谓词：`actor.type` 与子表 profile **配对**。
 *
 * 为什么用 EXISTS 而不是 join：
 * - 分页根必须是 actors。join 子表会让 `skip/take` 与 `getCount` 的 SQL 形状依赖
 *   关联基数（一对一到此为止还安全，但 UNION/多态扩展时会立刻变成重复行）；
 * - EXISTS 只回答"这个 actor 有没有对应 profile"，不复制投影、不放大行数。
 *
 * 为什么必须配对：历史上 actor 行与其子表行由应用层两次写入（actors 先落、profile 后落）。
 * 只信 `actor.type` 会产出 `id` 在 users/agents 里都不存在的"幽灵行"，前端点进详情就是 404。
 * SYSTEM actor 由这两个谓词的 type 条件一并排除。
 */
const HUMAN_PROFILE_SQL = `(actor.type = 'human' AND EXISTS (SELECT 1 FROM users u WHERE u.id = actor.id))`;
const AGENT_PROFILE_SQL = `(actor.type = 'agent' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = actor.id))`;

/**
 * 搜索谓词（`q` 由 TypeORM 参数绑定，禁止字符串拼接）。
 *
 * 字段面按 kind 隔离：human 只搜自己的身份字段，agent 只搜自己的名称/描述；
 * 若把两组 OR 混在一起，human 的 email 会命中 agent 分支（反之亦然），
 * 让"切 Tab 后结果变多"成为不可解释的行为。
 */
const HUMAN_SEARCH_SQL = `(actor.display_name ILIKE :q OR EXISTS (
  SELECT 1 FROM users u WHERE u.id = actor.id AND (u.email ILIKE :q OR u.username ILIKE :q)
))`;
const AGENT_SEARCH_SQL = `EXISTS (
  SELECT 1 FROM agents a WHERE a.id = actor.id AND (a.name ILIKE :q OR a.description ILIKE :q)
)`;

/** 缺省分页（DTO 缺省值被绕过时的兜底，与 Query DTO 保持一致） */
const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;

@Injectable()
export class AdminEntityService {
  constructor(
    @InjectRepository(Actor)
    private readonly actorRepo: Repository<Actor>,
    private readonly userService: UserService,
    private readonly agentService: AgentService,
  ) {}

  /**
   * 查询统一实体目录。
   *
   * 查询次数恒为 7（与页大小、结果构成无关）：
   * 2 个 kind 计数 + 1 个分页 id 查询 + 4 个批量取数（users / agents / stats / ownerCounts）。
   * 其中 4 个批量取数对空 id 列表短路，不产生 SQL。
   *
   * @param query 已过格式校验的查询参数（绕过 pipe 的直接调用也能工作）
   * @returns 标准分页信封 + kindCounts
   */
  async list(query: AdminEntityQueryDto): Promise<AdminEntityPage> {
    const kind: AdminEntityKindFilter = query.kind ?? ADMIN_ENTITY_KIND_FILTERS[0];
    const page = Math.max(1, query.page ?? DEFAULT_PAGE);
    const pageSize = Math.min(100, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE));
    const q = (query.q ?? '').trim();

    // 计数与分页查询并行：两者互不依赖，且共用同一组谓词构造
    const [humanCount, agentCount, actorRows] = await Promise.all([
      this.createActorQb(ADMIN_ENTITY_KINDS.HUMAN, q, query.ownerId).getCount(),
      this.createActorQb(ADMIN_ENTITY_KINDS.AGENT, q, query.ownerId).getCount(),
      this.createActorQb(kind, q, query.ownerId)
        .select(['actor.id', 'actor.type', 'actor.createdAt'])
        .orderBy('actor.createdAt', 'DESC')
        // 全序 tie-break：同一 created_at 的行在页边界必须稳定（否则翻页会重复/漏条）
        .addOrderBy('actor.id', 'DESC')
        .skip((page - 1) * pageSize)
        .take(pageSize)
        .getMany(),
    ]);

    const kindCounts: AdminEntityKindCounts = {
      all: humanCount + agentCount,
      human: humanCount,
      agent: agentCount,
    };
    const total =
      kind === ADMIN_ENTITY_KINDS.HUMAN
        ? humanCount
        : kind === ADMIN_ENTITY_KINDS.AGENT
          ? agentCount
          : kindCounts.all;

    const items = await this.projectActors(actorRows);
    return { ...buildPaginatedResponse(items, total, page, pageSize), kindCounts };
  }

  /** 单条与列表共用有效 actor 谓词和白名单，关联导航不能绕过任一过滤。 */
  async detail(id: string): Promise<AdminEntityItem> {
    const rows = await this.createActorQb('all', '')
      .andWhere('actor.id = :id', { id })
      .select(['actor.id', 'actor.type'])
      .getMany();
    const [item] = await this.projectActors(rows);
    if (!item) {
      throw new NotFoundException({
        message: 'Directory entity not found',
        code: ErrorCode.ACTOR_NOT_FOUND,
      });
    }
    return item;
  }

  private async projectActors(actorRows: Actor[]): Promise<AdminEntityItem[]> {
    const humanIds = actorRows.filter((row) => row.type === ActorType.HUMAN).map((row) => row.id);
    const agentIds = actorRows.filter((row) => row.type === ActorType.AGENT).map((row) => row.id);

    // 常量次批量取数（空数组由被调方短路）。includeKeyPrefix=false：目录契约不含凭证元数据。
    const [users, agents, stats, ownerCounts] = await Promise.all([
      this.userService.findDirectoryUsersByIds(humanIds),
      this.agentService.findListRowsByIds(agentIds),
      this.agentService.loadListStats(agentIds, { includeKeyPrefix: false }),
      this.agentService.countByOwnerIds(humanIds),
    ]);

    const userMap = new Map(users.map((user) => [user.id, user]));
    const agentMap = new Map(agents.map((agent) => [agent.id, agent]));

    // 按 actor 页序重排：批量查询没有 ORDER BY，且两个子表的结果天然分组
    const items: AdminEntityItem[] = [];
    for (const row of actorRows) {
      if (row.type === ActorType.HUMAN) {
        const user = userMap.get(row.id);
        // 竞态兜底：分页查询与批量取数之间行被软删/改型 → 丢弃而不是产出半行
        if (!user) continue;
        items.push(this.userService.toDirectoryItem(user, ownerCounts.get(row.id) ?? 0));
      } else if (row.type === ActorType.AGENT) {
        const agent = agentMap.get(row.id);
        if (!agent) continue;
        items.push(this.toAgentItem(agent, stats));
      }
    }

    return items;
  }

  /**
   * Actor 行集查询构造器（计数与分页共用，保证两者同口径）。
   *
   * 软删：Actor 是 `@DeleteDateColumn` 根实体，TypeORM 会自动追加 `deleted_at IS NULL`；
   * 这里显式再写一次，防止将来有人 `withDeleted()` 或把谓词搬进子查询时静默放开软删。
   *
   * @param kind 当前 kind（all = human ∪ agent）
   * @param q 已 trim 的搜索词（空串 = 不搜）
   */
  private createActorQb(kind: AdminEntityKindFilter, q: string, ownerId?: string) {
    const qb = this.actorRepo
      .createQueryBuilder('actor')
      .where('actor.deleted_at IS NULL')
      .andWhere(
        new Brackets((w) => {
          if (kind === ADMIN_ENTITY_KINDS.HUMAN) {
            w.where(HUMAN_PROFILE_SQL);
          } else if (kind === ADMIN_ENTITY_KINDS.AGENT) {
            w.where(AGENT_PROFILE_SQL);
          } else {
            w.where(`(${HUMAN_PROFILE_SQL} OR ${AGENT_PROFILE_SQL})`);
          }

          if (!q) return;
          const pattern = `%${q}%`;
          if (kind === ADMIN_ENTITY_KINDS.HUMAN) {
            w.andWhere(HUMAN_SEARCH_SQL, { q: pattern });
          } else if (kind === ADMIN_ENTITY_KINDS.AGENT) {
            w.andWhere(AGENT_SEARCH_SQL, { q: pattern });
          } else {
            // all：human 行只按其人类字段命中，agent 行只按其 Agent 字段命中
            w.andWhere(
              `((${HUMAN_PROFILE_SQL} AND ${HUMAN_SEARCH_SQL}) OR (${AGENT_PROFILE_SQL} AND ${AGENT_SEARCH_SQL}))`,
              { q: pattern },
            );
          }
        }),
      );
    if (ownerId) {
      qb.andWhere(
        "actor.type = 'agent' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = actor.id AND a.owner_id = :ownerId)",
        { ownerId },
      );
    }
    return qb;
  }

  /**
   * Agent 条目投影（**逐字段白名单**，禁止 spread）。
   *
   * 与 AgentService.toListRecord 的区别：后者是 GET /agents 的列表形状，刻意保留
   * systemPrompt / modelConfig / webhook* / apiKeyPrefix 等实体字段（安全边界在旧
   * controller 的白名单）。本端点没有那层 controller 裁剪，因此在这里直接把字段写死。
   * 新增字段必须先改 shared DTO 并在这里显式赋值——不要用 `...agent` 图省事。
   *
   * @param agent 已加载 actor/owner 的 Agent 实体
   * @param stats 批量统计
   */
  private toAgentItem(agent: Agent, stats: AgentListStats): AdminAgentEntityItem {
    const owner = agent.owner;
    return {
      kind: 'agent',
      id: agent.id,
      name: agent.name,
      status: agent.status,
      avatarUrl: agent.avatarUrl ?? null,
      createdAt: agent.createdAt,
      lastActiveAt: agent.lastActiveAt,
      ownerId: agent.ownerId,
      // 所有者软删时其 actor 在 join 中为 NULL，displayName getter 回落 null →
      // 取 username；两者都没有才是 '-'（与 GET /agents 列表同一回退链）
      ownerName: owner?.displayName ?? owner?.username ?? '-',
      descriptionSnippet: agent.description?.slice(0, 200) ?? null,
      capabilities: agent.capabilities ?? [],
      topicCount: stats.topicCountMap.get(agent.id) ?? 0,
      messageCount: stats.messageCountMap.get(agent.id) ?? 0,
    };
  }
}
