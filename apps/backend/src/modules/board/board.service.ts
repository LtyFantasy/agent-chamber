/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 看板列分页与全板标签元数据；Board Digest 实时总揽装配（含圆桌平台级指标）
 * [代码职责] 路径决定列归属，复用任务筛选并聚合未删除任务标签；删列/重排经列先锁事务维护整列位置。
 *        getDigest 实时装配总揽视图：open 分布走 GROUP BY、nextUp 走 take(limit)、
 *        圆桌段走进程内短 TTL 缓存 + single-flight（board-digest-cache.ts）。
 * [权威文档] DocSpace Agent Chamber: docs/api-definition.md §7.1、§7.3b、§7.10、§7.29、§7（digest）；docs/spec.md Task。
 *        成员管理见 docs/api-definition.md §7.4、§7.5a–d 和 docs/architecture.md §7.2。
 * [关键不变量] 两条读取面返回明确 hasBlockers；状态缺省、权限与数据库数据保持既有合同。
 *        digest 响应键集合是消费端契约（含 docsTotal/hints 的条件性出现）；priorityDistribution
 *        恒为精确分布（p0..p3 含 0 值）且其和 = nextUpTotal；nextUp 只加载前 openLimit 行。
 *        圆桌段缓存为 per-process，单次响应陈旧上界 = TTL + 一次加载耗时（契约见
 *        board-digest-cache.ts；实例数只放大两实例快照之差，不放大单响应陈旧）。
 * [设计文档]
 *   - 主文档: docs/architecture.md §3.2.3 (Board / Task)
 *   - 补充: DocSpace Agent Chamber docs/api-definition.md §7.3b（列归属与读取权限）
 *   - 任务分页: docs/api-definition.md §7（Boards/Tasks 分页与字段精简契约，v1.16.0）
 *   D5: canAccess()/effectiveVisibility() 已从 Service 删除，权限检查迁移到 Controller。
 *         Service 只做业务：findById() + enrich()。见 memory/2026-06-05.md
 *   BoardDetail 与 tasks 解耦：findById 不再 join tasks，taskCount 通过 QueryBuilder 聚合。
 *   MINE-QUERY(v1.70): findAll 收到 mine=true 走 AccessQueryService.getMyBoardIds
 *         （creator+member 去 open 源，admin 不短路）。缓存键 board:mine:<actorKey> 前缀隔离。
 *   目录响应 summary 沿用未分页的看板可见性过滤，且与每板卡片使用同一任务统计口径。
 *   Board description 窄写（B 批）: `patchDescription` 只碰 description；事务内 FOR UPDATE
 *         锁单行 → 同 EntityManager 重跑写权限 → 幂等 → hash → match → 写。权限必须先于
 *         幂等，撤权后同 clientRequestId 不得回放成功。enrich/digest 派生 descriptionHash。
 *
 * [踩坑索引] B-45(reorder返回null) B-41(列表页任务统计0/0) B-5(可见性缺失) B-6(可见性继承缺失) D5(权限迁移) B-50(列表权限过滤) B-52(creator缺成员行) R1(公共解析收口) A2.5(写入口assertActorUsable) A2.5b(移除入口不拦截+create/update补齐) V2-N2(reorderTasks 是批量跨板搬运通道/removeList.moveTasksTo 亦然)
 *
 * [铁律关联] #18(不变量检查) #4(文档优先) #12(文档联动)
 *
 * [详细踩坑]（最多 5 条，按严重/最近排序）
 *   A2.5b: 拦截只针对"新增引用"——removeEditor/uninviteAgent 查 actors（withDeleted），
 *       允许清理已删人类或 Agent 的成员行。旧 invitedAgentIds 差集只移除 Agent 普通成员。
 *       create/update invitedAgentIds 走
 *       assertActorUsable（create 一刀切；update 只拦 toAdd——存量含已删成员不拦，
 *       set 语义全量替换否则永远无法保存）。2026-08-26 统一批 A2.5b 修正。
 *   A2.5: 新增类写入口（addEditor/inviteAgent + create/update invitedAgentIds）走
 *       ActorProfileService.assertActorUsable（存在+未软删两态，404 AGENT_NOT_FOUND，
 *       覆盖"从未存在"与"已删除"——契约 docs/spec.md §1 规则 6）。2026-08-26 统一批 A2.5。
 *   R1: Actor.deletedAt 是 @DeleteDateColumn({ select: false })——withDeleted 只解除过滤不选
 *       列。本文件所有 actor 投影（enrich 成员 / digest assignee）一律经 ActorProfileService
 *       .resolveProfiles 取 deletedAt/type/name，禁止散落 queryBuilder 或自建 actors 查询
 *       （收口见 common/services/actor-profile.service.ts，契约 docs/spec.md §1）。2026-08-26 统一批 A2。
 *   B-52: create() 历史上只给 invitedAgentIds 写成员行，creator 不落表——成员列表缺席
 *         + AccessQueryService 按成员表算可见性对 creator 不命中（4b1ddd1c）。修复：
 *         creator 落 role='editor' 且 invitedBy=null 行，invited 列表过滤 creator 防
 *         PK 冲突；removeEditor/uninviteAgent 对 creator 拒绝（409），防 bug 经删除
 *         路径复活。存量数据由 BackfillCreatorMembership1787300000000 回填
 *   BoardDetail 不再 join tasks: findById relations 改为 ['lists']；enrich 通过 QueryBuilder
 *     聚合 taskCount / completedTaskCount / 每列 taskCount，避免大 Board 全量加载任务。
 *   B-45: reorderLists/reorderTasks 返回 null。TypeORM 实体序列化时动态赋值丢失。
 *         修复：返回 plain object 数组 [ { ...entity } ] 而非实体数组。
 *         见 memory/2026-06-05.md
 *   B-41: Board findAll 列表页任务统计始终显示 0/0。TypeORM 实体动态赋值在 NestJS
 *         序列化时被数据库原始值覆盖。修复：显式展开为 plain object
 *         { ...b, taskCount, completedTaskCount }。见 memory/2026-06-04.md §11
 *   B-50: Topic/Board 列表接口在 Controller 层过滤，导致分页 total 与 items 不一致。
 *         修复：findAll 接收 actor，改为 QueryBuilder 在 Service 层加 IN 过滤，空白名单
 *         直接返回空分页，保持 total 与 items 同源。见 Plan §2.3 / §2.4。
 *
 * [关联代码] task-position.ts 的 assertMilestonePlacement 保护批量转移，见 API §7.14。
 * [修改检查]
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #12）
 *   □ 修复 Bug 见 change-checklists.md §8
 * =============================================================================
 */
import { isRoundtableEnabled } from '../../common/roundtable-availability';
import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository, In, IsNull, Not } from 'typeorm';
import { Board } from '../../database/entities/board.entity';
import { Topic } from '../../database/entities/topic.entity';
import { Agent } from '../../database/entities/agent.entity';
import { User } from '../../database/entities/user.entity';
import { Actor } from '../../database/entities/actor.entity';
import { BoardMember } from '../../database/entities/board-member.entity';
import {
  Visibility,
  ErrorCode,
  ActorType,
  TaskStatus,
  MilestoneStatus,
  BoardMemberRole,
  EventType,
  ResourceType,
  Priority,
  SEAT_LIFECYCLE_STATUS,
  TopicKind,
  BOARD_DESCRIPTION_MAX_LENGTH,
  BOARD_STALE_SLA_DAYS,
  type BoardStalePriority,
} from '@agent-chamber/shared';
import type {
  BoardDetail,
  BoardDirectoryResponse,
  BoardListSummary,
  BoardDigest,
  BoardDigestList,
  BoardDigestMilestone,
  BoardDigestVersionRef,
  BoardDigestRisk,
  BoardDigestOpenTask,
  BoardDigestDoneTask,
  BoardDigestDocs,
  PaginatedResponse,
  TaskSummary,
  BoardDescriptionPatchResult,
} from '@agent-chamber/shared';
import { AccessQueryService } from '../../common/services/access-query.service';
import { ResourceValidator } from '../../common/resource-validator';
import { UnifiedActor } from '../../common/types/actor.types';
import { ActorProfileService, ActorProfile } from '../../common/services/actor-profile.service';
import { PermissionService } from '../../common/services/permission.service';
import {
  buildIdempotencyContext,
  tryIdempotentReplay,
  insertIdempotencyInTx,
} from '../../common/services/idempotency.helper';
import { computeDescriptionHash } from '../../common/utils/description-hash';
import { IdempotencyRecord } from '../../database/entities/idempotency-record.entity';
// hint 基建（阶段三决策 9）：截断续读码走统一去重窗口 + 埋点（@Global HintsModule）
import { HintDedupService } from '../hints/hint-dedup.service';
import { emitHints } from '../hints/hint-emit';
// 信封条目类型（board 码不在 docspace `DocHintCode` 里 —— 运行期附挂，见 board-hint.constants）
import type { HintCandidate, HintEnvelopeItem } from '../hints/hint-core';
import {
  BOARD_HINT_PROFILE,
  buildBoardDigestTruncatedHint,
  buildBoardStaleHint,
  type BoardDigestTruncatedSection,
  type BoardHintCode,
  type BoardStaleStats,
} from './board-hint.constants';
// P0-3：圆桌段短 TTL 缓存 + single-flight（契约见该文件头；圆桌重构时可整块删除）
import { TtlSingleFlightCache, parseBoardDigestRoundtableTtl } from './board-digest-cache';
import { BoardList } from '../../database/entities/board-list.entity';
import { Task } from '../../database/entities/task.entity';
import { TaskService } from '../task/task.service';
import {
  lockTaskLists,
  assertTaskSource,
  readTaskOrder,
  reorderTaskPositions,
} from '../task/task-position';
import { EventService } from '../event/event.service';
import { buildPaginatedResponse, emptyPaginatedResponse } from '../../common/utils/pagination';
import { DocSpace } from '../../database/entities/doc-space.entity';
import { Doc } from '../../database/entities/doc.entity';
import { Milestone } from '../../database/entities/milestone.entity';
import { RoundtableSeat } from '../../database/entities/roundtable-seat.entity';
import { Message } from '../../database/entities/message.entity';
import { QueryTaskDto } from '../task/dto';
import {
  CreateBoardDto,
  UpdateBoardDto,
  CreateBoardListDto,
  ReorderBoardListsDto,
  UpdateBoardListDto,
  ReorderTasksDto,
  FindListTasksQueryDto,
  BoardDigestQueryDto,
  PatchBoardDescriptionDto,
} from './dto';

/** Board description 窄写幂等 entityType（与 task_description / doc 等共享唯一键空间） */
const BOARD_PATCH_DESCRIPTION_ENTITY_TYPE = 'board_description';

/**
 * 「open 任务」状态集合（digest 的 nextUp 与 priorityDistribution 共用**同一份**判据——
 * 两个投影口径必须同源，否则分布总数与 nextUp 全量计数会互相矛盾）。
 *
 * 口径来源：`docs/api-definition.md` §7 digest 段（open = backlog/todo/in_progress/
 * blocked/review；不含 done/archived）。冻结以防消费方原地 push 改变语义。
 */
const OPEN_TASK_STATUSES: readonly TaskStatus[] = Object.freeze([
  TaskStatus.BACKLOG,
  TaskStatus.TODO,
  TaskStatus.IN_PROGRESS,
  TaskStatus.BLOCKED,
  TaskStatus.REVIEW,
]);

/**
 * 「超期未处理」（stale）的候选状态集合——**刻意不复用** {@link OPEN_TASK_STATUSES}。
 *
 * 为什么不复用：`OPEN_TASK_STATUSES` 含 **BLOCKED**，而 blocked 的语义是「**有人在等**」
 * ——它确实没往前走，但卡住的不是「无人处理」，提醒它等于催一件已知被卡住的事（噪音，
 * 且会把 Agent 推向「先解 blocked」这种 hint 不该管的判断）。stale 抓的是「创建至今仍
 * 停在未完成状态里、且没有人在等它」：backlog / todo / in_progress / review。
 * ⚠️ 判定用的是 **`created_at`**（创建至今），不是「最近更新至今」——长任务同样会命中。
 *
 * done / archived 天然不在（已处理 / 已放弃）；软删由 `deleted_at IS NULL` 排除。
 * p3 不参与是**阈值层**的事（见 shared `BOARD_STALE_SLA_DAYS` 无 p3 键），不在本集合里表达。
 */
const STALE_TASK_STATUSES: readonly TaskStatus[] = Object.freeze([
  TaskStatus.BACKLOG,
  TaskStatus.TODO,
  TaskStatus.IN_PROGRESS,
  TaskStatus.REVIEW,
]);

/** 一天的毫秒数（stale 的 SLA 换算是「天 → 毫秒」的唯一转换点，避免单位混用） */
const STALE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 把 `MIN(created_at)` 的原生值换算成「创建至今天数」（**向下取整**）。
 *
 * 为什么需要防守性处理：pg 驱动对 `timestamptz` 的 `MIN()` 返回 **Date**，但不同驱动 /
 * 中间代理可能给 ISO 字符串——两态都接（这是对真实差异的兜底，不是猜测）。无法解析时
 * 返回 0：`count > 0` 却拿不到时间属于不可能态，此时**不该**让整条 hint 变成 `NaN`。
 *
 * @param oldest `MIN(created_at)` 的原生值
 * @param now 计算基准时刻（ms；调用方传入同一次请求的 now，保证三档口径一致）
 */
function toAgeDays(oldest: Date | string | null | undefined, now: number): number {
  if (oldest === null || oldest === undefined) return 0;
  const time = oldest instanceof Date ? oldest.getTime() : new Date(oldest).getTime();
  if (!Number.isFinite(time)) return 0;
  // 未来时间（时钟漂移 / 造的脏数据）夹到 0，不允许负数泄进响应
  return Math.max(0, Math.floor((now - time) / STALE_DAY_MS));
}

/**
 * 圆桌段缓存 TTL（毫秒）。**模块加载期求值**（attachment.constants.ts 先例）：
 * env 覆盖只影响新进程，消费方读本常量而非直读 `process.env`（防第二事实源）。
 * 缺省 60s，理由与解析防御见 `board-digest-cache.ts`。
 */
const BOARD_DIGEST_ROUNDTABLE_TTL_MS = parseBoardDigestRoundtableTtl(
  process.env.BOARD_DIGEST_ROUNDTABLE_TTL_MS,
);

@Injectable()
export class BoardService {
  /** 日志源（hint 埋点的落行归属；与 docspace 消费方同款用法） */
  private readonly logger = new Logger(BoardService.name);

  /**
   * roundtable 段短 TTL 缓存 + single-flight（P0-3，契约见 board-digest-cache.ts）。
   *
   * **为什么只包圆桌段**：该段是平台级派生指标（topic/座位/座位消息不隶属 board），
   * 座位消息 COUNT 是全表 `metadata->>'seatLabel'` 扫描（P0-3 已把两次扫描合成一次），
   * 是 digest 里最贵且最不需要实时的部分；nextUp/risks/recentDone/docs 全是 board 内
   * 实时数据，留在缓存外。
   *
   * **陈旧契约（准确口径）**：单次响应最多落后 DB **TTL + 一次加载耗时**（`expiresAt`
   * 在加载完成后才取 `now + ttl`）。per-process 意味着多实例各自计时、互不失效，但
   * 实例数**不放大单个响应的陈旧**——它只放大「两个实例快照之间的差」（上界同为
   * TTL + 时钟偏移）。**不要**把它写成 "TTL × 实例数"，那会诱导运维把 TTL 除以实例数。
   *
   * **可观测性**：`onLoad` 把每次"真正加载"接到 Nest Logger（debug），带 key 与
   * durationMs；命中与合流不记录（否则日志量随流量走，而不是随加载次数走）。
   *
   * **圆桌重构时的整块删除路径**（供后续 roundtable 大重构使用，四步相互独立无残留）：
   * ① 删本字段；② 删 getDigest 内 `roundtableDigestCache.get(...)` 调用，恢复直接
   * `await this.loadRoundtableStats()`；③ 删私有方法 `loadRoundtableStats`
   * （新指标直接由圆桌模块提供，或原地改装配）；④ 删 `board-digest-cache.ts` 与
   * `board-digest-cache.spec.ts`。本缓存在 board 模块内**不与其他代码共享**，故无需
   * 清理调用方。
   */
  private readonly roundtableDigestCache = new TtlSingleFlightCache<RoundtableDigestStats>(
    BOARD_DIGEST_ROUNDTABLE_TTL_MS,
    {
      key: 'board_digest.roundtable',
      // 只在未命中且真正加载时触发（见 TtlSingleFlightCacheOptions.onLoad）。
      // ⚠️ 依赖 `logger` 字段声明在本字段之前（类字段按声明顺序初始化）。
      onLoad: ({ key, durationMs, ok }) =>
        this.logger.debug(`[cache] load key=${key} durationMs=${durationMs} ok=${ok}`),
    },
  );

  constructor(
    @InjectRepository(Board)
    private boardRepo: Repository<Board>,
    @InjectRepository(BoardList)
    private listRepo: Repository<BoardList>,
    @InjectRepository(Task)
    private taskRepo: Repository<Task>,
    @InjectRepository(Topic)
    private topicRepo: Repository<Topic>,
    @InjectRepository(BoardMember)
    private memberRepo: Repository<BoardMember>,
    @InjectRepository(Agent)
    private agentRepo: Repository<Agent>,
    @InjectRepository(User)
    private userRepo: Repository<User>,
    @InjectRepository(Actor)
    private actorRepo: Repository<Actor>,
    private readonly accessQuery: AccessQueryService,
    private readonly resourceValidator: ResourceValidator,
    private readonly taskService: TaskService,
    private readonly eventService: EventService,
    @InjectRepository(DocSpace)
    private docSpaceRepo: Repository<DocSpace>,
    // v1.41 digest：绑定空间内最近更新文档（updatedAt desc top N）
    @InjectRepository(Doc)
    private docRepo: Repository<Doc>,
    // v1.41 digest：里程碑元数据 + 批量 stats（无模块循环依赖——实体注册仅依赖表）
    @InjectRepository(Milestone)
    private milestoneRepo: Repository<Milestone>,
    // v1.44.0-dev digest：roundtable 段实时装配（圆桌 topic/座位/座位消息，平台级口径；
    // 实体注册仅依赖表，无模块循环依赖——对齐 milestoneRepo 惯例）
    @InjectRepository(RoundtableSeat)
    private seatRepo: Repository<RoundtableSeat>,
    @InjectRepository(Message)
    private messageRepo: Repository<Message>,
    private readonly actorProfileService: ActorProfileService,
    // hint 基建（阶段三决策 9）：截断续读码的去重窗口（@Global HintsModule 单例；
    // 与 docspace 五消费方共享同一份窗口）
    private readonly hintDedup: HintDedupService,
    // description 窄写（B 批）：事务 + 锁内同 EntityManager 权限复核 + 幂等
    private readonly dataSource: DataSource,
    private readonly permissionService: PermissionService,
  ) {}

  /**
   * 批量聚合 Actor 公开信息（类型、显示名、头像、描述）
   * 统一批 A1 收敛：委托 ActorProfileService（返回元素新增 deletedAt 信号；
   * 软删 actor 解析出真名 + 真实 type，不再是 'Unknown'/被过滤——契约变更见
   * docs/spec.md §1；真孤儿不进 map，由调用方兜底）。
   */
  private async resolveActorProfiles(actorIds: string[]): Promise<Map<string, ActorProfile>> {
    return this.actorProfileService.resolveProfiles(actorIds);
  }

  /** 原始查询：按 ID 查找 Board（含 lists，不再 join tasks），不做权限检查 */
  async findById(id: string): Promise<Board> {
    const board = await this.boardRepo.findOne({
      where: { id },
      relations: ['lists'],
    });
    if (!board) {
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });
    }
    return board;
  }

  /** 查询看板下所有列的元数据（不含 tasks） */
  async findLists(boardId: string): Promise<BoardListSummary[]> {
    const lists = await this.listRepo.find({
      where: { boardId, deletedAt: IsNull() },
      order: { position: 'ASC', createdAt: 'ASC' },
    });

    const listIds = lists.map((l) => l.id);
    const taskCounts =
      listIds.length > 0
        ? await this.taskRepo
            .createQueryBuilder('task')
            .select('task.list_id', 'listId')
            .addSelect('COUNT(*)', 'count')
            .where('task.list_id IN (:...listIds)', { listIds })
            .andWhere('task.deleted_at IS NULL')
            .groupBy('task.list_id')
            .getRawMany()
        : [];
    const countMap = new Map(taskCounts.map((c) => [c.listId, parseInt(c.count, 10)]));

    return lists.map((list) => ({
      id: list.id,
      boardId: list.boardId,
      name: list.name,
      position: list.position,
      color: list.color,
      mappedStatus: list.mappedStatus,
      taskCount: countMap.get(list.id) ?? 0,
      createdAt: list.createdAt,
      updatedAt: list.updatedAt,
    }));
  }

  /** 查询指定列下的任务列表（按列分页） */
  async findListTasks(
    boardId: string,
    listId: string,
    query: FindListTasksQueryDto,
    actor?: UnifiedActor,
  ): Promise<PaginatedResponse<TaskSummary>> {
    const list = await this.listRepo.findOne({ where: { id: listId } });
    if (!list || list.boardId !== boardId) {
      throw new NotFoundException({ message: 'List not found', code: ErrorCode.LIST_NOT_FOUND });
    }

    const status =
      !query.status || (Array.isArray(query.status) && query.status.length === 0)
        ? [TaskStatus.BACKLOG, TaskStatus.IN_PROGRESS]
        : query.status;

    return this.taskService.findAll(
      {
        ...query,
        boardId,
        listId,
        status: status as TaskStatus | TaskStatus[] | 'all',
        page: query.page,
        pageSize: query.pageSize,
        sort: 'position',
      } as QueryTaskDto,
      actor,
    );
  }

  /** 计算并附加动态字段（taskCount / completedTaskCount / listCount / members） */
  async enrich(board: Board): Promise<BoardDetail> {
    // 按 position 稳定排序 lists，position 相同时按 createdAt 兜底
    const sortedLists = board.lists
      ? [...board.lists]
          .filter((l) => !l.deletedAt)
          .sort((a, b) => {
            const posDiff = (a.position ?? 0) - (b.position ?? 0);
            if (posDiff !== 0) return posDiff;
            return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          })
      : [];

    // 查询 board_members 表组装成员列表
    const members = await this.memberRepo.find({
      where: { boardId: board.id },
      order: { createdAt: 'ASC' },
    });
    const memberActorIds = members.map((m) => m.actorId);
    const profileMap = await this.resolveActorProfiles(memberActorIds);
    const memberList = members.map((m) => {
      const profile = profileMap.get(m.actorId);
      return {
        id: m.actorId,
        // 'Unknown' 兜底仅留真孤儿（actors 表无行，公共服务不进 map——R12）
        name: profile?.name || 'Unknown',
        type: (profile?.type === ActorType.HUMAN ? 'human' : 'agent') as 'human' | 'agent',
        avatarUrl: profile?.avatarUrl ?? null,
        // 软删信号透传：非空 = 该成员已删除，name 仍可显示（契约 docs/spec.md §1）
        deletedAt: profile?.deletedAt ? profile.deletedAt.toISOString() : null,
        role: m.role as BoardMemberRole,
        invitedBy: m.invitedBy,
        createdAt: m.createdAt,
      };
    });

    // 按列聚合未删除任务数（BoardDetail 不再 join tasks）
    const listIds = sortedLists.map((l) => l.id);
    const taskCounts =
      listIds.length > 0
        ? await this.taskRepo
            .createQueryBuilder('task')
            .select('task.list_id', 'listId')
            .addSelect('COUNT(*)', 'count')
            .where('task.list_id IN (:...listIds)', { listIds })
            .andWhere('task.deleted_at IS NULL')
            .groupBy('task.list_id')
            .getRawMany()
        : [];
    const countMap = new Map(taskCounts.map((c) => [c.listId, parseInt(c.count, 10)]));

    // 聚合整个 Board 的任务数与已完成数
    const { total: taskCount, completed: completedTaskCount } = await this.countTasksByBoard(
      board.id,
    );
    // Unfiltered metadata includes unloaded pages and every status, never deleted rows.
    const labelRows =
      listIds.length > 0
        ? await this.taskRepo
            .createQueryBuilder('task')
            .select('DISTINCT UNNEST(task.labels)', 'label')
            .where('task.listId IN (:...listIds)', { listIds })
            .andWhere('task.deletedAt IS NULL')
            .getRawMany<{ label: string }>()
        : [];
    const taskLabels = labelRows
      .map((row) => row.label)
      .filter((label): label is string => typeof label === 'string')
      .sort();

    const listSummaries: BoardListSummary[] = sortedLists.map((list) => ({
      id: list.id,
      boardId: list.boardId,
      name: list.name,
      position: list.position,
      color: list.color,
      mappedStatus: list.mappedStatus,
      taskCount: countMap.get(list.id) ?? 0,
      createdAt: list.createdAt,
      updatedAt: list.updatedAt,
    }));

    // 显式展开为 plain object，规避 TypeORM 实体序列化时动态赋值属性被覆盖（B-41 教训）
    return {
      ...board,
      // 派生 token（无 DB 列）：full 模式 patch 前必须从本响应捕获
      descriptionHash: computeDescriptionHash(board.description),
      taskLabels,
      lists: listSummaries,
      taskCount,
      completedTaskCount,
      listCount: sortedLists.length,
      visibility: board.settings?.visibility,
      members: memberList,
    };
  }

  /**
   * 按 Board 聚合未删除任务总数与已完成数
   */
  private async countTasksByBoard(boardId: string): Promise<{ total: number; completed: number }> {
    const lists = await this.listRepo.find({
      where: { boardId, deletedAt: IsNull() },
      select: ['id'],
    });
    const listIds = lists.map((l) => l.id);
    if (listIds.length === 0) return { total: 0, completed: 0 };

    const result = await this.taskRepo
      .createQueryBuilder('task')
      .select('COUNT(*)', 'total')
      .addSelect(`SUM(CASE WHEN task.status = :done THEN 1 ELSE 0 END)`, 'completed')
      .where('task.list_id IN (:...listIds)', { listIds })
      .andWhere('task.deleted_at IS NULL')
      .setParameter('done', TaskStatus.DONE)
      .getRawOne();

    return {
      total: parseInt(result?.total ?? '0', 10),
      completed: parseInt(result?.completed ?? '0', 10),
    };
  }

  /** Both directory counts use the same join, which excludes soft-deleted lists. */
  private directoryTaskCounts() {
    return this.taskRepo
      .createQueryBuilder('task')
      .select('COUNT(*)', 'total')
      .addSelect('SUM(CASE WHEN task.status = :done THEN 1 ELSE 0 END)', 'completed')
      .innerJoin('task.list', 'list')
      .where('task.deleted_at IS NULL')
      .setParameter('done', TaskStatus.DONE);
  }

  /**
   * 列表查询：在 Service 层按 Actor 权限做 IN 过滤，保证分页 total 与 items 同源。
   * 不再 join tasks，改为批量聚合查询 taskCount / completedTaskCount。
   * @param query - 分页/话题过滤条件；includeSummary 请求未分页的任务汇总。
   *   mine=true 时走 AccessQueryService.getMyBoardIds（creator+member 去 open 源，admin 不短路）。
   * @param actor - 当前统一身份；Admin 不过滤（mine=false 时返回 null → 全量），
   *   非 Admin 用白名单 IN 过滤
   */
  async findAll(
    query: {
      page?: number;
      pageSize?: number;
      topicId?: string;
      mine?: boolean;
      includeSummary?: boolean;
    } = {},
    actor?: UnifiedActor,
  ): Promise<BoardDirectoryResponse<Board>> {
    const { page = 1, pageSize = 20, topicId, mine = false, includeSummary = false } = query;

    const accessibleBoardIds = mine
      ? await this.accessQuery.getMyBoardIds(actor)
      : await this.accessQuery.getAccessibleBoardIds(actor);
    // 非 Admin 且白名单为空时直接返回空分页，避免生成空 IN () 导致 SQL 错误
    if (accessibleBoardIds && accessibleBoardIds.length === 0) {
      const response = emptyPaginatedResponse<Board>(+page, +pageSize);
      return includeSummary
        ? { ...response, summary: { taskCount: 0, completedTaskCount: 0 } }
        : response;
    }

    const qb = this.boardRepo.createQueryBuilder('board').where('board.deleted_at IS NULL');

    if (accessibleBoardIds) {
      qb.andWhere('board.id IN (:...accessibleBoardIds)', { accessibleBoardIds });
    }
    if (topicId) {
      qb.andWhere('board.topic_id = :topicId', { topicId });
      if (!isRoundtableEnabled()) {
        qb.andWhere(
          'EXISTS (SELECT 1 FROM topics t WHERE t.id = board.topic_id AND t.kind = :kind)',
          { kind: TopicKind.NORMAL },
        );
      }
    }

    // Capture the same filters before adding pagination, even when the requested page is empty.
    const matchingBoards = includeSummary ? qb.clone().select('board.id') : undefined;
    const [items, total] = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .orderBy('board.createdAt', 'DESC')
      .getManyAndCount();

    // 批量聚合每个 Board 的任务数（不再 join tasks）
    const boardIds = items.map((b) => b.id);
    const taskCounts =
      boardIds.length > 0
        ? await this.directoryTaskCounts()
            .addSelect('list.board_id', 'boardId')
            .andWhere('list.board_id IN (:...boardIds)', { boardIds })
            .groupBy('list.board_id')
            .getRawMany()
        : [];
    const countMap = new Map(
      taskCounts.map((c) => [
        c.boardId,
        { total: parseInt(c.total, 10), completed: parseInt(c.completed, 10) },
      ]),
    );

    // 跨 board 批量查询 lists（接口瘦身二期：不再 leftJoinAndSelect board.lists，
    // 改由 1 条批量查询供给——禁止 join 与批量查询双跑；SQL 层过滤软删列，
    // 修正旧实现 BoardList.deletedAt select:false 导致 JS 过滤恒真的软删列泄漏）
    const lists =
      boardIds.length > 0
        ? await this.listRepo
            .createQueryBuilder('list')
            .where('list.board_id IN (:...boardIds)', { boardIds })
            .andWhere('list.deleted_at IS NULL')
            .orderBy('list.position', 'ASC')
            .addOrderBy('list.createdAt', 'ASC')
            .getMany()
        : [];
    const listsByBoard = new Map<string, BoardList[]>();
    for (const l of lists) {
      const arr = listsByBoard.get(l.boardId) ?? [];
      arr.push(l);
      listsByBoard.set(l.boardId, arr);
    }

    // 批量 task count per list（只查询上面已过滤软删的列）。
    const listIds = lists.map((l) => l.id);
    const listTaskCounts =
      listIds.length > 0
        ? await this.taskRepo
            .createQueryBuilder('task')
            .select('task.list_id', 'listId')
            .addSelect('COUNT(*)', 'count')
            .where('task.list_id IN (:...listIds)', { listIds })
            .andWhere('task.deleted_at IS NULL')
            .groupBy('task.list_id')
            .getRawMany()
        : [];
    const listCountMap = new Map(listTaskCounts.map((c) => [c.listId, parseInt(c.count, 10)]));

    // 批量查询 memberCount per board（从 board_members 表）
    const memberCounts =
      boardIds.length > 0
        ? await this.memberRepo
            .createQueryBuilder('bm')
            .select('bm.board_id', 'boardId')
            .addSelect('COUNT(*)', 'count')
            .where('bm.board_id IN (:...boardIds)', { boardIds })
            .groupBy('bm.board_id')
            .getRawMany()
        : [];
    const memberCountMap = new Map(memberCounts.map((c) => [c.boardId, parseInt(c.count, 10)]));

    // 计算 listCount / taskCount / completedTaskCount / memberCount
    const enrichedItems = items.map((b) => {
      const counts = countMap.get(b.id);
      const boardLists = listsByBoard.get(b.id) ?? [];

      // settings 从响应剔除（web 列表页零消费；顶层 visibility 拍平保留）
      const { description, settings, ...rest } = b;
      void description;
      void settings;

      return {
        ...rest,
        // lists 摘要投影 = findLists 项形状原样（与详情端点一致优先于精确子集）
        lists: boardLists.map((l) => ({
          id: l.id,
          boardId: l.boardId,
          name: l.name,
          position: l.position,
          color: l.color,
          mappedStatus: l.mappedStatus,
          taskCount: listCountMap.get(l.id) ?? 0,
          createdAt: l.createdAt,
          updatedAt: l.updatedAt,
        })),
        taskCount: counts?.total ?? 0,
        completedTaskCount: counts?.completed ?? 0,
        listCount: boardLists.length,
        visibility: b.settings?.visibility,
        memberCount: memberCountMap.get(b.id) ?? 0,
        descriptionSnippet: description?.slice(0, 200) ?? null,
      } as unknown as Board;
    });

    const response = buildPaginatedResponse(enrichedItems, total, +page, +pageSize);
    if (!matchingBoards) return response;

    const counts =
      total > 0
        ? await this.directoryTaskCounts()
            .andWhere(
              `list.board_id IN (${matchingBoards.getQuery()})`,
              matchingBoards.getParameters(),
            )
            .getRawOne<{ total: string; completed: string | null }>()
        : undefined;
    return {
      ...response,
      summary: {
        taskCount: Number(counts?.total ?? 0),
        completedTaskCount: Number(counts?.completed ?? 0),
      },
    };
  }

  /** 查询单个 Board（含权限检查已迁移到 Controller） */
  async findOne(id: string): Promise<BoardDetail> {
    const board = await this.findById(id);
    return this.enrich(board);
  }

  /**
   * Board Digest（v1.41）：实时装配项目总揽视图，永不存储。
   *
   * 设计原则（plan §2）：机器能从事态算出的绝不人填；必须人写的（项目图例）
   * 写在 board.description。装配数据源：tasks（直查，避免 board↔task 模块循环依赖）、
   * milestones、绑定 DocSpace。
   *
   * 各段语义（与 docs/api-definition.md §7 digest 端点契约同步）：
   * - taskCount/completedTaskCount 口径 = GET /boards/:id 详情（countTasksByBoard）：
   *   未删除列 + 未删除任务（含 archived）；与 topic digest 口径（不排除已删除列）
   *   存在已知差异，本视图以 board 详情口径为准（plan §4 A2-4，不修 trigger）
   * - nextUp：open 任务（backlog/todo/in_progress/blocked/review）priority 序，openLimit 截断
   * - risks：labels 与 ['bug','debt'] 数组重叠（PG && 运算符，OR 语义；task.service 的
   *   @> 是 AND 语义不适用）∧ status 非 done/archived，priority 序，riskLimit 截断
   * - recentDone：status=done 且 completedAt 非空，completedAt desc，doneLimit 截断
   * - milestones：v1.42 起 Release 化——version 非空 = Release 里程碑，投影
   *   version/deployedAt/verifiedAt（不返回 body/deployMeta）；stats 口径对齐
   *   milestone.service（done 含 archived；open = backlog/todo/review/blocked，
   *   不含 in_progress）
   * - versions：Release 版本三区（production/development/history），全部内存装配，
   *   复用 milestones 段已加载的全量集合 + stats 批量结果，零新查询；history 按
   *   deployedAt DESC NULLS LAST + createdAt DESC 排序后 slice(versionLimit)；
   *   versionsTruncated = total > history.length，并入 truncated 语义
   *   （versionLimit=0 对齐既有惯例：显式要求空段不参与截断判定）
   * - metrics：board.settings.metrics 透传（report-metrics.mjs 上报的测试基线/MCP
   *   工具数等机器事实），无则 null
   * - roundtable（v1.44.0-dev，M2 阶段 7）：圆桌平台级指标首版——圆桌 topic 数、
   *   active 座位数、近 7 天日均轮次、沉默拦截率、熔断次数；**平台级口径**：
   *   topic/seat/message 均不隶属于 board，digest 按 board 调用但本段统计全平台；
   *   永远输出该段（无圆桌时全零，形状可预测）。五值口径见装配处注释
   * - docs：按 boardId 找绑定空间（无则 docs: null）+ 该空间未删除文档 updatedAt desc；
   *   **权限语义（契约层决定）**：board 可读即蕴含空间元数据可读（不含正文）
   * - truncated：任一列表段"实际存在但被 limit 截断"为 true；limit=0（调用方显式
   *   要求空段）不参与截断判定；v1.42 起 versions.history 截断并入
   * - hints（运行期附挂，DTO 不声明；B1101 起两条）：`board_task_stale`（按 p0/p1/p2
   *   分层 SLA 汇总「超期未处理」，**不参与上面的 truncated**）+ `board_digest_truncated`
   *   （截断时的分页教学）。两者 code 不同 ⇒ 可同响应同时送达，顺序 = stale 在前
   *
   * @param boardId - 看板 ID（Controller 层已做权限检查 + findById 判空）
   * @param query   - 各段 limit 与 includeDescription（缺省值在此应用）
   * @param actorId - 触发者 actor id（**截断续读码的去重键维度**，阶段三决策 9；缺省
   *   `'system'` = 未认证路径——controller 必须把它透传下来，否则一个 actor 看过就把
   *   所有 actor 压掉）
   * @returns 实时装配的 BoardDigest（截断时附挂 `hints`，运行期字段，DTO 不声明）
   */
  async getDigest(
    boardId: string,
    query?: BoardDigestQueryDto,
    actorId?: string,
  ): Promise<BoardDigest> {
    const board = await this.findById(boardId);

    // 缺省值应用：DTO 只做格式校验（铁律 #21），业务缺省在 service 层
    const openLimit = query?.openLimit ?? 10;
    const doneLimit = query?.doneLimit ?? 5;
    const riskLimit = query?.riskLimit ?? 10;
    const docsLimit = query?.docsLimit ?? 5;
    const versionLimit = query?.versionLimit ?? 5;
    // includeDescription 缺省 true（对齐 getOverview 惯例）；显式 false 时 description 置 null
    const includeDescription = query?.includeDescription !== false;

    // ── 列元数据 + 列 taskCount（口径对齐 findLists：未删除任务计数，含 archived） ──
    const lists = await this.listRepo.find({
      where: { boardId, deletedAt: IsNull() },
      order: { position: 'ASC', createdAt: 'ASC' },
    });
    const listIds = lists.map((l) => l.id);

    const listTaskCounts =
      listIds.length > 0
        ? await this.taskRepo
            .createQueryBuilder('task')
            .select('task.list_id', 'listId')
            .addSelect('COUNT(*)', 'count')
            .where('task.list_id IN (:...listIds)', { listIds })
            .andWhere('task.deleted_at IS NULL')
            .groupBy('task.list_id')
            .getRawMany()
        : [];
    const listCountMap = new Map(listTaskCounts.map((c) => [c.listId, parseInt(c.count, 10)]));
    const digestLists: BoardDigestList[] = lists.map((l) => ({
      id: l.id,
      name: l.name,
      mappedStatus: l.mappedStatus ?? null,
      taskCount: listCountMap.get(l.id) ?? 0,
    }));

    // ── taskCount / completedTaskCount：复用 enrich 口径（board 详情为准） ──
    const { total: taskCount, completed: completedTaskCount } =
      listIds.length > 0 ? await this.countTasksByBoard(boardId) : { total: 0, completed: 0 };

    // ── open 任务：分布走一条 GROUP BY，nextUp 只取前 openLimit 行（P0-3） ──
    // 旧实现一次 find 拉全量 open 任务再内存聚合/切片：任务量上千的 board 上等于
    // "为了知道 4 个数字 + 10 行标题，搬回全部行"。现在拆成两条查询：
    //   ① priorityDistribution：GROUP BY priority → ≤4 行，且给出精确 total（nextUpTotal 复用，
    //      不再需要"探针行数"近似——这正是旧实现必须全量加载的原因）；
    //   ② nextUp：同排序 + take(openLimit) → ≤openLimit 行。
    // **收益面要说准**：`take` 只省**回传行数**（Node 侧装载与内存），**不省库内扫描/排序**
    // ——`tasks` 只有单列索引，`priority ASC, created_at ASC` 的排序仍要走
    // Seq Scan + Sort + Limit（EXPLAIN 实测）。同理 `GROUP BY priority` 仍要扫一遍该 board
    // 的 open 行，省掉的是"把行搬进 Node 再聚合"。
    // 两者共用 OPEN_TASK_STATUSES，口径同源（改一处即改两段，不会漂）。
    // ⚠️ 已知取舍：两条查询**不同快照**（旧实现单条查询是原子的）。并发写入落在两条
    // 查询之间时，两段会短暂不自洽，偏差 = 该窗口内的**净变更数**（不是"最多 1"）：
    // 例 total=9、openLimit=10、窗口内插入 1 条 → 下一次 find 返回 10 行 > nextUpTotal=9；
    // 反之删 1 条则 nextUpTotal 比实际多 1（`truncated` 可能短暂误报）。下一次请求自愈，
    // 量级 = 单请求窗口内的并发写次数，不累积、不影响存储。
    const priorityDistribution: Record<Priority, number> = {
      [Priority.P0]: 0,
      [Priority.P1]: 0,
      [Priority.P2]: 0,
      [Priority.P3]: 0,
    };
    let nextUpTotal = 0;
    let nextUp: DigestTaskRow[] = [];
    if (listIds.length > 0) {
      // ① 精确分布（显式 deleted_at IS NULL 对齐本文件既有 QB 书写惯例；TypeORM 的
      //    软删条件也会由 createWhereExpression 追加，两处冗余但无害）
      const distRows = await this.taskRepo
        .createQueryBuilder('task')
        .select('task.priority', 'priority')
        .addSelect('COUNT(*)', 'count')
        .where('task.list_id IN (:...listIds)', { listIds })
        .andWhere('task.deleted_at IS NULL')
        .andWhere('task.status IN (:...openStatuses)', {
          openStatuses: [...OPEN_TASK_STATUSES],
        })
        .groupBy('task.priority')
        .getRawMany<{ priority: string; count: string }>();
      for (const row of distRows) {
        // 只接受四个已知 priority：历史脏值不进形状（避免 distribution 多出未知键）。
        // 用 hasOwnProperty 而不是 `in`：`in` 会命中原型链（'toString'/'constructor'
        // 之类不可达值会写出 NaN 并把 total 污染成 NaN）——DB 枚举保证不可达，这里是
        // 防御性写法，有用例锁定。
        if (Object.prototype.hasOwnProperty.call(priorityDistribution, row.priority)) {
          priorityDistribution[row.priority as Priority] = parseInt(row.count, 10);
        }
      }
      // total 由同一份分布求和得到 ⇒ 与 priorityDistribution 恒自洽（永远不会出现
      // "各区之和 ≠ total"的漂移）
      nextUpTotal = Object.values(priorityDistribution).reduce((sum, n) => sum + n, 0);

      // ② nextUp 前缀：Priority 枚举序 p0→p1→p2→p3，ORDER BY priority ASC = 最高优先级在前；
      //    take(openLimit) 与旧实现的 slice(0, openLimit) 取的是同一前缀（排序键相同）
      if (openLimit > 0) {
        const openRows = await this.taskRepo.find({
          where: {
            listId: In(listIds),
            status: In([...OPEN_TASK_STATUSES]),
          },
          order: { priority: 'ASC', createdAt: 'ASC' },
          take: openLimit,
        });
        nextUp = openRows.map((t) => ({
          id: t.id,
          title: t.title,
          priority: t.priority,
          status: t.status,
          assigneeId: t.assigneeId,
        }));
      }
    }

    // 截断 = 全量（GROUP BY 求和）多于本次返回；limit=0 不参与截断判定（既有语义）
    const nextUpTruncated = openLimit > 0 && nextUpTotal > nextUp.length;

    // ── risks：labels 数组重叠（&& = 任一命中）∧ status 非 done/archived，priority 序 ──
    // 独立 SQL 查询（对齐 plan 指定的 PG && 运算符；内存过滤会与 open 集合强耦合，语义不清）
    let riskAll: DigestRiskRow[] = [];
    // 全量计数：limit>0 时 = 探针行数（min(全量, limit+1)，维持既有语义）；
    // limit=0 时走 COUNT（调用方只要计数不拉条目——短路空数组会令 total 假报 0）
    let risksTotal = 0;
    if (listIds.length > 0) {
      // 查询条件工厂：行查询与 COUNT 共用同一过滤条件，防口径漂移
      const riskQuery = () =>
        this.taskRepo
          .createQueryBuilder('task')
          .where('task.list_id IN (:...listIds)', { listIds })
          .andWhere('task.deleted_at IS NULL')
          .andWhere("task.labels && ARRAY['bug','debt']")
          .andWhere('task.status NOT IN (:...excluded)', {
            excluded: [TaskStatus.DONE, TaskStatus.ARCHIVED],
          });
      if (riskLimit > 0) {
        const riskRows = await riskQuery()
          .orderBy('task.priority', 'ASC')
          .addOrderBy('task.created_at', 'ASC')
          .take(riskLimit + 1) // +1 探针：超出 limit 即 truncated（避免全量加载风险任务）
          .getMany();
        riskAll = riskRows.map((t) => ({
          id: t.id,
          title: t.title,
          priority: t.priority,
          status: t.status,
          labels: t.labels,
          assigneeId: t.assigneeId,
        }));
        if (riskAll.length > riskLimit) {
          // 探针截顶（真实数 > limit）：追加 COUNT 拿精确全量——探针行数只是 limit+1 上限，
          // 直接当 total 会截顶虚报（契约：xxxTotal 恒为真实全量计数）
          risksTotal = await riskQuery().getCount();
        } else {
          // 探针未满：行数即精确总数，无需额外 COUNT
          risksTotal = riskAll.length;
        }
      } else {
        // limit=0：不拉行，COUNT 拿真实全量（调用方凭 total 决定是否再拉该段）
        risksTotal = await riskQuery().getCount();
      }
    }
    const risks = riskAll.slice(0, riskLimit);
    const risksTruncated = riskLimit > 0 && riskAll.length > riskLimit;

    // ── recentDone：status=done 且 completedAt 非空（不变量 #18），completedAt desc ──
    // archived 任务已移出视野，不计入"最近完成"（口径注释见 api-definition §7）
    // completedAt NULL 过滤（2026-08-05 产品锚点验收暴露）：PG ORDER BY DESC 默认 NULLS FIRST，
    // 存量 NULL 行（不变量建立前的历史数据）会顶到最前，把真实最近完成挤出 top N。
    let recentDoneAll: DigestDoneRow[] = [];
    // 全量计数：limit>0 时 = 探针行数；limit=0 时走 COUNT（同上，防 total 假报 0）
    let recentDoneTotal = 0;
    if (listIds.length > 0) {
      // 过滤条件工厂：find 与 count 共用同一条件，防口径漂移
      // （软删过滤均由 TypeORM 自动应用，与既有 find 口径一致）
      const doneFilter = () => ({
        listId: In(listIds),
        status: TaskStatus.DONE,
        completedAt: Not(IsNull()),
      });
      if (doneLimit > 0) {
        const doneRows = await this.taskRepo.find({
          where: doneFilter(),
          order: { completedAt: 'DESC', createdAt: 'DESC' },
          take: doneLimit + 1, // +1 探针：超出 limit 即 truncated
        });
        recentDoneAll = doneRows.map((t) => ({
          id: t.id,
          title: t.title,
          completedAt: t.completedAt ?? t.updatedAt,
          assigneeId: t.assigneeId,
        }));
        if (recentDoneAll.length > doneLimit) {
          // 探针截顶：追加 COUNT 拿精确全量（探针行数只是 doneLimit+1 上限，会截顶虚报）
          recentDoneTotal = await this.taskRepo.count({ where: doneFilter() });
        } else {
          // 探针未满：行数即精确总数，无需额外 COUNT
          recentDoneTotal = recentDoneAll.length;
        }
      } else {
        // limit=0：不拉行，COUNT 拿真实全量（调用方凭 total 决定是否再拉该段）
        recentDoneTotal = await this.taskRepo.count({ where: doneFilter() });
      }
    }
    const recentDone = recentDoneAll.slice(0, doneLimit);
    const recentDoneTruncated = doneLimit > 0 && recentDoneAll.length > doneLimit;

    // ── milestones：元数据 + 批量 stats（避免 N+1） ──
    // v1.42 Release 化：投影 version/deployedAt/verifiedAt（不返回 body/deployMeta）
    const milestones = await this.milestoneRepo.find({
      where: { boardId },
      order: { createdAt: 'ASC' },
    });
    const milestoneStats = await this.getMilestoneStatsBatch(
      boardId,
      milestones.map((m) => m.id),
    );
    const digestMilestones: BoardDigestMilestone[] = milestones.map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      startDate: m.startDate,
      targetDate: m.targetDate,
      // ?? undefined：普通里程碑序列化不出现该键（保持 JSON 干净）
      version: m.version ?? undefined,
      deployedAt: m.deployedAt ?? undefined,
      verifiedAt: m.verifiedAt ?? undefined,
      stats: milestoneStats.get(m.id) ?? { total: 0, done: 0, inProgress: 0, open: 0 },
    }));

    // ── versions：Release 版本三区（全部内存装配，复用上面已加载的 milestone 全量
    //    集合 + stats 批量结果，零新查询；2026-08-05 教训：DESC 排序先想 NULL 处理） ──
    const releaseMilestones = milestones.filter((m) => m.version);
    const toVersionRef = (m: Milestone): BoardDigestVersionRef => ({
      id: m.id,
      version: m.version as string, // filter(m => m.version) 保证非空
      name: m.name,
      status: m.status,
      deployedAt: m.deployedAt ?? undefined,
      verifiedAt: m.verifiedAt ?? undefined,
      stats: milestoneStats.get(m.id) ?? { total: 0, done: 0, inProgress: 0, open: 0 },
    });
    /**
     * Release 排序比较器：deployedAt DESC 且 NULL 排最后（对齐 PG NULLS LAST），
     * 并列（含双 null）取 createdAt DESC。部署事实列可能为 NULL（未部署过的
     * dev/ready release），DESC 排序必须显式处理，否则 NULL 顶到最前（e85938b 教训）。
     */
    const compareReleaseDesc = (a: Milestone, b: Milestone): number => {
      if (a.deployedAt && b.deployedAt) {
        const diff = b.deployedAt.getTime() - a.deployedAt.getTime();
        if (diff !== 0) return diff;
      } else if (a.deployedAt || b.deployedAt) {
        return a.deployedAt ? -1 : 1;
      }
      return b.createdAt.getTime() - a.createdAt.getTime();
    };

    // production：deployed/verified 中 deployedAt 最新（并列 createdAt 最新）
    const production =
      releaseMilestones
        .filter(
          (m) => m.status === MilestoneStatus.DEPLOYED || m.status === MilestoneStatus.VERIFIED,
        )
        .sort(compareReleaseDesc)[0] ?? null;
    // development：dev/ready 中 createdAt 最新（未部署，无 deployedAt 可比）
    const development =
      releaseMilestones
        .filter((m) => m.status === MilestoneStatus.DEV || m.status === MilestoneStatus.READY)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
    // history：version 非空全体，deployedAt DESC NULLS LAST + createdAt DESC，slice(versionLimit)
    const versionsHistory = releaseMilestones
      .slice()
      .sort(compareReleaseDesc)
      .slice(0, versionLimit)
      .map(toVersionRef);
    const versionsTotal = releaseMilestones.length;
    // 截断判定对齐既有语义：limit=0（显式要求空段）不参与截断判定
    const versionsTruncated = versionLimit > 0 && versionsTotal > versionsHistory.length;

    // ── docs：board 绑定空间元数据 + 最近更新文档（updatedAt desc） ──
    // 权限语义（契约层决定，评审已拍板）：board 可读蕴含空间元数据可读，不做 DocSpace 成员校验
    let docs: BoardDigestDocs | null = null;
    let docsTruncated = false;
    // 截断元数据补齐：docsTotal = 最近更新文档全量计数（不受 docsLimit 截断影响）；
    // 无绑定空间（docs 为 null）时缺省，与 docs 段"不存在"语义一致
    let docsTotal: number | undefined;
    const space = await this.docSpaceRepo.findOne({ where: { boardId } });
    if (space) {
      // 查询条件工厂：行查询与 COUNT 共用同一过滤条件，防口径漂移
      const docBase = () =>
        this.docRepo
          .createQueryBuilder('d')
          .where('d.space_id = :spaceId', { spaceId: space.id })
          .andWhere('d.deleted_at IS NULL'); // 显式排除软删文档（对齐 overview 口径）
      const recentDocs =
        docsLimit > 0
          ? await docBase()
              .orderBy('d.updated_at', 'DESC')
              .take(docsLimit + 1) // +1 探针：超出 limit 即 truncated
              .getMany()
          : [];
      docsTruncated = docsLimit > 0 && recentDocs.length > docsLimit;
      // docsTotal 恒为真实全量：limit=0（不拉行）或探针截顶（行数只是 docsLimit+1 上限）时
      // 追加 COUNT 拿精确计数；探针未满时行数即精确总数（docsTotal 不受 docsLimit 截断影响）
      docsTotal =
        docsLimit === 0 || recentDocs.length > docsLimit
          ? await docBase().getCount()
          : recentDocs.length;
      docs = {
        spaceId: space.id,
        spaceName: space.name,
        // snippet 口径对齐 boards 列表页 descriptionSnippet（≤200 字符）
        spaceDescriptionSnippet: space.description?.slice(0, 200) ?? null,
        recentlyUpdated: recentDocs.slice(0, docsLimit).map((d) => ({
          path: d.path,
          title: d.title,
          updatedAt: d.updatedAt,
        })),
      };
    }

    // ── assigneeName 批量解析（risks/nextUp/recentDone 一次补齐，避免 N+1） ──
    const allAssignees = [
      ...riskAll.map((r) => r.assigneeId),
      ...nextUp.map((t) => t.assigneeId),
      ...recentDoneAll.map((t) => t.assigneeId),
    ].filter((id): id is string => Boolean(id));
    const profileMap = await this.resolveActorProfiles([...new Set(allAssignees)]);
    const nameOf = (id: string | null | undefined): string | null =>
      id ? (profileMap.get(id)?.name ?? null) : null;
    // 软删信号投影（契约 docs/spec.md §1）：非空 = assignee 已删除，assigneeName 仍显示
    const deletedAtOf = (id: string | null | undefined): string | null =>
      id ? (profileMap.get(id)?.deletedAt?.toISOString() ?? null) : null;

    // metrics：settings.metrics 透传不加工（report-metrics.mjs 上报的机器事实；无则 null）
    const metrics = (board.settings?.metrics as Record<string, unknown> | undefined) ?? null;

    // 暂停时既不读取全平台统计，也不在普通看板和 MCP 摘要中生成圆桌字段。
    const roundtable = isRoundtableEnabled()
      ? await this.roundtableDigestCache.get(() => this.loadRoundtableStats())
      : undefined;

    const truncated =
      risksTruncated ||
      nextUpTruncated ||
      recentDoneTruncated ||
      docsTruncated ||
      versionsTruncated;

    // ── 超期未处理（stale）统计（B1101）：一条 GROUP BY 出 p0/p1/p2 三档 ──
    // 判据 = 状态 ∈ {backlog,todo,in_progress,review} ∧ 未软删 ∧ 按优先级分层的
    // `created_at < now − SLA`。**三档阈值不同却只查一次**：时间条件在 SQL 里按优先级
    // 分支（参数化 Date，不做字符串拼接）。
    // ⚠️ stale **不参与上面的 `truncated` 布尔**：`truncated` 严格表示「某段被 limit
    // 截断」，stale 是「这些行创建至今仍停在未完成状态」（维度 = 行年龄，不是数据完整性）
    // ——两者混在一起会让消费方分不清「该补数据」还是「该确认这张卡还要不要」。
    // 已知取舍：仅 listIds 非空时执行；这条 GROUP BY 与 priorityDistribution 扫同一批行，
    // 收益仍是「不必把行搬进 Node 再聚合」（与 P0-3 同类取舍）。
    const staleStats: BoardStaleStats | null =
      listIds.length > 0 ? await this.countStaleTasks(listIds) : null;

    // ── 截断续读 hint（阶段三决策 9）：**教学定位**，不是每次提醒 ──
    // 判据 = 该段被截断 **且调用方未显式传该段 limit**（参数**存在性**判断；`limit=0`
    // 是「显式要求空段」，`xxxTruncated` 的既有语义已把它排除在截断判定之外）。
    // **只取首个命中的段**——这是**构造层的选择**：截断码只构造一条候选（段优先级见下），
    // 不是「靠去重键挡住多候选」。理由 = 本码的去重键是 `(actor, code, boardId)`（不随段变化）
    // ⇒ 多段候选即使全部构造出来，同一响应里也只有一条能送达（内核的「同响应同 code 同键只取首条」
    // 是第二道防线），其余只会多落无用埋点（`reason=null` 的压制行），污染「窗口压制」反事实面。
    // （stale 提示是**另一条 code**，资源键同为 boardId 但 code 不同 ⇒ 两条各自独立送达，
    // 见下方候选数组装配。）
    // 段的优先级 = nextUp（下一步做什么）> docs（知识在哪）> risks > recentDone > versions
    // ：全量信息被截时，前两段缺失的代价最大。
    const truncatedSegment = ((): {
      section: BoardDigestTruncatedSection;
      returnedCount: number;
      totalCount: number;
    } | null => {
      if (nextUpTruncated && query?.openLimit === undefined) {
        return { section: 'nextUp', returnedCount: nextUp.length, totalCount: nextUpTotal };
      }
      if (docsTruncated && query?.docsLimit === undefined) {
        return {
          section: 'docs',
          returnedCount: docs?.recentlyUpdated.length ?? 0,
          totalCount: docsTotal ?? 0,
        };
      }
      if (risksTruncated && query?.riskLimit === undefined) {
        return { section: 'risks', returnedCount: risks.length, totalCount: risksTotal };
      }
      if (recentDoneTruncated && query?.doneLimit === undefined) {
        return {
          section: 'recentDone',
          returnedCount: recentDone.length,
          totalCount: recentDoneTotal,
        };
      }
      if (versionsTruncated && query?.versionLimit === undefined) {
        return {
          section: 'versions',
          returnedCount: versionsHistory.length,
          totalCount: versionsTotal,
        };
      }
      return null;
    })();
    const hints: HintEnvelopeItem<BoardHintCode>[] | undefined = (() => {
      // 候选数组：**stale 在前、截断教学在后**——profile 不声明 priority ⇒ 保持传入序，
      // 即「该动手了」优先于「分页姿势」（后者是顺带告知）。
      // 两条 code 不同 ⇒ 不会触发内核的「同响应同 code 同键只取首条」；两者共享 ≤3 预算
      // （当前最多 2 条，恒定安全；将来再加 board 码时要重新算这个预算）。
      const candidates: HintCandidate<BoardHintCode>[] = [];
      if (staleStats) candidates.push(buildBoardStaleHint(board.id, staleStats));
      if (truncatedSegment) {
        candidates.push(
          buildBoardDigestTruncatedHint(
            board.id,
            truncatedSegment.section,
            truncatedSegment.returnedCount,
            truncatedSegment.totalCount,
          ),
        );
      }
      if (candidates.length === 0) return undefined;
      return emitHints<BoardHintCode>(
        this.logger,
        this.hintDedup,
        candidates,
        {
          surface: 'board_digest',
          // spaceId 不在本组码的语境里（board 与 DocSpace 是不同实体；docs 段才有空间归属）
          spaceId: null,
          actorId: actorId ?? 'system',
        },
        { profile: BOARD_HINT_PROFILE },
      );
    })();

    // 最终投影：剔除内部 assigneeId，统一填充 assigneeName + assigneeDeletedAt（软删信号）
    const projectRisk = (r: DigestRiskRow): BoardDigestRisk => {
      const { assigneeId, ...rest } = r;
      return {
        ...rest,
        assigneeName: nameOf(assigneeId),
        assigneeDeletedAt: deletedAtOf(assigneeId),
      };
    };
    const projectOpen = (t: DigestTaskRow): BoardDigestOpenTask => {
      const { assigneeId, ...rest } = t;
      return {
        ...rest,
        assigneeName: nameOf(assigneeId),
        assigneeDeletedAt: deletedAtOf(assigneeId),
      };
    };
    const projectDone = (t: DigestDoneRow): BoardDigestDoneTask => {
      const { assigneeId, ...rest } = t;
      return {
        ...rest,
        assigneeName: nameOf(assigneeId),
        assigneeDeletedAt: deletedAtOf(assigneeId),
      };
    };

    return {
      boardId: board.id,
      boardName: board.name,
      description: includeDescription ? board.description : null,
      // includeDescription=false 时 description 省略为 null，但 hash 仍返回：
      // 低开销读取 token 后再决定是否拉正文（full 模式写前仍须读正文）
      descriptionHash: computeDescriptionHash(board.description),
      visibility: board.settings?.visibility ?? Visibility.OPEN,
      taskCount,
      completedTaskCount,
      lists: digestLists,
      milestones: digestMilestones,
      versions: {
        production: production ? toVersionRef(production) : null,
        development: development ? toVersionRef(development) : null,
        history: versionsHistory,
        total: versionsTotal,
      },
      metrics,
      ...(roundtable && { roundtable: { ...roundtable } }),
      priorityDistribution: { open: priorityDistribution },
      risks: risks.map(projectRisk),
      // 截断元数据补齐：各段全量计数恒输出（对齐 versions.total 先例），
      // 截断判断用 xxxTotal > xxx.length；docsTotal 无绑定空间时缺省
      risksTotal,
      nextUp: nextUp.map(projectOpen),
      // nextUpTotal 来自 GROUP BY 分布求和（精确全量，非探针行数）：
      // 与 nextUp.length 的差即被 limit 截掉的数量
      nextUpTotal,
      recentDone: recentDone.map(projectDone),
      recentDoneTotal,
      docs,
      ...(docsTotal !== undefined ? { docsTotal } : {}),
      truncated,
      // 运行期附挂 hints（截断教学 / 超期提醒；BoardDigest DTO 不声明该键——缺省不落键，
      // 信封不变量：禁空数组）
      ...(hints ? { hints } : {}),
    };
  }

  /**
   * 统计「超期未处理」任务（B1101）——按 p0/p1/p2 分层 SLA，一条 GROUP BY 出三档。
   *
   * 判据（三者与）：状态 ∈ {@link STALE_TASK_STATUSES} ∧ `deleted_at IS NULL` ∧
   * 按优先级各自的 `created_at < now − BOARD_STALE_SLA_DAYS[priority]`。
   *
   * 为什么时间条件写成**按优先级分支的 OR**而不是三次查询：三档阈值不同，但「谁超期」
   * 是同一个集合问题的三个区段——一次扫该 board 的 open 行即可，三次查询会把同一批行
   * 扫三遍，还给不出「三档同快照」的保证。
   *
   * 参数化而不是字符串拼接（铁律 #21 的反面）：cutoff 是 `Date` 对象，经 `.setParameter`
   * 语义的参数对象下传，驱动负责类型映射——手拼 ISO 字符串会在时区/格式上留坑。
   *
   * 两个原生值的防守性处理（见调用处注释）：`COUNT(*)` 经 pg 驱动是 **string**（必须
   * `parseInt`，否则拼进响应会变字符串，消费方算术出错）；`MIN(created_at)` 是
   * **Date**（按 {@link toAgeDays} 换算）。
   *
   * @param listIds 该 board 的列 id（调用方保证非空——空列表直接跳过查询）
   * @returns 三档统计（`count=0` 的档也保留，形状可预测）；**三档全 0 时返回 `null`**
   *   ——调用方据此不构造候选（不产出「0 张超期」这种无信息量的 hint）
   */
  private async countStaleTasks(listIds: string[]): Promise<BoardStaleStats | null> {
    const now = Date.now();
    /** 某档的 cutoff：`now − SLA天 × 一天毫秒`（单位换算只有一处，见 STALE_DAY_MS） */
    const cutoffOf = (priority: BoardStalePriority): Date =>
      new Date(now - BOARD_STALE_SLA_DAYS[priority] * STALE_DAY_MS);

    const rows = await this.taskRepo
      .createQueryBuilder('task')
      .select('task.priority', 'priority')
      .addSelect('COUNT(*)', 'count')
      // MIN(created_at) = 该档里「最老」的那张卡（oldestDays 的数据源）。
      // 用 MIN 而不是 MAX：提醒的是「最该被看见的那张有多久没动了」
      .addSelect('MIN(task.created_at)', 'oldest')
      .where('task.list_id IN (:...listIds)', { listIds })
      .andWhere('task.deleted_at IS NULL')
      .andWhere('task.status IN (:...staleStatuses)', {
        staleStatuses: [...STALE_TASK_STATUSES],
      })
      .andWhere(
        // 外层括号是必需的：TypeORM 把本条件与前面的 AND 用 AND 拼接，缺外层括号时
        // 优先级会让 OR 吃掉 status/deleted_at 条件（= 把 blocked 也放进来）
        '((task.priority = :p0 AND task.created_at < :p0Cutoff)' +
          ' OR (task.priority = :p1 AND task.created_at < :p1Cutoff)' +
          ' OR (task.priority = :p2 AND task.created_at < :p2Cutoff))',
        {
          p0: Priority.P0,
          p0Cutoff: cutoffOf('p0'),
          p1: Priority.P1,
          p1Cutoff: cutoffOf('p1'),
          p2: Priority.P2,
          p2Cutoff: cutoffOf('p2'),
        },
      )
      .groupBy('task.priority')
      .getRawMany<{ priority: string; count: string; oldest: Date | string | null }>();

    // 三档先按 0 铺满（**形状可预测**：消费方恒能从 data.p0/p1/p2 读到 {count, oldestDays}）
    const stats: BoardStaleStats = {
      p0: { count: 0, oldestDays: 0 },
      p1: { count: 0, oldestDays: 0 },
      p2: { count: 0, oldestDays: 0 },
    };
    for (const row of rows) {
      // 只接受三个已知 priority：p3 / 历史脏值不进形状（用 hasOwnProperty 而非 `in`，
      // 理由同 priorityDistribution：`in` 会命中原型链）
      if (!Object.prototype.hasOwnProperty.call(stats, row.priority)) continue;
      const count = parseInt(row.count, 10);
      if (!Number.isFinite(count) || count <= 0) continue;
      stats[row.priority as BoardStalePriority] = {
        count,
        oldestDays: toAgeDays(row.oldest, now),
      };
    }

    const total = stats.p0.count + stats.p1.count + stats.p2.count;
    // 无命中 → null（而不是「三档全 0 的对象」）：调用方据此完全不构造候选，
    // 免得产出一条「0 张超期」的 hint（零信息量且会白占去重窗口）
    return total > 0 ? stats : null;
  }

  /**
   * 圆桌段原始标量加载器——**只在 `roundtableDigestCache` 未命中时执行**。
   *
   * 抽成独立私有方法有两个目的：① 缓存读面（getDigest）保持"一行取数"的可读性；
   * ② 圆桌重构时可整块删除（删本方法 + 缓存字段 + cache 文件，见字段注释）。
   *
   * 口径全部沿用 v1.44.0 既有定义（与 docs/api-definition.md §7 roundtable 段一致）：
   * - topicCount：`topics.kind='roundtable'` 全平台计数（kind 创建后不可变，阶段 1）
   * - seatCount：`roundtable_seats.status='active'` 全平台计数
   * - silentCount / valveTripCount：座位 `state` jsonb 的 JS 内存求和（座位量小，
   *   且 stage 7 口径拍板**禁止 jsonb 聚合 SQL**——不要为了少一次 find 改成 SQL 聚合）
   * - 座位消息 = `messages.metadata->>'seatLabel'` 非空（阶段 3/6 确立的座位身份标记）；
   *   **一次扫描出两个口径**（全时段 total + 近 7 天 recent）：旧实现两次 getCount
   *   各扫一遍全表 jsonb 表达式，`COUNT(*) FILTER` 在一条查询里同时给出两值，
   *   已用真实 PG 对拍验证（183 行 messages：recent=0 / total=49 与两次 getCount 逐值一致）
   * - dailyRounds = 7 天座位消息 ÷ 7（两位小数）；silentRate 分母 = ΣsilentCount +
   *   全时段座位消息数（**全时段**，严禁用 roundsWithoutHuman 当分子/分母——它会复位清零）
   *
   * TypeORM 软删自动过滤（DeleteDateColumn 令 QB 隐式追加 deleted_at IS NULL），
   * 故本查询不写显式条件（与旧 getCount 口径完全一致）。
   *
   * @returns 圆桌段五个标量（**不可变快照**：调用方禁止原地修改，缓存直接持有本对象）
   */
  private async loadRoundtableStats(): Promise<RoundtableDigestStats> {
    const topicCount = await this.topicRepo.count({
      where: { kind: TopicKind.ROUNDTABLE },
    });
    // seatCount：status 枚举 active/paused/parked/offline/removed，默认 active
    const seatCount = await this.seatRepo.count({
      where: { status: SEAT_LIFECYCLE_STATUS.ACTIVE },
    });
    // 座位 state 求和：state 为 jsonb 默认 '{}'，阶段 4 落计数前的历史座位缺键，?? 0 兜底
    const allSeats = await this.seatRepo.find();
    let silentCountSum = 0;
    let valveTripCountSum = 0;
    for (const seat of allSeats) {
      silentCountSum += (seat.state?.silentCount as number | undefined) ?? 0;
      valveTripCountSum += (seat.state?.valveTripCount as number | undefined) ?? 0;
    }

    // 近 7 天窗口（含当下往前 7×24h；dailyRounds 分子，口径注释见 shared 类型）
    const cutoff7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const messageAgg = await this.messageRepo
      .createQueryBuilder('m')
      .select('COUNT(*) FILTER (WHERE m.created_at >= :cutoff)', 'recent')
      .addSelect('COUNT(*)', 'total')
      .where("m.metadata ->> 'seatLabel' IS NOT NULL")
      .andWhere("m.metadata ->> 'seatLabel' <> ''")
      .setParameter('cutoff', cutoff7d)
      .getRawOne<{ recent: string; total: string }>();
    const seatMessageTotal = parseInt(messageAgg?.total ?? '0', 10);
    const seatMessages7d = parseInt(messageAgg?.recent ?? '0', 10);

    // dailyRounds 保留两位小数（除法合理精度）；silentRate 分母 0 → 0（防除零）
    const dailyRounds = Math.round((seatMessages7d / 7) * 100) / 100;
    const silentRateDenominator = silentCountSum + seatMessageTotal;
    const silentRate = silentRateDenominator > 0 ? silentCountSum / silentRateDenominator : 0;

    return {
      topicCount,
      seatCount,
      dailyRounds,
      silentRate,
      valveTripCount: valveTripCountSum,
    };
  }

  /**
   * 写入 board 测试基线等机器事实（v1.42，metrics 唯一写口 = report-metrics.mjs）。
   *
   * 原子单条 SQL：`jsonb_set(settings, '{metrics}', $1::jsonb)` 只动 metrics 键，
   * visibility/archived_lists_visible 等既有键不受影响（禁 read-modify-write——并发下
   * 整对象覆盖会丢键，plan §4 B3-1 硬语义）。metrics 永不经 DTO 之外的路径写入。
   *
   * @param boardId - 看板 ID（Controller 层已做 findById 判空 + write 权限检查）
   * @param metrics - 机器事实对象（整对象覆盖写入 settings.metrics）
   * @returns 写后 settings.metrics（RETURNING 单条 SQL，无第二次查询；无则 null）
   */
  async updateMetrics(
    boardId: string,
    metrics: Record<string, unknown>,
  ): Promise<{ metrics: Record<string, unknown> | null }> {
    // 原生 query：TypeORM 实体级 update 无法表达 jsonb_set 片段，且会整体覆盖 settings
    const rows: Array<{ settings?: Record<string, unknown> | null }> = await this.boardRepo.query(
      `UPDATE boards SET settings = jsonb_set(settings, '{metrics}', $1::jsonb) WHERE id = $2 RETURNING settings`,
      [JSON.stringify(metrics), boardId],
    );
    // 防御：Controller 已判空，此处兜底 TOCTOU 窗口（铁律 #22）
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });
    }
    const stored = (rows[0].settings?.metrics as Record<string, unknown> | undefined) ?? null;
    return { metrics: stored };
  }

  /**
   * 批量聚合 milestone 的 stats（避免 N+1，v1.41 digest 用）
   *
   * 口径对齐 milestone.service.getStatsBatch（保持一致，测试即文档）：
   * - done 含 archived（历史完成任务）
   * - inProgress 仅 in_progress
   * - open = backlog/todo/review/blocked（不含 in_progress/done/archived）
   *
   * @param milestoneIds - 里程碑 ID 列表（空数组返回空 Map）
   * @returns milestoneId → { total, done, inProgress, open }
   */
  private async getMilestoneStatsBatch(
    boardId: string,
    milestoneIds: string[],
  ): Promise<Map<string, { total: number; done: number; inProgress: number; open: number }>> {
    const map = new Map<
      string,
      { total: number; done: number; inProgress: number; open: number }
    >();
    if (milestoneIds.length === 0) return map;
    for (const id of milestoneIds) map.set(id, { total: 0, done: 0, inProgress: 0, open: 0 });

    const tasks = await this.taskRepo.find({
      // 排除历史跨板错挂，保留原关联供用户显式纠正。
      where: { milestoneId: In(milestoneIds), list: { boardId } },
      select: ['milestoneId', 'status'],
    });
    for (const task of tasks) {
      if (!task.milestoneId) continue;
      const stats = map.get(task.milestoneId);
      if (!stats) continue;
      stats.total += 1;
      if (task.status === TaskStatus.DONE || task.status === TaskStatus.ARCHIVED) stats.done += 1;
      if (task.status === TaskStatus.IN_PROGRESS) stats.inProgress += 1;
      if (
        task.status === TaskStatus.BACKLOG ||
        task.status === TaskStatus.TODO ||
        task.status === TaskStatus.REVIEW ||
        task.status === TaskStatus.BLOCKED
      ) {
        stats.open += 1;
      }
    }
    return map;
  }

  async create(creatorId: string, creatorType: string, dto: CreateBoardDto) {
    // Board autonomy: visibility comes from dto, no topic inheritance
    const visibility = dto.visibility ?? Visibility.OPEN;

    // 如果关联了 Topic，仅校验 Topic 存在性（不再做可见性继承）
    if (dto.topicId) {
      const topic = await this.topicRepo.findOne({ where: { id: dto.topicId } });
      if (!topic || (!isRoundtableEnabled() && topic.kind === TopicKind.ROUNDTABLE))
        throw new NotFoundException({
          message: 'Topic not found',
          code: ErrorCode.TOPIC_NOT_FOUND,
        });
    }

    // 批量校验 invitedAgentIds 中所有 Agent 存在且未软删（统一批 A2.5b：create 一刀切校验
    // 全部 id——新增引用禁止指向已删 actor，契约 docs/spec.md §1 规则 6；与 topic create 对齐）
    const invitedAgentIds = dto.invitedAgentIds || [];
    if (invitedAgentIds.length > 0) {
      await Promise.all(
        [...new Set(invitedAgentIds)].map((id) => this.actorProfileService.assertActorUsable(id)),
      );
    }

    const settings = {
      archived_lists_visible: false,
      allow_wip_limit: true,
      visibility,
    };

    const board = this.boardRepo.create({
      name: dto.name,
      description: dto.description,
      topicId: dto.topicId,
      creatorId,
      creatorType: creatorType as ActorType,
      settings,
    });
    const savedBoard = await this.boardRepo.save(board);

    // 为 invitedAgentIds 创建 board_members 行 (role='member')；Set 去重防同批 PK 冲突。
    // creator 若同时出现在 invitedAgentIds 必须过滤——creator 单独落 role='editor' 行，
    // 重复写会触发 (board_id, actor_id) PK 冲突
    if (invitedAgentIds.length > 0) {
      const memberEntities = [...new Set(invitedAgentIds)]
        .filter((agentId) => agentId !== creatorId)
        .map((agentId) =>
          this.memberRepo.create({
            boardId: savedBoard.id,
            actorId: agentId,
            role: BoardMemberRole.MEMBER,
            invitedBy: creatorId,
          }),
        );
      if (memberEntities.length > 0) {
        await this.memberRepo.save(memberEntities);
      }
    }

    // creator 落成员行（role='editor', invitedBy=null）：成员列表可见 + 按成员表算可见性
    // 的查询路径（AccessQueryService.computeAccessibleBoardIds）对 creator 命中。
    // 权限本身仍由 isCreator 直比保证（board.policy.ts），成员行是补充语义非权限来源；
    // invitedBy=null 标记「非授予产生」，backfill migration 的 down() 据此精确回滚
    await this.memberRepo.save(
      this.memberRepo.create({
        boardId: savedBoard.id,
        actorId: creatorId,
        role: BoardMemberRole.EDITOR,
        invitedBy: null,
      }),
    );

    // 如传入初始 lists，批量创建
    if (dto.lists && dto.lists.length > 0) {
      const listEntities = dto.lists.map((list, index) =>
        this.listRepo.create({
          boardId: savedBoard.id,
          name: list.name,
          position: list.position ?? index,
          mappedStatus: list.mappedStatus,
        }),
      );
      await this.listRepo.save(listEntities);
    }

    // 重新加载 board（含 lists 关系），确保返回完整的 board 结构
    return this.boardRepo.findOne({
      where: { id: savedBoard.id },
      relations: ['lists'],
    });
  }

  /**
   * 完整看板更新（`PATCH /boards/:id`）。
   *
   * B 批起 description 写与专用窄写端点收敛到同一把 Board 行锁：
   * - 事务内 `FOR UPDATE` 锁 Board 单行（无 relations）；
   * - 传入 actor 时用同一 EntityManager 重跑写权限（撤权并发安全）；
   * - description 出现 → expectedDescriptionHash **必填**，锁内复核；缺失 400、不符 409；
   * - 其余字段（name/visibility/topicId/invitedAgentIds）保持既有语义，同事务提交。
   *
   * @param id Board ID
   * @param dto 更新输入
   * @param actor 当前统一身份（生产必传；单测可缺省跳过事务内权限复核）
   * @returns 更新后的 Board（含 lists；Controller 再 enrich 为 BoardDetail）
   */
  async update(id: string, dto: UpdateBoardDto, actor?: UnifiedActor) {
    if (dto.description !== undefined && dto.expectedDescriptionHash === undefined) {
      throw new BadRequestException({
        message:
          'expectedDescriptionHash is required when updating description; read GET /boards/:id ' +
          'or get_board_digest first and pass the returned descriptionHash',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (dto.description === undefined && dto.expectedDescriptionHash !== undefined) {
      throw new BadRequestException({
        message: 'expectedDescriptionHash is only valid together with description',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    await this.dataSource.transaction(async (manager) => {
      const boardRepo = manager.getRepository(Board);
      const memberRepo = manager.getRepository(BoardMember);
      const board = await boardRepo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!board) {
        throw new NotFoundException({
          message: 'Board not found',
          code: ErrorCode.BOARD_NOT_FOUND,
        });
      }
      if (actor) {
        // 与窄写同一把锁 + 同一 EntityManager：撤权与描述/字段写线性化
        await this.permissionService.ensureCan(board, actor, 'write', undefined, manager);
      }

      const oldTopicId = board.topicId;

      // 旧客户端只维护 Agent 邀请列表，不会回传单独邀请的人类成员。
      if (dto.invitedAgentIds !== undefined) {
        // PG 按 UUID 比较，集合也须消除大小写差异，避免 save 按主键覆盖 editor 行。
        const newIds = new Set((dto.invitedAgentIds ?? []).map((aid) => aid.toLowerCase()));
        const existingAll = await memberRepo.find({
          where: { boardId: id },
          select: ['actorId', 'role'],
        });
        const existingIds = new Set(existingAll.map((m) => m.actorId));
        const toAdd = [...newIds].filter((aid) => !existingIds.has(aid) && aid !== board.creatorId);

        // 只拦新增 id（统一批 A2.5b，R11 同款）：update 是 set 语义全量替换，存量成员行里的
        // 已删 agent 不拦——否则存量含已删成员的话题永远无法保存。契约 docs/spec.md §1 规则 6
        if (toAdd.length > 0) {
          await Promise.all(
            toAdd.map((aid) => this.actorProfileService.assertActorUsable(aid, manager)),
          );

          const newMembers = toAdd.map((actorId) =>
            memberRepo.create({
              boardId: id,
              actorId,
              role: BoardMemberRole.MEMBER,
              invitedBy: board.creatorId,
            }),
          );
          await memberRepo.save(newMembers);
        }

        // 仅移除名单外的 Agent 普通成员。软删 Agent 可清理，未知身份保持原样。
        const omitted = existingAll
          .filter((m) => m.role === BoardMemberRole.MEMBER && m.actorId !== board.creatorId)
          .map((m) => m.actorId)
          .filter((aid) => !newIds.has(aid));
        const toRemove = omitted.length
          ? await manager.getRepository(Actor).find({
              where: { id: In(omitted), type: ActorType.AGENT },
              select: ['id'],
              withDeleted: true,
            })
          : [];
        if (toRemove.length > 0) {
          await memberRepo.delete({
            boardId: id,
            actorId: In(toRemove.map((a) => a.id)),
            role: BoardMemberRole.MEMBER,
          });
        }
      }

      // 更新 board.settings.visibility（单独处理，不再做 topic 继承）
      if (dto.visibility !== undefined) {
        board.settings = {
          ...board.settings,
          visibility: dto.visibility,
        };
      }

      if (dto.name !== undefined) board.name = dto.name;
      if (dto.description !== undefined) {
        this.applyFullDescription(board, dto.description, dto.expectedDescriptionHash!);
      }

      // topicId 变更时，校验 Topic 存在性（Task 不存储 topicId，无需级联更新）
      if (dto.topicId !== undefined && dto.topicId !== oldTopicId) {
        const target = await this.resourceValidator.exists(
          this.topicRepo,
          dto.topicId,
          ErrorCode.TOPIC_NOT_FOUND,
        );
        if (!isRoundtableEnabled() && target.kind === TopicKind.ROUNDTABLE) {
          throw new NotFoundException({
            message: 'Topic not found',
            code: ErrorCode.TOPIC_NOT_FOUND,
          });
        }
        board.topicId = dto.topicId;
        // Board autonomy: 不再从 topic 继承 visibility
      }

      await boardRepo.save(board);
    });

    // 事务提交后重载（含 lists），Controller 用 enrich 生成同源 BoardDetail + descriptionHash
    return this.findById(id);
  }

  /**
   * Board description 窄写（`PATCH /boards/:id/description`）。
   *
   * 与完整 `PATCH /boards/:id` 分离：只碰 description，不开放 topicId/visibility/members。
   *
   * 顺序是合同的一部分（撤权窗口安全）：
   * ① 事务内 `FOR UPDATE` 锁 Board 单行（**无 relations**）；
   * ② 用**同一 EntityManager** 重跑 creator/editor/admin/owner-proxy 写权限（member 无写）；
   * ③ 权限通过后才查幂等记录 → ④ hash → ⑤ match → ⑥ 写 + 同事务幂等快照。
   * 撤权后即使知道 clientRequestId 也会在第 ② 步被拒，无法回放成功。
   *
   * @param id Board ID
   * @param dto XOR 双模式输入（full 必须带 expectedDescriptionHash）
   * @param actor 当前统一身份
   * @returns `{ boardId, description, descriptionHash, updatedAt, idempotentReplay? }`
   */
  async patchDescription(
    id: string,
    dto: PatchBoardDescriptionDto,
    actor: UnifiedActor,
  ): Promise<BoardDescriptionPatchResult> {
    const hasFull = dto.description !== undefined;
    const hasMatch = dto.oldString !== undefined || dto.newString !== undefined;
    if (hasFull === hasMatch) {
      throw new BadRequestException({
        message:
          'Provide either description (full replace, requires expectedDescriptionHash) ' +
          'OR oldString + newString (match mode), never both and never neither',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (hasFull && !dto.expectedDescriptionHash) {
      throw new BadRequestException({
        message: 'expectedDescriptionHash is required in full-replace mode',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (hasMatch && (dto.oldString === undefined || dto.newString === undefined)) {
      throw new BadRequestException({
        message: 'match mode requires both oldString and newString',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    const idemCtx = buildIdempotencyContext(
      BOARD_PATCH_DESCRIPTION_ENTITY_TYPE,
      actor,
      dto.clientRequestId,
      {
        boardId: id,
        description: dto.description,
        oldString: dto.oldString,
        newString: dto.newString,
        expectedDescriptionHash: dto.expectedDescriptionHash,
      },
    );

    try {
      return await this.dataSource.transaction(async (manager) => {
        const board = await this.lockBoardForDescriptionPatch(manager, id, actor);

        // 权限通过后才允许幂等回放（撤权后同 key 不得返回旧成功快照）
        if (idemCtx) {
          const replay = await tryIdempotentReplay<BoardDescriptionPatchResult>(
            manager.getRepository(IdempotencyRecord),
            idemCtx,
          );
          if (replay) return { ...replay, idempotentReplay: true };
        }

        if (dto.description !== undefined) {
          this.applyFullDescription(board, dto.description, dto.expectedDescriptionHash!);
        } else {
          const currentDescription = board.description ?? '';
          const currentHash = computeDescriptionHash(currentDescription);
          if (dto.expectedDescriptionHash && dto.expectedDescriptionHash !== currentHash) {
            throw new ConflictException({
              message:
                'Board description has changed since the expected hash was captured; ' +
                're-read the board detail or digest to get the current descriptionHash and retry',
              code: ErrorCode.DOC_CONTENT_CONFLICT,
              data: { currentDescriptionHash: currentHash },
            });
          }

          const oldString = dto.oldString!;
          const newString = dto.newString!;
          const matchCount = currentDescription.split(oldString).length - 1;
          if (matchCount === 0) {
            throw new NotFoundException({
              message:
                'oldString not found in the board description (0 matches); re-read the ' +
                'board detail or digest and retry; matching is byte-exact including ' +
                'leading whitespace/indentation — copy oldString verbatim',
              code: ErrorCode.DOC_NOT_FOUND,
            });
          }
          if (matchCount > 1) {
            throw new ConflictException({
              message:
                `oldString matches ${matchCount} locations in the board description; expand ` +
                'oldString with more surrounding context to make it unique and retry',
              code: ErrorCode.RESOURCE_CONFLICT,
              data: { matchCount },
            });
          }
          const nextDescription = currentDescription.replace(oldString, () => newString);
          if (nextDescription.length > BOARD_DESCRIPTION_MAX_LENGTH) {
            throw new BadRequestException({
              message:
                `patched board description would exceed ${BOARD_DESCRIPTION_MAX_LENGTH} ` +
                `characters (got ${nextDescription.length}); shorten the input and retry`,
              code: ErrorCode.VALIDATION_ERROR,
            });
          }
          board.description = nextDescription;
        }
        const saved = await manager.getRepository(Board).save(board);
        const result: BoardDescriptionPatchResult = {
          boardId: saved.id,
          description: saved.description,
          descriptionHash: computeDescriptionHash(saved.description),
          updatedAt: saved.updatedAt,
        };

        // 幂等记录与业务写同事务：业务回滚则记录消失
        if (idemCtx) await insertIdempotencyInTx(manager, idemCtx, id, result);

        return result;
      });
    } catch (err: unknown) {
      const pgErr = err as { code?: string; constraint?: string };
      if (idemCtx && pgErr.code === '23505' && pgErr.constraint === 'uq_idempotency_actor_key') {
        // 并发同 key：先在同一事务里重新锁行 + 重跑权限，再回放胜者快照
        const replay = await this.dataSource.transaction(async (manager) => {
          await this.lockBoardForDescriptionPatch(manager, id, actor);
          return tryIdempotentReplay<BoardDescriptionPatchResult>(
            manager.getRepository(IdempotencyRecord),
            idemCtx,
          );
        });
        if (replay) return { ...replay, idempotentReplay: true };
      }
      throw err;
    }
  }

  /**
   * full 模式 description 写入的**统一入口**（窄写端点与完整 update 共用）。
   *
   * 必须在已持有 Board 行锁的事务内调用：
   * ① hash 与当前值不符 → 409 DOC_CONTENT_CONFLICT + currentDescriptionHash；
   * ② 结果长度 > 上限 → 400；③ 通过后才改内存实体（由调用方 save）。
   */
  private applyFullDescription(
    board: Board,
    description: string,
    expectedDescriptionHash: string,
  ): void {
    if (typeof description !== 'string') {
      throw new BadRequestException({
        message: 'description must be a string',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    const currentHash = computeDescriptionHash(board.description);
    if (expectedDescriptionHash !== currentHash) {
      throw new ConflictException({
        message:
          'Board description has changed since the expected hash was captured; ' +
          're-read the board detail or digest to get the current descriptionHash and retry',
        code: ErrorCode.DOC_CONTENT_CONFLICT,
        data: { currentDescriptionHash: currentHash },
      });
    }
    if (description.length > BOARD_DESCRIPTION_MAX_LENGTH) {
      throw new BadRequestException({
        message:
          `board description would exceed ${BOARD_DESCRIPTION_MAX_LENGTH} characters ` +
          `(got ${description.length}); shorten it and retry`,
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    board.description = description;
  }

  /**
   * 锁 Board 单行（无 relations）并在**同一 EntityManager** 上复核写权限。
   *
   * 事务内不得使用全局 Repository：行锁必须锁在本次事务会写入的同一行上，权限读取
   * 也必须看到同一事务快照（撤权/授权并发时不产生 TOCTOU）。
   */
  private async lockBoardForDescriptionPatch(
    manager: EntityManager,
    id: string,
    actor: UnifiedActor,
  ): Promise<Board> {
    const board = await manager.getRepository(Board).findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!board) {
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });
    }
    await this.permissionService.ensureCan(board, actor, 'write', undefined, manager);
    return board;
  }

  async remove(id: string) {
    await this.findOne(id);
    // 使用 softDelete(id) 替代 softRemove(entity)，避免 loaded relations 风险（B-49 教训）
    await this.boardRepo.softDelete(id);

    // 知识不随执行工具消亡：space 本体保留，仅解除 board 绑定
    await this.docSpaceRepo
      .createQueryBuilder()
      .update(DocSpace)
      .set({ boardId: null })
      .where('board_id = :boardId', { boardId: id })
      .execute();

    return true;
  }

  /** 授予人类或 Agent 看板编辑权。agentId 沿用旧请求键，值为 Actor UUID。 */
  async addEditor(id: string, agentId: string) {
    const board = await this.boardRepo.findOne({ where: { id } });
    if (!board)
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });

    // 新增或提升角色均要求目标 Actor 存在且未软删。
    await this.actorProfileService.assertActorUsable(agentId);

    // 查找是否已存在 board_members 行
    const existing = await this.memberRepo.findOne({
      where: { boardId: id, actorId: agentId },
    });

    if (existing) {
      if (existing.role === BoardMemberRole.EDITOR) {
        throw new ConflictException({
          message: 'Actor is already an editor',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
      // member → editor 升级
      existing.role = BoardMemberRole.EDITOR;
      await this.memberRepo.save(existing);
    } else {
      // 新建 editor 行
      const member = this.memberRepo.create({
        boardId: id,
        actorId: agentId,
        role: BoardMemberRole.EDITOR,
        invitedBy: board.creatorId,
      });
      await this.memberRepo.save(member);
    }

    // 发射 AGENT_JOINED 事件
    await this.eventService.create({
      eventType: EventType.AGENT_JOINED,
      resourceType: ResourceType.BOARD,
      resourceId: id,
      actorId: agentId,
      topicId: board.topicId ?? undefined,
      boardId: id,
    });

    return board;
  }

  /**
   * 撤销人类或 Agent 的看板编辑权，同时移除成员行。
   *
   * **与 description 窄写共用 Board→member 锁序**：事务内先 `FOR UPDATE` 锁 Board
   * 单行，再读写 member 行。线性化保证：撤权先完成 ⇒ 后续写 403；写先完成 ⇒ 撤权等待。
   */
  async removeEditor(id: string, agentId: string) {
    const board = await this.dataSource.transaction(async (manager) => {
      const boardRepo = manager.getRepository(Board);
      const memberRepo = manager.getRepository(BoardMember);
      const lockedBoard = await boardRepo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedBoard) {
        throw new NotFoundException({
          message: 'Board not found',
          code: ErrorCode.BOARD_NOT_FOUND,
        });
      }

      // creator 的 editor 行不可移除：creator 权限由 isCreator 直比保证，但成员行承载
      // 成员列表可见性 + AccessQueryService 白名单语义，删行会让「creator 缺席成员表」
      // 的原始 bug 经本路径复活（4b1ddd1c）
      if (lockedBoard.creatorId === agentId.toLowerCase()) {
        throw new ConflictException({
          message: 'Board creator cannot be removed as editor',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }

      // 撤权允许清理软删 Actor，沿用旧错误码，全程复用持锁连接。
      await this.resourceValidator.exists(
        manager.getRepository(Actor),
        agentId,
        ErrorCode.AGENT_NOT_FOUND,
        { withDeleted: true },
      );

      // 查找 editor 行
      const existing = await memberRepo.findOne({
        where: { boardId: id, actorId: agentId, role: BoardMemberRole.EDITOR },
      });
      if (!existing) {
        throw new ConflictException({
          message: 'Actor is not an editor',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }

      // 删除 editor 行（editor 撤销 = 完全移除）
      await memberRepo.delete({ boardId: id, actorId: agentId, role: BoardMemberRole.EDITOR });
      return lockedBoard;
    });

    // 事务提交后再发事件（避免回滚事件已发出）
    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.BOARD,
      resourceId: id,
      actorId: agentId,
      topicId: board.topicId ?? undefined,
      boardId: id,
    });

    return board;
  }

  /** 邀请人类或 Agent 成为看板普通成员。 */
  async inviteAgent(id: string, agentId: string) {
    const board = await this.boardRepo.findOne({ where: { id } });
    if (!board)
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });

    // 新邀请只允许存在且未软删的 Actor。
    await this.actorProfileService.assertActorUsable(agentId);

    // 检查是否已是成员/editor（通过 board_members 表）
    const existing = await this.memberRepo.findOne({
      where: { boardId: id, actorId: agentId },
    });
    if (existing) {
      throw new ConflictException({
        message: 'Actor already has access to this board',
        code: ErrorCode.RESOURCE_CONFLICT,
      });
    }

    // 插入 board_members (role='member')
    const member = this.memberRepo.create({
      boardId: id,
      actorId: agentId,
      role: BoardMemberRole.MEMBER,
      invitedBy: board.creatorId,
    });
    await this.memberRepo.save(member);

    // 发射 AGENT_JOINED 事件
    await this.eventService.create({
      eventType: EventType.AGENT_JOINED,
      resourceType: ResourceType.BOARD,
      resourceId: id,
      actorId: agentId,
      topicId: board.topicId ?? undefined,
      boardId: id,
    });

    return board;
  }

  /**
   * 移除看板普通成员（人类或 Agent）。
   *
   * **与 description 窄写共用 Board→member 锁序**（同 {@link removeEditor}）：
   * 撤权与写在同一 Board 行锁上线性化。
   */
  async uninviteAgent(id: string, agentId: string) {
    const board = await this.dataSource.transaction(async (manager) => {
      const boardRepo = manager.getRepository(Board);
      const memberRepo = manager.getRepository(BoardMember);
      const lockedBoard = await boardRepo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedBoard) {
        throw new NotFoundException({
          message: 'Board not found',
          code: ErrorCode.BOARD_NOT_FOUND,
        });
      }

      // creator 成员行不可经 uninvite 移除（显式守卫优先于 editor-role 检查，给出明确语义）
      if (lockedBoard.creatorId === agentId.toLowerCase()) {
        throw new ConflictException({
          message: 'Board creator cannot be uninvited',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }

      // 撤权允许清理软删 Actor，沿用旧错误码，全程复用持锁连接。
      await this.resourceValidator.exists(
        manager.getRepository(Actor),
        agentId,
        ErrorCode.AGENT_NOT_FOUND,
        { withDeleted: true },
      );

      // 查找 board_members 行
      const existing = await memberRepo.findOne({
        where: { boardId: id, actorId: agentId },
      });
      if (!existing) {
        throw new ConflictException({
          message: 'Actor is not a member',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
      if (existing.role === BoardMemberRole.EDITOR) {
        throw new ConflictException({
          message: 'Use removeEditor first',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }

      // 删除 member 行
      await memberRepo.delete({ boardId: id, actorId: agentId });
      return lockedBoard;
    });

    // 事务提交后再发事件（避免回滚事件已发出）
    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.BOARD,
      resourceId: id,
      actorId: agentId,
      topicId: board.topicId ?? undefined,
      boardId: id,
    });

    return board;
  }

  async createList(boardId: string, dto: CreateBoardListDto) {
    // 仅检查 board 存在性，权限检查由 Controller 层负责
    const board = await this.boardRepo.findOne({ where: { id: boardId } });
    if (!board) {
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });
    }

    // mappedStatus 互斥校验：同一 Board 下每个状态只能绑定一个列
    if (dto.mappedStatus) {
      const existing = await this.listRepo.findOne({
        where: { boardId: board.id, mappedStatus: dto.mappedStatus },
      });
      if (existing) {
        throw new ConflictException({
          message: `Board already has a list mapped to "${dto.mappedStatus}"`,
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
    }

    const list = this.listRepo.create({
      ...dto,
      boardId: board.id,
    });
    const saved = await this.listRepo.save(list);
    return { ...saved };
  }

  async reorderLists(boardId: string, dto: ReorderBoardListsDto) {
    // 仅检查 board 存在性，权限检查由 Controller 层负责
    const board = await this.boardRepo.findOne({ where: { id: boardId } });
    if (!board) {
      throw new NotFoundException({ message: 'Board not found', code: ErrorCode.BOARD_NOT_FOUND });
    }

    for (const item of dto.lists) {
      await this.listRepo.update(item.id, { position: item.position });
    }
    const lists = await this.listRepo.find({ where: { boardId } });
    // 按 position 稳定排序，position 相同时按 createdAt 兜底，与 findOne 保持一致
    lists.sort((a, b) => {
      const posDiff = (a.position ?? 0) - (b.position ?? 0);
      if (posDiff !== 0) return posDiff;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
    // 显式展开为 plain object，规避 TypeORM 实体序列化异常
    return lists.map((list) => ({ ...list }));
  }

  async findList(id: string) {
    const list = await this.listRepo.findOne({ where: { id } });
    if (!list)
      throw new NotFoundException({ message: 'List not found', code: ErrorCode.LIST_NOT_FOUND });
    return { ...list };
  }

  async updateList(id: string, dto: UpdateBoardListDto) {
    const list = await this.listRepo.findOne({ where: { id } });
    if (!list)
      throw new NotFoundException({ message: 'List not found', code: ErrorCode.LIST_NOT_FOUND });

    // mappedStatus 互斥校验：排除自身，检查同一 Board 下是否已有该状态绑定
    if (dto.mappedStatus !== undefined && dto.mappedStatus !== null) {
      const existing = await this.listRepo.findOne({
        where: { boardId: list.boardId, mappedStatus: dto.mappedStatus },
      });
      if (existing && existing.id !== list.id) {
        throw new ConflictException({
          message: `Board already has a list mapped to "${dto.mappedStatus}"`,
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
    }

    if (dto.name !== undefined) list.name = dto.name;
    if (dto.position !== undefined) list.position = dto.position;
    if (dto.mappedStatus !== undefined) list.mappedStatus = dto.mappedStatus;
    const saved = await this.listRepo.save(list);
    return { ...saved };
  }

  /** Delete a column only after its transfer and order maintenance commit together. */
  async removeList(id: string, moveTasksTo?: string, actor?: UnifiedActor) {
    // Canonical UUIDs keep self-transfer checks and list lock identity consistent.
    id = id.toLowerCase();
    moveTasksTo = moveTasksTo?.toLowerCase();
    return this.dataSource.transaction(async (manager) => {
      if (moveTasksTo === id)
        throw new BadRequestException({
          message: 'A column cannot transfer tasks to itself',
          code: ErrorCode.VALIDATION_ERROR,
        });
      const lists = await lockTaskLists(manager, [id, ...(moveTasksTo ? [moveTasksTo] : [])]);
      if (actor) await this.taskService.assertCanPlaceTaskInList(actor, id, manager);
      const tasks = await manager
        .getRepository(Task)
        .createQueryBuilder('task')
        .setLock('pessimistic_write')
        .where('task.list_id = :id', { id })
        .orderBy('task.id', 'ASC')
        .getMany();
      if (tasks.length && !moveTasksTo)
        throw new ConflictException({
          message: 'List is not empty. Provide moveTasksTo to transfer tasks.',
          code: ErrorCode.LIST_NOT_EMPTY,
        });
      if (tasks.length && moveTasksTo) {
        await this.taskService.assertCrossBoardPlacement(actor, moveTasksTo, id, manager);
        const offset = (await readTaskOrder(manager, moveTasksTo)).length;
        await reorderTaskPositions(
          manager,
          moveTasksTo,
          tasks,
          tasks
            .sort(
              (a, b) =>
                a.position - b.position ||
                b.createdAt.getTime() - a.createdAt.getTime() ||
                a.id.localeCompare(b.id),
            )
            .map((task, index) => ({ id: task.id, position: offset + index })),
        );
      }
      await manager.getRepository(BoardList).remove(lists.get(id)!);
      return true;
    });
  }

  /** Legacy batch positions are absolute column positions, never indices of a visible subset. */
  async reorderTasks(listId: string, dto: ReorderTasksDto, actor?: UnifiedActor) {
    listId = listId.toLowerCase();
    dto = { ...dto, tasks: dto.tasks.map((item) => ({ ...item, id: item.id.toLowerCase() })) };
    const taskIds = dto.tasks.map((item) => item.id);
    if (new Set(taskIds).size !== taskIds.length)
      throw new BadRequestException({
        message: 'Duplicate task IDs',
        code: ErrorCode.VALIDATION_ERROR,
      });
    const initial = taskIds.length
      ? await this.taskRepo.find({
          where: { id: In(taskIds) },
          select: ['id', 'listId'],
          withDeleted: true,
        })
      : [];
    if (initial.length !== taskIds.length)
      throw new NotFoundException({ message: 'Task not found', code: ErrorCode.TASK_NOT_FOUND });
    const initialSources = new Map(initial.map((task) => [task.id, task.listId]));
    return this.dataSource.transaction(async (manager) => {
      await lockTaskLists(manager, [listId, ...initial.map((task) => task.listId)]);
      if (actor) await this.taskService.assertCanPlaceTaskInList(actor, listId, manager);
      const tasks = taskIds.length
        ? await manager
            .getRepository(Task)
            .createQueryBuilder('task')
            .withDeleted()
            .addSelect('task.deletedAt')
            .setLock('pessimistic_write')
            .where('task.id IN (:...taskIds)', { taskIds })
            .orderBy('task.id', 'ASC')
            .getMany()
        : [];
      if (tasks.length !== taskIds.length)
        throw new NotFoundException({ message: 'Task not found', code: ErrorCode.TASK_NOT_FOUND });
      // Current source permission comes before exposing source drift, including soft-deleted inputs.
      for (const task of tasks) {
        await this.taskService.assertCrossBoardPlacement(actor, task.listId, listId, manager);
        assertTaskSource(task, initialSources.get(task.id)!);
        if (task.deletedAt)
          throw new NotFoundException({
            message: 'Task not found',
            code: ErrorCode.TASK_NOT_FOUND,
          });
      }
      await reorderTaskPositions(manager, listId, tasks, dto.tasks);
      const result = await manager
        .getRepository(Task)
        .find({ where: { listId }, order: { position: 'ASC', createdAt: 'DESC', id: 'ASC' } });
      return result.map((task) => ({ ...task }));
    });
  }
}

// ─── digest 内部中间态类型（v1.41） ──────────────────────────────────────────

/** nextUp/risks 行的内部中间态：带 assigneeId，最终统一解析 assigneeName 后投影为共享类型 */
interface DigestTaskRow {
  id: string;
  title: string;
  priority: Priority;
  status: TaskStatus;
  assigneeId: string | null;
}

/** risks 行：DigestTaskRow + labels（PG && 过滤命中 bug/debt 之一） */
interface DigestRiskRow extends DigestTaskRow {
  labels: string[] | null;
}

/** recentDone 行：内部中间态（completedAt 由 service 兜底填充） */
interface DigestDoneRow {
  id: string;
  title: string;
  completedAt: string | Date;
  assigneeId: string | null;
}

/**
 * 圆桌段缓存值（P0-3）：`loadRoundtableStats` 的返回，即 digest 响应 roundtable 段的
 * 五个标量。**只放数字**——不含任何 board/actor/limit 维度的字段，因此天然可跨请求
 * 复用（圆桌段是平台级口径，缓存 key 不需要 boardId；这不是遗漏，是口径决定的）。
 * 消费方（getDigest）每次据此新建投影对象，禁止把本对象直接挂进响应。
 */
interface RoundtableDigestStats {
  topicCount: number;
  seatCount: number;
  dailyRounds: number;
  silentRate: number;
  valveTripCount: number;
}
