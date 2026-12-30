import * as availability from '../../common/roundtable-availability';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { BoardService } from './board.service';
import { Board } from '../../database/entities/board.entity';
import { BoardList } from '../../database/entities/board-list.entity';
import { Task } from '../../database/entities/task.entity';
import { Topic } from '../../database/entities/topic.entity';
import { Agent } from '../../database/entities/agent.entity';
import { User } from '../../database/entities/user.entity';
import { Actor } from '../../database/entities/actor.entity';
import { BoardMember } from '../../database/entities/board-member.entity';
import { DocSpace } from '../../database/entities/doc-space.entity';
import { Doc } from '../../database/entities/doc.entity';
import { Milestone } from '../../database/entities/milestone.entity';
import { RoundtableSeat } from '../../database/entities/roundtable-seat.entity';
import { Message } from '../../database/entities/message.entity';
import {
  Visibility,
  ErrorCode,
  ActorType,
  UserRole,
  TaskStatus,
  BoardMemberRole,
  EventType,
  Priority,
} from '@agent-chamber/shared';
import { EventService } from '../event/event.service';
import { NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { SelectQueryBuilder } from 'typeorm';
import { AccessQueryService } from '../../common/services/access-query.service';
import { ResourceValidator } from '../../common/resource-validator';
import { TaskService } from '../task/task.service';
import { ActorProfileService, ActorProfile } from '../../common/services/actor-profile.service';
import { PermissionService } from '../../common/services/permission.service';
// hint 去重窗口（阶段三：digest 截断续读码走统一窗口）
import { HintDedupService } from '../hints/hint-dedup.service';
import { FindListTasksQueryDto, PatchBoardDescriptionDto } from './dto';
// P0-3：圆桌段短 TTL 缓存（TTL 缺省值参与"过期"用例的边界推导）
import { BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS } from './board-digest-cache';
import { computeDescriptionHash } from '../../common/utils/description-hash';
import { buildIdempotencyContext } from '../../common/services/idempotency.helper';
import { IdempotencyRecord } from '../../database/entities/idempotency-record.entity';
import * as positions from '../task/task-position';

describe('BoardService', () => {
  let service: BoardService;
  let accessQuery: jest.Mocked<AccessQueryService>;
  let boardRepo: jest.Mocked<Repository<Board>>;
  let listRepo: jest.Mocked<Repository<BoardList>>;
  let taskRepo: jest.Mocked<Repository<Task>>;
  let topicRepo: jest.Mocked<Repository<Topic>>;
  let memberRepo: jest.Mocked<Repository<BoardMember>>;
  let agentRepo: jest.Mocked<Repository<Agent>>;
  let userRepo: jest.Mocked<Repository<User>>;
  let actorRepo: jest.Mocked<Repository<Actor>>;
  let resourceValidator: { exists: jest.Mock; existsMany: jest.Mock };
  let taskService: jest.Mocked<TaskService>;
  let eventService: { create: jest.Mock };
  let docSpaceRepo: jest.Mocked<Repository<DocSpace>>;
  let docRepo: jest.Mocked<Repository<Doc>>;
  let milestoneRepo: jest.Mocked<Repository<Milestone>>;
  let seatRepo: jest.Mocked<Repository<RoundtableSeat>>;
  let messageRepo: jest.Mocked<Repository<Message>>;
  let mockActorProfileService: { resolveProfiles: jest.Mock; assertActorUsable: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let permissionService: { ensureCan: jest.Mock };

  beforeEach(() => {
    accessQuery = {
      getAccessibleBoardIds: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<AccessQueryService>;

    boardRepo = {
      findOne: jest.fn(),
      findAndCount: jest.fn(),
      // create() 单测（4b1ddd1c）需要实体工厂：透传入参
      create: jest.fn((x: unknown) => x),
      save: jest.fn((b: unknown) => Promise.resolve(b)),
      softDelete: jest.fn(),
      // v1.42 metrics：原生原子 SQL（jsonb_set 合并），Repository.query 直通
      query: jest.fn(),
      createQueryBuilder: jest.fn(() => ({
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
      })),
    } as unknown as jest.Mocked<Repository<Board>>;
    listRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      remove: jest.fn(),
      // findAll 跨 board 批量 lists 查询（接口瘦身二期：不再 join board.lists）
      createQueryBuilder: jest.fn(() => ({
        setLock: jest.fn().mockReturnThis(),
        getOne: jest.fn(() => listRepo.findOne({})),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      })),
    } as unknown as jest.Mocked<Repository<BoardList>>;
    taskRepo = {
      update: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      // digest recentDone limit=0 的 COUNT 兜底（topicRepo.count 已用于 roundtable 段）
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
        getRawOne: jest.fn().mockResolvedValue({ total: '0', completed: '0' }),
        getMany: jest.fn().mockResolvedValue([]),
        getCount: jest.fn().mockResolvedValue(0),
      })),
    } as unknown as jest.Mocked<Repository<Task>>;
    topicRepo = {
      findOne: jest.fn(),
      // v1.44.0-dev digest roundtable 段：圆桌 topic 数（零态默认 0）
      count: jest.fn().mockResolvedValue(0),
    } as unknown as jest.Mocked<Repository<Topic>>;
    memberRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn((x: unknown) => x),
      save: jest.fn((x: unknown) => Promise.resolve(x)),
      delete: jest.fn(),
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      })),
    } as unknown as jest.Mocked<Repository<BoardMember>>;
    agentRepo = {
      find: jest.fn(),
      findBy: jest.fn(),
      findOne: jest.fn(),
    } as unknown as jest.Mocked<Repository<Agent>>;
    userRepo = {
      find: jest.fn(),
      findBy: jest.fn(),
    } as unknown as jest.Mocked<Repository<User>>;
    actorRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
    } as unknown as jest.Mocked<Repository<Actor>>;

    resourceValidator = {
      exists: jest.fn().mockResolvedValue({ id: 'agent-1' } as Agent),
      existsMany: jest.fn().mockResolvedValue([]),
    };

    taskService = {
      findAll: jest.fn(),
      // F4-2/V2-N2 跨板写族门：board 侧 removeList.moveTasksTo / reorderTasks 委托它。
      // 默认 resolved false = 同板短路（既有用例零改动）。
      assertCrossBoardPlacement: jest.fn().mockResolvedValue(false),
      assertCanPlaceTaskInList: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<TaskService>;

    eventService = {
      create: jest.fn().mockResolvedValue({}),
    };

    docSpaceRepo = {
      createQueryBuilder: jest.fn(() => ({
        update: jest.fn(() => ({
          set: jest.fn(() => ({
            where: jest.fn(() => ({
              execute: jest.fn().mockResolvedValue({ affected: 0 }),
            })),
          })),
        })),
      })),
      findOne: jest.fn(),
    } as unknown as jest.Mocked<Repository<DocSpace>>;
    docRepo = {
      createQueryBuilder: jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      })),
    } as unknown as jest.Mocked<Repository<Doc>>;
    milestoneRepo = {
      find: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<Repository<Milestone>>;
    // v1.44.0-dev digest roundtable 段：座位 repo（count/find 零态默认——无圆桌时全零）
    seatRepo = {
      count: jest.fn().mockResolvedValue(0),
      find: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<Repository<RoundtableSeat>>;
    // v1.44.0-dev digest roundtable 段：座位消息计数（零态默认 0；P0-3 起单条
    // `COUNT(*) FILTER` 一次给全时段 total + 近 7 天 recent 两个口径）
    messageRepo = {
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ recent: '0', total: '0' }),
      })),
    } as unknown as jest.Mocked<Repository<Message>>;

    // 统一批 A1：resolveActorProfiles 收敛委托 ActorProfileService。mock 默认实现
    // 复用三个 repo mock（actorRepo.find 取 type、user/agent repo 取 profile），
    // 使既有用例经 repo mock 驱动的行为与断言无需逐条改写（公共服务自身逻辑
    // 在 actor-profile.service.spec.ts 单独验证，本 mock 只模拟行为等价）。
    mockActorProfileService = {
      resolveProfiles: jest.fn(async (actorIds: string[]): Promise<Map<string, ActorProfile>> => {
        const uniqueIds = [...new Set(actorIds)].filter(Boolean);
        const map = new Map<string, ActorProfile>();
        if (uniqueIds.length === 0) return map;
        const typeRows = await actorRepo.find({} as any);
        const typeMap = new Map(typeRows.map((a) => [a.id, a.type]));
        // A2：deletedAt 从 actor 行透传（对齐公共服务 withDeleted 行为），
        // 软删用例通过 actorRepo.find 返回带 deletedAt 的行驱动
        const actorRowMap = new Map(typeRows.map((a) => [a.id, a]));
        const humanIds = uniqueIds.filter((id) => typeMap.get(id) === ActorType.HUMAN);
        const agentIds = uniqueIds.filter((id) => typeMap.get(id) === ActorType.AGENT);
        const [humans, agents] = await Promise.all([
          humanIds.length > 0 ? userRepo.find({} as any) : Promise.resolve([] as User[]),
          agentIds.length > 0 ? agentRepo.find({} as any) : Promise.resolve([] as Agent[]),
        ]);
        const humanMap = new Map(humans.map((u) => [u.id, u]));
        const agentMap = new Map(agents.map((a) => [a.id, a]));
        for (const id of uniqueIds) {
          const type = typeMap.get(id);
          const deletedAt = actorRowMap.get(id)?.deletedAt ?? null;
          if (type === ActorType.HUMAN) {
            const u = humanMap.get(id);
            map.set(id, {
              type,
              name: u?.displayName || u?.username || 'Unknown User',
              avatarUrl: u?.avatarUrl ?? null,
              description: null,
              deletedAt,
            });
          } else if (type === ActorType.AGENT) {
            const a = agentMap.get(id);
            map.set(id, {
              type,
              name: a?.name || 'Unknown Agent',
              avatarUrl: a?.avatarUrl ?? null,
              description: a?.description ?? null,
              deletedAt,
            });
          } else if (type) {
            map.set(id, {
              type,
              name: 'System',
              avatarUrl: null,
              description: null,
              deletedAt,
            });
          }
        }
        return map;
      }),
      assertActorUsable: jest.fn().mockResolvedValue(undefined),
    };

    dataSource = {
      transaction: jest.fn(async (cb: any) =>
        cb({
          getRepository: (entity: unknown) =>
            entity === Board
              ? boardRepo
              : entity === BoardMember
                ? memberRepo
                : entity === Actor
                  ? actorRepo
                  : entity === Task
                    ? taskRepo
                    : listRepo,
        }),
      ),
    };
    permissionService = { ensureCan: jest.fn().mockResolvedValue(undefined) };

    service = new BoardService(
      boardRepo,
      listRepo,
      taskRepo,
      topicRepo,
      memberRepo,
      agentRepo,
      userRepo,
      actorRepo,
      accessQuery,
      resourceValidator as unknown as ResourceValidator,
      taskService,
      eventService as unknown as EventService,
      docSpaceRepo,
      docRepo,
      milestoneRepo,
      seatRepo,
      messageRepo,
      mockActorProfileService as unknown as ActorProfileService,
      // 阶段三：digest 截断续读码的去重窗口（真实实例——本 spec 不校验窗口行为）
      new HintDedupService(),
      dataSource as unknown as DataSource,
      permissionService as unknown as PermissionService,
    );
  });

  afterEach(() => jest.clearAllMocks());

  const makeBoard = (overrides: Partial<Board> = {}): Board =>
    ({
      id: 'board-1',
      name: 'Test Board',
      topicId: 'topic-1',
      creatorId: 'creator-1',
      creatorType: 'human',
      settings: { visibility: Visibility.OPEN, invitedAgentIds: [] },
      lists: [],
      ...overrides,
    }) as Board;

  describe('enrich', () => {
    it('returns visibility and members from board_members table', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.PRIVATE },
      });
      memberRepo.find.mockResolvedValue([
        {
          boardId: 'board-1',
          actorId: 'agent-1',
          role: BoardMemberRole.MEMBER,
          invitedBy: 'creator-1',
          createdAt: new Date(),
        } as BoardMember,
        {
          boardId: 'board-1',
          actorId: 'agent-2',
          role: BoardMemberRole.MEMBER,
          invitedBy: 'creator-1',
          createdAt: new Date(),
        } as BoardMember,
      ]);
      actorRepo.find.mockResolvedValue([
        { id: 'agent-1', type: ActorType.AGENT } as Actor,
        { id: 'agent-2', type: ActorType.AGENT } as Actor,
      ]);
      agentRepo.find.mockResolvedValue([
        {
          id: 'agent-1',
          name: 'Kimi',
          avatarUrl: null,
          status: 'active',
          description: null,
        } as any,
        {
          id: 'agent-2',
          name: 'DeepSeek',
          avatarUrl: null,
          status: 'active',
          description: null,
        } as any,
      ]);
      const result = await service.enrich(board);
      expect(result.visibility).toBe(Visibility.PRIVATE);
      expect(result.members).toHaveLength(2);
      expect(result.members![0]).toMatchObject({
        id: 'agent-1',
        name: 'Kimi',
        role: BoardMemberRole.MEMBER,
      });
      expect(result.members![1]).toMatchObject({
        id: 'agent-2',
        name: 'DeepSeek',
        role: BoardMemberRole.MEMBER,
      });
    });

    it('returns empty members when board has no members', async () => {
      const board = makeBoard({ settings: {} });
      memberRepo.find.mockResolvedValue([]);
      const result = await service.enrich(board);
      expect(result.members).toEqual([]);
    });

    it('returns editor role members', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.OPEN },
      });
      memberRepo.find.mockResolvedValue([
        {
          boardId: 'board-1',
          actorId: 'agent-1',
          role: BoardMemberRole.EDITOR,
          invitedBy: 'creator-1',
          createdAt: new Date(),
        } as BoardMember,
        {
          boardId: 'board-1',
          actorId: 'agent-2',
          role: BoardMemberRole.EDITOR,
          invitedBy: 'creator-1',
          createdAt: new Date(),
        } as BoardMember,
      ]);
      actorRepo.find.mockResolvedValue([
        { id: 'agent-1', type: ActorType.AGENT } as Actor,
        { id: 'agent-2', type: ActorType.AGENT } as Actor,
      ]);
      agentRepo.find.mockResolvedValue([
        {
          id: 'agent-1',
          name: 'Kimi',
          avatarUrl: null,
          status: 'active',
          description: null,
        } as any,
        {
          id: 'agent-2',
          name: 'DeepSeek',
          avatarUrl: null,
          status: 'active',
          description: null,
        } as any,
      ]);
      const result = await service.enrich(board);
      expect(result.members).toHaveLength(2);
      expect(result.members![0].role).toBe(BoardMemberRole.EDITOR);
      expect(result.members![1].role).toBe(BoardMemberRole.EDITOR);
    });

    it('returns members with mixed roles and agent details', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.OPEN },
      });
      memberRepo.find.mockResolvedValue([
        {
          boardId: 'board-1',
          actorId: 'agent-1',
          role: BoardMemberRole.EDITOR,
          invitedBy: 'creator-1',
          createdAt: new Date('2024-01-01'),
        } as BoardMember,
        {
          boardId: 'board-1',
          actorId: 'agent-2',
          role: BoardMemberRole.MEMBER,
          invitedBy: 'creator-1',
          createdAt: new Date('2024-01-02'),
        } as BoardMember,
      ]);
      actorRepo.find.mockResolvedValue([
        { id: 'agent-1', type: ActorType.AGENT } as Actor,
        { id: 'agent-2', type: ActorType.AGENT } as Actor,
      ]);
      agentRepo.find.mockResolvedValue([
        {
          id: 'agent-1',
          name: 'Kimi',
          avatarUrl: 'https://a.com/1.png',
          status: 'active',
          description: null,
        } as any,
        {
          id: 'agent-2',
          name: 'DeepSeek',
          avatarUrl: 'https://a.com/2.png',
          status: 'pending',
          description: null,
        } as any,
      ]);
      const result = await service.enrich(board);
      expect(result.members).toEqual([
        {
          id: 'agent-1',
          name: 'Kimi',
          type: 'agent',
          avatarUrl: 'https://a.com/1.png',
          deletedAt: null,
          role: BoardMemberRole.EDITOR,
          invitedBy: 'creator-1',
          createdAt: expect.any(Date),
        },
        {
          id: 'agent-2',
          name: 'DeepSeek',
          type: 'agent',
          avatarUrl: 'https://a.com/2.png',
          deletedAt: null,
          role: BoardMemberRole.MEMBER,
          invitedBy: 'creator-1',
          createdAt: expect.any(Date),
        },
      ]);
    });

    it('returns unknown agent placeholder when agent not found', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.OPEN },
      });
      memberRepo.find.mockResolvedValue([
        {
          boardId: 'board-1',
          actorId: 'agent-missing',
          role: BoardMemberRole.MEMBER,
          invitedBy: 'creator-1',
          createdAt: new Date(),
        } as BoardMember,
      ]);
      actorRepo.find.mockResolvedValue([{ id: 'agent-missing', type: ActorType.AGENT } as Actor]);
      agentRepo.find.mockResolvedValue([]);
      const result = await service.enrich(board);
      expect(result.members![0]).toMatchObject({ id: 'agent-missing', name: 'Unknown Agent' });
    });

    it('软删 agent 成员：真名保留 + deletedAt 非空（统一批契约）', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.OPEN },
      });
      memberRepo.find.mockResolvedValue([
        {
          boardId: 'board-1',
          actorId: 'agent-1',
          role: BoardMemberRole.MEMBER,
          invitedBy: 'creator-1',
          createdAt: new Date(),
        } as BoardMember,
      ]);
      // 软删行：actors 带 deletedAt（withDeleted 语义经 mock 透传）
      actorRepo.find.mockResolvedValue([
        {
          id: 'agent-1',
          type: ActorType.AGENT,
          deletedAt: new Date('2024-06-01T00:00:00Z'),
        } as Actor,
      ]);
      agentRepo.find.mockResolvedValue([
        {
          id: 'agent-1',
          name: 'Kimi',
          avatarUrl: null,
          status: 'active',
          description: null,
        } as any,
      ]);
      const result = await service.enrich(board);
      expect(result.members![0]).toMatchObject({
        id: 'agent-1',
        name: 'Kimi',
        deletedAt: '2024-06-01T00:00:00.000Z',
      });
    });

    it('exposes descriptionHash derived from the stored description', async () => {
      const board = makeBoard({ description: '## Legend' });
      memberRepo.find.mockResolvedValue([]);
      listRepo.find.mockResolvedValue([]);

      const result = await service.enrich(board);

      expect(result.descriptionHash).toBe(computeDescriptionHash('## Legend'));
    });
  });

  describe('enrich lists', () => {
    it('returns lists as BoardListSummary with taskCount and without tasks', async () => {
      const board = makeBoard({
        lists: [
          {
            id: 'list-1',
            boardId: 'board-1',
            name: 'To Do',
            position: 1,
            color: null,
            mappedStatus: 'todo',
            createdAt: new Date('2024-01-01'),
            updatedAt: new Date('2024-01-01'),
            deletedAt: null,
          },
        ] as unknown as BoardList[],
      });

      listRepo.find.mockResolvedValue([{ id: 'list-1' }] as BoardList[]);
      memberRepo.find.mockResolvedValue([]);
      taskRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ listId: 'list-1', count: '2' }]),
        getRawOne: jest.fn().mockResolvedValue({ total: '2', completed: '1' }),
      } as any);

      const result = await service.enrich(board);

      expect(result.lists[0]).toHaveProperty('taskCount', 2);
      expect(result.lists[0]).not.toHaveProperty('tasks');
      expect(result.taskCount).toBe(2);
      expect(result.completedTaskCount).toBe(1);
      expect(result.listCount).toBe(1);
    });
  });

  describe('findLists', () => {
    it('returns list metadata and taskCount sorted by position', async () => {
      // TypeORM returns lists already ordered by position ASC
      const lists = [
        {
          id: 'list-1',
          boardId: 'board-1',
          name: 'To Do',
          position: 1,
          color: null,
          mappedStatus: 'todo',
          createdAt: new Date('2024-01-01'),
          updatedAt: new Date('2024-01-01'),
          deletedAt: null,
        },
        {
          id: 'list-2',
          boardId: 'board-1',
          name: 'In Progress',
          position: 2,
          color: '#fff',
          mappedStatus: 'in_progress',
          createdAt: new Date('2024-01-02'),
          updatedAt: new Date('2024-01-02'),
          deletedAt: null,
        },
      ] as unknown as BoardList[];
      listRepo.find.mockResolvedValue(lists);

      taskRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([
          { listId: 'list-1', count: '3' },
          { listId: 'list-2', count: '5' },
        ]),
      } as any);

      const result = await service.findLists('board-1');

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('list-1');
      expect(result[0].taskCount).toBe(3);
      expect(result[0]).not.toHaveProperty('tasks');
      expect(result[1].id).toBe('list-2');
      expect(result[1].taskCount).toBe(5);
      expect(listRepo.find).toHaveBeenCalledWith({
        where: { boardId: 'board-1', deletedAt: expect.anything() },
        order: { position: 'ASC', createdAt: 'ASC' },
      });
    });

    it('returns empty array when board has no lists', async () => {
      listRepo.find.mockResolvedValue([]);

      const result = await service.findLists('board-1');

      expect(result).toEqual([]);
      expect(taskRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('findListTasks', () => {
    it('forwards the complete filter with server-owned placement and position ordering', async () => {
      listRepo.findOne.mockResolvedValue({ id: 'list-1', boardId: 'board-1' } as BoardList);
      taskService.findAll.mockResolvedValue({ items: [], total: 0 } as never);
      await service.findListTasks('board-1', 'list-1', {
        status: 'all',
        labels: ['rare'],
        withoutMilestone: true,
        q: 'keyword',
        page: 3,
        pageSize: 100,
      });
      expect(taskService.findAll).toHaveBeenCalledWith(
        {
          boardId: 'board-1',
          listId: 'list-1',
          status: 'all',
          labels: ['rare'],
          withoutMilestone: true,
          q: 'keyword',
          page: 3,
          pageSize: 100,
          sort: 'position',
        },
        undefined,
      );
    });

    it('defaults to backlog and in_progress', async () => {
      listRepo.findOne.mockResolvedValue({
        id: 'list-1',
        boardId: 'board-1',
      } as BoardList);
      taskService.findAll.mockResolvedValue({
        items: [{ id: 'task-1', title: 'Task 1', status: TaskStatus.BACKLOG, priority: 'p1' }],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });

      const result = await service.findListTasks('board-1', 'list-1', {} as FindListTasksQueryDto);

      expect(result.items).toHaveLength(1);
      expect(taskService.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          listId: 'list-1',
          status: [TaskStatus.BACKLOG, TaskStatus.IN_PROGRESS],
        }),
        undefined,
      );
    });

    it('supports status=all', async () => {
      listRepo.findOne.mockResolvedValue({
        id: 'list-1',
        boardId: 'board-1',
      } as BoardList);
      taskService.findAll.mockResolvedValue({
        items: [
          { id: 'task-1', title: 'Task 1', status: TaskStatus.TODO, priority: 'p1' },
          { id: 'task-2', title: 'Task 2', status: TaskStatus.DONE, priority: 'p2' },
        ],
        total: 2,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });

      const result = await service.findListTasks('board-1', 'list-1', {
        status: 'all',
      } as FindListTasksQueryDto);

      expect(result.total).toBe(2);
      expect(taskService.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          listId: 'list-1',
          status: 'all',
        }),
        undefined,
      );
    });

    it('supports status array', async () => {
      listRepo.findOne.mockResolvedValue({
        id: 'list-1',
        boardId: 'board-1',
      } as BoardList);
      taskService.findAll.mockResolvedValue({
        items: [{ id: 'task-1', title: 'Task 1', status: TaskStatus.DONE, priority: 'p1' }],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });

      const result = await service.findListTasks('board-1', 'list-1', {
        status: [TaskStatus.DONE],
      } as FindListTasksQueryDto);

      expect(result.total).toBe(1);
      expect(taskService.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          listId: 'list-1',
          status: [TaskStatus.DONE],
        }),
        undefined,
      );
    });

    it('returns 404 when list does not belong to board', async () => {
      listRepo.findOne.mockResolvedValue({
        id: 'list-1',
        boardId: 'board-2',
      } as BoardList);

      await expect(
        service.findListTasks('board-1', 'list-1', {} as FindListTasksQueryDto),
      ).rejects.toThrow(NotFoundException);
    });

    it('returns 404 when list not found', async () => {
      listRepo.findOne.mockResolvedValue(null);

      await expect(
        service.findListTasks('board-1', 'list-1', {} as FindListTasksQueryDto),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('findAll', () => {
    function createMockQueryBuilder(items: Board[], total: number) {
      const getManyAndCountMock = jest.fn().mockResolvedValue([items, total]);
      const andWhereMock = jest.fn().mockReturnThis();
      return {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: andWhereMock,
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getManyAndCount: getManyAndCountMock,
      } as unknown as SelectQueryBuilder<Board> & {
        andWhere: jest.Mock;
        getManyAndCount: jest.Mock;
      };
    }

    it('returns memberCount from board_members table', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.OPEN },
      });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);
      memberRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ boardId: 'board-1', count: '2' }]),
      } as any);

      const result = await service.findAll();
      expect((result.items[0] as unknown as { memberCount: number }).memberCount).toBe(2);
      expect(result.total).toBe(1);
      expect(result.items).toHaveLength(1);
    });

    it('returns zero memberCount when board has no members', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);
      memberRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      } as any);

      const result = await service.findAll();
      expect((result.items[0] as unknown as { memberCount: number }).memberCount).toBe(0);
    });

    it('should strip description and produce descriptionSnippet from board', async () => {
      const board = makeBoard({ description: 'A board description' });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll();
      const item = result.items[0] as unknown as Record<string, unknown>;
      expect(item).not.toHaveProperty('description');
      expect(item.descriptionSnippet).toBe('A board description');
    });

    it('should truncate long board description to 200 characters', async () => {
      const longDesc = 'y'.repeat(300);
      const board = makeBoard({ description: longDesc });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll();
      const item = result.items[0] as unknown as Record<string, unknown>;
      expect(item.descriptionSnippet).toHaveLength(200);
      expect(item.descriptionSnippet).toBe(longDesc.slice(0, 200));
    });

    it('should return null descriptionSnippet when board description is null', async () => {
      const board = makeBoard({ description: null });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll();
      const item = result.items[0] as unknown as Record<string, unknown>;
      expect(item.descriptionSnippet).toBeNull();
    });

    it('should not add IN filter for admin actor', async () => {
      const board = makeBoard();
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);
      accessQuery.getAccessibleBoardIds.mockResolvedValue(null);

      const adminActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      await service.findAll({}, adminActor);

      expect(accessQuery.getAccessibleBoardIds).toHaveBeenCalledWith(adminActor);
      expect(qbMock.andWhere).not.toHaveBeenCalledWith(
        'board.id IN (:...accessibleBoardIds)',
        expect.anything(),
      );
    });

    it('should add IN filter for non-admin actor', async () => {
      const board = makeBoard({ id: 'board-1' });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);
      accessQuery.getAccessibleBoardIds.mockResolvedValue(['board-1']);

      const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };
      const result = await service.findAll({}, actor);

      expect(accessQuery.getAccessibleBoardIds).toHaveBeenCalledWith(actor);
      expect(qbMock.andWhere).toHaveBeenCalledWith('board.id IN (:...accessibleBoardIds)', {
        accessibleBoardIds: ['board-1'],
      });
      expect(result.total).toBe(1);
      expect(result.items).toHaveLength(1);
    });

    it('should delegate to mine-only whitelist when query.mine is true (v1.70)', async () => {
      const board = makeBoard({ id: 'board-1' });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);
      accessQuery.getMyBoardIds = jest.fn().mockResolvedValue(['board-1']);

      const actor = { id: 'user-1', type: ActorType.HUMAN };
      await service.findAll({ mine: true }, actor);

      expect(accessQuery.getMyBoardIds).toHaveBeenCalledWith(actor);
      expect(accessQuery.getAccessibleBoardIds).not.toHaveBeenCalled();
      expect(qbMock.andWhere).toHaveBeenCalledWith('board.id IN (:...accessibleBoardIds)', {
        accessibleBoardIds: ['board-1'],
      });
    });

    it('should return empty pagination when accessible board ids is empty', async () => {
      accessQuery.getAccessibleBoardIds.mockResolvedValue([]);

      const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };
      const result = await service.findAll({ page: 1, pageSize: 20 }, actor);

      expect(boardRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(result).toEqual({
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      });
    });

    it('should expose lists summary (findLists shape) and strip settings (接口瘦身二期)', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      const qbMock = createMockQueryBuilder([board], 1);
      boardRepo.createQueryBuilder.mockReturnValue(qbMock);
      // 跨 board 批量 lists 查询返回 1 条（含软删列应被 SQL 过滤，mock 只给非软删）
      listRepo.createQueryBuilder.mockReturnValue({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([
          {
            id: 'list-1',
            boardId: 'board-1',
            name: '待办',
            position: 0,
            color: 'blue',
            mappedStatus: 'backlog',
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
            updatedAt: new Date('2026-08-01T00:00:00.000Z'),
          } as BoardList,
        ]),
      } as unknown as SelectQueryBuilder<BoardList>);
      // 批量 task count per list
      taskRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ listId: 'list-1', count: '3' }]),
      } as any);

      const result = await service.findAll();
      const item = result.items[0] as unknown as Record<string, unknown>;

      // settings 不再透传；顶层 visibility 拍平保留
      expect(item).not.toHaveProperty('settings');
      expect(item.visibility).toBe(Visibility.OPEN);
      // lists 摘要形状 = findLists 项形状（含 taskCount），无软删列/实体泄漏
      expect(item.lists).toEqual([
        {
          id: 'list-1',
          boardId: 'board-1',
          name: '待办',
          position: 0,
          color: 'blue',
          mappedStatus: 'backlog',
          taskCount: 3,
          createdAt: new Date('2026-08-01T00:00:00.000Z'),
          updatedAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      expect((item.lists as unknown[])[0]).not.toHaveProperty('deletedAt');
      expect(item.listCount).toBe(1);
    });
  });

  describe('create', () => {
    it('throws TOPIC_NOT_FOUND when topicId does not exist', async () => {
      topicRepo.findOne.mockResolvedValue(null);

      await expect(
        service.create('user-1', ActorType.HUMAN, {
          name: 'New Board',
          topicId: 'topic-missing',
        } as any),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_NOT_FOUND } });
    });

    it('throws AGENT_NOT_FOUND when invitedAgentIds contains non-existent agent', async () => {
      topicRepo.findOne.mockResolvedValue({
        id: 'topic-1',
        settings: { visibility: Visibility.OPEN },
      } as unknown as Topic);
      // 统一批 A2.5b：create invitedAgentIds 校验改走 assertActorUsable（create 一刀切）
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(
        service.create('user-1', ActorType.HUMAN, {
          name: 'New Board',
          topicId: 'topic-1',
          invitedAgentIds: ['agent-missing'],
        } as any),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
    });

    it('create：已软删 agent 在 invitedAgentIds → 4xx AGENT_NOT_FOUND（统一批 A2.5b）', async () => {
      topicRepo.findOne.mockResolvedValue({
        id: 'topic-1',
        settings: { visibility: Visibility.OPEN },
      } as unknown as Topic);
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(
        service.create('user-1', ActorType.HUMAN, {
          name: 'New Board',
          invitedAgentIds: ['agent-deleted'],
        } as any),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      expect(memberRepo.create).not.toHaveBeenCalled();
    });

    it('writes creator membership row with editor role and null invitedBy (4b1ddd1c)', async () => {
      boardRepo.save.mockImplementation(async (b: any) => ({ ...b, id: 'board-new' }));

      await service.create('user-1', ActorType.HUMAN, { name: 'New Board' } as any);

      // creator 落成员行：role=editor（与 isCreator 能力对齐）+ invitedBy=null（非授予标记）
      expect(memberRepo.create).toHaveBeenCalledWith({
        boardId: 'board-new',
        actorId: 'user-1',
        role: BoardMemberRole.EDITOR,
        invitedBy: null,
      });
      expect(memberRepo.save).toHaveBeenCalled();
    });

    it('filters creator out of invitedAgentIds — single editor row, no PK conflict', async () => {
      boardRepo.save.mockImplementation(async (b: any) => ({ ...b, id: 'board-new' }));
      // A2.5b：create 校验走 assertActorUsable（默认放行）；受邀 agent-1 照常落成员行

      await service.create('user-1', ActorType.HUMAN, {
        name: 'New Board',
        invitedAgentIds: ['agent-1', 'user-1'],
      } as any);

      const createdRows = memberRepo.create.mock.calls.map((call) => call[0]) as Array<{
        actorId: string;
        role: BoardMemberRole;
      }>;
      // creator 只出现一次且为 editor 行（invited 列表中的重复被过滤）
      const creatorRows = createdRows.filter((r) => r.actorId === 'user-1');
      expect(creatorRows).toHaveLength(1);
      expect(creatorRows[0].role).toBe(BoardMemberRole.EDITOR);
      // 受邀 agent 照常落 member 行
      expect(
        createdRows.some((r) => r.actorId === 'agent-1' && r.role === BoardMemberRole.MEMBER),
      ).toBe(true);
    });
  });

  describe('update', () => {
    it('锁定 Board 单行后再更新（与窄写同一行锁路径）', async () => {
      const board = makeBoard({ topicId: 'topic-1', description: 'old' });
      boardRepo.findOne.mockResolvedValue(board);
      const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };

      await service.update(
        'board-1',
        {
          name: 'new name',
          description: 'new',
          expectedDescriptionHash: computeDescriptionHash('old'),
        } as any,
        actor as any,
      );

      expect(boardRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'board-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(permissionService.ensureCan).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'board-1' }),
        actor,
        'write',
        undefined,
        expect.any(Object),
      );
      expect(board.description).toBe('new');
    });

    it('description 出现但缺 expectedDescriptionHash → 400（无锁旁路已关闭）', async () => {
      boardRepo.findOne.mockResolvedValue(makeBoard());

      await expect(service.update('board-1', { description: 'x' } as any)).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });
    });

    it('expectedDescriptionHash 单独出现（无 description）→ 400', async () => {
      boardRepo.findOne.mockResolvedValue(makeBoard());

      await expect(
        service.update('board-1', { expectedDescriptionHash: 'a'.repeat(64) } as any),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });
    });

    it('旧全量 update 的 description=null → 400（不落库、不触发 length 异常）', async () => {
      boardRepo.findOne.mockResolvedValue(makeBoard({ description: 'old' }));

      await expect(
        service.update('board-1', {
          description: null as never,
          expectedDescriptionHash: computeDescriptionHash('old'),
        } as any),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });
    });

    it('旧全量 update 的 description hash 不符 → 409 + currentDescriptionHash', async () => {
      boardRepo.findOne.mockResolvedValue(makeBoard({ description: 'old' }));

      await expect(
        service.update(
          'board-1',
          { description: 'new', expectedDescriptionHash: 'f'.repeat(64) } as any,
          { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR } as any,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: ErrorCode.DOC_CONTENT_CONFLICT,
          data: { currentDescriptionHash: computeDescriptionHash('old') },
        }),
      });
    });

    it('throws TOPIC_NOT_FOUND when topicId changed to non-existent topic', async () => {
      const board = makeBoard({ topicId: 'topic-1' });
      boardRepo.findOne.mockResolvedValue(board);
      resourceValidator.exists.mockRejectedValue(
        new NotFoundException({ message: 'Topic not found', code: ErrorCode.TOPIC_NOT_FOUND }),
      );

      await expect(
        service.update('board-1', { topicId: 'topic-missing' } as any),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_NOT_FOUND } });
    });

    it('throws AGENT_NOT_FOUND when invitedAgentIds contains non-existent agent', async () => {
      const board = makeBoard();
      boardRepo.findOne.mockResolvedValue(board);
      // A2.5b：update 只拦 toAdd——空成员表时全部 id 都是新增
      memberRepo.find.mockResolvedValue([]);
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(
        service.update('board-1', { invitedAgentIds: ['agent-missing'] } as any),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
    });

    it('update：存量含已删 agent → 放行（只拦新增，A2.5b/R11 对偶）', async () => {
      const board = makeBoard();
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.find.mockResolvedValue([
        { actorId: 'agent-deleted', role: BoardMemberRole.MEMBER } as BoardMember,
      ]);

      await service.update('board-1', { invitedAgentIds: ['agent-deleted'] } as any);

      // 存量 id 不触发校验、不新增、不删除——set 语义全量替换不得拦存量已删成员
      expect(mockActorProfileService.assertActorUsable).not.toHaveBeenCalled();
      expect(memberRepo.create).not.toHaveBeenCalled();
      expect(memberRepo.delete).not.toHaveBeenCalled();
    });

    it('update：新增 id 含已删 agent → 4xx AGENT_NOT_FOUND（A2.5b/R11 对偶）', async () => {
      const board = makeBoard();
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.find.mockResolvedValue([
        { actorId: 'agent-old', role: BoardMemberRole.MEMBER } as BoardMember,
      ]);
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(
        service.update('board-1', { invitedAgentIds: ['agent-old', 'agent-deleted'] } as any),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      expect(memberRepo.create).not.toHaveBeenCalled();
    });

    it('does not downgrade editor when invitedAgentIds includes an editor', async () => {
      // review 回归：save 按 PK upsert，toAdd 不排除已有行会把 editor 覆盖降级为 member
      const board = makeBoard();
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.find.mockResolvedValue([
        { actorId: 'agent-editor', role: BoardMemberRole.EDITOR },
        { actorId: 'agent-member', role: BoardMemberRole.MEMBER },
      ] as BoardMember[]);
      actorRepo.find.mockResolvedValue([{ id: 'agent-member' } as Actor]);

      await service.update('board-1', { invitedAgentIds: ['agent-editor', 'agent-new'] } as any);

      // 仅 agent-new 被插入 member 行；editor 行不被覆盖
      expect(memberRepo.create).toHaveBeenCalledTimes(1);
      expect(memberRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ actorId: 'agent-new', role: BoardMemberRole.MEMBER }),
      );
      expect(mockActorProfileService.assertActorUsable).toHaveBeenCalledWith(
        'agent-new',
        expect.objectContaining({ getRepository: expect.any(Function) }),
      );
    });

    it('旧邀请列表清空时只删除普通 Agent，保留人类、编辑者和创建者', async () => {
      boardRepo.findOne.mockResolvedValue(makeBoard());
      memberRepo.find.mockResolvedValue([
        { actorId: 'creator-1', role: BoardMemberRole.EDITOR },
        { actorId: 'editor-1', role: BoardMemberRole.EDITOR },
        { actorId: 'user-1', role: BoardMemberRole.MEMBER },
        { actorId: 'agent-1', role: BoardMemberRole.MEMBER },
      ] as BoardMember[]);
      actorRepo.find.mockResolvedValue([{ id: 'agent-1' } as Actor]);

      await service.update('board-1', { invitedAgentIds: [] });

      expect(actorRepo.find).toHaveBeenCalledWith({
        where: { id: In(['user-1', 'agent-1']), type: ActorType.AGENT },
        select: ['id'],
        withDeleted: true,
      });
      expect(memberRepo.delete).toHaveBeenCalledWith({
        boardId: 'board-1',
        actorId: In(['agent-1']),
        role: BoardMemberRole.MEMBER,
      });
      expect(memberRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('list-first position writers', () => {
    const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };
    let locked: Task[];
    let place: jest.SpyInstance;
    beforeEach(() => {
      locked = [];
      place = jest.spyOn(positions, 'reorderTaskPositions').mockResolvedValue(undefined);
      listRepo.findOne.mockResolvedValue({ id: 'list-1', boardId: 'board-1' } as BoardList);
      const qb = {
        withDeleted: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn(async () => locked),
      };
      taskRepo.createQueryBuilder.mockReturnValue(qb as never);
    });
    afterEach(() => place.mockRestore());
    /** Locked fixtures are distinct from the pre-read so a stale source remains observable. */
    function row(id: string, listId = 'list-1') {
      return { id, listId, position: 0, createdAt: new Date(0), deletedAt: null } as Task;
    }
    it('removeList rejects a missing transfer list before writing', async () => {
      listRepo.findOne.mockResolvedValue(null);
      await expect(service.removeList('list-1', 'list-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.LIST_NOT_FOUND },
      });
      expect(place).not.toHaveBeenCalled();
    });
    it('removeList rejects a cross-board transfer without any partial write', async () => {
      locked = [row('task-1')];
      const denied = new ForbiddenException('denied');
      taskService.assertCrossBoardPlacement.mockRejectedValue(denied);
      await expect(service.removeList('list-1', 'list-other-board', actor)).rejects.toBe(denied);
      expect(taskService.assertCrossBoardPlacement).toHaveBeenCalledWith(
        actor,
        'list-other-board',
        'list-1',
        expect.anything(),
      );
      expect(place).not.toHaveBeenCalled();
      expect(listRepo.remove).not.toHaveBeenCalled();
    });
    it('removeList appends its locked rows after the complete target order', async () => {
      locked = [row('task-1')];
      taskRepo.find.mockResolvedValue([row('existing', 'list-2')]);
      await service.removeList('list-1', 'list-2', actor);
      expect(place).toHaveBeenCalledWith(expect.anything(), 'list-2', locked, [
        { id: 'task-1', position: 1 },
      ]);
      expect(listRepo.remove).toHaveBeenCalled();
    });
    it('reorder gates every current source before placing all explicit targets together', async () => {
      locked = [row('task-1', 'list-other'), row('task-2', 'list-1')];
      taskRepo.find.mockResolvedValueOnce(locked);
      await service.reorderTasks(
        'list-1',
        {
          tasks: [
            { id: 'task-1', position: 0 },
            { id: 'task-2', position: 2 },
          ],
        },
        actor,
      );
      expect(taskService.assertCrossBoardPlacement).toHaveBeenCalledWith(
        actor,
        'list-other',
        'list-1',
        expect.anything(),
      );
      expect(taskService.assertCrossBoardPlacement).toHaveBeenCalledWith(
        actor,
        'list-1',
        'list-1',
        expect.anything(),
      );
      expect(place).toHaveBeenCalledWith(expect.anything(), 'list-1', locked, [
        { id: 'task-1', position: 0 },
        { id: 'task-2', position: 2 },
      ]);
    });
    it('reorder propagates a denied current source without any position write', async () => {
      locked = [row('task-1', 'list-private')];
      taskRepo.find.mockResolvedValueOnce(locked);
      const denied = new ForbiddenException('denied');
      taskService.assertCrossBoardPlacement.mockRejectedValue(denied);
      await expect(
        service.reorderTasks('list-1', { tasks: [{ id: 'task-1', position: 0 }] }, actor),
      ).rejects.toBe(denied);
      expect(place).not.toHaveBeenCalled();
    });
    it('reorder reports a missing explicit task as 404 rather than partially applying the batch', async () => {
      taskRepo.find.mockResolvedValueOnce([]);
      await expect(
        service.reorderTasks('list-1', { tasks: [{ id: 'missing', position: 0 }] }, actor),
      ).rejects.toMatchObject({ status: 404 });
      expect(place).not.toHaveBeenCalled();
    });
    it('reorder includes soft-deleted rows in the permission gate and then rejects them', async () => {
      locked = [{ ...row('task-soft', 'list-private'), deletedAt: new Date() }];
      taskRepo.find.mockResolvedValueOnce(locked);
      await expect(
        service.reorderTasks('list-1', { tasks: [{ id: 'task-soft', position: 0 }] }, actor),
      ).rejects.toMatchObject({ status: 404 });
      expect(taskRepo.find).toHaveBeenCalledWith(expect.objectContaining({ withDeleted: true }));
      expect(taskService.assertCrossBoardPlacement).toHaveBeenCalledWith(
        actor,
        'list-private',
        'list-1',
        expect.anything(),
      );
      expect(place).not.toHaveBeenCalled();
    });
    it('reorder propagates a missing current source without writing', async () => {
      locked = [row('task-1', 'ghost-list')];
      taskRepo.find.mockResolvedValueOnce(locked);
      const missing = new NotFoundException('missing');
      taskService.assertCrossBoardPlacement.mockRejectedValue(missing);
      await expect(
        service.reorderTasks('list-1', { tasks: [{ id: 'task-1', position: 0 }] }, actor),
      ).rejects.toBe(missing);
      expect(place).not.toHaveBeenCalled();
    });
  });

  describe('inviteAgent', () => {
    it('creates board member and fires AGENT_JOINED event', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue(null);

      const result = await service.inviteAgent('board-1', 'agent-2');

      expect(memberRepo.create).toHaveBeenCalledWith({
        boardId: 'board-1',
        actorId: 'agent-2',
        role: BoardMemberRole.MEMBER,
        invitedBy: board.creatorId,
      });
      expect(memberRepo.save).toHaveBeenCalled();
      expect(eventService.create).toHaveBeenCalledWith({
        eventType: EventType.AGENT_JOINED,
        resourceType: 'board',
        resourceId: 'board-1',
        actorId: 'agent-2',
        topicId: board.topicId,
        boardId: 'board-1',
      });
      expect(result).toBe(board);
    });

    it('throws when board not found', async () => {
      boardRepo.findOne.mockResolvedValue(null);
      await expect(service.inviteAgent('board-1', 'agent-1')).rejects.toThrow(NotFoundException);
    });

    it('throws when agent already has access', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'agent-1',
        role: BoardMemberRole.MEMBER,
      } as BoardMember);

      await expect(service.inviteAgent('board-1', 'agent-1')).rejects.toThrow(ConflictException);
    });

    it('throws AGENT_NOT_FOUND when agent does not exist', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      // 统一批 A2.5：存在性校验改走 assertActorUsable
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.inviteAgent('board-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('inviteAgent：已软删 agent → 4xx AGENT_NOT_FOUND + message 断言（统一批 A2.5）', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.inviteAgent('board-1', 'agent-deleted')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      expect(memberRepo.create).not.toHaveBeenCalled();
      expect(memberRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('uninviteAgent', () => {
    it('deletes member and fires AGENT_LEFT event', async () => {
      const board = makeBoard({
        settings: { visibility: Visibility.OPEN },
      });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'agent-1',
        role: BoardMemberRole.MEMBER,
      } as BoardMember);

      const result = await service.uninviteAgent('board-1', 'agent-1');

      expect(memberRepo.delete).toHaveBeenCalledWith({ boardId: 'board-1', actorId: 'agent-1' });
      // 与窄写同锁序：先 FOR UPDATE 锁 Board，再操作 member 行
      expect(boardRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'board-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(eventService.create).toHaveBeenCalledWith({
        eventType: EventType.AGENT_LEFT,
        resourceType: 'board',
        resourceId: 'board-1',
        actorId: 'agent-1',
        topicId: board.topicId,
        boardId: 'board-1',
      });
      expect(result).toBe(board);
    });

    it('throws when board not found', async () => {
      boardRepo.findOne.mockResolvedValue(null);
      await expect(service.uninviteAgent('board-1', 'agent-1')).rejects.toThrow(NotFoundException);
    });

    it('throws when agent is not a member', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue(null);

      await expect(service.uninviteAgent('board-1', 'agent-2')).rejects.toThrow(ConflictException);
    });

    it('rejects uninviting the creator (4b1ddd1c 守卫)', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } }); // creatorId='creator-1'
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'creator-1',
        role: BoardMemberRole.MEMBER,
      } as BoardMember);

      await expect(service.uninviteAgent('board-1', 'creator-1')).rejects.toMatchObject({
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
      expect(memberRepo.delete).not.toHaveBeenCalled();
    });

    it('throws AGENT_NOT_FOUND when agent does not exist', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      // 统一批 A2.5b：移除类入口回退 resourceValidator.exists（软删 agent 不拦）
      resourceValidator.exists.mockRejectedValue(
        new NotFoundException({ message: 'Agent not found', code: ErrorCode.AGENT_NOT_FOUND }),
      );

      await expect(service.uninviteAgent('board-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('uninviteAgent：已软删 agent → 放行（移除类入口不拦，A2.5b 修正）', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      resourceValidator.exists.mockResolvedValue({
        id: 'agent-deleted',
        deletedAt: new Date(),
      } as Actor);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'agent-deleted',
        role: BoardMemberRole.MEMBER,
      } as BoardMember);

      await service.uninviteAgent('board-1', 'agent-deleted');

      expect(resourceValidator.exists).toHaveBeenCalledWith(
        actorRepo,
        'agent-deleted',
        ErrorCode.AGENT_NOT_FOUND,
        { withDeleted: true },
      );

      expect(memberRepo.delete).toHaveBeenCalledWith({
        boardId: 'board-1',
        actorId: 'agent-deleted',
      });
    });
  });

  describe('addEditor', () => {
    it('creates board member with editor role and fires AGENT_JOINED', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue(null);

      const result = await service.addEditor('board-1', 'agent-2');

      expect(memberRepo.create).toHaveBeenCalledWith({
        boardId: 'board-1',
        actorId: 'agent-2',
        role: BoardMemberRole.EDITOR,
        invitedBy: board.creatorId,
      });
      expect(memberRepo.save).toHaveBeenCalled();
      expect(eventService.create).toHaveBeenCalledWith({
        eventType: EventType.AGENT_JOINED,
        resourceType: 'board',
        resourceId: 'board-1',
        actorId: 'agent-2',
        topicId: board.topicId,
        boardId: 'board-1',
      });
      expect(result).toBe(board);
    });

    it('throws when board not found', async () => {
      boardRepo.findOne.mockResolvedValue(null);
      await expect(service.addEditor('board-1', 'agent-1')).rejects.toThrow(NotFoundException);
    });

    it('throws when agent is already an editor', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'agent-1',
        role: BoardMemberRole.EDITOR,
      } as BoardMember);

      await expect(service.addEditor('board-1', 'agent-1')).rejects.toThrow(ConflictException);
    });

    it('throws AGENT_NOT_FOUND when agent does not exist', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      // 统一批 A2.5：存在性校验改走 assertActorUsable
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.addEditor('board-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('addEditor：已软删 agent → 4xx AGENT_NOT_FOUND + message 断言（统一批 A2.5）', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.addEditor('board-1', 'agent-deleted')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      expect(memberRepo.create).not.toHaveBeenCalled();
      expect(memberRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('removeEditor', () => {
    it('deletes editor member and fires AGENT_LEFT event', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'agent-1',
        role: BoardMemberRole.EDITOR,
      } as BoardMember);

      const result = await service.removeEditor('board-1', 'agent-1');

      expect(memberRepo.delete).toHaveBeenCalledWith({
        boardId: 'board-1',
        actorId: 'agent-1',
        role: BoardMemberRole.EDITOR,
      });
      // 与窄写同锁序：先 FOR UPDATE 锁 Board，再操作 member 行
      expect(boardRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'board-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(eventService.create).toHaveBeenCalledWith({
        eventType: EventType.AGENT_LEFT,
        resourceType: 'board',
        resourceId: 'board-1',
        actorId: 'agent-1',
        topicId: board.topicId,
        boardId: 'board-1',
      });
      expect(result).toBe(board);
    });

    it('throws when board not found', async () => {
      boardRepo.findOne.mockResolvedValue(null);
      await expect(service.removeEditor('board-1', 'agent-1')).rejects.toThrow(NotFoundException);
    });

    it('throws when agent is not an editor', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue(null);

      await expect(service.removeEditor('board-1', 'agent-2')).rejects.toThrow(ConflictException);
    });

    it('rejects removing the creator editor row (4b1ddd1c 守卫)', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } }); // creatorId='creator-1'
      boardRepo.findOne.mockResolvedValue(board);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'creator-1',
        role: BoardMemberRole.EDITOR,
      } as BoardMember);

      await expect(service.removeEditor('board-1', 'creator-1')).rejects.toMatchObject({
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
      // 守卫必须先于删行：成员行不被删除
      expect(memberRepo.delete).not.toHaveBeenCalled();
    });

    it('throws AGENT_NOT_FOUND when agent does not exist', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } });
      boardRepo.findOne.mockResolvedValue(board);
      // 统一批 A2.5b：移除类入口回退 resourceValidator.exists（软删 agent 不拦）
      resourceValidator.exists.mockRejectedValue(
        new NotFoundException({ message: 'Agent not found', code: ErrorCode.AGENT_NOT_FOUND }),
      );

      await expect(service.removeEditor('board-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('removeEditor：已软删 agent → 放行（移除类入口不拦，A2.5b 修正）', async () => {
      const board = makeBoard({ settings: { visibility: Visibility.OPEN } }); // creatorId='creator-1'
      boardRepo.findOne.mockResolvedValue(board);
      resourceValidator.exists.mockResolvedValue({
        id: 'agent-deleted',
        deletedAt: new Date(),
      } as Actor);
      memberRepo.findOne.mockResolvedValue({
        boardId: 'board-1',
        actorId: 'agent-deleted',
        role: BoardMemberRole.EDITOR,
      } as BoardMember);

      await service.removeEditor('board-1', 'agent-deleted');

      expect(resourceValidator.exists).toHaveBeenCalledWith(
        actorRepo,
        'agent-deleted',
        ErrorCode.AGENT_NOT_FOUND,
        { withDeleted: true },
      );

      expect(memberRepo.delete).toHaveBeenCalledWith({
        boardId: 'board-1',
        actorId: 'agent-deleted',
        role: BoardMemberRole.EDITOR,
      });
    });
  });

  describe('remove', () => {
    it('nullifies board_id on linked doc_spaces', async () => {
      const board = makeBoard({ id: 'board-1' });
      boardRepo.findOne.mockResolvedValue(board);
      boardRepo.softDelete.mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] });

      // Capture the docSpaceRepo QB chain mocks
      const executeMock = jest.fn().mockResolvedValue({ affected: 1 });
      const whereMock = jest.fn().mockReturnValue({ execute: executeMock });
      const setMock = jest.fn().mockReturnValue({ where: whereMock });
      const updateMock = jest.fn().mockReturnValue({ set: setMock });
      docSpaceRepo.createQueryBuilder = jest.fn().mockReturnValue({ update: updateMock });

      // Default mocks for enrich (called via findOne inside remove)
      memberRepo.find.mockResolvedValue([]);
      listRepo.find.mockResolvedValue([]);

      const result = await service.remove('board-1');

      expect(result).toBe(true);
      expect(boardRepo.softDelete).toHaveBeenCalledWith('board-1');

      // Verify docSpaceRepo cascade
      expect(docSpaceRepo.createQueryBuilder).toHaveBeenCalled();
      expect(updateMock).toHaveBeenCalledWith(DocSpace);
      expect(setMock).toHaveBeenCalledWith({ boardId: null });
      expect(whereMock).toHaveBeenCalledWith('board_id = :boardId', { boardId: 'board-1' });
      expect(executeMock).toHaveBeenCalled();
    });
  });

  describe('getDigest', () => {
    afterEach(() => jest.restoreAllMocks());
    // v1.41 项目总揽装配：board 详情口径 taskCount + lists/nextUp/risks/recentDone/milestones/docs
    const makeList = (overrides: Partial<any> = {}) => ({
      id: 'list-1',
      boardId: 'board-1',
      name: 'To Do',
      position: 1,
      color: null,
      mappedStatus: 'todo',
      createdAt: new Date('2024-01-01'),
      updatedAt: new Date('2024-01-01'),
      deletedAt: null,
      ...overrides,
    });
    const makeTaskRow = (overrides: Partial<any> = {}) => ({
      id: 'task-1',
      title: 'Task 1',
      status: TaskStatus.TODO,
      priority: Priority.P1,
      listId: 'list-1',
      assigneeId: 'agent-1',
      labels: null,
      milestoneId: null,
      createdAt: new Date('2024-01-01'),
      updatedAt: new Date('2024-01-01'),
      completedAt: null,
      ...overrides,
    });
    // v1.42 Release 里程碑构造器（version 非空 = release；deployedAt/verifiedAt 可空）
    const makeMilestone = (overrides: Partial<any> = {}) => ({
      id: 'rel-1',
      name: 'Release 1.0',
      status: 'dev',
      version: '1.0.0',
      deployedAt: null,
      verifiedAt: null,
      createdAt: new Date('2024-01-01'),
      startDate: null,
      targetDate: null,
      ...overrides,
    });

    // 通用装配 mock：taskRepo.find 按查询形状分发；createQueryBuilder 各方法各就各位
    const setupDigestMocks = (opts: {
      openTasks?: any[];
      // 分布行（GET GROUP BY priority 的原生结果）；缺省由 openTasks 推导（等价于真实 DB 口径）
      openDist?: { priority: string; count: string }[];
      // B1101：stale 查询的原生行（priority / count / oldest）；**缺省空数组** =
      // 「该板无超期任务」——正是既有用例的语义（它们都不关心 stale 提示）
      staleRows?: { priority: string; count: string; oldest: Date | string | null }[];
      doneRows?: any[];
      milestoneTasks?: any[];
      riskRows?: any[];
      listCounts?: any[];
      total?: string;
      completed?: string;
      milestones?: any[];
      space?: any;
      docs?: any[];
      // limit=0 时 COUNT 查询的返回值（缺省 = 对应 rows 数组长度，模拟真实 DB 计数）
      riskCount?: number;
      doneCount?: number;
      docsCount?: number;
    }) => {
      boardRepo.findOne.mockResolvedValue(
        makeBoard({ id: 'board-1', description: '## 项目图例\n\n由 PM 维护。' }),
      );
      listRepo.find.mockResolvedValue([makeList()] as unknown as BoardList[]);
      // 分布行缺省推导：与旧实现"全量 find + 内存聚合"逐行等价（真实 DB 的 GROUP BY 结果）
      const deriveDist = (rows: any[]): { priority: string; count: string }[] => {
        const counts = new Map<string, number>();
        for (const row of rows) counts.set(row.priority, (counts.get(row.priority) ?? 0) + 1);
        return [...counts.entries()].map(([priority, n]) => ({ priority, count: String(n) }));
      };
      const openDist = opts.openDist ?? deriveDist(opts.openTasks ?? []);
      // ⚠️ createQueryBuilder 被多处复用（列计数 / countTasksByBoard / 分布 / risks），
      // 必须**每次调用返回独立 QB 并按 select 形状分发 getRawMany**——共用一个对象会让
      // 分布查询读到列计数的行（P0-3 改造后新增的第二个 getRawMany 调用方）。
      taskRepo.createQueryBuilder.mockImplementation((() => {
        const qb: any = {
          selected: [] as string[],
          select: jest.fn((sel: string) => {
            qb.selected.push(sel);
            return qb;
          }),
          // 记录 addSelect 的选择项：stale 查询与分布查询**都** select 'task.priority'，
          // 只能靠 `MIN(task.created_at)` 这一项区分（否则 stale 查询会读到分布行）
          addSelect: jest.fn((sel: string) => {
            qb.selected.push(sel);
            return qb;
          }),
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          setParameter: jest.fn().mockReturnThis(),
          groupBy: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          addOrderBy: jest.fn().mockReturnThis(),
          take: jest.fn().mockReturnThis(),
          getRawMany: jest.fn(async () => {
            // B1101：stale 查询（select task.priority + COUNT(*) + MIN(task.created_at)）
            if (qb.selected.includes('MIN(task.created_at)')) return opts.staleRows ?? [];
            return qb.selected.includes('task.priority') ? openDist : (opts.listCounts ?? []);
          }),
          getRawOne: jest
            .fn()
            .mockResolvedValue({ total: opts.total ?? '0', completed: opts.completed ?? '0' }),
          getMany: jest.fn().mockResolvedValue(opts.riskRows ?? []),
          // limit=0 时 risks 段 COUNT（缺省 = riskRows 长度，与行查询同口径）
          getCount: jest.fn().mockResolvedValue(opts.riskCount ?? (opts.riskRows ?? []).length),
        };
        return qb;
      }) as any);
      taskRepo.find.mockImplementation(((query: any) => {
        if (query?.where?.milestoneId !== undefined) {
          return Promise.resolve(opts.milestoneTasks ?? []);
        }
        if (query?.where?.status === TaskStatus.DONE) {
          return Promise.resolve(opts.doneRows ?? []);
        }
        // open 查询：真实 DB 会应用 LIMIT（take）——mock 必须同款截断，否则
        // "nextUp 只取 openLimit 行"的用例会被 mock 放水成假绿
        const rows = (opts.openTasks ?? []) as any[];
        return Promise.resolve(typeof query?.take === 'number' ? rows.slice(0, query.take) : rows);
      }) as any);
      // limit=0 时 recentDone 段 COUNT（缺省 = doneRows 长度，与 find 同口径）
      taskRepo.count.mockResolvedValue(opts.doneCount ?? (opts.doneRows ?? []).length);
      milestoneRepo.find.mockResolvedValue(opts.milestones ?? []);
      docSpaceRepo.findOne.mockResolvedValue(opts.space ?? null);
      docRepo.createQueryBuilder.mockImplementation(
        () =>
          ({
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            take: jest.fn().mockReturnThis(),
            getMany: jest.fn().mockResolvedValue(opts.docs ?? []),
            // limit=0 时 docs 段 COUNT（缺省 = docs 长度，与行查询同口径）
            getCount: jest.fn().mockResolvedValue(opts.docsCount ?? (opts.docs ?? []).length),
          }) as any,
      );
      // assignee 解析：agent-1 → Kimi
      actorRepo.find.mockResolvedValue([{ id: 'agent-1', type: ActorType.AGENT } as Actor]);
      agentRepo.find.mockResolvedValue([
        {
          id: 'agent-1',
          name: 'Kimi',
          avatarUrl: null,
          status: 'active',
          description: null,
        } as any,
      ]);
      userRepo.find.mockResolvedValue([]);
    };

    it('assembles all sections from live state (happy path)', async () => {
      setupDigestMocks({
        openTasks: [
          makeTaskRow({ id: 't1', title: 'Fix auth', priority: Priority.P0, labels: ['bug'] }),
          makeTaskRow({ id: 't2', title: 'Refactor', priority: Priority.P2 }),
        ],
        riskRows: [
          makeTaskRow({ id: 't1', title: 'Fix auth', priority: Priority.P0, labels: ['bug'] }),
        ],
        doneRows: [
          makeTaskRow({
            id: 't9',
            title: 'Ship digest',
            status: TaskStatus.DONE,
            completedAt: new Date('2024-01-05'),
          }),
          makeTaskRow({
            id: 't8',
            title: 'Ship overview',
            status: TaskStatus.DONE,
            completedAt: new Date('2024-01-04'),
          }),
        ],
        milestoneTasks: [
          makeTaskRow({ id: 't3', milestoneId: 'm1', status: TaskStatus.DONE }),
          makeTaskRow({ id: 't4', milestoneId: 'm1', status: TaskStatus.IN_PROGRESS }),
          makeTaskRow({ id: 't5', milestoneId: 'm1', status: TaskStatus.BACKLOG }),
        ],
        milestones: [
          {
            id: 'm1',
            name: 'v1.41',
            status: 'active',
            startDate: new Date('2024-01-01'),
            targetDate: new Date('2024-02-01'),
          },
        ],
        listCounts: [{ listId: 'list-1', count: '3' }],
        total: '8',
        completed: '2',
        space: {
          id: 'sp-1',
          name: 'Project Docs',
          description: '空间图例'.repeat(100),
        },
        docs: [
          { id: 'd2', path: 'docs/b.md', title: 'B', updatedAt: new Date('2024-01-02') },
          { id: 'd1', path: 'docs/a.md', title: 'A', updatedAt: new Date('2024-01-01') },
        ],
      });

      const result = await service.getDigest('board-1');

      expect(result.boardId).toBe('board-1');
      expect(result.boardName).toBe('Test Board');
      expect(result.description).toBe('## 项目图例\n\n由 PM 维护。');
      expect(result.descriptionHash).toBe(computeDescriptionHash('## 项目图例\n\n由 PM 维护。'));
      expect(result.visibility).toBe(Visibility.OPEN);
      // taskCount 口径 = board 详情（countTasksByBoard 返回值直通）
      expect(result.taskCount).toBe(8);
      expect(result.completedTaskCount).toBe(2);
      expect(result.lists).toEqual([
        { id: 'list-1', name: 'To Do', mappedStatus: 'todo', taskCount: 3 },
      ]);
      // priorityDistribution：open 任务内存聚合（含 0 值形状稳定；t1=P0、t2=P2）
      expect(result.priorityDistribution.open).toEqual({ p0: 1, p1: 0, p2: 1, p3: 0 });
      // nextUp：open 任务 priority 序 + assigneeName 解析（assigneeDeletedAt 未删为 null）
      expect(result.nextUp).toEqual([
        {
          id: 't1',
          title: 'Fix auth',
          priority: Priority.P0,
          status: TaskStatus.TODO,
          assigneeName: 'Kimi',
          assigneeDeletedAt: null,
        },
        {
          id: 't2',
          title: 'Refactor',
          priority: Priority.P2,
          status: TaskStatus.TODO,
          assigneeName: 'Kimi',
          assigneeDeletedAt: null,
        },
      ]);
      // risks：labels bug 命中；assigneeName 解析（assigneeDeletedAt 未删为 null）
      expect(result.risks).toEqual([
        {
          id: 't1',
          title: 'Fix auth',
          priority: Priority.P0,
          status: TaskStatus.TODO,
          labels: ['bug'],
          assigneeName: 'Kimi',
          assigneeDeletedAt: null,
        },
      ]);
      expect(result.recentDone).toHaveLength(2);
      expect(result.recentDone[0].completedAt).toEqual(new Date('2024-01-05'));
      // milestones：stats 口径对齐 milestone.service（done 含 archived）
      expect(result.milestones).toEqual([
        {
          id: 'm1',
          name: 'v1.41',
          status: 'active',
          startDate: expect.any(Date),
          targetDate: expect.any(Date),
          stats: { total: 3, done: 1, inProgress: 1, open: 1 },
        },
      ]);
      // docs：空间元数据 + 最近更新文档
      expect(result.docs).toEqual({
        spaceId: 'sp-1',
        spaceName: 'Project Docs',
        spaceDescriptionSnippet: expect.any(String),
        recentlyUpdated: [
          { path: 'docs/b.md', title: 'B', updatedAt: expect.any(Date) },
          { path: 'docs/a.md', title: 'A', updatedAt: expect.any(Date) },
        ],
      });
      expect(result.truncated).toBe(false);
    });

    it('queries open tasks with priority order and done tasks with completedAt desc', async () => {
      setupDigestMocks({
        openTasks: [makeTaskRow()],
        doneRows: [makeTaskRow({ status: TaskStatus.DONE, completedAt: new Date('2024-01-05') })],
        total: '1',
        completed: '1',
      });

      await service.getDigest('board-1');

      // open 查询：priority ASC（p0 在前）→ p1 → p2 → p3
      expect(taskRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: expect.objectContaining({
              _value: expect.any(Array),
            }),
          }),
          order: { priority: 'ASC', createdAt: 'ASC' },
        }),
      );
      // done 查询：completedAt DESC + take(doneLimit+1) 探针
      expect(taskRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: TaskStatus.DONE }),
          order: { completedAt: 'DESC', createdAt: 'DESC' },
          take: 6,
        }),
      );
      // done 查询：completedAt 非空过滤（Not(IsNull()) FindOperator）——PG DESC 默认 NULLS FIRST，
      // 存量 NULL 行会顶到 recentDone 最前（2026-08-05 产品锚点验收暴露，铁律 #17 契约化）
      const doneCall = (taskRepo.find as jest.Mock).mock.calls.find(
        (c) => c[0]?.where?.status === TaskStatus.DONE,
      );
      expect(doneCall[0].where.completedAt).toMatchObject({ _type: 'not' });
    });

    it('filters risks via PG && overlap and excludes done/archived', async () => {
      setupDigestMocks({ riskRows: [] });
      await service.getDigest('board-1');

      // 捕获 risks 查询链的 andWhere 调用，断言 SQL 语义
      // （按形状定位：P0-3 起 createQueryBuilder 还被分布查询复用，索引不再稳定——
      // 用 getMany 调用者区分 risks 链，避免"新增一条 QB 查询就错抓另一个对象"）
      const qb = (taskRepo.createQueryBuilder as jest.Mock).mock.results
        .map((r: any) => r.value)
        .find((q: any) => q.getMany.mock.calls.length > 0);
      expect(qb).toBeTruthy();
      const andWheres: any[] = [];
      for (const call of qb.andWhere.mock.calls) andWheres.push(call);
      expect(andWheres.some((c) => c[0].includes("labels && ARRAY['bug','debt']"))).toBe(true);
      expect(andWheres.some((c) => c[0].includes('status NOT IN'))).toBe(true);
    });

    it('limit=0 → 各段条目空数组但 xxxTotal 为真实全量计数（COUNT 兜底，不拉行）', async () => {
      setupDigestMocks({
        openTasks: [makeTaskRow()],
        doneRows: [makeTaskRow({ status: TaskStatus.DONE, completedAt: new Date('2024-01-05') })],
        riskRows: [makeTaskRow({ labels: ['bug'] })],
        total: '1',
        completed: '1',
        space: { id: 'sp-1', name: 'Docs', description: 'd' },
        docs: [{ id: 'd1', path: 'docs/a.md', title: 'A', updatedAt: new Date('2024-01-01') }],
      });

      const result = await service.getDigest('board-1', {
        openLimit: 0,
        doneLimit: 0,
        riskLimit: 0,
        docsLimit: 0,
      });

      expect(result.nextUp).toEqual([]);
      expect(result.recentDone).toEqual([]);
      expect(result.risks).toEqual([]);
      expect(result.docs).toEqual({
        spaceId: 'sp-1',
        spaceName: 'Docs',
        spaceDescriptionSnippet: 'd',
        recentlyUpdated: [],
      });
      expect(result.truncated).toBe(false);
      // 契约：limit=0 只空条目，total 恒为真实全量（调用方凭 total 决定是否再拉该段）
      expect(result.nextUpTotal).toBe(1);
      expect(result.risksTotal).toBe(1);
      expect(result.recentDoneTotal).toBe(1);
      expect(result.docsTotal).toBe(1);
      // 0 limit 不拉行：done 行查询（find）短路；docs 段只走 COUNT（getMany 不被调用）
      const findCalls = (taskRepo.find as jest.Mock).mock.calls;
      expect(findCalls.some((c) => c[0]?.where?.status === TaskStatus.DONE)).toBe(false);
      const docQb = (docRepo.createQueryBuilder as jest.Mock).mock.results[0].value;
      expect(docQb.getMany).not.toHaveBeenCalled();
      expect(docQb.getCount).toHaveBeenCalled();
    });

    it('limit=0 → xxxTotal 为真实全量（多行数据：条目空 + total 不缩水）', async () => {
      const openTasks = Array.from({ length: 11 }, (_, i) =>
        makeTaskRow({ id: `t${i}`, title: `Task ${i}`, priority: Priority.P2 }),
      );
      const riskRows = Array.from({ length: 6 }, (_, i) =>
        makeTaskRow({ id: `r${i}`, title: `Risk ${i}`, priority: Priority.P2, labels: ['bug'] }),
      );
      const doneRows = Array.from({ length: 4 }, (_, i) =>
        makeTaskRow({
          id: `d${i}`,
          title: `Done ${i}`,
          status: TaskStatus.DONE,
          completedAt: new Date(`2024-01-0${i + 1}`),
        }),
      );
      const docs = Array.from({ length: 4 }, (_, i) => ({
        id: `doc-${i}`,
        path: `docs/${i}.md`,
        title: `Doc ${i}`,
        updatedAt: new Date(`2024-01-0${i + 1}`),
      }));
      setupDigestMocks({
        openTasks,
        riskRows,
        doneRows,
        space: { id: 'sp-1', name: 'Docs', description: 'd' },
        docs,
      });

      const result = await service.getDigest('board-1', {
        openLimit: 0,
        doneLimit: 0,
        riskLimit: 0,
        docsLimit: 0,
      });

      expect(result.nextUp).toEqual([]);
      expect(result.risks).toEqual([]);
      expect(result.recentDone).toEqual([]);
      expect(result.docs!.recentlyUpdated).toEqual([]);
      // 全量计数不受 limit=0 影响（契约漏洞回归：短路空数组曾令 total 假报 0）
      expect(result.nextUpTotal).toBe(11);
      expect(result.risksTotal).toBe(6);
      expect(result.recentDoneTotal).toBe(4);
      expect(result.docsTotal).toBe(4);
      expect(result.truncated).toBe(false);
    });

    it('marks truncated when nextUp exceeds openLimit', async () => {
      const openTasks = Array.from({ length: 11 }, (_, i) =>
        makeTaskRow({ id: `t${i}`, title: `Task ${i}`, priority: Priority.P2 }),
      );
      setupDigestMocks({ openTasks });

      const result = await service.getDigest('board-1', { openLimit: 10 });

      expect(result.nextUp).toHaveLength(10);
      // 截断元数据：nextUpTotal 恒为全量计数（截断判断用 nextUpTotal > nextUp.length）
      expect(result.nextUpTotal).toBe(11);
      expect(result.truncated).toBe(true);
    });

    it('risks 截断 → risksTruncated + risksTotal 全量计数（截断元数据）', async () => {
      const riskRows = Array.from({ length: 6 }, (_, i) =>
        makeTaskRow({ id: `r${i}`, title: `Risk ${i}`, priority: Priority.P2, labels: ['bug'] }),
      );
      setupDigestMocks({ riskRows });

      const result = await service.getDigest('board-1', { riskLimit: 5 });

      expect(result.risks).toHaveLength(5);
      // riskRows 探针 +1：全量 6 条，返回 5 条
      expect(result.risksTotal).toBe(6);
      expect(result.truncated).toBe(true);
    });

    it('risks: actual > limit+1（探针截顶）→ 追加 COUNT，risksTotal 精确全量（不随探针截顶）', async () => {
      // 探针 take(limit+1) 只返回 11 行，但真实风险 50 条——total 必须为 50 而非 11
      const riskRows = Array.from({ length: 11 }, (_, i) =>
        makeTaskRow({ id: `r${i}`, title: `Risk ${i}`, priority: Priority.P2, labels: ['bug'] }),
      );
      setupDigestMocks({ riskRows, riskCount: 50 });

      const result = await service.getDigest('board-1', { riskLimit: 10 });

      expect(result.risks).toHaveLength(10);
      expect(result.risksTotal).toBe(50);
      expect(result.truncated).toBe(true);
    });

    it('recentDone 截断 → recentDoneTruncated + recentDoneTotal 全量计数（截断元数据）', async () => {
      const doneRows = Array.from({ length: 4 }, (_, i) =>
        makeTaskRow({
          id: `d${i}`,
          title: `Done ${i}`,
          status: TaskStatus.DONE,
          completedAt: new Date(`2024-01-0${i + 1}`),
        }),
      );
      setupDigestMocks({ doneRows });

      const result = await service.getDigest('board-1', { doneLimit: 3 });

      expect(result.recentDone).toHaveLength(3);
      // doneRows 探针 +1：全量 4 条，返回 3 条
      expect(result.recentDoneTotal).toBe(4);
      expect(result.truncated).toBe(true);
    });

    it('recentDone: actual > limit+1（探针截顶）→ 追加 COUNT，recentDoneTotal 精确全量', async () => {
      // 探针 take(limit+1) 只返回 11 行，但真实 done 50 条——total 必须为 50 而非 11
      const doneRows = Array.from({ length: 11 }, (_, i) =>
        makeTaskRow({
          id: `d${i}`,
          title: `Done ${i}`,
          status: TaskStatus.DONE,
          completedAt: new Date(`2024-01-${String(i + 1).padStart(2, '0')}`),
        }),
      );
      setupDigestMocks({ doneRows, doneCount: 50 });

      const result = await service.getDigest('board-1', { doneLimit: 10 });

      expect(result.recentDone).toHaveLength(10);
      expect(result.recentDoneTotal).toBe(50);
      expect(result.truncated).toBe(true);
    });

    it('docs 截断 → docsTruncated + docsTotal 全量计数（截断元数据）', async () => {
      const docs = Array.from({ length: 4 }, (_, i) => ({
        id: `doc-${i}`,
        path: `docs/${i}.md`,
        title: `Doc ${i}`,
        updatedAt: new Date(`2024-01-0${i + 1}`),
      }));
      setupDigestMocks({ space: { id: 'sp-1', name: 'Docs', description: 'd' }, docs });

      const result = await service.getDigest('board-1', { docsLimit: 3 });

      expect(result.docs!.recentlyUpdated).toHaveLength(3);
      // docs 探针 +1：全量 4 条，返回 3 条
      expect(result.docsTotal).toBe(4);
      expect(result.truncated).toBe(true);
    });

    it('docs: actual > limit+1（探针截顶）→ 追加 COUNT，docsTotal 精确全量', async () => {
      // 探针 take(limit+1) 只返回 11 条，但真实文档 50 条——total 必须为 50 而非 11
      const docs = Array.from({ length: 11 }, (_, i) => ({
        id: `doc-${i}`,
        path: `docs/${i}.md`,
        title: `Doc ${i}`,
        updatedAt: new Date(`2024-01-${String(i + 1).padStart(2, '0')}`),
      }));
      setupDigestMocks({
        space: { id: 'sp-1', name: 'Docs', description: 'd' },
        docs,
        docsCount: 50,
      });

      const result = await service.getDigest('board-1', { docsLimit: 10 });

      expect(result.docs!.recentlyUpdated).toHaveLength(10);
      expect(result.docsTotal).toBe(50);
      expect(result.truncated).toBe(true);
    });

    it('docs 无绑定空间 → docsTotal 缺省（docs 段不存在，元数据同步缺省）', async () => {
      setupDigestMocks({ space: null });

      const result = await service.getDigest('board-1');

      expect(result.docs).toBeNull();
      expect(result.docsTotal).toBeUndefined();
      expect(result.truncated).toBe(false);
    });

    it('returns null description when board has no description', async () => {
      setupDigestMocks({});
      boardRepo.findOne.mockResolvedValue(makeBoard({ id: 'board-1', description: null }));

      const result = await service.getDigest('board-1');

      expect(result.description).toBeNull();
    });

    it('returns null description when includeDescription=false (legend omitted)', async () => {
      setupDigestMocks({});

      const result = await service.getDigest('board-1', { includeDescription: false });

      expect(result.description).toBeNull();
      // 省略正文 ≠ 省略 token：低开销读取 hash 后再决定是否拉正文
      expect(result.descriptionHash).toBe(computeDescriptionHash('## 项目图例\n\n由 PM 维护。'));
    });

    it('returns docs: null when board has no bound DocSpace', async () => {
      setupDigestMocks({ space: null });

      const result = await service.getDigest('board-1');

      expect(result.docs).toBeNull();
      expect(result.truncated).toBe(false);
    });

    // ── v1.42 versions 版本区：三区口径 + 截断 + 零新查询（内存装配） ──
    it('versions: 无 release（version 全空）→ production/development null + history [] + total 0', async () => {
      setupDigestMocks({
        milestones: [
          { id: 'm1', name: 'v1.41', status: 'active', createdAt: new Date('2024-01-01') },
        ],
      });

      const result = await service.getDigest('board-1');

      expect(result.versions).toEqual({
        production: null,
        development: null,
        history: [],
        total: 0,
      });
      expect(result.truncated).toBe(false);
    });

    it('versions: 仅 dev release → development 命中、production null、history 含该行', async () => {
      setupDigestMocks({
        milestones: [
          makeMilestone({
            id: 'r1',
            name: 'v1.42',
            version: '1.42.0',
            status: 'dev',
            createdAt: new Date('2024-02-01'),
          }),
        ],
      });

      const result = await service.getDigest('board-1');

      expect(result.versions.production).toBeNull();
      expect(result.versions.development).toMatchObject({
        id: 'r1',
        version: '1.42.0',
        status: 'dev',
      });
      expect(result.versions.history).toHaveLength(1);
      expect(result.versions.history[0].version).toBe('1.42.0');
      expect(result.versions.total).toBe(1);
    });

    it('versions: 仅 deployed release → production 命中、development null', async () => {
      setupDigestMocks({
        milestones: [
          makeMilestone({
            id: 'r1',
            name: 'v1.40',
            version: '1.40.0',
            status: 'deployed',
            deployedAt: new Date('2024-01-01'),
            createdAt: new Date('2024-01-01'),
          }),
        ],
      });

      const result = await service.getDigest('board-1');

      expect(result.versions.production).toMatchObject({
        id: 'r1',
        version: '1.40.0',
        status: 'deployed',
      });
      expect(result.versions.development).toBeNull();
      expect(result.versions.total).toBe(1);
    });

    it('versions: 混合排序 deployedAt DESC NULLS LAST + createdAt DESC（未部署 release 沉底）', async () => {
      setupDigestMocks({
        milestones: [
          makeMilestone({
            id: 'r1',
            version: '1.0.0',
            status: 'deployed',
            deployedAt: new Date('2024-03-01'),
            createdAt: new Date('2024-01-01'),
          }),
          makeMilestone({
            id: 'r2',
            version: '1.1.0',
            status: 'ready',
            deployedAt: null,
            createdAt: new Date('2024-02-01'),
          }),
          makeMilestone({
            id: 'r3',
            version: '1.0.1',
            status: 'verified',
            deployedAt: new Date('2024-02-01'),
            createdAt: new Date('2024-01-15'),
          }),
          makeMilestone({
            id: 'r4',
            version: '1.2.0',
            status: 'dev',
            deployedAt: null,
            createdAt: new Date('2024-03-01'),
          }),
        ],
      });

      const result = await service.getDigest('board-1');

      // production = deployed/verified 中 deployedAt 最新（r1）；verified 也是 production 候选（r3）
      expect(result.versions.production?.id).toBe('r1');
      // development = dev/ready 中 createdAt 最新（r4 > r2）
      expect(result.versions.development?.id).toBe('r4');
      // history：有 deployedAt 的按 DESC 在前（r1→r3），NULL deployedAt 沉底按 createdAt DESC（r4→r2）
      expect(result.versions.history.map((h) => h.id)).toEqual(['r1', 'r3', 'r4', 'r2']);
      expect(result.versions.total).toBe(4);
    });

    it('versions: versionLimit 截断 → history 截断 + total 全量 + truncated=true', async () => {
      const releases = Array.from({ length: 7 }, (_, i) =>
        makeMilestone({
          id: `rel-${i}`,
          version: `1.${i}.0`,
          status: 'deployed',
          deployedAt: new Date(`2024-01-${String(i + 1).padStart(2, '0')}`),
          createdAt: new Date(`2024-01-${String(i + 1).padStart(2, '0')}`),
        }),
      );
      setupDigestMocks({ milestones: releases });

      const result = await service.getDigest('board-1', { versionLimit: 2 });

      expect(result.versions.history).toHaveLength(2);
      // deployedAt 最新（rel-6 = 1.6.0）排最前；production 同口径
      expect(result.versions.history[0].version).toBe('1.6.0');
      expect(result.versions.production?.version).toBe('1.6.0');
      expect(result.versions.total).toBe(7);
      expect(result.truncated).toBe(true);
    });

    it('versions: versionLimit=0 → history 空数组但不截断（对齐 limit=0 显式空段惯例）', async () => {
      setupDigestMocks({
        milestones: [
          makeMilestone({
            id: 'r1',
            version: '1.0.0',
            status: 'deployed',
            deployedAt: new Date('2024-01-01'),
          }),
        ],
      });

      const result = await service.getDigest('board-1', { versionLimit: 0 });

      expect(result.versions.history).toEqual([]);
      expect(result.versions.total).toBe(1);
      expect(result.truncated).toBe(false);
    });

    it('versions/milestones: release 里程碑投影 version/deployedAt/verifiedAt 且不含 body/deployMeta', async () => {
      setupDigestMocks({
        milestones: [
          makeMilestone({
            id: 'm1',
            name: 'v1.42',
            version: '1.42.0',
            status: 'verified',
            deployedAt: new Date('2024-01-01'),
            verifiedAt: new Date('2024-01-02'),
            body: 'should-not-leak',
            deployMeta: { anchors: ['health-ok'] },
            createdAt: new Date('2024-01-01'),
          }),
        ],
      });

      const result = await service.getDigest('board-1');

      const m = result.milestones[0];
      expect(m.version).toBe('1.42.0');
      expect(m.deployedAt).toEqual(new Date('2024-01-01'));
      expect(m.verifiedAt).toEqual(new Date('2024-01-02'));
      expect('body' in m).toBe(false);
      expect('deployMeta' in m).toBe(false);
      const v = result.versions.production;
      expect(v?.version).toBe('1.42.0');
      expect(v?.deployedAt).toEqual(new Date('2024-01-01'));
      expect('body' in (v as any)).toBe(false);
      expect('deployMeta' in (v as any)).toBe(false);
    });

    // ── v1.42 metrics：settings.metrics 透传不加工（report-metrics.mjs 上报的机器事实） ──
    it('metrics: settings 无 metrics → null', async () => {
      setupDigestMocks({});

      const result = await service.getDigest('board-1');

      expect(result.metrics).toBeNull();
    });

    it('metrics: settings.metrics 存在 → 透传原样（含任意嵌套结构）', async () => {
      setupDigestMocks({});
      boardRepo.findOne.mockResolvedValue(
        makeBoard({
          id: 'board-1',
          description: null,
          settings: {
            visibility: Visibility.OPEN,
            metrics: {
              testBaseline: { backend: { suites: 75, tests: 1214 }, e2e: { suites: 6, tests: 75 } },
              mcpTools: { worker: 44, full: 146 },
              updatedAt: '2026-08-05T00:00:00.000Z',
            },
          },
        }),
      );

      const result = await service.getDigest('board-1');

      expect(result.metrics).toEqual({
        testBaseline: { backend: { suites: 75, tests: 1214 }, e2e: { suites: 6, tests: 75 } },
        mcpTools: { worker: 44, full: 146 },
        updatedAt: '2026-08-05T00:00:00.000Z',
      });
    });

    it('throws 404 when board does not exist', async () => {
      boardRepo.findOne.mockResolvedValue(null);

      await expect(service.getDigest('board-404')).rejects.toThrow(NotFoundException);
    });

    it('暂停时摘要不查座位，也不输出全平台圆桌统计', async () => {
      setupDigestMocks({});
      expect(await service.getDigest('board-1')).not.toHaveProperty('roundtable');
      expect(seatRepo.count).not.toHaveBeenCalled();
      expect(seatRepo.find).not.toHaveBeenCalled();
    });

    // 历史指标与缓存行为单独保留验证。
    // ── v1.44.0-dev roundtable 段：圆桌平台级指标（M2 阶段 7，实时装配，永远输出） ──
    // 口径（主 Agent 拍板，铁律 #20）：topic/seat/message 均不隶属于 board——本段统计
    // 全平台；座位消息 = messages.metadata.seatLabel 非空；silentCount/valveTripCount 从
    // seat.state JS 内存求和；silentRate 分母 = ΣsilentCount + 全时段座位消息数（非 7 天窗口）
    it('roundtable: 零态（无任何圆桌 topic/座位/座位消息）→ 全零且永远输出该段', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      // beforeEach 默认 mock 即零态：topicRepo.count→0 / seatRepo.count→0 /
      // seatRepo.find→[] / messageRepo getCount→0

      const result = await service.getDigest('board-1');

      // 形状可预测：key 恒存在（不返回 undefined），五值全零
      expect(result.roundtable).toEqual({
        topicCount: 0,
        seatCount: 0,
        dailyRounds: 0,
        silentRate: 0,
        valveTripCount: 0,
      });
    });

    it('roundtable: 填充态五值口径正确（全平台计数 / 7 天窗口 / silentRate 分母）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      // 全平台计数：kind='roundtable' topic 3 个、active 座位 4 个
      topicRepo.count.mockResolvedValue(3);
      seatRepo.count.mockResolvedValue(4);
      // 座位 state 求和：silentCount 5+3+0=8；valveTripCount 2+0+0=2（缺省键 ?? 0）
      seatRepo.find.mockResolvedValue([
        { id: 's1', state: { silentCount: 5, valveTripCount: 2 } },
        { id: 's2', state: { silentCount: 3 } },
        { id: 's3', state: {} },
      ] as any);
      // 座位消息计数：P0-3 起一条 `COUNT(*) FILTER` 同时给全时段 total（silentRate 分母）
      // 与近 7 天 recent（dailyRounds 分子）——100 / 70 与旧两次 getCount 逐值等价
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ recent: '70', total: '100' }),
      };
      messageRepo.createQueryBuilder.mockReturnValue(qb as any);

      const result = await service.getDigest('board-1');

      expect(result.roundtable!.topicCount).toBe(3);
      expect(result.roundtable!.seatCount).toBe(4);
      // dailyRounds = 70 ÷ 7 = 10，两位小数
      expect(result.roundtable!.dailyRounds).toBe(10);
      // silentRate = 8 ÷ (8 + 100)，分母含全时段座位消息数
      expect(result.roundtable!.silentRate).toBeCloseTo(8 / 108, 10);
      expect(result.roundtable!.valveTripCount).toBe(2);

      // 座位消息判定 SQL：metadata->>'seatLabel' 非空（单条查询同款条件）
      expect(qb.where).toHaveBeenCalledWith("m.metadata ->> 'seatLabel' IS NOT NULL");
      expect(qb.andWhere).toHaveBeenCalledWith("m.metadata ->> 'seatLabel' <> ''");
      // 两个口径合并成一次扫描：聚合列 + 单次 QB 构建
      expect(qb.select).toHaveBeenCalledWith(
        'COUNT(*) FILTER (WHERE m.created_at >= :cutoff)',
        'recent',
      );
      expect(qb.addSelect).toHaveBeenCalledWith('COUNT(*)', 'total');
      expect(messageRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      // 7 天窗口边界：cutoff ≈ 当前时刻前 7×24h（±60s 容差）
      const cutoffCall = qb.setParameter.mock.calls.find((c: unknown[]) => c[0] === 'cutoff');
      expect(cutoffCall).toBeTruthy();
      const cutoff = (cutoffCall as unknown[])[1] as Date;
      expect(Math.abs(cutoff.getTime() - (Date.now() - 7 * 24 * 60 * 60 * 1000))).toBeLessThan(
        60_000,
      );
      // dailyRounds 两位小数精度：70÷7 之外的边界（如 35 ÷ 7 = 5 不产生小数，用 34/7 验证四舍五入）
    });

    it('roundtable: dailyRounds 除法保留两位小数（34 ÷ 7 = 4.857… → 4.86）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ recent: '34', total: '0' }),
      };
      messageRepo.createQueryBuilder.mockReturnValue(qb as any);

      const result = await service.getDigest('board-1');

      expect(result.roundtable!.dailyRounds).toBe(4.86);
    });

    it('roundtable: silentRate 分母为 0（ΣsilentCount=0 且无座位消息）→ 0 防除零', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      // 座位存在但 silentCount 缺省 0；无任何座位消息 → 分母 0，禁止 NaN/Infinity
      seatRepo.find.mockResolvedValue([{ id: 's1', state: { valveTripCount: 1 } }] as any);

      const result = await service.getDigest('board-1');

      expect(result.roundtable!.silentRate).toBe(0);
      // 分母为 0 不影响其他计数
      expect(result.roundtable!.valveTripCount).toBe(1);
    });

    it('roundtable: seatCount 只数 active 座位（status 过滤传递到 repo.count）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      seatRepo.count.mockResolvedValue(2);
      // 断言 service 以 status='active' 作为计数条件（active/paused/parked/offline 四态中只数启用座）
      await service.getDigest('board-1');
      expect(seatRepo.count).toHaveBeenCalledWith({ where: { status: 'active' } });
    });

    // ─── 阶段三：截断续读码（决策 9）─────────────────────────────────

    /** 造 3 条 open 任务（配 openLimit=2 ⇒ nextUp 截断且**调用方显式传了 openLimit**） */
    const threeOpenTasks = () => [
      makeTaskRow({ id: 't1', title: 'A', priority: Priority.P0 }),
      makeTaskRow({ id: 't2', title: 'B', priority: Priority.P1 }),
      makeTaskRow({ id: 't3', title: 'C', priority: Priority.P2 }),
    ];
    /** 造 n 条 open 任务（配**不传 query** ⇒ 缺省 openLimit=10，n>10 即截断且参数缺省） */
    const manyOpenTasks = (n: number) =>
      Array.from({ length: n }, (_v, i) =>
        makeTaskRow({ id: `t${i}`, title: `Task ${i}`, priority: Priority.P1 }),
      );

    it('nextUp 被截断 ∧ 调用方**未传** openLimit → 附挂 board_digest_truncated（领域键 + 动作键）', async () => {
      setupDigestMocks({ openTasks: manyOpenTasks(12) });

      // 不传 query：openLimit 落缺省 10 ⇒ 12 条被截断，且 `query?.openLimit === undefined`
      const result = await service.getDigest('board-1', {}, 'agent-1');

      expect(result.truncated).toBe(true);
      const hints = (result as { hints?: Array<Record<string, unknown>> }).hints;
      expect(hints).toHaveLength(1);
      expect(hints?.[0]).toMatchObject({
        code: 'board_digest_truncated',
        status: 'suggestion',
        data: {
          boardId: 'board-1',
          section: 'nextUp',
          returnedCount: 10,
          totalCount: 12,
          capped: false,
          remaining: 2,
          suggestedTool: 'get_board_digest',
          suggestedParams: { boardId: 'board-1', openLimit: 12 },
        },
      });
    });

    it('**参数存在性判据**：同一截断形态但调用方显式传了该段 limit → 不附挂（自己管预算）', async () => {
      setupDigestMocks({ openTasks: manyOpenTasks(12) });

      const result = await service.getDigest('board-1', { openLimit: 11 }, 'agent-1');

      expect(result.truncated).toBe(true); // 确实截断了（12 > 11）
      expect((result as { hints?: unknown[] }).hints).toBeUndefined(); // 但不教学
    });

    it('limit=0（显式要求空段）不参与截断判定 → 无 hint 且 truncated=false', async () => {
      setupDigestMocks({ openTasks: threeOpenTasks() });

      const result = await service.getDigest('board-1', { openLimit: 0 }, 'agent-1');

      expect(result.truncated).toBe(false);
      expect((result as { hints?: unknown[] }).hints).toBeUndefined();
    });

    it('docs 段截断 ∧ 未传 docsLimit → section=docs（段身份与参数映射）', async () => {
      setupDigestMocks({
        // 缺省 docsLimit = 5 ⇒ 6 条被截断，且调用方未传 docsLimit
        docs: Array.from({ length: 6 }, (_v, i) => ({
          id: `d${i}`,
          path: `docs/${i}.md`,
          title: `Doc ${i}`,
          updatedAt: new Date(`2024-01-0${i + 1}`),
        })),
        space: { id: 'sp-1', name: 'Docs', description: null },
      });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      const hints = (result as { hints?: Array<Record<string, unknown>> }).hints;
      expect(hints).toHaveLength(1);
      expect(hints?.[0]).toMatchObject({
        code: 'board_digest_truncated',
        data: {
          boardId: 'board-1',
          section: 'docs',
          returnedCount: 5,
          totalCount: 6,
          capped: false,
          remaining: 1,
          suggestedParams: { boardId: 'board-1', docsLimit: 6 },
        },
      });
    });

    it('多段同时截断 → **只附挂一条**（去重键 = (actor, code, boardId)，多造候选只会污染观测）', async () => {
      setupDigestMocks({
        openTasks: manyOpenTasks(12),
        riskRows: Array.from({ length: 12 }, (_v, i) =>
          makeTaskRow({ id: `r${i}`, labels: ['bug'] }),
        ),
      });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      const hints = (result as { hints?: Array<Record<string, unknown>> }).hints;
      expect(hints).toHaveLength(1);
      // 段优先级：nextUp（下一步做什么）排在 risks 之前
      expect((hints?.[0].data as { section: string }).section).toBe('nextUp');
    });

    it('actorId 缺省 → 去重键落 system（controller 必须透传；缺省只是防御，且第二次即被压制）', async () => {
      setupDigestMocks({ openTasks: manyOpenTasks(12) });

      const first = await service.getDigest('board-1', {});
      expect((first as { hints?: unknown[] }).hints).toHaveLength(1);
      const second = await service.getDigest('board-1', {});
      expect((second as { hints?: unknown[] }).hints).toBeUndefined();
    });

    it('同一 actor 同看板第二次调用被窗口压制（窗口长度单源 = 注册表 24h）', async () => {
      setupDigestMocks({ openTasks: manyOpenTasks(12) });

      const first = await service.getDigest('board-1', {}, 'agent-1');
      expect((first as { hints?: unknown[] }).hints).toHaveLength(1);

      const second = await service.getDigest('board-1', {}, 'agent-1');
      expect((second as { hints?: unknown[] }).hints).toBeUndefined();

      // 换 actor ⇒ 不受他人窗口影响（去重键含 actor 维度）
      const other = await service.getDigest('board-1', {}, 'agent-2');
      expect((other as { hints?: unknown[] }).hints).toHaveLength(1);
    });

    it('**运行期**窗口 = 注册表声明的 24h（P1-1：profile.ttlOf 接线后 23h 仍压制、25h 放行）', async () => {
      setupDigestMocks({ openTasks: manyOpenTasks(12) });

      jest.useFakeTimers();
      try {
        const first = await service.getDigest('board-1', {}, 'agent-1');
        expect((first as { hints?: unknown[] }).hints).toHaveLength(1);

        // +23h：仍在 24h 窗口内 ⇒ 压制。**若 profile.ttlOf 缺钩子（落 6h 缺省）这里会放行**
        // —— 这正是 P1-1 的回归锁（元数据断言抓不到它：声明值写对了但没接线）
        jest.advanceTimersByTime(23 * 60 * 60 * 1000);
        const second = await service.getDigest('board-1', {}, 'agent-1');
        expect((second as { hints?: unknown[] }).hints).toBeUndefined();

        // +25h（累计）：越过 24h ⇒ 放行
        jest.advanceTimersByTime(2 * 60 * 60 * 1000);
        const third = await service.getDigest('board-1', {}, 'agent-1');
        expect((third as { hints?: unknown[] }).hints).toHaveLength(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('未截断 → 键不出现（信封不变量：禁空数组）', async () => {
      setupDigestMocks({ openTasks: threeOpenTasks() });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      // 缺省 openLimit=10 > 3 条 ⇒ 不截断
      expect(result.truncated).toBe(false);
      expect(result).not.toHaveProperty('hints');
    });

    // ─── B1101：超期未处理（stale）提示 ────────────────────────────────
    // 数据源 = 一条 GROUP BY（priority / COUNT(*) / MIN(created_at)），mock 只能喂
    // 「DB 已经筛好的行」。**时间判据在 SQL 里**，故下面把阈值锁在两处：
    //   ① 传给 SQL 的 cutoff 参数值（= now − 24h / 72h / 336h，锁「天 → 毫秒」换算）；
    //   ② 状态集合参数（锁「blocked 被排除」）。
    // 真库里的行级筛选（25h 命中 / 335h 不命中 / 337h 命中）由这两条参数决定，不在 mock 里造。
    const HOUR_MS = 60 * 60 * 1000;
    /** stale 查询的 QB：与分布查询**共用** `select('task.priority')`，只能靠 MIN 项识别 */
    const staleQb = (): any =>
      taskRepo.createQueryBuilder.mock.results
        .map((r: { value?: unknown }) => r.value)
        .find((qb: any) => qb?.selected?.includes('MIN(task.created_at)'));

    /** 从 stale QB 的 andWhere 调用里取出参数对象（按 key 特征定位） */
    const staleParams = (): Record<string, any> =>
      staleQb()
        .andWhere.mock.calls.map((call: any[]) => call[1])
        .find((params: any) => params && 'p0Cutoff' in params) ?? {};

    it('阈值分层：cutoff = now − 24h / 72h / 336h（1/3/14 天，锁「天→毫秒」换算）', async () => {
      setupDigestMocks({});

      const before = Date.now();
      await service.getDigest('board-1', {}, 'agent-1');
      const after = Date.now();

      const params = staleParams();
      // cutoff 在 [before, after] 内的某一刻算出 ⇒ cutoff 落在同宽区间内（严格夹逼，
      // 单位写错成「毫秒当日」或「秒」都会立刻越界）
      for (const [key, hours] of [
        ['p0Cutoff', 24],
        ['p1Cutoff', 72],
        ['p2Cutoff', 336],
      ] as const) {
        const cutoff = (params[key] as Date).getTime();
        expect(cutoff).toBeGreaterThanOrEqual(before - hours * HOUR_MS);
        expect(cutoff).toBeLessThanOrEqual(after - hours * HOUR_MS);
      }
      // 参数化的是 Date（不是手拼字符串——手拼会在时区/格式上留坑）
      expect(params.p0Cutoff).toBeInstanceOf(Date);
      // 优先级值本身也参数化（不拼进 SQL 文本）
      expect(params).toMatchObject({ p0: Priority.P0, p1: Priority.P1, p2: Priority.P2 });
    });

    it('状态集合排除 blocked/done/archived：stale 只盯「未完成状态」的四种', async () => {
      setupDigestMocks({});

      await service.getDigest('board-1', {}, 'agent-1');

      const statusParams = staleQb()
        .andWhere.mock.calls.map((call: any[]) => call[1])
        .find((params: any) => params && 'staleStatuses' in params);
      expect([...statusParams.staleStatuses].sort()).toEqual(
        [TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.IN_PROGRESS, TaskStatus.REVIEW].sort(),
      );
      // 关键否定断言：blocked 是「有人在等」，不属于「久悬未决」
      expect(statusParams.staleStatuses).not.toContain(TaskStatus.BLOCKED);
      expect(statusParams.staleStatuses).not.toContain(TaskStatus.DONE);
      expect(statusParams.staleStatuses).not.toContain(TaskStatus.ARCHIVED);
    });

    it('SQL 文本口径：板范围 / 软删 / 比较方向 / OR 链外层括号 / GROUP BY（5 项变异都必红）', async () => {
      setupDigestMocks({});

      await service.getDigest('board-1', {}, 'agent-1');

      const qb = staleQb();
      const andWhereTexts: string[] = qb.andWhere.mock.calls.map((c: any[]) => String(c[0]));

      // ① 板范围：只统计本板列下的任务（跨板会把别的板的超期卡算进来）
      const scopeCall = qb.where.mock.calls.find((c: any[]) =>
        String(c[0]).includes('task.list_id IN'),
      );
      expect(scopeCall?.[0]).toBe('task.list_id IN (:...listIds)');
      expect(scopeCall?.[1]).toEqual({ listIds: ['list-1'] });

      // ② 软删排除（删掉的卡不是「仍待在未完成状态」，是「不存在了」）
      expect(andWhereTexts).toContain('task.deleted_at IS NULL');

      // ③④ 时间条件：三段都在同一条子句里，方向必须是 `<`
      // （写成 `>` 语义反转：统计「所有还没到期的新卡」，即把最不该提醒的当成超期）
      const timeClause = andWhereTexts.find((text) => text.includes(':p0Cutoff'));
      expect(timeClause).toBeDefined();
      expect(timeClause).toContain('task.created_at < :p0Cutoff');
      expect(timeClause).toContain('task.created_at < :p1Cutoff');
      expect(timeClause).toContain('task.created_at < :p2Cutoff');
      expect(timeClause).not.toContain('task.created_at >');
      // **外层括号**：整条子句必须以 `((` 开头、以 `))` 收尾。
      // 缺了它，TypeORM 拼出来的 AND 优先级会让前面的 deleted_at / status 条件被 OR 吃掉
      // ——真实 PG 上等于把 blocked/done/archived 放回集合、并跨板统计（mock 抓不到，只能锁文本）
      expect(timeClause?.startsWith('((task.priority = :p0')).toBe(true);
      expect(timeClause?.trimEnd().endsWith('))')).toBe(true);
      // 三段 = 两个 ` OR `（段数少一段就意味着某个优先级不再参与判定）
      expect(timeClause?.match(/ OR /g)).toHaveLength(2);

      // ⑤ 分组键（每档一行，COUNT/MIN 才能按优先级给出各自的张数与最老值）
      expect(qb.groupBy).toHaveBeenCalledWith('task.priority');
    });

    it('stale 行 → 附挂 board_task_stale：p0 档 2 张 / 最老 25h → oldestDays=1，三档齐备且不改 truncated', async () => {
      setupDigestMocks({
        openTasks: [makeTaskRow()],
        staleRows: [
          { priority: Priority.P0, count: '2', oldest: new Date(Date.now() - 25 * HOUR_MS) },
        ],
      });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      const hints = (result as { hints?: Array<Record<string, unknown>> }).hints;
      expect(hints).toHaveLength(1);
      expect(hints?.[0]).toMatchObject({ code: 'board_task_stale', status: 'suggestion' });
      // data = 固定三档形状（count=0 的档也在——消费方不需要判键存在性）
      expect(hints?.[0].data).toEqual({
        boardId: 'board-1',
        p0: { count: 2, oldestDays: 1 },
        p1: { count: 0, oldestDays: 0 },
        p2: { count: 0, oldestDays: 0 },
      });
      // stale **不是**「被 limit 截断」：不参与 truncated 布尔
      expect(result.truncated).toBe(false);
    });

    it('stale 查询零行 → 不构造候选、hints 键不出现（无「0 张超期」式噪音）', async () => {
      setupDigestMocks({ openTasks: [makeTaskRow()] });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      expect((result as { hints?: unknown[] }).hints).toBeUndefined();
    });

    it('stale 与截断同时命中 → 两条都送达，stale 在前（code 不同，不互相挤掉）', async () => {
      setupDigestMocks({
        // 12 条 open 任务 + 缺省 openLimit=10 ⇒ 截断候选
        openTasks: manyOpenTasks(12),
        staleRows: [
          { priority: Priority.P1, count: '3', oldest: new Date(Date.now() - 200 * HOUR_MS) },
        ],
      });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      const hints = (result as { hints?: Array<Record<string, unknown>> }).hints;
      expect(hints?.map((h) => h.code)).toEqual(['board_task_stale', 'board_digest_truncated']);
      // stale 的 oldestDays = 200h → 8 天（向下取整）
      expect((hints?.[0].data as { p1: unknown }).p1).toEqual({ count: 3, oldestDays: 8 });
      // 截断候选仍是它自己的领域键（段身份没被 stale 顶掉）
      expect((hints?.[1].data as { section: string }).section).toBe('nextUp');
    });

    it('原生值防守：COUNT 是 string（parseInt）/ MIN 可为 ISO 字符串 / p3 与 0 值行不进形状', async () => {
      setupDigestMocks({
        staleRows: [
          // p3 不参与 stale（语义就是「不急」）——即使 DB 回来了也不进形状
          { priority: 'p3', count: '5', oldest: new Date(Date.now() - 100 * 24 * HOUR_MS) },
          // count=0 的行不产生档位数据（也不可能：WHERE 已排除，纯防守）
          { priority: Priority.P1, count: '0', oldest: null },
          // 驱动若给 ISO 字符串，同样换算得出天数
          {
            priority: Priority.P2,
            count: '4',
            oldest: new Date(Date.now() - 30 * 24 * HOUR_MS).toISOString(),
          },
        ],
      });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      const data = (result as { hints?: Array<{ data: Record<string, any> }> }).hints?.[0].data;
      expect(data).toEqual({
        boardId: 'board-1',
        p0: { count: 0, oldestDays: 0 },
        p1: { count: 0, oldestDays: 0 },
        // count 经 parseInt 后是 number（不是 '4'）；oldestDays 由 ISO 字符串换算
        p2: { count: 4, oldestDays: 30 },
      });
    });

    it('全部行都被过滤（只有 p3 / count=0）→ 不产出提示', async () => {
      setupDigestMocks({
        staleRows: [
          { priority: 'p3', count: '5', oldest: new Date(Date.now() - 100 * 24 * HOUR_MS) },
          { priority: Priority.P0, count: '0', oldest: null },
        ],
      });

      const result = await service.getDigest('board-1', {}, 'agent-1');

      expect((result as { hints?: unknown[] }).hints).toBeUndefined();
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // P0-3 契约锁 A：响应键集合基线
    //
    // 基线来源 = **改动前**（旧实现）在同一夹具下对 getDigest 结果取
    // `Object.keys().sort()` 的实测输出，不是从新实现反推的字面量——这是本组用例
    // 唯一的意义所在。任何键的增加/删除/改名都会红。
    // ═══════════════════════════════════════════════════════════════════════════
    const KEY_BASELINE_FULL = [
      'boardId',
      'boardName',
      'completedTaskCount',
      'description',
      'descriptionHash',
      'docs',
      'docsTotal',
      'lists',
      'metrics',
      'milestones',
      'nextUp',
      'nextUpTotal',
      'priorityDistribution',
      'recentDone',
      'recentDoneTotal',
      'risks',
      'risksTotal',
      'taskCount',
      'truncated',
      'versions',
      'visibility',
    ];
    /** 无 docs 绑定时 `docsTotal` 为条件键（docs 段不存在 → 元数据同步缺省） */
    const KEY_BASELINE_NO_DOCS = KEY_BASELINE_FULL.filter((k) => k !== 'docsTotal');

    it('键集合基线：完整态（有 docs 绑定、无截断）逐键一致', async () => {
      setupDigestMocks({
        openTasks: [
          makeTaskRow({ id: 't1', title: 'Fix auth', priority: Priority.P0, labels: ['bug'] }),
          makeTaskRow({ id: 't2', title: 'Refactor', priority: Priority.P2 }),
        ],
        riskRows: [
          makeTaskRow({ id: 't1', title: 'Fix auth', priority: Priority.P0, labels: ['bug'] }),
        ],
        doneRows: [
          makeTaskRow({ id: 't9', status: TaskStatus.DONE, completedAt: new Date('2024-01-05') }),
        ],
        listCounts: [{ listId: 'list-1', count: '3' }],
        total: '5',
        completed: '1',
        space: { id: 'sp-1', name: 'Project Docs', description: '空间图例' },
        docs: [{ id: 'd1', path: 'docs/a.md', title: 'A', updatedAt: new Date('2024-01-02') }],
      });

      const result = await service.getDigest('board-1');

      expect(Object.keys(result).sort()).toEqual(KEY_BASELINE_FULL);
    });

    it('键集合基线：无 docs 绑定 → docsTotal 条件键缺省', async () => {
      setupDigestMocks({ openTasks: [] });

      const result = await service.getDigest('board-1');

      expect(result.docs).toBeNull();
      expect(Object.keys(result).sort()).toEqual(KEY_BASELINE_NO_DOCS);
    });

    it('键集合基线：截断态 → 仅附加 hints 运行期键（信封不变量：禁空数组）', async () => {
      setupDigestMocks({ openTasks: manyOpenTasks(12) });

      const result = await service.getDigest('board-1');

      expect((result as { hints?: unknown[] }).hints).toHaveLength(1);
      expect(Object.keys(result).sort()).toEqual([...KEY_BASELINE_NO_DOCS, 'hints'].sort());
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // P0-3 契约锁 B：圆桌段短 TTL 缓存（命中 / 过期 / 并发合并 / 异常不毒化）
    // 契约见 board-digest-cache.ts 文件头；本组用例只锁 board.service 侧的接线。
    // ═══════════════════════════════════════════════════════════════════════════
    it('缓存命中：TTL 内两次 digest 只加载一次圆桌段（board 内实时段仍每次查）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({ openTasks: [makeTaskRow({ id: 't1' })] });
      topicRepo.count.mockResolvedValue(2);
      seatRepo.count.mockResolvedValue(3);

      const first = await service.getDigest('board-1');
      const second = await service.getDigest('board-1');

      // 圆桌段四条查询（topic / seat count / seat find / message agg）各只发生一次
      expect(topicRepo.count).toHaveBeenCalledTimes(1);
      expect(seatRepo.count).toHaveBeenCalledTimes(1);
      expect(seatRepo.find).toHaveBeenCalledTimes(1);
      expect(messageRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      // 两次响应看到同一份快照
      expect(second.roundtable).toEqual(first.roundtable);
      expect(second.roundtable!.topicCount).toBe(2);
      expect(second.roundtable!.seatCount).toBe(3);
      // 对照：board 内实时段**没有**被缓存——open 前缀查询发生两次
      // （判据 status 是 In 操作符：done 段查询也是 listId 约束，不能用 listId 区分）
      const openFindCalls = (taskRepo.find as jest.Mock).mock.calls.filter(
        (c: any[]) => c[0]?.where?.status?._type === 'in',
      );
      expect(openFindCalls).toHaveLength(2);
    });

    it('缓存值是标量快照：改写一次响应的 roundtable 不污染后续响应', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      topicRepo.count.mockResolvedValue(7);

      const first = await service.getDigest('board-1');
      first.roundtable!.topicCount = 999;

      const second = await service.getDigest('board-1');
      expect(second.roundtable!.topicCount).toBe(7);
      // 且没有触发重新加载（仍是缓存命中）
      expect(topicRepo.count).toHaveBeenCalledTimes(1);
    });

    it('缓存过期：越过 TTL 后重新加载（TTL 单位 = 毫秒）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});

      jest.useFakeTimers();
      try {
        await service.getDigest('board-1');
        // TTL - 1ms：仍命中
        jest.advanceTimersByTime(BOARD_DIGEST_ROUNDTABLE_TTL_DEFAULT_MS - 1);
        await service.getDigest('board-1');
        expect(topicRepo.count).toHaveBeenCalledTimes(1);
        // 再 +2ms（累计越界）：重新加载
        jest.advanceTimersByTime(2);
        await service.getDigest('board-1');
        expect(topicRepo.count).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('并发 single-flight：两个并发 digest 只触发一次圆桌加载', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        getRawOne: jest.fn(async () => {
          await gate;
          return { recent: '0', total: '0' };
        }),
      };
      messageRepo.createQueryBuilder.mockReturnValue(qb as any);

      const first = service.getDigest('board-1');
      const second = service.getDigest('board-1');
      release();
      const [a, b] = await Promise.all([first, second]);

      expect(topicRepo.count).toHaveBeenCalledTimes(1);
      expect(messageRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(a.roundtable).toEqual(b.roundtable);
    });

    it('加载异常不毒化：失败不写缓存、在途位被清，下一次调用重新加载并成功', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      setupDigestMocks({});
      // 座位 state 与座位消息同时给非零值：证明第二次调用用的是**新**数据（不是失败那次残留）
      seatRepo.find.mockResolvedValue([{ id: 's1', state: { silentCount: 3 } }] as any);
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        getRawOne: jest
          .fn()
          .mockRejectedValueOnce(new Error('pg boom'))
          .mockResolvedValue({ recent: '0', total: '3' }),
      };
      messageRepo.createQueryBuilder.mockReturnValue(qb as any);

      await expect(service.getDigest('board-1')).rejects.toThrow('pg boom');

      const result = await service.getDigest('board-1');

      // 重新走了整段加载（topic count 第二次）——在途位没有被永久占住
      expect(topicRepo.count).toHaveBeenCalledTimes(2);
      expect(messageRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(result.roundtable!.silentRate).toBeCloseTo(3 / 6, 10);
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // P0-3 契约锁 C：open 任务分布精确 + nextUp 只取 limit 行
    // ═══════════════════════════════════════════════════════════════════════════
    it('分布精确：GROUP BY 原生行多行同优先级求和不丢不重，含 0 值形状', async () => {
      setupDigestMocks({
        openTasks: [
          makeTaskRow({ id: 't1', priority: Priority.P0 }),
          makeTaskRow({ id: 't2', priority: Priority.P0 }),
          makeTaskRow({ id: 't3', priority: Priority.P2 }),
        ],
        openDist: [
          { priority: 'p0', count: '2' },
          { priority: 'p2', count: '3' },
        ],
      });

      const result = await service.getDigest('board-1');

      expect(result.priorityDistribution.open).toEqual({ p0: 2, p1: 0, p2: 3, p3: 0 });
      // total = 分布求和（与分布恒自洽；不是行数、也不是探针上限）
      expect(result.nextUpTotal).toBe(5);
    });

    it('分布查询口径：GROUP BY priority + deleted_at + OPEN 状态集（与 nextUp 同源）', async () => {
      setupDigestMocks({ openTasks: [] });

      await service.getDigest('board-1');

      const distQb = (taskRepo.createQueryBuilder as jest.Mock).mock.results
        .map((r: any) => r.value)
        .find((q: any) => q.selected.includes('task.priority'));
      expect(distQb).toBeTruthy();
      expect(distQb.groupBy).toHaveBeenCalledWith('task.priority');
      const andWheres: string[] = distQb.andWhere.mock.calls.map((c: any[]) => String(c[0]));
      expect(andWheres).toContain('task.deleted_at IS NULL');
      const statusCall = distQb.andWhere.mock.calls.find((c: any[]) =>
        String(c[0]).includes('task.status IN'),
      );
      expect(statusCall[1]).toEqual({
        openStatuses: ['backlog', 'todo', 'in_progress', 'blocked', 'review'],
      });
    });

    it('未知 priority 原生值不污染形状（分布只认 p0..p3 四键）', async () => {
      setupDigestMocks({ openTasks: [], openDist: [{ priority: 'p9', count: '3' }] });

      const result = await service.getDigest('board-1');

      expect(result.priorityDistribution.open).toEqual({ p0: 0, p1: 0, p2: 0, p3: 0 });
      expect(result.nextUpTotal).toBe(0);
    });

    it('**防御性**：原型链键名（toString/constructor）不污染分布（hasOwnProperty 而非 in）', async () => {
      // 说明：DB 的 priority 是 PG enum，'toString' 这类值**实际不可达**——本条是
      // 防御性用例（旧写法 `row.priority in dist` 会命中原型链：写入后分布多出
      // 'toString' 键且 parseInt('…') 可能把 total 变成 NaN）。
      setupDigestMocks({
        openTasks: [],
        openDist: [
          { priority: 'toString', count: '3' },
          { priority: 'constructor', count: '4' },
        ],
      });

      const result = await service.getDigest('board-1');

      expect(Object.keys(result.priorityDistribution.open).sort()).toEqual([
        'p0',
        'p1',
        'p2',
        'p3',
      ]);
      expect(result.priorityDistribution.open).toEqual({ p0: 0, p1: 0, p2: 0, p3: 0 });
      expect(result.nextUpTotal).toBe(0);
      expect(Number.isNaN(result.nextUpTotal)).toBe(false);
    });

    it('nextUp 只取前 openLimit 行：LIMIT 下推（take）而非全量加载后 slice', async () => {
      const openTasks = Array.from({ length: 12 }, (_, i) =>
        makeTaskRow({ id: `t${i}`, title: `Task ${i}`, priority: Priority.P1 }),
      );
      setupDigestMocks({ openTasks });

      const result = await service.getDigest('board-1'); // 缺省 openLimit=10

      const openFindCall = (taskRepo.find as jest.Mock).mock.calls.find(
        (c: any[]) => c[0]?.where?.status?._type === 'in',
      );
      // 结构性事实：LIMIT 下推到 SQL（不再把 12 行搬回来再 slice）
      expect(openFindCall[0].take).toBe(10);
      expect(result.nextUp).toHaveLength(10);
      // 全量计数来自 GROUP BY 求和，而不是行数
      expect(result.nextUpTotal).toBe(12);
      expect(result.truncated).toBe(true);
    });

    it('openLimit=0：不拉 nextUp 行，分布仍精确（nextUpTotal 由 GROUP BY 求和给出）', async () => {
      const openTasks = Array.from({ length: 7 }, (_, i) =>
        makeTaskRow({ id: `t${i}`, priority: Priority.P3 }),
      );
      setupDigestMocks({ openTasks });

      const result = await service.getDigest('board-1', { openLimit: 0 });

      expect(result.nextUp).toEqual([]);
      expect(result.nextUpTotal).toBe(7);
      expect(result.priorityDistribution.open).toEqual({ p0: 0, p1: 0, p2: 0, p3: 7 });
      // open 行查询根本没有发起（只有 done 段 find）
      const openFindCall = (taskRepo.find as jest.Mock).mock.calls.find(
        (c: any[]) => c[0]?.where?.status?._type === 'in',
      );
      expect(openFindCall).toBeUndefined();
    });
  });

  describe('updateMetrics (v1.42: PUT /boards/:id/metrics 原子 jsonb_set)', () => {
    // 返回的 settings 预置既有键（visibility/archived_lists_visible）——jsonb_set 语义下
    // 这些键由 SQL 保证不被覆盖；service 只透传 RETURNING 的 settings.metrics
    const storedSettings = {
      visibility: 'private',
      archived_lists_visible: true,
      metrics: { testBaseline: { backend: { suites: 76, tests: 1229 } } },
    };

    it('executes single atomic jsonb_set SQL and returns settings.metrics', async () => {
      boardRepo.query.mockResolvedValue([{ settings: storedSettings }]);

      const metrics = { testBaseline: { backend: { suites: 76, tests: 1229 } } };
      const result = await service.updateMetrics('board-1', metrics);

      expect(result).toEqual({ metrics: metrics });
      // 单条原子 SQL：jsonb_set 只动 metrics 键（$1::jsonb），id 定位（$2），RETURNING 免重查
      expect(boardRepo.query).toHaveBeenCalledTimes(1);
      const [sql, params] = boardRepo.query.mock.calls[0];
      expect(sql).toContain(`jsonb_set(settings, '{metrics}', $1::jsonb)`);
      expect(sql).toContain('WHERE id = $2');
      expect(sql).toContain('RETURNING settings');
      expect(params).toEqual([JSON.stringify(metrics), 'board-1']);
    });

    it('overwrites metrics key while preserving pre-existing settings keys (merge semantics)', async () => {
      boardRepo.query.mockResolvedValue([
        { settings: { ...storedSettings, metrics: { newBaseline: { suites: 1 } } } },
      ]);

      const result = await service.updateMetrics('board-1', { newBaseline: { suites: 1 } });

      // 断言 RETURNING 的 settings 完整包含既有键 + 新 metrics（jsonb_set 的合并结果）
      expect(result.metrics).toEqual({ newBaseline: { suites: 1 } });
      const [sql] = boardRepo.query.mock.calls[0];
      // 只动 metrics 键：SQL 不含 visibility/archived_lists_visible 的整对象覆盖
      expect(sql).not.toContain('archived_lists_visible');
      expect(sql).not.toContain('visibility');
    });

    it('throws BOARD_NOT_FOUND when no row affected (TOCTOU 兜底, 铁律 #22)', async () => {
      boardRepo.query.mockResolvedValue([]);

      await expect(service.updateMetrics('board-gone', {})).rejects.toMatchObject({
        message: 'Board not found',
        response: expect.objectContaining({ code: ErrorCode.BOARD_NOT_FOUND }),
      });
    });
  });

  describe('patchDescription (Board description 窄写)', () => {
    const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };
    const oldDescription = '## 旧图例\n\n正文';

    /** 事务 + 同 EntityManager 的 Board/Idempotency repo mock */
    function setupTx(boardOverrides: Partial<Board> = {}) {
      const board = makeBoard({ description: oldDescription, ...boardOverrides });
      const txBoardRepo = {
        findOne: jest.fn().mockResolvedValue(board),
        save: jest.fn(async (entity: Board) => ({
          ...entity,
          updatedAt: new Date('2026-11-04T12:00:00.000Z'),
        })),
      };
      const idemRepo = {
        findOne: jest.fn().mockResolvedValue(null),
        save: jest.fn(async (x: unknown) => x),
      };
      const manager = {
        getRepository: jest.fn((entity: unknown) => (entity === Board ? txBoardRepo : idemRepo)),
      } as unknown as EntityManager;
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));
      return { board, manager, txBoardRepo, idemRepo };
    }

    it('full 模式：hash 匹配 → 整段替换并返回新 hash/token', async () => {
      const { manager, txBoardRepo } = setupTx();
      const oldHash = computeDescriptionHash(oldDescription);

      const result = await service.patchDescription(
        'board-1',
        { description: '## 新图例', expectedDescriptionHash: oldHash } as PatchBoardDescriptionDto,
        actor,
      );

      expect(txBoardRepo.save).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        boardId: 'board-1',
        description: '## 新图例',
        descriptionHash: computeDescriptionHash('## 新图例'),
        updatedAt: new Date('2026-11-04T12:00:00.000Z'),
      });
      // 权限在锁内用同一 manager 重跑（第 5 参数）
      expect(permissionService.ensureCan).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'board-1' }),
        actor,
        'write',
        undefined,
        manager,
      );
    });

    it('full 模式：hash 不符 → 409 DOC_CONTENT_CONFLICT + currentDescriptionHash', async () => {
      setupTx();

      await expect(
        service.patchDescription(
          'board-1',
          { description: 'x', expectedDescriptionHash: 'f'.repeat(64) } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: ErrorCode.DOC_CONTENT_CONFLICT,
          data: { currentDescriptionHash: computeDescriptionHash(oldDescription) },
        }),
      });
    });

    it('full 模式：缺 expectedDescriptionHash → 400（服务层双保险）', async () => {
      setupTx();

      await expect(
        service.patchDescription(
          'board-1',
          { description: 'x' } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });
    });

    it('full 与 match 同时出现 / 都不出现 → 400', async () => {
      setupTx();

      await expect(
        service.patchDescription(
          'board-1',
          {
            description: 'x',
            expectedDescriptionHash: computeDescriptionHash(oldDescription),
            oldString: '旧',
            newString: '新',
          } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });

      await expect(
        service.patchDescription('board-1', {} as PatchBoardDescriptionDto, actor),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });
    });

    it('match 模式：唯一命中 → 局部替换；hash 可选', async () => {
      const { txBoardRepo } = setupTx();

      const result = await service.patchDescription(
        'board-1',
        { oldString: '旧图例', newString: '新图例' } as PatchBoardDescriptionDto,
        actor,
      );

      expect(txBoardRepo.save).toHaveBeenCalledTimes(1);
      expect(result.description).toBe('## 新图例\n\n正文');
      expect(result.descriptionHash).toBe(computeDescriptionHash('## 新图例\n\n正文'));
    });

    it('match 模式：hash 提供且不符 → 409', async () => {
      setupTx();

      await expect(
        service.patchDescription(
          'board-1',
          {
            oldString: '旧图例',
            newString: '新图例',
            expectedDescriptionHash: 'f'.repeat(64),
          } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.DOC_CONTENT_CONFLICT }),
      });
    });

    it('match 模式：0 命中 → 404 DOC_NOT_FOUND；N 命中 → 409 + matchCount', async () => {
      const { txBoardRepo } = setupTx({ description: '重复 重复' });

      await expect(
        service.patchDescription(
          'board-1',
          { oldString: '不存在', newString: 'x' } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.DOC_NOT_FOUND }),
      });

      await expect(
        service.patchDescription(
          'board-1',
          { oldString: '重复', newString: 'x' } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: ErrorCode.RESOURCE_CONFLICT,
          data: { matchCount: 2 },
        }),
      });
      expect(txBoardRepo.save).not.toHaveBeenCalled();
    });

    it('match 模式：替换结果超过 20000 → 400 VALIDATION_ERROR', async () => {
      setupTx({ description: 'x' });

      await expect(
        service.patchDescription(
          'board-1',
          { oldString: 'x', newString: 'y'.repeat(20001) } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }),
      });
    });

    it('撤权：锁内权限失败 → 事务中断，不读幂等、不写', async () => {
      const { txBoardRepo, idemRepo } = setupTx();
      permissionService.ensureCan.mockRejectedValueOnce(
        new ForbiddenException({ message: 'revoked', code: ErrorCode.PERMISSION_DENIED }),
      );

      await expect(
        service.patchDescription(
          'board-1',
          {
            description: 'x',
            expectedDescriptionHash: computeDescriptionHash(oldDescription),
            clientRequestId: 'revoked-key',
          } as PatchBoardDescriptionDto,
          actor,
        ),
      ).rejects.toMatchObject({ status: 403 });

      expect(idemRepo.findOne).not.toHaveBeenCalled();
      expect(txBoardRepo.save).not.toHaveBeenCalled();
    });

    it('幂等重放：权限通过后才返回首次快照（idempotentReplay）', async () => {
      const { txBoardRepo, idemRepo } = setupTx();
      const ctx = buildIdempotencyContext('board_description', actor, 'same-key', {
        boardId: 'board-1',
        description: '## 新图例',
        oldString: undefined,
        newString: undefined,
        expectedDescriptionHash: computeDescriptionHash(oldDescription),
      })!;
      const snapshot = {
        boardId: 'board-1',
        description: '## 已写',
        descriptionHash: computeDescriptionHash('## 已写'),
        updatedAt: '2026-11-04T00:00:00.000Z',
      };
      idemRepo.findOne.mockResolvedValue({
        entityType: ctx.entityType,
        requestHash: ctx.requestHash,
        responseSnapshot: snapshot,
      } as unknown as IdempotencyRecord);

      const result = await service.patchDescription(
        'board-1',
        {
          description: '## 新图例',
          expectedDescriptionHash: computeDescriptionHash(oldDescription),
          clientRequestId: 'same-key',
        } as PatchBoardDescriptionDto,
        actor,
      );

      expect(result).toEqual({ ...snapshot, idempotentReplay: true });
      expect(txBoardRepo.save).not.toHaveBeenCalled();
      expect(permissionService.ensureCan).toHaveBeenCalled();
    });
  });
});
