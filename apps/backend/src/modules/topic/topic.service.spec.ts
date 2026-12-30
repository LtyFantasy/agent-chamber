import * as availability from '../../common/roundtable-availability';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  Repository,
  ObjectLiteral,
  SelectQueryBuilder,
  InsertResult,
  In,
  DataSource,
  EntityManager,
} from 'typeorm';
import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { TopicService } from './topic.service';
import { Topic } from '../../database/entities/topic.entity';
import { TopicParticipant } from '../../database/entities/topic-participant.entity';
import { Message } from '../../database/entities/message.entity';
import { User } from '../../database/entities/user.entity';
import { Agent } from '../../database/entities/agent.entity';
import { Actor } from '../../database/entities/actor.entity';
import { Board } from '../../database/entities/board.entity';
import { Task } from '../../database/entities/task.entity';
import { IdempotencyRecord } from '../../database/entities/idempotency-record.entity';
import { Attachment } from '../../database/entities/attachment.entity';
import {
  TopicStatus,
  ActorType,
  EventType,
  MessageType,
  UserRole,
  ErrorCode,
  ParticipantStatus,
  Visibility,
  AuditAction,
  TopicKind,
  WakePolicy,
  TopicParticipantRole,
  SYSTEM_ACTOR_ID,
  NOTIFY_KEY_MENTIONS_ONLY,
} from '@agent-chamber/shared';
import { EventService } from '../event/event.service';
import { AccessQueryService } from '../../common/services/access-query.service';
import { OwnerProxyService } from '../../common/services/owner-proxy.service';
import { ResourceValidator } from '../../common/resource-validator';
import { ActorProfileService, ActorProfile } from '../../common/services/actor-profile.service';
import { AuditService } from '../audit/audit.service';

function createMockRepo<T extends ObjectLiteral>() {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    findAndCount: jest.fn(),
    save: jest.fn(),
    insert: jest.fn(),
    create: jest.fn(),
    delete: jest.fn(),
    remove: jest.fn(),
    softDelete: jest.fn(),
    softRemove: jest.fn(),
    count: jest.fn(),
    countBy: jest.fn(),
    update: jest.fn(),
    upsert: jest.fn(),
    findBy: jest.fn(),
    query: jest.fn(),
    createQueryBuilder: jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn(),
      getMany: jest.fn(),
      getOne: jest.fn(),
      getRawMany: jest.fn(),
      getCount: jest.fn(),
      clone: jest.fn().mockReturnThis(),
    })),
  } as unknown as jest.Mocked<Repository<T>>;
}

/**
 * F1/D9 定点 UPDATE 断言助手（v1.96.0-dev 未读语义批终审修复）。
 *
 * 断言三件事，缺一不可：
 * 1. **WHERE 精确**（复合 PK，不能误伤其他参与行）；
 * 2. **载荷键集合精确**——这是本修法的核心契约：结构上不可能回写未改动列；
 * 3. 载荷**不含 `notificationSettings`**（消除并发 PATCH notification-settings
 *    被一次 join/leave/invite/editor 操作静默翻回的面）。
 *
 * 同时断言 `save` **零调用**：整行 save 才是回写全列的路径，只要它还出现一次，
 * 这条防线就形同虚设。
 *
 * @param mockUpdate 被断言仓库的 update mock（取 `unknown` 入参再收窄为 `jest.Mock`：
 *   `jest.Mocked<Repository<T>>['update']` 是带具体签名的 MockInstance，
 *   直接声明成 `jest.Mock` 会因参数逆变而不可赋值）
 * @param where      期望的 WHERE（复合 PK）
 * @param keys       期望的载荷键集合（顺序无关）
 * @returns 载荷对象（便于进一步断言具体值）
 */
function expectPointUpdate(
  mockUpdate: unknown,
  where: { topicId: string; participantId: string },
  keys: string[],
): Record<string, unknown> {
  const fn = mockUpdate as jest.Mock;
  expect(fn).toHaveBeenCalledTimes(1);
  const [actualWhere, payload] = fn.mock.calls[0] as [unknown, Record<string, unknown>];
  expect(actualWhere).toEqual(where);
  expect(Object.keys(payload).sort()).toEqual([...keys].sort());
  expect(payload).not.toHaveProperty('notificationSettings');
  return payload;
}

function createMockTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: 'topic-1',
    title: 'Test Topic',
    description: null,
    agenda: [],
    status: TopicStatus.OPEN,
    settings: {},
    creatorId: 'user-1',
    creatorType: ActorType.HUMAN,
    messageCount: 10,
    participantCount: 3,
    lastMessageAt: null,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    deletedAt: null,
    participants: [],
    messages: [],
    boards: [],
    tasks: [],
    ...overrides,
  } as Topic;
}

function createMockParticipant(overrides: Partial<TopicParticipant> = {}): TopicParticipant {
  return {
    topicId: 'topic-1',
    participantId: 'user-1',
    participantType: ActorType.HUMAN,
    role: 'member',
    joinedAt: new Date('2024-01-01'),
    leftAt: null,
    status: 'active',
    notificationSettings: {},
    lastReadMessageId: null,
    topic: null,
    ...overrides,
  } as TopicParticipant;
}

function createMockMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    topicId: 'topic-1',
    senderId: 'user-1',
    senderType: ActorType.HUMAN,
    type: MessageType.CHAT,
    content: 'Hello world',
    contentFormat: 'markdown',
    mentions: [],
    metadata: {},
    replyToId: null,
    replyCount: 0,
    editedAt: null,
    editHistory: [],
    sortOrder: null,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    deletedAt: null,
    topic: null,
    replyTo: null,
    replies: [],
    ...overrides,
  } as Message;
}

function createMockQueryBuilder(items: Message[], total: number) {
  const getManyAndCountMock = jest.fn().mockResolvedValue([items, total]);
  const getCountMock = jest.fn().mockResolvedValue(total);
  const getManyMock = jest.fn().mockResolvedValue(items);
  return {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    getManyAndCount: getManyAndCountMock,
    getCount: getCountMock,
    getMany: getManyMock,
    clone: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
    getRawMany: jest.fn(),
  };
}

describe('TopicService', () => {
  // 保留暂停前的内部逻辑回归。仅专门的历史用例模拟重新启用。
  afterEach(() => jest.restoreAllMocks());
  let service: TopicService;
  let mockTopicRepo: jest.Mocked<Repository<Topic>>;
  let mockParticipantRepo: jest.Mocked<Repository<TopicParticipant>>;
  let mockMessageRepo: jest.Mocked<Repository<Message>>;
  let mockUserRepo: jest.Mocked<Repository<User>>;
  let mockAgentRepo: jest.Mocked<Repository<Agent>>;
  let mockActorRepo: jest.Mocked<Repository<Actor>>;
  let mockBoardRepo: jest.Mocked<Repository<Board>>;
  let mockTaskRepo: jest.Mocked<Repository<Task>>;
  let mockAccessQuery: jest.Mocked<AccessQueryService>;
  let mockOwnerProxy: jest.Mocked<OwnerProxyService>;
  let mockResourceValidator: { exists: jest.Mock; existsMany: jest.Mock };
  let mockDataSource: jest.Mocked<DataSource>;
  let mockIdempotencyRepo: jest.Mocked<Repository<IdempotencyRecord>>;
  let mockAttachmentRepo: jest.Mocked<Repository<Attachment>>;
  let mockEntityManager: {
    getRepository: jest.Mock;
    softRemove: jest.Mock;
    createQueryBuilder: jest.Mock;
    query: jest.Mock;
  };
  /** remove() 连带软删附件的 queryBuilder mock（affected 可逐用例改写） */
  let mockCascadeQb: {
    update: jest.Mock;
    set: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    execute: jest.Mock;
  };
  let mockActorProfileService: { resolveProfiles: jest.Mock; assertActorUsable: jest.Mock };
  let mockAuditService: { log: jest.Mock };
  let events: { create: jest.Mock; persist: jest.Mock; publish: jest.Mock };

  beforeEach(async () => {
    mockTopicRepo = createMockRepo<Topic>();
    mockParticipantRepo = createMockRepo<TopicParticipant>();
    mockMessageRepo = createMockRepo<Message>();
    mockUserRepo = createMockRepo<User>();
    mockAgentRepo = createMockRepo<Agent>();
    mockActorRepo = createMockRepo<Actor>();
    mockBoardRepo = createMockRepo<Board>();
    mockTaskRepo = createMockRepo<Task>();
    mockIdempotencyRepo = createMockRepo<IdempotencyRecord>();
    mockAttachmentRepo = createMockRepo<Attachment>();
    mockAccessQuery = {
      getAccessibleTopicIds: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<AccessQueryService>;

    mockOwnerProxy = {
      isOwnerProxy: jest.fn().mockResolvedValue(false),
      getOwnedAgentIds: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<OwnerProxyService>;

    // ResourceValidator mock：exists 默认成功；existsMany 委托给真实 Agent repo.findBy
    mockResourceValidator = {
      exists: jest.fn().mockResolvedValue({ id: 'agent-1' } as Agent),
      existsMany: jest.fn(
        async (repo: Repository<ObjectLiteral>, ids: string[], errorCode: ErrorCode) => {
          if (ids.length === 0) return [];
          const entities = await repo.findBy({ id: In(ids) } as any);
          if (entities.length !== ids.length) {
            throw new NotFoundException({ message: 'Some resources not found', code: errorCode });
          }
          return entities;
        },
      ),
    };

    // 统一批 A1：resolveActorProfiles 收敛委托 ActorProfileService。mock 默认实现
    // 复用三个 repo mock（actorRepo.find 取 type、user/agent repo 取 profile），
    // 使既有用例经 repo mock 驱动的行为与断言无需逐条改写（公共服务自身逻辑
    // 在 actor-profile.service.spec.ts 单独验证，本 mock 只模拟行为等价）。
    // ⚠️ 必须在 createTestingModule 之前赋值——useValue 在对象字面量求值时取值。
    mockActorProfileService = {
      resolveProfiles: jest.fn(async (actorIds: string[]): Promise<Map<string, ActorProfile>> => {
        const uniqueIds = [...new Set(actorIds)].filter(Boolean);
        const map = new Map<string, ActorProfile>();
        if (uniqueIds.length === 0) return map;
        const typeRows = await mockActorRepo.find({ where: { id: In(uniqueIds) } } as any);
        const typeMap = new Map(typeRows.map((a) => [a.id, a.type]));
        // A2：deletedAt 从 actor 行透传（对齐公共服务 withDeleted 行为），
        // 软删用例通过 mockActorRepo.find 返回带 deletedAt 的行驱动
        const actorRowMap = new Map(typeRows.map((a) => [a.id, a]));
        const humanIds = uniqueIds.filter((id) => typeMap.get(id) === ActorType.HUMAN);
        const agentIds = uniqueIds.filter((id) => typeMap.get(id) === ActorType.AGENT);
        const [humans, agents] = await Promise.all([
          humanIds.length > 0
            ? mockUserRepo.findBy({ id: In(humanIds) } as any)
            : Promise.resolve([] as User[]),
          agentIds.length > 0
            ? mockAgentRepo.findBy({ id: In(agentIds) } as any)
            : Promise.resolve([] as Agent[]),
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
              name: u?.displayName || 'Unknown User',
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
    mockAuditService = { log: jest.fn().mockResolvedValue(undefined) };
    events = {
      create: jest.fn().mockResolvedValue({}),
      persist: jest.fn().mockResolvedValue({ id: 'event-1', cursor: '21' }),
      publish: jest.fn(),
    };

    // DataSource mock：transaction 默认透传回调
    mockDataSource = {
      transaction: jest.fn(async (cb: (manager: EntityManager) => Promise<unknown>) => {
        return cb(mockEntityManager as unknown as EntityManager);
      }),
      getRepository: jest.fn(),
    } as unknown as jest.Mocked<DataSource>;

    // EntityManager mock：getRepository 按类型返回对应 mock repo；
    // query 用于 sendMessage 事务路径的原子条件 upsert（AUTO_JOIN_PARTICIPANT_SQL）；
    // softRemove/createQueryBuilder 用于 remove() 的连带软删附件（v1.90.0-dev）
    mockCascadeQb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn(async () => ({ affected: 0 })),
    };
    mockEntityManager = {
      getRepository: jest.fn((entityClass: unknown) => {
        if (entityClass === Topic) return mockTopicRepo;
        if (entityClass === TopicParticipant) return mockParticipantRepo;
        if (entityClass === Message) return mockMessageRepo;
        if (entityClass === IdempotencyRecord) return mockIdempotencyRepo;
        return createMockRepo();
      }),
      softRemove: jest.fn(async (entity: unknown) => entity),
      createQueryBuilder: jest.fn(() => mockCascadeQb),
      query: jest.fn().mockResolvedValue([]),
    };

    // 默认 getRepository 行为（23505 replay 路径使用）
    mockDataSource.getRepository.mockImplementation((entityClass: unknown) => {
      if (entityClass === IdempotencyRecord) return mockIdempotencyRepo;
      return createMockRepo();
    });

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        TopicService,
        { provide: getRepositoryToken(Topic), useValue: mockTopicRepo },
        { provide: getRepositoryToken(TopicParticipant), useValue: mockParticipantRepo },
        { provide: getRepositoryToken(Message), useValue: mockMessageRepo },
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: getRepositoryToken(Agent), useValue: mockAgentRepo },
        { provide: getRepositoryToken(Actor), useValue: mockActorRepo },
        { provide: getRepositoryToken(Board), useValue: mockBoardRepo },
        { provide: getRepositoryToken(Task), useValue: mockTaskRepo },
        { provide: EventService, useValue: events },
        { provide: AccessQueryService, useValue: mockAccessQuery },
        { provide: OwnerProxyService, useValue: mockOwnerProxy },
        { provide: ResourceValidator, useValue: mockResourceValidator },
        { provide: DataSource, useValue: mockDataSource },
        { provide: ActorProfileService, useValue: mockActorProfileService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: getRepositoryToken(Attachment), useValue: mockAttachmentRepo },
      ],
    }).compile();

    service = moduleRef.get<TopicService>(TopicService);

    jest.clearAllMocks();

    // Actor 类型统一由 actors 表推导；默认实现根据 ID 前缀返回类型，便于消息/参与者测试
    mockActorRepo.find.mockImplementation(async (options: any) => {
      const ids: string[] = options?.where?.id?.value ?? [];
      return ids.map((id) => {
        if (id.startsWith('user-')) return { id, type: ActorType.HUMAN } as Actor;
        if (id.startsWith('agent-')) return { id, type: ActorType.AGENT } as Actor;
        return { id, type: ActorType.SYSTEM } as Actor;
      });
    });
    mockUserRepo.findBy.mockImplementation(async (criteria: any) => {
      const ids: string[] = criteria?.id?.value ?? [];
      return ids
        .filter((id) => id === 'user-1')
        .map((id) => ({ id, displayName: 'Alice', avatarUrl: null }) as User);
    });
    mockAgentRepo.findBy.mockImplementation(async (criteria: any) => {
      const ids: string[] = criteria?.id?.value ?? [];
      return ids
        .filter((id) => id === 'agent-1')
        .map((id) => ({ id, name: 'Bot-1', avatarUrl: null }) as Agent);
    });
  });

  describe('findAll', () => {
    function createMockQueryBuilder(items: Topic[], total: number) {
      const getManyAndCountMock = jest.fn().mockResolvedValue([items, total]);
      const andWhereMock = jest.fn().mockReturnThis();
      return {
        where: jest.fn().mockReturnThis(),
        andWhere: andWhereMock,
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: getManyAndCountMock,
        getMany: jest.fn(),
        getOne: jest.fn(),
      } as unknown as SelectQueryBuilder<Topic> & {
        andWhere: jest.Mock;
        getManyAndCount: jest.Mock;
      };
    }

    it('should return paginated results with default values', async () => {
      const items = [createMockTopic()];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({});

      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledWith('topic');
      expect(qbMock.getManyAndCount).toHaveBeenCalled();
      expect(result.items).toHaveLength(1);
      // 列表项不含 description 大文本，仅含 descriptionSnippet
      expect(result.items[0]).not.toHaveProperty('description');
      expect(result.items[0]).toHaveProperty('descriptionSnippet');
      // 接口瘦身二期：agenda/settings jsonb 一并剔除（web 列表页零消费）
      expect(result.items[0]).not.toHaveProperty('agenda');
      expect(result.items[0]).not.toHaveProperty('settings');
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(20);
      expect(result.totalPages).toBe(1);
      expect(result.hasNext).toBe(false);
      expect(result.hasPrev).toBe(false);
    });

    it('should produce descriptionSnippet from description', async () => {
      const topic = createMockTopic({ description: 'A short description' });
      const qbMock = createMockQueryBuilder([topic], 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({});
      expect(result.items[0]).not.toHaveProperty('description');
      expect(result.items[0].descriptionSnippet).toBe('A short description');
    });

    it('should truncate long description to 200 characters', async () => {
      const longDesc = 'x'.repeat(300);
      const topic = createMockTopic({ description: longDesc });
      const qbMock = createMockQueryBuilder([topic], 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({});
      expect(result.items[0].descriptionSnippet).toHaveLength(200);
      expect(result.items[0].descriptionSnippet).toBe(longDesc.slice(0, 200));
    });

    it('should return null descriptionSnippet when description is null', async () => {
      const topic = createMockTopic({ description: null });
      const qbMock = createMockQueryBuilder([topic], 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({});
      expect(result.items[0].descriptionSnippet).toBeNull();
    });

    it('should filter by status', async () => {
      const items = [createMockTopic({ status: TopicStatus.CLOSED })];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({ status: 'closed' });

      expect(qbMock.andWhere).toHaveBeenCalledWith('topic.status = :status', { status: 'closed' });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).not.toHaveProperty('description');
      expect(result.items[0]).toHaveProperty('descriptionSnippet');
    });

    it('should filter by search query q', async () => {
      const items = [createMockTopic()];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({ q: 'test' });

      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(topic.title ILIKE :q OR topic.description ILIKE :q)',
        { q: '%test%' },
      );
      expect(result.items).toHaveLength(1);
    });

    it('should delegate to mine-only whitelist when query.mine is true (v1.70)', async () => {
      const items = [createMockTopic()];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);
      mockAccessQuery.getMyTopicIds = jest.fn().mockResolvedValue(['topic-1']);

      const actor = { id: 'user-1', type: ActorType.HUMAN };
      await service.findAll({ mine: true }, actor);

      expect(mockAccessQuery.getMyTopicIds).toHaveBeenCalledWith(actor);
      expect(mockAccessQuery.getAccessibleTopicIds).not.toHaveBeenCalled();
      expect(qbMock.andWhere).toHaveBeenCalledWith('topic.id IN (:...accessibleTopicIds)', {
        accessibleTopicIds: ['topic-1'],
      });
    });

    it('should ignore status filter when status is all', async () => {
      const items = [createMockTopic()];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      await service.findAll({ status: 'all' });

      expect(qbMock.andWhere).not.toHaveBeenCalledWith('topic.status = :status', expect.anything());
    });

    it('should handle empty results', async () => {
      const qbMock = createMockQueryBuilder([], 0);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);

      const result = await service.findAll({});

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

    it('should not add IN filter for admin actor', async () => {
      const items = [createMockTopic()];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);
      mockAccessQuery.getAccessibleTopicIds.mockResolvedValue(null);

      const adminActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      await service.findAll({}, adminActor);

      expect(mockAccessQuery.getAccessibleTopicIds).toHaveBeenCalledWith(adminActor);
      expect(qbMock.andWhere).not.toHaveBeenCalledWith(
        'topic.id IN (:...accessibleTopicIds)',
        expect.anything(),
      );
    });

    it('should add IN filter for non-admin actor', async () => {
      const items = [createMockTopic({ id: 'topic-1' })];
      const qbMock = createMockQueryBuilder(items, 1);
      mockTopicRepo.createQueryBuilder.mockReturnValue(qbMock);
      mockAccessQuery.getAccessibleTopicIds.mockResolvedValue(['topic-1']);

      const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };
      const result = await service.findAll({}, actor);

      expect(mockAccessQuery.getAccessibleTopicIds).toHaveBeenCalledWith(actor);
      expect(qbMock.andWhere).toHaveBeenCalledWith('topic.id IN (:...accessibleTopicIds)', {
        accessibleTopicIds: ['topic-1'],
      });
      expect(result.total).toBe(1);
      expect(result.items).toHaveLength(1);
    });

    it('should return empty pagination when accessible topic ids is empty', async () => {
      mockAccessQuery.getAccessibleTopicIds.mockResolvedValue([]);

      const actor = { id: 'user-1', type: ActorType.HUMAN, role: UserRole.EDITOR };
      const result = await service.findAll({ page: 1, pageSize: 20 }, actor);

      expect(mockTopicRepo.createQueryBuilder).not.toHaveBeenCalled();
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
  });

  describe('findOne', () => {
    it('should return a topic', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const result = await service.findById('topic-1');

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'topic-1' } });
      expect(result).toEqual(topic);
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.findById('not-found')).rejects.toThrow(NotFoundException);
      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'not-found' } });
    });
  });

  describe('create', () => {
    it('config.attachmentTtl 落 settings（M2 写入面①：create 合并点）', async () => {
      const createdTopic = createMockTopic({});
      const savedTopic = createMockTopic({ id: 'topic-new', settings: { attachmentTtl: '30d' } });
      mockTopicRepo.create.mockReturnValue(createdTopic);
      mockTopicRepo.save.mockResolvedValue(savedTopic);
      mockParticipantRepo.create.mockReturnValue(createMockParticipant({}));
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant({}));

      await service.create('user-1', ActorType.HUMAN, {
        title: 'TTL Topic',
        config: { attachmentTtl: '30d' },
      } as never);

      // create 的 settings 组装点（...restConfig 原样铺进 jsonb）
      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          settings: expect.objectContaining({ attachmentTtl: '30d' }),
        }),
      );
    });

    it('config 缺省 attachmentTtl → settings 不含该键（读取侧 fail-closed 兜底 7d，不显式落库）', async () => {
      const createdTopic = createMockTopic({});
      mockTopicRepo.create.mockReturnValue(createdTopic);
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ id: 'topic-new' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant({}));
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant({}));

      await service.create('user-1', ActorType.HUMAN, { title: 'No TTL Topic' } as never);

      const settings = (
        mockTopicRepo.create.mock.calls[0][0] as { settings: Record<string, unknown> }
      ).settings;
      expect(Object.hasOwn(settings, 'attachmentTtl')).toBe(false);
    });

    it('should create topic and add creator as participant', async () => {
      const dto = { title: 'New Topic', description: 'Desc', type: 'discussion' };
      const createdTopic = createMockTopic(dto);
      const savedTopic = createMockTopic({
        ...dto,
        id: 'topic-new',
        // visibility 走 settings jsonb（service 组装），插桩 newData 白名单断言用
        settings: { visibility: 'open' },
      });
      const createdParticipant = createMockParticipant({
        topicId: savedTopic.id,
        role: 'moderator',
      });
      const savedParticipant = createMockParticipant({
        topicId: savedTopic.id,
        role: 'moderator',
      });

      mockTopicRepo.create.mockReturnValue(createdTopic);
      mockTopicRepo.save.mockResolvedValue(savedTopic);
      mockParticipantRepo.create.mockReturnValue(createdParticipant);
      mockParticipantRepo.save.mockResolvedValue(savedParticipant);

      const result = await service.create('user-1', ActorType.HUMAN, dto);

      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: dto.title,
          description: dto.description,
          creatorId: 'user-1',
          creatorType: 'human',
          status: TopicStatus.ACTIVE,
          settings: expect.objectContaining({
            visibility: 'open',
          }),
        }),
      );
      expect(mockTopicRepo.save).toHaveBeenCalledWith(createdTopic);
      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: savedTopic.id,
        participantId: 'user-1',
        participantType: 'human',
        role: 'moderator',
        status: ParticipantStatus.ACTIVE,
        joinedAt: expect.any(Date), // creator 即 active，显式写 joinedAt
      });
      expect(mockParticipantRepo.save).toHaveBeenCalledWith(createdParticipant);
      // 审计（Phase 2）：create → CREATE + topic；actor=creator；newData 白名单
      expect(mockAuditService.log).toHaveBeenCalledWith({
        action: AuditAction.CREATE,
        entityType: 'topic',
        entityId: 'topic-new',
        actorId: 'user-1',
        newData: { topicId: 'topic-new', title: 'New Topic', visibility: 'open' },
        source: 'api',
      });
      expect(result).toEqual(savedTopic);
    });

    it('should not create invited row for creator when creatorId is in invitedAgentIds', async () => {
      // review 回归：creator 已是 moderator/active 行，invited 行 save upsert 会覆盖降级
      const dto = { title: 'New Topic', invitedAgentIds: ['user-1', 'agent-2'] };
      const savedTopic = createMockTopic({ id: 'topic-new' });

      mockTopicRepo.create.mockReturnValue(savedTopic);
      mockTopicRepo.save.mockResolvedValue(savedTopic);
      mockAgentRepo.findBy.mockResolvedValue([{ id: 'user-1' }, { id: 'agent-2' }] as any);
      mockParticipantRepo.create.mockImplementation((x) => x as TopicParticipant);
      mockParticipantRepo.save.mockResolvedValue({} as TopicParticipant);

      await service.create('user-1', ActorType.HUMAN, dto);

      // create 仅 2 次：creator moderator 行 + agent-2 invited 行（creator 被排除）
      expect(mockParticipantRepo.create).toHaveBeenCalledTimes(2);
      expect(mockParticipantRepo.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ participantId: 'user-1', role: 'moderator' }),
      );
      expect(mockParticipantRepo.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          participantId: 'agent-2',
          role: 'member',
          status: ParticipantStatus.INVITED,
        }),
      );
      // invited 行有意不写 joinedAt（语义：受邀时 NULL，激活时才写入）
      expect(mockParticipantRepo.create).toHaveBeenNthCalledWith(
        2,
        expect.not.objectContaining({ joinedAt: expect.anything() }),
      );
    });

    it('should throw AGENT_NOT_FOUND when invitedAgentIds contains non-existent agent', async () => {
      const dto = {
        title: 'New Topic',
        invitedAgentIds: ['agent-missing'],
      };
      mockTopicRepo.create.mockReturnValue(createMockTopic(dto));
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ ...dto, id: 'topic-new' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());
      // 统一批 A2.5：create 一刀切校验全部 id——存在性校验改走 assertActorUsable
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.create('user-1', ActorType.HUMAN, dto as any)).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.create('user-1', ActorType.HUMAN, dto as any)).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('create：invitedAgentIds 含已软删 agent → 4xx AGENT_NOT_FOUND（统一批 A2.5 规则 6）', async () => {
      const dto = {
        title: 'New Topic',
        invitedAgentIds: ['agent-deleted'],
      };
      mockTopicRepo.create.mockReturnValue(createMockTopic(dto));
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ ...dto, id: 'topic-new' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.create('user-1', ActorType.HUMAN, dto as any)).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
    });

    // ── kind / wakePolicy 装配（M2 阶段 1：设计 §5/§6） ──

    it('create：kind=roundtable 且未显式 wakePolicy → 缺省 mention（设计 §6 默认）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      const dto = { title: 'Roundtable Topic', config: { kind: TopicKind.ROUNDTABLE } };
      mockTopicRepo.create.mockReturnValue(createMockTopic(dto));
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ ...dto, id: 'topic-rt' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());

      await service.create('user-1', ActorType.HUMAN, dto);

      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'roundtable', // kind 落实体列
          settings: expect.objectContaining({ wakePolicy: 'mention' }),
        }),
      );
    });

    it('create：kind=roundtable 显式 wakePolicy=broadcast → 原样写入 settings', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      const dto = {
        title: 'Roundtable Topic',
        config: { kind: TopicKind.ROUNDTABLE, wakePolicy: WakePolicy.BROADCAST },
      };
      mockTopicRepo.create.mockReturnValue(createMockTopic(dto));
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ ...dto, id: 'topic-rt' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());

      await service.create('user-1', ActorType.HUMAN, dto);

      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'roundtable',
          settings: expect.objectContaining({ wakePolicy: 'broadcast' }),
        }),
      );
    });

    it('create：无 config.kind → kind=normal 缺省，settings 不写 wakePolicy（普通桌零感知）', async () => {
      const dto = { title: 'Normal Topic' };
      mockTopicRepo.create.mockReturnValue(createMockTopic(dto));
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ ...dto, id: 'topic-n' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());

      await service.create('user-1', ActorType.HUMAN, dto);

      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'normal',
          settings: expect.not.objectContaining({ wakePolicy: expect.anything() }),
        }),
      );
      // kind 是实体列，不允许混进 settings jsonb
      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.not.objectContaining({
          settings: expect.objectContaining({ kind: expect.anything() }),
        }),
      );
    });

    it('create：normal 桌显式 wakePolicy → 原样透传（配置原样存储语义，路由层不消费）', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      const dto = {
        title: 'Normal Topic',
        config: { wakePolicy: WakePolicy.BROADCAST },
      };
      mockTopicRepo.create.mockReturnValue(createMockTopic(dto));
      mockTopicRepo.save.mockResolvedValue(createMockTopic({ ...dto, id: 'topic-n' }));
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());

      await service.create('user-1', ActorType.HUMAN, dto);

      expect(mockTopicRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'normal',
          settings: expect.objectContaining({ wakePolicy: 'broadcast' }),
        }),
      );
    });

    // ── Idempotency: clientRequestId ──

    it('should create topic normally when clientRequestId is not provided (zero overhead)', async () => {
      const dto = { title: 'Normal Topic' } as any;
      const topic = createMockTopic({ title: 'Normal Topic' });
      mockTopicRepo.create.mockReturnValue(topic);
      mockTopicRepo.save.mockResolvedValue({ ...topic, id: 'topic-new-1' });
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());

      await service.create('user-1', ActorType.HUMAN, dto);

      // 事务不应被调用（无 clientRequestId）
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('should create topic with idempotency key and write idempotency record', async () => {
      const dto = { title: 'Idempotent Topic', clientRequestId: 'req-topic-001' } as any;
      const topic = createMockTopic({ id: 'topic-idem-1', title: 'Idempotent Topic' });
      mockTopicRepo.create.mockReturnValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      mockParticipantRepo.create.mockReturnValue(createMockParticipant());
      mockParticipantRepo.save.mockResolvedValue(createMockParticipant());
      mockIdempotencyRepo.save.mockResolvedValue({
        id: 'rec-1',
        actorId: 'user-1',
        clientRequestId: 'req-topic-001',
        entityType: 'topic',
        entityId: 'topic-idem-1',
      } as IdempotencyRecord);

      const result = await service.create('user-1', ActorType.HUMAN, dto);

      // 事务被调用
      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      // 幂等记录被写入
      expect(mockIdempotencyRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'user-1',
          clientRequestId: 'req-topic-001',
          entityType: 'topic',
          entityId: 'topic-idem-1',
        }),
      );
      // 返回无 idempotentReplay 标记
      expect(result).not.toHaveProperty('idempotentReplay');
    });

    it('should return existing topic with idempotentReplay on 23505 (replay)', async () => {
      const dto = { title: 'Replay Topic', clientRequestId: 'req-topic-002' } as any;

      // Transaction 抛出 23505
      const pgError = Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'uq_idempotency_actor_key',
      });
      mockDataSource.transaction.mockRejectedValueOnce(pgError);

      // idempotency record lookup
      mockIdempotencyRepo.findOne.mockResolvedValue({
        id: 'rec-2',
        actorId: 'user-1',
        clientRequestId: 'req-topic-002',
        entityType: 'topic',
        entityId: 'topic-existing-1',
      } as IdempotencyRecord);

      // findOne returns the existing topic
      const existingTopic = createMockTopic({ id: 'topic-existing-1', title: 'Existing Topic' });
      mockTopicRepo.findOne.mockResolvedValue(existingTopic);

      const result = await service.create('user-1', ActorType.HUMAN, dto);

      expect(result).toHaveProperty('idempotentReplay', true);
      expect(result.id).toBe('topic-existing-1');
    });

    it('should rethrow non-idempotency 23505 error for topic create', async () => {
      const dto = { title: 'Other Error Topic', clientRequestId: 'req-topic-003' } as any;

      const pgError = Object.assign(new Error('other unique violation'), {
        code: '23505',
        constraint: 'some_other_constraint',
      });
      mockDataSource.transaction.mockRejectedValueOnce(pgError);

      await expect(service.create('user-1', ActorType.HUMAN, dto)).rejects.toThrow(
        'other unique violation',
      );
    });
  });

  describe('update', () => {
    it('PATCH uses the status matrix before any participant edits', async () => {
      const topic = createMockTopic({ status: TopicStatus.ACTIVE });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      await expect(
        service.update('topic-1', { status: TopicStatus.OPEN, invitedAgentIds: ['agent-2'] }),
      ).rejects.toMatchObject({ status: 409, response: { code: ErrorCode.RESOURCE_CONFLICT } });
      expect(mockParticipantRepo.find).not.toHaveBeenCalled();
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
      expect(events.persist).not.toHaveBeenCalled();
    });

    it('emits a single transition for PATCH, no event for same status or content edit', async () => {
      const actor = { id: 'editor-1', type: ActorType.HUMAN };
      const topic = createMockTopic({ status: TopicStatus.ACTIVE });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      await service.update('topic-1', { status: TopicStatus.PAUSED }, actor);
      await service.update('topic-1', { status: TopicStatus.PAUSED, title: 'second' }, actor);
      await service.update('topic-1', { title: 'third' }, actor);
      expect(events.persist).toHaveBeenCalledWith(
        mockEntityManager,
        expect.objectContaining({
          actorId: actor.id,
          actorType: actor.type,
          payload: {
            topicId: topic.id,
            fromStatus: 'active',
            toStatus: 'paused',
            status: 'paused',
          },
        }),
      );
      expect(events.persist).toHaveBeenCalledTimes(1);
      expect(events.publish).toHaveBeenCalledTimes(1);
      expect(topic.title).toBe('third');
    });

    it('does not publish a failed status write', async () => {
      const topic = createMockTopic({ status: TopicStatus.ACTIVE });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      events.persist.mockRejectedValueOnce(new Error('event rejected'));
      await expect(service.changeStatus('topic-1', TopicStatus.ARCHIVED)).rejects.toThrow(
        'event rejected',
      );
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('should update and save a topic', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      const dto = { title: 'Updated Topic' };
      const result = await service.update('topic-1', dto);

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'topic-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(topic.title).toBe('Updated Topic');
      expect(mockTopicRepo.save).toHaveBeenCalledWith(topic);
      expect(result).toEqual(topic);
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.update('not-found', { title: 'X' })).rejects.toThrow(NotFoundException);
    });

    it('should throw ConflictException when topic is closed (终态 PATCH 409，review-0831 b916d7cc)', async () => {
      const topic = createMockTopic({ status: TopicStatus.CLOSED });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      await expect(service.update('topic-1', { title: 'X' })).rejects.toThrow(ConflictException);
      await expect(service.update('topic-1', { title: 'X' })).rejects.toMatchObject({
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
    });

    it('should throw ConflictException when topic is archived (终态 PATCH 409，review-0831 b916d7cc)', async () => {
      const topic = createMockTopic({ status: TopicStatus.ARCHIVED });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      await expect(service.update('topic-1', { title: 'X' })).rejects.toThrow(ConflictException);
      await expect(service.update('topic-1', { title: 'X' })).rejects.toMatchObject({
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
    });

    it('should throw AGENT_NOT_FOUND when invitedAgentIds contains new non-existent agent', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.find.mockResolvedValue([]); // 无存量参与者行 → agent-missing 属新增 id
      // 统一批 A2.5（R11）：update 只拦新增 id；新增 id 存在性校验走 assertActorUsable
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(
        service.update('topic-1', { invitedAgentIds: ['agent-missing'] }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.update('topic-1', { invitedAgentIds: ['agent-missing'] }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.AGENT_NOT_FOUND } });
    });

    // ── R11 对偶用例（统一批 A2.5）：update 是完整替换语义——存量 id 放行、新增 id 拦截 ──

    it('R11①：invitedAgentIds 含存量已删 agent（已在 participants 表，left 状态）→ 放行保存', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      mockParticipantRepo.find
        // 第一次：currentInvited（status='invited'）——不含 left 行
        .mockResolvedValueOnce([])
        // 第二次：existingRows（任意状态）——已删 agent 是 left 存量行
        .mockResolvedValueOnce([
          { participantId: 'agent-deleted', status: ParticipantStatus.LEFT },
        ] as TopicParticipant[]);

      await service.update('topic-1', { invitedAgentIds: ['agent-deleted'] });

      // 存量 id 跳过软删校验（未调用 assertActorUsable），topic 正常保存
      expect(mockActorProfileService.assertActorUsable).not.toHaveBeenCalled();
      expect(mockTopicRepo.save).toHaveBeenCalledWith(topic);
    });

    it('R11②：invitedAgentIds 含新增已删 agent（participants 表无行）→ 4xx AGENT_NOT_FOUND', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.find.mockResolvedValue([]); // 无存量行
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(
        service.update('topic-1', { invitedAgentIds: ['agent-deleted'] }),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      // 校验失败不得落任何 invited 行
      expect(mockParticipantRepo.create).not.toHaveBeenCalled();
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
    });

    it('should not downgrade existing active/left participants when invitedAgentIds includes them', async () => {
      // review 回归：save 按 PK upsert，toAdd 不排除已有行会把 active/left 覆盖降级为 invited
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      mockParticipantRepo.find
        // 第一次调用：currentInvited（status='invited'）
        .mockResolvedValueOnce([
          {
            topicId: 'topic-1',
            participantId: 'agent-invited',
            status: ParticipantStatus.INVITED,
          } as TopicParticipant,
        ])
        // 第二次调用：existingRows（任意状态）
        .mockResolvedValueOnce([
          { participantId: 'agent-active' },
          { participantId: 'agent-left' },
          { participantId: 'agent-invited' },
        ] as TopicParticipant[]);
      mockParticipantRepo.create.mockImplementation((x) => x as TopicParticipant);
      mockParticipantRepo.save.mockResolvedValue({} as TopicParticipant);

      await service.update('topic-1', {
        invitedAgentIds: ['agent-active', 'agent-left', 'agent-new'],
      });

      // 仅 agent-new 被插入 invited 行；active/left 行不被覆盖
      expect(mockParticipantRepo.create).toHaveBeenCalledTimes(1);
      expect(mockParticipantRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          participantId: 'agent-new',
          status: ParticipantStatus.INVITED,
        }),
      );
      // agent-invited 不在新集合 → 其 invited 行被移除
      expect(mockParticipantRepo.delete).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: In(['agent-invited']),
        status: ParticipantStatus.INVITED,
      });
      // 统一批 A2.5（R11）：存量 id（active/left）跳过软删校验，仅新增 id 走 assertActorUsable
      expect(mockActorProfileService.assertActorUsable).toHaveBeenCalledTimes(1);
      expect(mockActorProfileService.assertActorUsable).toHaveBeenCalledWith(
        'agent-new',
        mockEntityManager,
      );
    });

    it('v1.69 D3：update invitedAgentIds 新建 invited 行 → 受邀时刻游标初始化', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      mockParticipantRepo.find
        .mockResolvedValueOnce([]) // currentInvited
        .mockResolvedValueOnce([]); // existingRows
      mockParticipantRepo.create.mockImplementation((x) => x as TopicParticipant);
      mockParticipantRepo.save.mockResolvedValue({} as TopicParticipant);
      mockMessageRepo.findOne.mockResolvedValue({ id: 'msg-latest' } as Message);

      await service.update('topic-1', { invitedAgentIds: ['agent-new'] });

      expect(mockParticipantRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          participantId: 'agent-new',
          status: ParticipantStatus.INVITED,
          lastReadMessageId: 'msg-latest',
        }),
      );
    });

    it('update：config.kind 忽略（创建后不可变），config.wakePolicy 合并进 settings', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      // kind 不可变语义：normal↔roundtable 互转在 M2 推迟清单，update 收到的 kind
      // 一律丢弃——存量 seat 归属与会话层规则开关都依赖创建时的 kind
      const topic = createMockTopic({ kind: TopicKind.ROUNDTABLE });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      await service.update('topic-1', {
        config: { kind: TopicKind.NORMAL, wakePolicy: WakePolicy.BROADCAST },
      });

      expect(topic.kind).toBe('roundtable'); // entity kind 未被改写
      expect(topic.settings).toMatchObject({ wakePolicy: 'broadcast' });
      expect(topic.settings).not.toHaveProperty('kind'); // kind 不进 settings
    });

    it('preserves an existing private setting and accepts only explicit edits to it', async () => {
      const topic = createMockTopic({
        settings: { visibility: Visibility.PRIVATE, autoArchive: true, maxRoundsWithoutHuman: 0 },
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);
      await service.update('topic-1', {
        config: { visibility: undefined, autoArchive: undefined, moderationEnabled: false },
      });
      expect(topic.settings).toMatchObject({
        visibility: Visibility.PRIVATE,
        autoArchive: true,
        moderationEnabled: false,
        maxRoundsWithoutHuman: 0,
      });
      await service.update('topic-1', {
        visibility: Visibility.OPEN,
        config: { visibility: Visibility.PRIVATE, autoArchive: false },
      });
      expect(topic.settings).toMatchObject({ visibility: Visibility.OPEN, autoArchive: false });
    });

    it('update：config.attachmentTtl 合并进 settings（M2 写入面②：update 合并点）', async () => {
      const topic = createMockTopic({ settings: { visibility: 'open' } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      await service.update('topic-1', { config: { attachmentTtl: '1d' } });

      expect(topic.settings).toMatchObject({ visibility: 'open', attachmentTtl: '1d' });
      expect(mockTopicRepo.save).toHaveBeenCalledWith(topic);
    });

    it('update：改 attachmentTtl 只改设置本身，不触任何附件行（事后修改不追溯，§1.1）', async () => {
      const topic = createMockTopic({ settings: {} });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      await service.update('topic-1', { config: { attachmentTtl: 'never' } });

      expect(topic.settings.attachmentTtl).toBe('never');
      // 不写附件表：TTL 冻结在上传时刻，存量行 expires_at 不受影响
      expect(mockAttachmentRepo.update).not.toHaveBeenCalled();
      expect(mockAttachmentRepo.save).not.toHaveBeenCalled();
      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      expect(mockEntityManager.getRepository).not.toHaveBeenCalledWith(Attachment);
      expect(mockEntityManager.createQueryBuilder).not.toHaveBeenCalled();
      expect(events.persist).not.toHaveBeenCalled();
    });

    it('update：仅改 wakePolicy（无 kind）→ settings 合并，kind 不动', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      const topic = createMockTopic({ kind: TopicKind.ROUNDTABLE });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      await service.update('topic-1', { config: { wakePolicy: WakePolicy.MENTION } });

      expect(topic.kind).toBe('roundtable');
      expect(topic.settings).toMatchObject({ wakePolicy: 'mention' });
    });
  });

  describe('remove', () => {
    it('should soft remove a topic（事务内）+ 连带软删附件（queryBuilder 显式 set deleted_at）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockCascadeQb.execute.mockResolvedValue({ affected: 3 });

      const result = await service.remove('topic-1', 'actor-1');

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'topic-1' } });
      // 事务内：topic 软删 + 附件批量软删（DeleteDateColumn 不自动处理，必须显式 set）
      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      expect(mockEntityManager.softRemove).toHaveBeenCalledWith(topic);
      expect(mockCascadeQb.update).toHaveBeenCalledWith(Attachment);
      expect(mockCascadeQb.set).toHaveBeenCalledWith({ deletedAt: expect.any(Function) });
      expect(mockCascadeQb.where).toHaveBeenCalledWith('topic_id = :id', { id: 'topic-1' });
      expect(mockCascadeQb.andWhere).toHaveBeenCalledWith('deleted_at IS NULL');
      expect(result).toBe(true);
    });

    it('连带软删 count>0 → 写一条汇总 audit（cascade_delete_attachments，含 topicId + count）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockCascadeQb.execute.mockResolvedValue({ affected: 5 });

      await service.remove('topic-1', 'actor-9');

      const entry = mockAuditService.log.mock.calls[0][0] as Record<string, unknown>;
      expect(entry.action).toBe(AuditAction.CASCADE_DELETE_ATTACHMENTS);
      expect(entry.action).toBe('cascade_delete_attachments');
      expect(entry.entityType).toBe('topic');
      expect(entry.entityId).toBe('topic-1');
      expect(entry.actorId).toBe('actor-9');
      expect(entry.newData).toEqual({ topicId: 'topic-1', count: 5 });
    });

    it('无附件（count=0）→ 不写汇总 audit（无附件事无留痕必要）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockCascadeQb.execute.mockResolvedValue({ affected: 0 });

      await service.remove('topic-1', 'actor-1');

      expect(mockAuditService.log).not.toHaveBeenCalled();
    });

    it('重复删除同一话题 → 404（**非幂等**，与 JSDoc 如实描述一致：findById 默认滤软删）', async () => {
      // 第二次 DELETE：行已软删 → findById 查不到 → 404·2000（不是 200 no-op）
      mockTopicRepo.findOne.mockResolvedValue(null);
      await expect(service.remove('topic-1', 'actor-1')).rejects.toMatchObject({
        response: { code: ErrorCode.TOPIC_NOT_FOUND },
      });
      expect(mockDataSource.transaction).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.remove('not-found')).rejects.toThrow(NotFoundException);
    });
  });

  describe('changeStatus', () => {
    it('should change topic status', async () => {
      const topic = createMockTopic({ status: TopicStatus.OPEN });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      const result = await service.changeStatus('topic-1', TopicStatus.CLOSED);

      expect(topic.status).toBe(TopicStatus.CLOSED);
      expect(mockTopicRepo.save).toHaveBeenCalledWith(topic);
      expect(result).toEqual(topic);
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.changeStatus('not-found', TopicStatus.CLOSED)).rejects.toThrow(
        NotFoundException,
      );
    });

    // ── 保守流转矩阵配置表（review-0831 任务 b916d7cc；铁律 #19 测试即文档）──
    // 矩阵定义见 topic.service.ts TOPIC_STATUS_TRANSITIONS。三张表 = 活文档：
    // 合法流转（目标态 ∈ 矩阵[当前态]）→ 200 + save；幂等重复（目标 == 当前）→ 200 no-op；
    // 非法流转（目标态 ∉ 矩阵[当前态]，含 archived 出边）→ 409 ConflictException。
    const LEGAL_TRANSITIONS: Array<[TopicStatus, TopicStatus]> = [
      // open 端点（目标 ACTIVE）：遗留 open 激活 / paused 激活（现状语义）/ closed 重开
      [TopicStatus.OPEN, TopicStatus.ACTIVE],
      [TopicStatus.PAUSED, TopicStatus.ACTIVE],
      [TopicStatus.CLOSED, TopicStatus.ACTIVE],
      // close 端点（目标 CLOSED）：open/active/paused 均可关闭
      [TopicStatus.OPEN, TopicStatus.CLOSED],
      [TopicStatus.ACTIVE, TopicStatus.CLOSED],
      [TopicStatus.PAUSED, TopicStatus.CLOSED],
      // pause 端点（目标 PAUSED）：active/open 可暂停（open 为现状语义保留）
      [TopicStatus.ACTIVE, TopicStatus.PAUSED],
      [TopicStatus.OPEN, TopicStatus.PAUSED],
      // archive 端点（目标 ARCHIVED）：任意非终态直接归档（现状语义保留，不强制先 close）
      [TopicStatus.OPEN, TopicStatus.ARCHIVED],
      [TopicStatus.ACTIVE, TopicStatus.ARCHIVED],
      [TopicStatus.PAUSED, TopicStatus.ARCHIVED],
      [TopicStatus.CLOSED, TopicStatus.ARCHIVED],
    ];
    const IDEMPOTENT_STATUSES: TopicStatus[] = [
      TopicStatus.OPEN,
      TopicStatus.ACTIVE,
      TopicStatus.PAUSED,
      TopicStatus.CLOSED,
      TopicStatus.ARCHIVED,
    ];
    const ILLEGAL_TRANSITIONS: Array<[TopicStatus, TopicStatus]> = [
      // archived 是绝对终态：无任何出边
      [TopicStatus.ARCHIVED, TopicStatus.ACTIVE],
      [TopicStatus.ARCHIVED, TopicStatus.OPEN],
      [TopicStatus.ARCHIVED, TopicStatus.PAUSED],
      [TopicStatus.ARCHIVED, TopicStatus.CLOSED],
      // closed 只能经 open 重开（→ active）或归档：不可 pause / 回 open
      [TopicStatus.CLOSED, TopicStatus.PAUSED],
      [TopicStatus.CLOSED, TopicStatus.OPEN],
      // 非 open 态不可回 open（open 不是可写目标态）
      [TopicStatus.PAUSED, TopicStatus.OPEN],
      [TopicStatus.ACTIVE, TopicStatus.OPEN],
    ];

    it.each(LEGAL_TRANSITIONS)('合法流转：%s -> %s → 仅产生一条事件', async (from, to) => {
      const topic = createMockTopic({ status: from });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      const result = await service.changeStatus('topic-1', to);

      expect(topic.status).toBe(to);
      expect(mockTopicRepo.save).toHaveBeenCalledWith(topic);
      expect(result).toEqual(topic);
      expect(events.persist).toHaveBeenCalledTimes(1);
      expect(events.persist).toHaveBeenCalledWith(
        mockEntityManager,
        expect.objectContaining({
          eventType: 'topic_status_change',
          topicId: topic.id,
          payload: { topicId: topic.id, fromStatus: from, toStatus: to, status: to },
        }),
      );
      expect(events.publish).toHaveBeenCalledTimes(1);
      expect(events.publish).toHaveBeenCalledWith({ id: 'event-1', cursor: '21' });
    });

    it.each(IDEMPOTENT_STATUSES)('幂等重复：%s -> %s → no-op（不落库不报错）', async (status) => {
      const topic = createMockTopic({ status });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const result = await service.changeStatus('topic-1', status);

      expect(result).toEqual(topic);
      expect(topic.status).toBe(status);
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
      expect(events.persist).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
    });

    it.each(ILLEGAL_TRANSITIONS)(
      '非法流转：%s -> %s → 409 ConflictException（RESOURCE_CONFLICT）',
      async (from, to) => {
        const topic = createMockTopic({ status: from });
        mockTopicRepo.findOne.mockResolvedValue(topic);

        await expect(service.changeStatus('topic-1', to)).rejects.toThrow(ConflictException);
        await expect(service.changeStatus('topic-1', to)).rejects.toMatchObject({
          response: { code: ErrorCode.RESOURCE_CONFLICT },
        });
        expect(mockTopicRepo.save).not.toHaveBeenCalled();
        expect(events.persist).not.toHaveBeenCalled();
        expect(events.publish).not.toHaveBeenCalled();
      },
    );
  });

  describe('join', () => {
    beforeEach(() => {
      mockEntityManager.query.mockResolvedValue([{ participant_id: 'inserted' }]);
    });

    it('should add new participant', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      const createdParticipant = createMockParticipant({
        participantId: 'user-2',
        role: 'member',
      });
      const savedParticipant = createMockParticipant({
        participantId: 'user-2',
        role: 'member',
      });
      mockParticipantRepo.create.mockReturnValue(createdParticipant);
      mockParticipantRepo.save.mockResolvedValue(savedParticipant);

      const result = await service.join('topic-1', 'user-2', ActorType.HUMAN);

      // 新行显式写 joinedAt（DB DEFAULT NOW() 已移除，active 行必须由应用写入）
      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: 'user-2',
        participantType: 'human',
        role: 'member',
        status: ParticipantStatus.ACTIVE,
        joinedAt: expect.any(Date),
      });
      expect(result).toEqual({
        topicId: 'topic-1',
        participantId: 'user-2',
        joinedAt: savedParticipant.joinedAt,
      });
      // 审计（Phase 2）：join → CREATE + topic_participant；actor 缺省=participantId（自己加入）
      expect(mockAuditService.log).toHaveBeenCalledWith({
        action: AuditAction.CREATE,
        entityType: 'topic_participant',
        entityId: 'user-2',
        actorId: 'user-2',
        newData: { topicId: 'topic-1', participantId: 'user-2' },
        source: 'api',
      });
    });

    it('should use operatorActorId when provided (invite-user, decision 8)', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockParticipantRepo.create.mockReturnValue(
        createMockParticipant({ participantId: 'user-9' }),
      );
      mockParticipantRepo.save.mockResolvedValue(
        createMockParticipant({ participantId: 'user-9' }),
      );

      await service.join('topic-1', 'user-9', ActorType.HUMAN, 'admin-1');

      // actor=操作者（admin），非被邀请者
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'user-9', actorId: 'admin-1' }),
      );
    });

    it('should reactivate existing participant', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      // left 行带历史 joinedAt（旧激活时间）
      const oldJoinedAt = new Date('2024-01-01T00:00:00Z');
      const existingParticipant = createMockParticipant({
        participantId: 'user-2',
        status: 'left',
        leftAt: new Date(),
        joinedAt: oldJoinedAt,
      });
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);

      const result = await service.join('topic-1', 'user-2', ActorType.HUMAN);

      // re-join 语义：joinedAt 刷新为本次激活时间（不再是 left 前的旧值）
      expect(existingParticipant.joinedAt).toBeInstanceOf(Date);
      expect(existingParticipant.joinedAt!.getTime()).toBeGreaterThan(oldJoinedAt.getTime());
      // F1：定点 UPDATE（不是整行 save）——载荷只含本次激活改动的列。
      // lastReadMessageId 在 SET 里是因为原游标为 null（激活时初始化，v1.69 D2 语义）。
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'user-2' },
        ['status', 'leftAt', 'joinedAt', 'lastReadMessageId'],
      );
      expect(payload.status).toBe(ParticipantStatus.ACTIVE);
      expect(payload.leftAt).toBeNull();
      expect(payload.joinedAt).toBe(existingParticipant.joinedAt);
      // role 不在 SET 里：invited/left 行激活不改角色（v1.40 语义）
      expect(payload).not.toHaveProperty('role');
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        topicId: 'topic-1',
        participantId: 'user-2',
        joinedAt: existingParticipant.joinedAt,
      });
    });

    it('should refresh joinedAt when invited participant joins', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      // invited 行 joined_at 应为 NULL（v1.40 语义：受邀时不记录加入时间）
      const invitedParticipant = createMockParticipant({
        participantId: 'agent-2',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
        joinedAt: null,
      });
      mockParticipantRepo.findOne.mockResolvedValue(invitedParticipant);

      await service.join('topic-1', 'agent-2', ActorType.AGENT);

      // 激活时写入 joinedAt（F1：定点 UPDATE 载荷）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-2' },
        ['status', 'leftAt', 'joinedAt', 'lastReadMessageId'],
      );
      expect(payload.status).toBe(ParticipantStatus.ACTIVE);
      expect(payload.joinedAt).toBeInstanceOf(Date);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('v1.69 D2：新行 join → 游标初始化为当前最新消息（未读=加入后增量）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const createdParticipant = createMockParticipant({ participantId: 'user-2', role: 'member' });
      mockParticipantRepo.create.mockReturnValue(createdParticipant);
      mockParticipantRepo.save.mockResolvedValue(createdParticipant);
      mockMessageRepo.findOne.mockResolvedValue({ id: 'msg-latest' } as Message);

      await service.join('topic-1', 'user-2', ActorType.HUMAN);

      // 全序 (created_at DESC, id DESC) LIMIT 1 取锚点
      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { topicId: 'topic-1' },
        order: { createdAt: 'DESC', id: 'DESC' },
        select: ['id'],
      });
      expect(mockEntityManager.query).toHaveBeenCalledWith(
        expect.stringContaining('ON CONFLICT (topic_id, participant_id) DO NOTHING'),
        ['topic-1', 'user-2', 'member', 'active', expect.any(Date), 'msg-latest'],
      );
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('v1.69 D2：invited 行激活时游标为 null → 同步初始化', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const invitedParticipant = createMockParticipant({
        participantId: 'agent-2',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
        joinedAt: null,
        lastReadMessageId: null,
      });
      mockParticipantRepo.findOne.mockResolvedValue(invitedParticipant);
      mockMessageRepo.findOne.mockResolvedValue({ id: 'msg-latest' } as Message);

      await service.join('topic-1', 'agent-2', ActorType.AGENT);

      // 游标原本为 null → 本次激活初始化（进 SET 子句）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-2' },
        ['status', 'leftAt', 'joinedAt', 'lastReadMessageId'],
      );
      expect(payload.lastReadMessageId).toBe('msg-latest');
    });

    it('v1.69 D2：re-join 保留非 null 游标（离开期间消息仍计未读）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const existingParticipant = createMockParticipant({
        participantId: 'user-2',
        status: ParticipantStatus.LEFT,
        leftAt: new Date(),
        lastReadMessageId: 'msg-before-left',
      });
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);

      await service.join('topic-1', 'user-2', ActorType.HUMAN);

      // 游标非 null → 不查最新消息、不覆盖
      expect(mockMessageRepo.findOne).not.toHaveBeenCalled();
      // F1 加固（与 D9 同类）：游标非 null 时该列**不进 SET 子句**——若把读到的旧值写回去，
      // 并发的 markAsRead 推进会被这次 join 回滚（read-modify-write 面）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'user-2' },
        ['status', 'leftAt', 'joinedAt'],
      );
      expect(payload).not.toHaveProperty('lastReadMessageId');
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when topic is closed', async () => {
      const topic = createMockTopic({ status: TopicStatus.CLOSED });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      await expect(service.join('topic-1', 'user-2', ActorType.HUMAN)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.join('not-found', 'user-2', ActorType.HUMAN)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('leave', () => {
    it('should mark participant as inactive', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const participant = createMockParticipant({ participantId: 'user-2' });
      mockParticipantRepo.findOne.mockResolvedValue(participant);

      const result = await service.leave('topic-1', 'user-2', ActorType.HUMAN);

      // F1：定点 UPDATE 只写 status + leftAt；游标/角色/joinedAt 一律不动
      // （游标保留 = 离开期间消息仍计未读，v1.69 D2 语义）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'user-2' },
        ['status', 'leftAt'],
      );
      expect(payload.status).toBe(ParticipantStatus.LEFT);
      expect(payload.leftAt).toBeInstanceOf(Date);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        topicId: 'topic-1',
        participantId: 'user-2',
        leftAt: payload.leftAt,
      });
    });

    it('should throw ForbiddenException when participant not in topic', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      await expect(service.leave('topic-1', 'user-2', ActorType.HUMAN)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.leave('not-found', 'user-2', ActorType.HUMAN)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('getMessages', () => {
    it('should return messages with sender info and pagination', async () => {
      const msg1 = createMockMessage({
        id: 'msg-1',
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const msg2 = createMockMessage({
        id: 'msg-2',
        senderId: 'agent-1',
        senderType: ActorType.AGENT,
      });
      // mock DESC 排序结果 [msg-2, msg-1]，reverse 后 [msg-1, msg-2]
      const qbMock = createMockQueryBuilder([msg2, msg1], 2);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: 'https://example.com/alice.png' } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot-1', avatarUrl: 'https://example.com/bot.png' } as Agent,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });

      expect(mockMessageRepo.createQueryBuilder).toHaveBeenCalledWith('message');
      expect(qbMock.where).toHaveBeenCalledWith('message.topic_id = :topicId', {
        topicId: 'topic-1',
      });
      expect(qbMock.andWhere).toHaveBeenCalledWith('message.deleted_at IS NULL');
      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'DESC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'DESC');
      expect(qbMock.take).toHaveBeenCalledWith(20);
      expect(mockUserRepo.findBy).toHaveBeenCalledWith(
        expect.objectContaining({ id: In(['user-1']) }),
      );
      expect(mockAgentRepo.findBy).toHaveBeenCalledWith(
        expect.objectContaining({ id: In(['agent-1']) }),
      );

      expect(result.messages).toHaveLength(2);
      expect(result.messages[0]).toMatchObject({
        id: 'msg-1',
        senderType: 'human',
        senderName: 'Alice',
        senderAvatar: 'https://example.com/alice.png',
        type: 'chat',
      });
      expect(result.messages[1]).toMatchObject({
        id: 'msg-2',
        senderType: 'agent',
        senderName: 'Bot-1',
        senderAvatar: 'https://example.com/bot.png',
        type: 'chat',
      });
      expect(result.nextCursor).toBe('msg-1');
      expect(result.hasMore).toBe(false);
    });

    it('软删 agent 消息：真名保留 + senderType=agent + deletedAt 非空（统一批契约，原归 System 行为变更）', async () => {
      const msg = createMockMessage({
        id: 'msg-1',
        senderId: 'agent-1',
        senderType: ActorType.AGENT,
      });
      const qbMock = createMockQueryBuilder([msg], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );
      // 软删 agent：actors 行带 deletedAt（withDeleted 语义经 mock 透传）
      mockActorRepo.find.mockResolvedValueOnce([
        {
          id: 'agent-1',
          type: ActorType.AGENT,
          deletedAt: new Date('2024-06-01T00:00:00Z'),
        } as Actor,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot-1', avatarUrl: null } as Agent,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });

      expect(result.messages[0]).toMatchObject({
        senderId: 'agent-1',
        senderType: 'agent',
        senderName: 'Bot-1',
        deletedAt: '2024-06-01T00:00:00.000Z',
      });
    });

    it('软删 user 消息：真名保留 + senderType=human + deletedAt 非空', async () => {
      const msg = createMockMessage({
        id: 'msg-1',
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const qbMock = createMockQueryBuilder([msg], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );
      mockActorRepo.find.mockResolvedValueOnce([
        {
          id: 'user-1',
          type: ActorType.HUMAN,
          deletedAt: new Date('2024-07-01T00:00:00Z'),
        } as Actor,
      ]);
      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });

      expect(result.messages[0]).toMatchObject({
        senderId: 'user-1',
        senderType: 'human',
        senderName: 'Alice',
        deletedAt: '2024-07-01T00:00:00.000Z',
      });
    });

    it('should passthrough seatLabel on history messages (metadata.seatLabel single key only)', async () => {
      // 圆桌座位发言：metadata.seatLabel 透传为 seatLabel，其余 metadata 键不透
      // （隐私/体积，设计 docs/modules/roundtable-design.md §6/§7；历史加载路径 = mapToMessageDtos）
      const msgWithSeat = createMockMessage({
        id: 'msg-1',
        senderId: 'agent-1',
        senderType: ActorType.AGENT,
        metadata: { seatLabel: 'kimi-1', internalNote: 'must-not-leak' },
      });
      const msgWithoutSeat = createMockMessage({
        id: 'msg-2',
        senderId: 'agent-2',
        senderType: ActorType.AGENT,
        metadata: {},
      });
      const qbMock = createMockQueryBuilder([msgWithSeat, msgWithoutSeat], 2);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot-1', avatarUrl: null } as Agent,
        { id: 'agent-2', name: 'Bot-2', avatarUrl: null } as Agent,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });

      // 默认 reverse 模式（DESC 取数后 reverse 为正序）：qb 按 DESC 返回
      // [msg-1(带 seat), msg-2]，reverse 后 messages[1] 才是 msg-1
      expect(result.messages[1]).toMatchObject({ seatLabel: 'kimi-1' });
      expect(result.messages[1]).not.toHaveProperty('metadata');
      expect(result.messages[0]).not.toHaveProperty('seatLabel');
    });

    it('attachments 投影恒存在（mapToMessageDtos/P1）：有索引→全字段+contentUrl；无索引→[]；垃圾键→防御过滤', async () => {
      // 合法索引：sizeBytes 兼容 number 与 bigint-string 双形态（读库实体 jsonb 保真）
      const msgValid = createMockMessage({
        id: 'msg-a',
        senderId: 'agent-1',
        senderType: ActorType.AGENT,
        metadata: {
          attachments: [
            { id: 'att-1', originalName: '图.png', mimeType: 'image/png', sizeBytes: 2048 },
            {
              id: 'att-2',
              originalName: 'doc.pdf',
              mimeType: 'application/pdf',
              sizeBytes: '5120',
            },
          ],
        },
      });
      // 无索引：恒存在 []，不泄露 metadata 键
      const msgNone = createMockMessage({
        id: 'msg-b',
        senderId: 'agent-2',
        senderType: ActorType.AGENT,
        metadata: { internalNote: 'must-not-leak' },
      });
      // 垃圾键攻击矩阵：非数组 / 缺 id / NaN sizeBytes / 非 string originalName·mimeType
      const msgGarbage = createMockMessage({
        id: 'msg-c',
        senderId: 'agent-3',
        senderType: ActorType.AGENT,
        metadata: {
          attachments: [
            'not-an-object',
            { originalName: 'no-id.png', mimeType: 'image/png', sizeBytes: 1 },
            {
              id: 'att-nan',
              originalName: 'nan.bin',
              mimeType: 'application/octet-stream',
              sizeBytes: NaN,
            },
            { id: 'att-num', originalName: 42, mimeType: 'image/png', sizeBytes: 1 },
            { id: 'att-mime', originalName: 'x.bin', mimeType: 42, sizeBytes: 1 },
          ],
        },
      });
      const qbMock = createMockQueryBuilder([msgValid, msgNone, msgGarbage], 3);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot-1', avatarUrl: null } as Agent,
        { id: 'agent-2', name: 'Bot-2', avatarUrl: null } as Agent,
        { id: 'agent-3', name: 'Bot-3', avatarUrl: null } as Agent,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });
      const byId = new Map(result.messages.map((m) => [m.id, m]));

      // 有索引 → 全字段命中（含 expiresAt/expired/clientMimeType 三新键），
      // sizeBytes 归一 number，contentUrl 由 buildContentUrl 派生
      expect(byId.get('msg-a')!.attachments).toEqual([
        {
          id: 'att-1',
          originalName: '图.png',
          mimeType: 'image/png',
          clientMimeType: null, // 索引缺键（存量）→ null
          sizeBytes: 2048,
          expiresAt: null, // 索引缺键（存量）→ null = 永久
          expired: false,
          contentUrl: '/api/v1/attachments/att-1/content',
        },
        {
          id: 'att-2',
          originalName: 'doc.pdf',
          mimeType: 'application/pdf',
          clientMimeType: null,
          sizeBytes: 5120,
          expiresAt: null,
          expired: false,
          contentUrl: '/api/v1/attachments/att-2/content',
        },
      ]);
      // 无索引 → 恒存在 []
      expect(byId.get('msg-b')!.attachments).toEqual([]);
      // 垃圾键全丢弃 → []
      expect(byId.get('msg-c')!.attachments).toEqual([]);
      // 不泄露 metadata（隐私/体积）
      for (const m of result.messages) expect(m).not.toHaveProperty('metadata');
    });

    it('attachments 投影：hasThumbnail 严格 === true 才带第 6 键，其余（false/缺键/非布尔）字面缺键且绝不 null/空串', async () => {
      const mkMsg = (id: string, entry: Record<string, unknown>) =>
        createMockMessage({
          id,
          senderId: 'agent-1',
          senderType: ActorType.AGENT,
          metadata: { attachments: [entry] },
        });
      const base = { originalName: '图.png', mimeType: 'image/png', sizeBytes: 2048 };
      const qbMock = createMockQueryBuilder(
        [
          mkMsg('msg-thumb-true', { id: 'att-true', ...base, hasThumbnail: true }),
          mkMsg('msg-thumb-false', { id: 'att-false', ...base, hasThumbnail: false }),
          mkMsg('msg-thumb-missing', { id: 'att-missing', ...base }), // P1 存量索引（无该键）
          mkMsg('msg-thumb-junk', { id: 'att-junk', ...base, hasThumbnail: 'true' }), // 脏值
        ],
        4,
      );
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot-1', avatarUrl: null } as Agent,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });
      const byId = new Map(result.messages.map((m) => [m.id, m]));
      const entryOf = (id: string): Record<string, unknown> =>
        (byId.get(id)!.attachments as unknown as Array<Record<string, unknown>>)[0];

      // 唯一出现条件：hasThumbnail === true → 条件末键
      const withThumb = entryOf('msg-thumb-true');
      expect(withThumb.thumbnailContentUrl).toBe('/api/v1/attachments/att-true/thumbnail');
      // 同一条目仍是全字段 + 条件键（hasThumbnail 自身 strip，不透传——存储态不外泄）
      expect(Object.keys(withThumb).sort()).toEqual(
        [
          'clientMimeType',
          'contentUrl',
          'expired',
          'expiresAt',
          'id',
          'mimeType',
          'originalName',
          'sizeBytes',
          'thumbnailContentUrl',
        ].sort(),
      );

      for (const id of ['msg-thumb-false', 'msg-thumb-missing', 'msg-thumb-junk']) {
        const entry = entryOf(id);
        // 缺席语义：字面缺键（Object.hasOwn === false），且绝不为 null/空串
        expect(Object.hasOwn(entry, 'thumbnailContentUrl')).toBe(false);
        expect(entry.thumbnailContentUrl).toBeUndefined();
        expect(Object.hasOwn(entry, 'hasThumbnail')).toBe(false); // strip
      }
    });

    it('attachments 投影：expiresAt/expired 边界（null / 未来 / 刚过 1s / 索引缺键 / 脏串）', async () => {
      const mkMsg = (id: string, entry: Record<string, unknown>) =>
        createMockMessage({
          id,
          senderId: 'agent-1',
          senderType: ActorType.AGENT,
          metadata: { attachments: [entry] },
        });
      const base = { originalName: 'f.bin', mimeType: 'application/octet-stream', sizeBytes: 10 };
      const past = new Date(Date.now() - 1000).toISOString();
      const future = new Date(Date.now() + 3600_000).toISOString();
      const qbMock = createMockQueryBuilder(
        [
          mkMsg('msg-null', { id: 'att-null', ...base, expiresAt: null }),
          mkMsg('msg-future', { id: 'att-future', ...base, expiresAt: future }),
          mkMsg('msg-past', { id: 'att-past', ...base, expiresAt: past }),
          mkMsg('msg-missing', { id: 'att-missing', ...base }), // 存量索引缺键
          mkMsg('msg-junk', { id: 'att-junk', ...base, expiresAt: 'not-a-date' }),
        ],
        5,
      );
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot-1', avatarUrl: null } as Agent,
      ]);

      const result = await service.getMessages('topic-1', { limit: 20 });
      const byId = new Map(result.messages.map((m) => [m.id, m]));
      const attOf = (id: string) => byId.get(id)!.attachments[0];

      // null = 永久
      expect(attOf('msg-null')).toMatchObject({ expiresAt: null, expired: false });
      // 未到期
      expect(attOf('msg-future')).toMatchObject({ expiresAt: future, expired: false });
      // 刚过 1s → 过期（墓碑）
      expect(attOf('msg-past')).toMatchObject({ expiresAt: past, expired: true });
      // 存量索引缺键 → null + 未过期（不追溯）
      expect(attOf('msg-missing')).toMatchObject({ expiresAt: null, expired: false });
      // 脏串 → expiresAt 原样透出（展示），但不判过期（宁可可下载，不因脏数据置灰）
      expect(attOf('msg-junk')).toMatchObject({ expiresAt: 'not-a-date', expired: false });
      // expired 是响应时纯函数：不入索引（索引内 hasThumbnail 之外的字段不出现）
    });

    it('should handle empty results', async () => {
      const qbMock = createMockQueryBuilder([], 0);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      const result = await service.getMessages('topic-1', { limit: 20 });

      expect(result.messages).toEqual([]);
      expect(result.nextCursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('should apply after cursor filter', async () => {
      const afterId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: afterId }));

      const msg2 = createMockMessage({ id: 'msg-2', content: 'After message' });
      const qbMock = createMockQueryBuilder([msg2], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { after: afterId, limit: 20 });

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: afterId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :afterId)',
        { afterId },
      );
      expect(result.messages).toHaveLength(1);
      expect(result.hasMore).toBe(false);
    });

    it('should map system sender to System name and no avatar', async () => {
      const msgSys = createMockMessage({
        id: 'msg-sys',
        senderId: 'system',
        senderType: ActorType.SYSTEM,
      });
      const qbMock = createMockQueryBuilder([msgSys], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { limit: 20 });

      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'DESC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'DESC');
      expect(result.messages[0]).toMatchObject({
        senderType: 'system',
        senderName: 'System',
        senderAvatar: null,
      });
    });

    it('should ignore deprecated senderType query param and filter only by senderId', async () => {
      const msg = createMockMessage({
        id: 'msg-1',
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const qbMock = createMockQueryBuilder([msg], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      await service.getMessages('topic-1', {
        senderId: 'user-1',
        senderType: 'agent',
      } as unknown as Parameters<typeof service.getMessages>[1]);

      expect(qbMock.andWhere).toHaveBeenCalledWith('message.sender_id = :senderId', {
        senderId: 'user-1',
      });
      expect(qbMock.andWhere).not.toHaveBeenCalledWith(
        expect.stringContaining('sender_type'),
        expect.anything(),
      );
    });

    it('should return latest messages by default (DESC then reversed)', async () => {
      const msg3 = createMockMessage({ id: 'msg-3', createdAt: new Date('2024-01-01T00:00:03Z') });
      const msg4 = createMockMessage({ id: 'msg-4', createdAt: new Date('2024-01-01T00:00:04Z') });
      const msg5 = createMockMessage({ id: 'msg-5', createdAt: new Date('2024-01-01T00:00:05Z') });

      // DESC 排序后取前 3 条 = [msg-5, msg-4, msg-3]
      const qbMock = createMockQueryBuilder([msg5, msg4, msg3], 5);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { limit: 3 });

      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'DESC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'DESC');
      expect(result.messages).toHaveLength(3);
      // reverse 后应为正序 [msg-3, msg-4, msg-5]
      expect(result.messages[0].id).toBe('msg-3');
      expect(result.messages[1].id).toBe('msg-4');
      expect(result.messages[2].id).toBe('msg-5');
      // reverse 模式下 nextCursor 是最旧的消息 id
      expect(result.nextCursor).toBe('msg-3');
      expect(result.hasMore).toBe(true); // 5 > 3
    });

    it('should apply before cursor filter', async () => {
      const beforeId = '55555555-5555-5555-5555-555555555555';
      mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: beforeId }));

      const msg1 = createMockMessage({ id: 'msg-1', createdAt: new Date('2024-01-01T00:00:01Z') });
      const msg2 = createMockMessage({ id: 'msg-2', createdAt: new Date('2024-01-01T00:00:02Z') });

      const qbMock = createMockQueryBuilder([msg2, msg1], 4);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { before: beforeId, limit: 2 });

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: beforeId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) < (SELECT am.created_at, am.id FROM messages am WHERE am.id = :beforeId)',
        { beforeId },
      );
      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'DESC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'DESC');
      // reverse 后 [msg-1, msg-2]
      expect(result.messages[0].id).toBe('msg-1');
      expect(result.messages[1].id).toBe('msg-2');
      expect(result.nextCursor).toBe('msg-1');
      expect(result.hasMore).toBe(true); // 4 > 2
    });

    it('should throw NotFoundException when before message not found or belongs to another topic', async () => {
      mockMessageRepo.findOne.mockResolvedValue(null);

      const nonexistentId = '00000000-0000-0000-0000-000000000000';
      await expect(
        service.getMessages('topic-1', { before: nonexistentId, limit: 20 }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.getMessages('topic-1', { before: nonexistentId, limit: 20 }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_MESSAGE_NOT_FOUND } });
      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: nonexistentId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
    });

    it('should apply since timestamp filter', async () => {
      const sinceDate = new Date('2024-01-01T12:00:00Z');
      const msg1 = createMockMessage({
        id: 'msg-1',
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const qbMock = createMockQueryBuilder([msg1], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', {
        since: '2024-01-01T12:00:00Z',
        limit: 20,
      });

      expect(qbMock.andWhere).toHaveBeenCalledWith('message.created_at > :sinceDate', {
        sinceDate,
      });
      expect(result.messages).toHaveLength(1);
    });

    it('should apply both after and since filters together', async () => {
      const sinceDate = new Date('2024-01-01T12:00:00Z');
      const afterId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: afterId }));

      const msg1 = createMockMessage({
        id: 'msg-1',
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const qbMock = createMockQueryBuilder([msg1], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', {
        after: afterId,
        since: '2024-01-01T12:00:00Z',
        limit: 20,
      });

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: afterId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :afterId)',
        { afterId },
      );
      expect(qbMock.andWhere).toHaveBeenCalledWith('message.created_at > :sinceDate', {
        sinceDate,
      });
      expect(result.messages).toHaveLength(1);
    });

    it('should ignore invalid since format', async () => {
      const msg1 = createMockMessage({
        id: 'msg-1',
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const qbMock = createMockQueryBuilder([msg1], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { since: 'not-a-date', limit: 20 });

      // since 是 invalid 日期，不应该调用 created_at > sinceDate
      const sinceCalls = qbMock.andWhere.mock.calls.filter(
        (call: unknown[]) => call[0] === 'message.created_at > :sinceDate',
      );
      expect(sinceCalls).toHaveLength(0);
      expect(result.messages).toHaveLength(1);
    });

    it('should include start message and messages after it', async () => {
      const startId = '22222222-2222-2222-2222-222222222222';
      mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: startId }));

      const startMsg = createMockMessage({
        id: startId,
        createdAt: new Date('2024-01-01T00:00:02Z'),
      });
      const afterMsg = createMockMessage({
        id: 'msg-3',
        createdAt: new Date('2024-01-01T00:00:03Z'),
      });
      const qbMock = createMockQueryBuilder([startMsg, afterMsg], 2);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { start: startId, limit: 2 });

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: startId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) >= (SELECT am.created_at, am.id FROM messages am WHERE am.id = :startId)',
        { startId },
      );
      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'ASC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'ASC');
      expect(result.messages).toHaveLength(2);
      expect(result.messages[0].id).toBe(startId);
      expect(result.messages[1].id).toBe('msg-3');
      expect(result.nextCursor).toBe('msg-3');
    });

    it('should return only start message when limit is 1', async () => {
      const startId = '22222222-2222-2222-2222-222222222222';
      const startMsg = createMockMessage({
        id: startId,
        createdAt: new Date('2024-01-01T00:00:02Z'),
      });
      mockMessageRepo.findOne.mockResolvedValue(startMsg);

      const qbMock = createMockQueryBuilder([startMsg], 1);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { start: startId, limit: 1 });

      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].id).toBe(startId);
      expect(result.hasMore).toBe(false);
    });

    it('should throw NotFoundException when start message does not exist', async () => {
      mockMessageRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getMessages('topic-1', {
          start: '22222222-2222-2222-2222-222222222222',
          limit: 20,
        }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.getMessages('topic-1', {
          start: '22222222-2222-2222-2222-222222222222',
          limit: 20,
        }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_MESSAGE_NOT_FOUND } });
    });

    it('should throw NotFoundException when start message belongs to another topic', async () => {
      // findOne 的条件同时包含 id 与 topicId，跨 topic 时返回 null
      mockMessageRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getMessages('topic-1', {
          start: '33333333-3333-3333-3333-333333333333',
          limit: 20,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: '33333333-3333-3333-3333-333333333333', topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
    });

    it('should throw BadRequestException when start and after are both provided', async () => {
      await expect(
        service.getMessages('topic-1', {
          start: '22222222-2222-2222-2222-222222222222',
          after: '11111111-1111-1111-1111-111111111111',
          limit: 20,
        }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.VALIDATION_ERROR } });
      expect(mockMessageRepo.findOne).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when after message not found or belongs to another topic', async () => {
      mockMessageRepo.findOne.mockResolvedValue(null);

      const nonexistentId = '00000000-0000-0000-0000-000000000000';
      await expect(
        service.getMessages('topic-1', { after: nonexistentId, limit: 20 }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.getMessages('topic-1', { after: nonexistentId, limit: 20 }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_MESSAGE_NOT_FOUND } });
      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: nonexistentId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
    });

    it('should include end message and messages before it', async () => {
      const endId = '22222222-2222-2222-2222-222222222222';
      const endMsg = createMockMessage({ id: endId, createdAt: new Date('2024-01-01T00:00:03Z') });
      const prevMsg = createMockMessage({
        id: 'msg-1',
        createdAt: new Date('2024-01-01T00:00:01Z'),
      });
      mockMessageRepo.findOne.mockResolvedValue(endMsg);

      // reverse 模式：DESC 取 [endMsg, prevMsg]，reverse 后为正序 [prevMsg, endMsg]
      const qbMock = createMockQueryBuilder([endMsg, prevMsg], 2);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', { end: endId, limit: 2 });

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: endId, topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) <= (SELECT am.created_at, am.id FROM messages am WHERE am.id = :endId)',
        { endId },
      );
      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'DESC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'DESC');
      expect(result.messages).toHaveLength(2);
      expect(result.messages[0].id).toBe('msg-1');
      expect(result.messages[1].id).toBe(endId);
      expect(result.nextCursor).toBe('msg-1');
    });

    it('should return messages in closed interval [start, end]', async () => {
      const startId = '22222222-2222-2222-2222-222222222222';
      const endId = '33333333-3333-3333-3333-333333333333';
      const startMsg = createMockMessage({
        id: startId,
        createdAt: new Date('2024-01-01T00:00:02Z'),
      });
      const endMsg = createMockMessage({ id: endId, createdAt: new Date('2024-01-01T00:00:04Z') });
      const middleMsg = createMockMessage({
        id: 'msg-3',
        createdAt: new Date('2024-01-01T00:00:03Z'),
      });

      mockMessageRepo.query.mockResolvedValueOnce([{ reversed: false }]);

      const qbMock = createMockQueryBuilder([startMsg, middleMsg, endMsg], 3);
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qbMock as unknown as SelectQueryBuilder<Message>,
      );

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Alice', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getMessages('topic-1', {
        start: startId,
        end: endId,
        limit: 10,
      });

      expect(mockMessageRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('(a.created_at, a.id) > (b.created_at, b.id)'),
        [startId, endId, 'topic-1'],
      );
      expect(mockMessageRepo.findOne).not.toHaveBeenCalled();
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) >= (SELECT am.created_at, am.id FROM messages am WHERE am.id = :startId)',
        { startId },
      );
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) <= (SELECT am.created_at, am.id FROM messages am WHERE am.id = :endId)',
        { endId },
      );
      expect(qbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'ASC');
      expect(qbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'ASC');
      expect(result.messages).toHaveLength(3);
      expect(result.messages[0].id).toBe(startId);
      expect(result.messages[2].id).toBe(endId);
    });

    it('should throw NotFoundException when end message does not exist', async () => {
      mockMessageRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getMessages('topic-1', { end: '22222222-2222-2222-2222-222222222222', limit: 20 }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.getMessages('topic-1', { end: '22222222-2222-2222-2222-222222222222', limit: 20 }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_MESSAGE_NOT_FOUND } });
    });

    it('should throw NotFoundException when end message belongs to another topic', async () => {
      mockMessageRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getMessages('topic-1', { end: '33333333-3333-3333-3333-333333333333', limit: 20 }),
      ).rejects.toThrow(NotFoundException);
      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: '33333333-3333-3333-3333-333333333333', topicId: 'topic-1' },
        select: ['createdAt', 'id'],
      });
    });

    it('should throw BadRequestException when end and before are both provided', async () => {
      await expect(
        service.getMessages('topic-1', {
          end: '22222222-2222-2222-2222-222222222222',
          before: '11111111-1111-1111-1111-111111111111',
          limit: 20,
        }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.VALIDATION_ERROR } });
      expect(mockMessageRepo.findOne).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when start date is later than end date', async () => {
      const startId = '22222222-2222-2222-2222-222222222222';
      const endId = '33333333-3333-3333-3333-333333333333';
      mockMessageRepo.query.mockResolvedValueOnce([{ reversed: true }]);

      await expect(
        service.getMessages('topic-1', { start: startId, end: endId, limit: 20 }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.VALIDATION_ERROR } });
    });
  });

  describe('sendMessage', () => {
    it('should create and save a message', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const dto = { content: 'Hello' };
      const createdMessage = createMockMessage(dto);
      const savedMessage = createMockMessage(dto);
      mockMessageRepo.create.mockReturnValue(createdMessage);
      mockMessageRepo.save.mockResolvedValue(savedMessage);
      // 统一批 A2：buildMessageResponse 走公共解析（mockActorProfileService 内部以
      // userRepo.findBy 取 profile），替代原 userRepo.findOne
      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Test User', avatarUrl: null } as User,
      ]);

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, dto);

      expect(mockMessageRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        senderId: 'user-1',
        senderType: 'human',
        type: 'chat',
        content: dto.content,
        replyToId: null,
        metadata: {},
      });
      expect(mockMessageRepo.save).toHaveBeenCalledWith(createdMessage);
      // topic 统计由 DB trigger trg_topics_message_stats 维护，应用层不写
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
      // 审计（Phase 2）：sendMessage → CREATE + message（service 层，覆盖圆桌经路）；
      // newData 契约 {messageId, topicId, topicTitle}——content 黑名单不入
      expect(mockAuditService.log).toHaveBeenCalledWith({
        action: AuditAction.CREATE,
        entityType: 'message',
        entityId: 'msg-1',
        actorId: 'user-1',
        newData: { messageId: 'msg-1', topicId: 'topic-1', topicTitle: 'Test Topic' },
        source: 'api',
      });
      expect(result).toEqual({
        id: savedMessage.id,
        topicId: savedMessage.topicId,
        senderId: savedMessage.senderId,
        senderType: 'human',
        senderName: 'Test User',
        senderAvatar: null,
        content: savedMessage.content,
        replyTo: savedMessage.replyToId,
        type: savedMessage.type,
        createdAt: savedMessage.createdAt,
        // 附件投影恒存在（P1）：无索引 → []
        attachments: [],
      });
    });

    it('should derive sender info for an agent sender', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const dto = { content: 'Agent report' };
      const messageBase = {
        senderId: 'agent-1',
        senderType: ActorType.AGENT,
      };
      const createdMessage = createMockMessage({ ...dto, ...messageBase });
      const savedMessage = createMockMessage({ ...dto, ...messageBase });
      mockMessageRepo.create.mockReturnValue(createdMessage);
      mockMessageRepo.save.mockResolvedValue(savedMessage);
      mockUserRepo.findOne.mockResolvedValue(null);
      // 统一批 A2：buildMessageResponse 走公共解析（agentRepo.findBy 取 profile）
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Agent One', avatarUrl: 'https://example.com/agent.png' } as Agent,
      ]);
      // sendMessage 的 lastActiveAt 更新仍走 agentRepo.findOne（独立路径）
      mockAgentRepo.findOne.mockResolvedValue({
        id: 'agent-1',
        name: 'Agent One',
        avatarUrl: 'https://example.com/agent.png',
      } as unknown as Agent);

      const result = await service.sendMessage('topic-1', 'agent-1', ActorType.AGENT, dto);

      expect(mockMessageRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          senderId: 'agent-1',
          senderType: 'agent',
        }),
      );
      expect(result).toEqual(
        expect.objectContaining({
          senderId: 'agent-1',
          senderType: 'agent',
          senderName: 'Agent One',
          senderAvatar: 'https://example.com/agent.png',
        }),
      );
      expect(mockAgentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'agent-1',
          lastActiveAt: expect.any(Date),
        }),
      );
      // topic 统计由 DB trigger 维护，应用层不写
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
    });

    it('should passthrough seatLabel from metadata (roundtable seat identity, single key only)', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const dto = { content: 'Seat report', metadata: { seatLabel: 'kimi-1' } };
      const createdMessage = createMockMessage(dto);
      const savedMessage = createMockMessage(dto);
      mockMessageRepo.create.mockReturnValue(createdMessage);
      mockMessageRepo.save.mockResolvedValue(savedMessage);
      mockAgentRepo.findOne.mockResolvedValue({
        id: 'user-1',
        name: 'Agent One',
        avatarUrl: null,
      } as unknown as Agent);

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.AGENT, dto);

      expect(result).toMatchObject({ seatLabel: 'kimi-1' });
    });

    it('should omit seatLabel when metadata lacks the key (no null serialization)', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const dto = { content: 'Plain message' };
      const savedMessage = createMockMessage(dto);
      mockMessageRepo.create.mockReturnValue(createMockMessage(dto));
      mockMessageRepo.save.mockResolvedValue(savedMessage);
      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Test User', avatarUrl: null } as User,
      ]);

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, dto);

      // 字段缺省 = 响应对象字面缺键（条件展开），JSON 序列化不出 null
      expect(result).not.toHaveProperty('seatLabel');
    });

    it('should not update lastActiveAt when human sends a message', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const dto = { content: 'Hello from human' };
      const createdMessage = createMockMessage({
        content: dto.content,
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      const savedMessage = createMockMessage({
        content: dto.content,
        senderId: 'user-1',
        senderType: ActorType.HUMAN,
      });
      mockMessageRepo.create.mockReturnValue(createdMessage);
      mockMessageRepo.save.mockResolvedValue(savedMessage);
      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-1', displayName: 'Human User', avatarUrl: null } as User,
      ]);

      await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, dto);

      expect(mockAgentRepo.findOne).not.toHaveBeenCalled();
      expect(mockAgentRepo.save).not.toHaveBeenCalled();
      // topic 统计由 DB trigger 维护，应用层不写
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when topic is closed', async () => {
      const topic = createMockTopic({ status: TopicStatus.CLOSED });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      await expect(
        service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, { content: 'Hello' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when topic is paused', async () => {
      const topic = createMockTopic({ status: TopicStatus.PAUSED });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      await expect(
        service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, { content: 'Hello' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(
        service.sendMessage('not-found', 'user-1', ActorType.HUMAN, { content: 'Hello' }),
      ).rejects.toThrow(NotFoundException);
    });

    // ── PRIVATE topic 硬校验（v1.37：admin / owner 代理放行，普通人仍 403） ──

    it('should throw ForbiddenException when non-participant sends to private topic', async () => {
      const topic = createMockTopic({ settings: { visibility: Visibility.PRIVATE } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      await expect(
        service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, { content: 'Hello' }),
      ).rejects.toThrow(ForbiddenException);
      // 普通人：owner 代理判定为 false，仍拒绝
      expect(mockOwnerProxy.isOwnerProxy).toHaveBeenCalledWith('user-1', {
        id: 'user-1',
        type: ActorType.HUMAN,
      });
    });

    it('should allow admin to send to private topic without joining (v1.37 behavior change)', async () => {
      const topic = createMockTopic({ settings: { visibility: Visibility.PRIVATE } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const savedMsg = createMockMessage({ id: 'msg-admin', content: 'Admin message' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockUserRepo.findOne.mockResolvedValue({ displayName: 'Admin' } as User);

      const result = await service.sendMessage(
        'topic-1',
        'user-1',
        ActorType.HUMAN,
        { content: 'Admin message' },
        UserRole.ADMIN,
      );

      expect(result).toEqual(expect.objectContaining({ id: 'msg-admin' }));
      // admin 放行：不触发 owner 代理查询（短路）
      expect(mockOwnerProxy.isOwnerProxy).not.toHaveBeenCalled();
    });

    it('should allow owner human to send to agent-created private topic (owner proxy)', async () => {
      const topic = createMockTopic({
        creatorId: 'agent-1',
        creatorType: ActorType.AGENT,
        settings: { visibility: Visibility.PRIVATE },
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockOwnerProxy.isOwnerProxy.mockResolvedValue(true);
      const savedMsg = createMockMessage({ id: 'msg-owner', content: 'Owner message' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockUserRepo.findOne.mockResolvedValue({ displayName: 'Owner' } as User);

      const result = await service.sendMessage('topic-1', 'owner-1', ActorType.HUMAN, {
        content: 'Owner message',
      });

      expect(result).toEqual(expect.objectContaining({ id: 'msg-owner' }));
      expect(mockOwnerProxy.isOwnerProxy).toHaveBeenCalledWith('agent-1', {
        id: 'owner-1',
        type: ActorType.HUMAN,
      });
    });

    it('should reject non-owner human sending to agent-created private topic', async () => {
      const topic = createMockTopic({
        creatorId: 'agent-1',
        creatorType: ActorType.AGENT,
        settings: { visibility: Visibility.PRIVATE },
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockOwnerProxy.isOwnerProxy.mockResolvedValue(false);

      await expect(
        service.sendMessage('topic-1', 'stranger-1', ActorType.HUMAN, { content: 'Hello' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should reject agent sending to private topic it does not participate in', async () => {
      const topic = createMockTopic({ settings: { visibility: Visibility.PRIVATE } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      await expect(
        service.sendMessage('topic-1', 'agent-1', ActorType.AGENT, { content: 'Hello' }),
      ).rejects.toThrow(ForbiddenException);
      // agent actor：owner 代理判定不触发（性能短路）
      expect(mockOwnerProxy.isOwnerProxy).not.toHaveBeenCalled();
    });

    it('should allow active participant to send to private topic', async () => {
      const topic = createMockTopic({ settings: { visibility: Visibility.PRIVATE } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(
        createMockParticipant({ participantId: 'user-1' }),
      );
      const savedMsg = createMockMessage({ id: 'msg-participant', content: 'Hi' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockUserRepo.findOne.mockResolvedValue({ displayName: 'Member' } as User);

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
        content: 'Hi',
      });

      expect(result).toEqual(expect.objectContaining({ id: 'msg-participant' }));
      expect(mockOwnerProxy.isOwnerProxy).not.toHaveBeenCalled();
    });

    // ── Idempotency: clientRequestId ──

    it('commits the message and event without an idempotency record when the key is absent', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const savedMsg = createMockMessage({ id: 'msg-1', content: 'Hello' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockUserRepo.findOne.mockResolvedValue({ displayName: 'Alice' } as User);

      await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, { content: 'Hello' });

      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      expect(mockIdempotencyRepo.save).not.toHaveBeenCalled();
      expect(events.persist).toHaveBeenCalledWith(
        mockEntityManager,
        expect.objectContaining({ resourceId: 'msg-1' }),
      );
      expect(events.publish).toHaveBeenCalledTimes(1);
      // topic 统计由 DB trigger 维护，应用层不写
      expect(mockTopicRepo.save).not.toHaveBeenCalled();
    });

    it('should auto-join via atomic conditional upsert SQL without overwriting role (non-key path)', async () => {
      // v1.40：sendMessage 自动 join 改用原生 SQL 原子条件 upsert——
      // 禁止 find/save（并发首消息/幂等重试 PK 冲突 23505）；
      // role 不出现在 SET 子句（moderator 不被降级）；
      // status/joined_at 仅对 invited/left 行激活刷新（active 行保持原值）。
      // v1.96.0-dev D1 **行为变更**：ON CONFLICT 分支不再推进未读游标（发送不冲未读）。
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const savedMsg = createMockMessage({ id: 'msg-1', content: 'Hello' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockUserRepo.findOne.mockResolvedValue({ displayName: 'Alice' } as User);

      await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, { content: 'Hello' });

      expect(mockEntityManager.query).toHaveBeenCalledTimes(1);
      const [sql, params] = mockEntityManager.query.mock.calls[0];
      // 原子 upsert + 条件更新
      expect(sql).toContain('INSERT INTO topic_participants');
      expect(sql).toContain('ON CONFLICT (topic_id, participant_id) DO UPDATE');
      expect(sql).toContain('CASE WHEN topic_participants.status IN');
      // D1：INSERT 分支仍写 $3（首发 auto-join 的「加入点即已读点」例外）……
      expect(sql).toContain('last_read_message_id');
      // ……但 **SET 子句里没有它**——ON CONFLICT 分支不再推进游标（v1.69 的整个 CASE 已删除，
      // 连 NOT EXISTS 逃生口一并消失：自愈改由 markAsRead 在读到时完成）
      expect(sql).not.toMatch(/last_read_message_id\s*=/);
      expect(sql).not.toContain('NOT EXISTS');
      // SET 子句中不得出现 role（moderator 不被降级为 member）
      expect(sql).not.toContain('SET role');
      expect(sql).not.toMatch(/role\s*=/);
      // 参数 = (topicId, senderId, 新消息 id)——$3 只作用于 INSERT 分支
      expect(params).toEqual(['topic-1', 'user-1', 'msg-1']);
    });

    it('should auto-join via atomic conditional upsert SQL inside idempotency transaction', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const savedMsg = createMockMessage({ id: 'msg-idem-sql', content: 'Hello' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockIdempotencyRepo.save.mockResolvedValue({ id: 'rec-sql' } as IdempotencyRecord);
      mockUserRepo.findOne.mockResolvedValue({ displayName: 'Alice' } as User);

      await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
        content: 'Hello',
        clientRequestId: 'req-msg-sql',
      });

      // 事务路径同样走原生 SQL（manager.query），不做 TypeORM upsert
      expect(mockEntityManager.query).toHaveBeenCalledTimes(1);
      const [sql, params] = mockEntityManager.query.mock.calls[0];
      expect(sql).toContain('ON CONFLICT (topic_id, participant_id) DO UPDATE');
      expect(sql).toContain('last_read_message_id');
      // D1：事务路径与无幂等路径**同一份 SQL**——SET 子句同样不含游标列
      expect(sql).not.toMatch(/last_read_message_id\s*=/);
      expect(sql).not.toMatch(/role\s*=/);
      // 参数 = (topicId, senderId, 新消息 id)——$3 只作用于 INSERT 分支
      expect(params).toEqual(['topic-1', 'user-1', 'msg-idem-sql']);
    });

    it('should send message with idempotency key and write idempotency record', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const savedMsg = createMockMessage({ id: 'msg-idem-1', content: 'Hello' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockIdempotencyRepo.save.mockResolvedValue({
        id: 'rec-1',
        actorId: 'user-1',
        clientRequestId: 'req-msg-001',
        entityType: 'message',
        entityId: 'msg-idem-1',
      } as IdempotencyRecord);
      mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
        content: 'Hello',
        clientRequestId: 'req-msg-001',
      });

      // 事务被调用
      expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
      // 幂等记录被写入
      expect(mockIdempotencyRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'user-1',
          clientRequestId: 'req-msg-001',
          entityType: 'message',
          entityId: 'msg-idem-1',
        }),
      );
      // 审计（Phase 2）：幂等键路径真实写成功后记一次（非 replay）
      expect(mockAuditService.log).toHaveBeenCalledTimes(1);
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.CREATE,
          entityType: 'message',
          entityId: 'msg-idem-1',
          actorId: 'user-1',
          newData: { messageId: 'msg-idem-1', topicId: 'topic-1', topicTitle: 'Test Topic' },
          source: 'api',
        }),
      );
      // 返回无 idempotentReplay 标记
      expect(result).not.toHaveProperty('idempotentReplay');
    });

    it('should normalize senderType to actorType in idempotent path (consistent with non-key path)', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const savedMsg = createMockMessage({ id: 'msg-idem-9', content: 'Hello' });
      mockMessageRepo.create.mockReturnValue(savedMsg);
      mockMessageRepo.save.mockResolvedValue(savedMsg);
      mockIdempotencyRepo.save.mockResolvedValue({ id: 'rec-9' } as IdempotencyRecord);
      mockAgentRepo.findBy.mockResolvedValue([{ id: 'agent-1', name: 'Bot' } as Agent]);

      // 传入未归一化的 SYSTEM：写库值必须与无 key 路径一致（归一化为 AGENT）
      await service.sendMessage('topic-1', 'agent-1', ActorType.SYSTEM, {
        content: 'Hello',
        clientRequestId: 'req-msg-009',
      });

      expect(mockMessageRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ senderType: ActorType.AGENT }),
      );
    });

    it('should return existing message with idempotentReplay on 23505 (replay)', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      // Transaction 抛出 23505
      const pgError = Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'uq_idempotency_actor_key',
      });
      mockDataSource.transaction.mockRejectedValueOnce(pgError);

      // idempotency record lookup
      mockIdempotencyRepo.findOne.mockResolvedValue({
        id: 'rec-2',
        actorId: 'user-1',
        clientRequestId: 'req-msg-002',
        entityType: 'message',
        entityId: 'msg-existing-1',
      } as IdempotencyRecord);

      // findOne returns existing message
      const existingMsg = createMockMessage({
        id: 'msg-existing-1',
        content: 'Existing',
        senderId: 'user-1',
      });
      // 落库的 mentions 列（replay 回放的就是它——首次写入时持久化的提取结果）
      existingMsg.mentions = ['11110000-0000-4000-8000-000000000002', '*'];
      mockMessageRepo.findOne.mockResolvedValue(existingMsg);
      mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);
      // replay 的 unreadCount 由 buildMessageResponse **现算**（响应时刻快照）：
      // sender 无参与行 → 降级全量 + 模式 false
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const replayCountQb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(4),
      };
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        replayCountQb as unknown as SelectQueryBuilder<Message>,
      );

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
        content: 'Hello',
        clientRequestId: 'req-msg-002',
      });

      expect(result).toHaveProperty('idempotentReplay', true);
      expect(result.id).toBe('msg-existing-1');
      // F4：replay 响应含 mentions = **落库列**（不是重新提取——重放不重算提及）
      expect(result.mentions).toEqual(['11110000-0000-4000-8000-000000000002', '*']);
      // F4：replay 的 unreadCount 也照附（响应时刻快照，与首次响应同形状）
      expect(result.unreadCount).toBe(4);
      // 审计（Phase 2）：幂等 replay 不重复记（决策 2）——replay 路径零审计
      expect(mockAuditService.log).not.toHaveBeenCalled();
    });

    it('F4：replay 的 unreadCount 计算失败 → 省略键（fail-open，省略 ≠ 0）但 mentions 仍在', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockDataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), {
          code: '23505',
          constraint: 'uq_idempotency_actor_key',
        }),
      );
      mockIdempotencyRepo.findOne.mockResolvedValue({
        id: 'rec-3',
        actorId: 'user-1',
        clientRequestId: 'req-msg-003',
        entityType: 'message',
        entityId: 'msg-existing-2',
      } as IdempotencyRecord);
      const existingMsg = createMockMessage({ id: 'msg-existing-2', senderId: 'user-1' });
      existingMsg.mentions = ['11110000-0000-4000-8000-000000000003'];
      mockMessageRepo.findOne.mockResolvedValue(existingMsg);
      mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);
      // unreadCount 计算炸掉（participantRepo.findOne reject → buildMessageResponse catch）
      mockParticipantRepo.findOne.mockRejectedValue(new Error('count blew up'));

      const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
        content: 'Hello',
        clientRequestId: 'req-msg-003',
      });

      // unreadCount 省略（fail-open），但 replay 本身成功且 mentions 照常回放
      expect(result).not.toHaveProperty('unreadCount');
      expect(result.mentions).toEqual(['11110000-0000-4000-8000-000000000003']);
      expect(result).toHaveProperty('idempotentReplay', true);
    });

    it('should rethrow non-idempotency 23505 error for sendMessage', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const pgError = Object.assign(new Error('other unique violation'), {
        code: '23505',
        constraint: 'some_other_constraint',
      });
      mockDataSource.transaction.mockRejectedValueOnce(pgError);

      await expect(
        service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'Hello',
          clientRequestId: 'req-msg-003',
        }),
      ).rejects.toThrow('other unique violation');
    });

    // ── 附件绑定（MinIO 媒体附件 P0，plan §4.1/§0.4）─────────────────
    // 校验规则：全部存在(404/12000) + 上传者=发送者(403/12004) + 绑定本
    // topic(403/12004)；通过后服务端覆盖写 metadata.attachments 索引，
    // 无 attachmentIds 时堵漏删除自传键；响应恒存在 attachments 投影（P1）。
    describe('attachmentIds 绑定', () => {
      /** 合法附件行（uploader=user-1、绑定 topic-1） */
      function createMockAttachment(overrides: Partial<Attachment> = {}): Attachment {
        return {
          id: 'att-1',
          uploaderId: 'user-1',
          topicId: 'topic-1',
          docId: null,
          originalName: 'photo.png',
          mimeType: 'image/png',
          sizeBytes: '2048',
          ...overrides,
        } as Attachment;
      }

      it('绑定成功：metadata.attachments 索引落库（sizeBytes number + required hasThumbnail），且保留 dto.metadata 其他键', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const att = createMockAttachment();
        mockAttachmentRepo.find.mockResolvedValue([att]);
        const createdMessage = createMockMessage({});
        mockMessageRepo.create.mockReturnValue(createdMessage);
        mockMessageRepo.save.mockResolvedValue(createdMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'see image',
          metadata: { customKey: 'keep-me', attachments: 'client-forged' },
          attachmentIds: ['att-1'],
        });

        // IN 查询按 ids 全量取（find 默认滤软删——软删附件按不存在 404）
        expect(mockAttachmentRepo.find).toHaveBeenCalledWith({ where: { id: In(['att-1']) } });
        // 服务端索引覆盖客户端伪造的 attachments 键；其他键保留；
        // hasThumbnail 是 required 布尔（无 thumbKey 的行 → false，P2 批 1）
        expect(mockMessageRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: {
              customKey: 'keep-me',
              attachments: [
                {
                  id: 'att-1',
                  originalName: 'photo.png',
                  mimeType: 'image/png',
                  clientMimeType: null, // 行无声明值 → null（四表面同口径）
                  sizeBytes: 2048,
                  expiresAt: null, // 行无 expiresAt（永久）→ null（静态事实快照）
                  hasThumbnail: false,
                },
              ],
            },
          }),
        );
        // 响应恒存在 attachments 投影（P1 契约：无索引 → []；该 mock 的 savedMessage
        // metadata 为空，故此处为 []——有索引的响应投影见下方独立用例）
        expect(result.attachments).toEqual([]);
      });

      it('绑定成功：有缩略图的附件 → 索引 hasThumbnail: true（缩略图有无快照）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({ thumbKey: 'k.thumb.webp' } as Partial<Attachment>),
        ]);
        const createdMessage = createMockMessage({});
        mockMessageRepo.create.mockReturnValue(createdMessage);
        mockMessageRepo.save.mockResolvedValue(createdMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'see image',
          attachmentIds: ['att-1'],
        });

        const written = mockMessageRepo.create.mock.calls[0][0] as {
          metadata: { attachments: Array<Record<string, unknown>> };
        };
        expect(written.metadata.attachments[0].hasThumbnail).toBe(true);
        // 索引不含投影 URL（URL 是响应层派生物，落库零 URL——防漂移 pin）
        expect(Object.hasOwn(written.metadata.attachments[0], 'contentUrl')).toBe(false);
        expect(Object.hasOwn(written.metadata.attachments[0], 'thumbnailContentUrl')).toBe(false);
        // expired 也不入索引（响应时纯函数，§1.1）
        expect(Object.hasOwn(written.metadata.attachments[0], 'expired')).toBe(false);
      });

      it('绑定成功：expiresAt 静态事实入索引（ISO 字符串）+ clientMimeType 展示值入索引', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const expiresAt = new Date(Date.now() + 3600_000);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({
            expiresAt,
            clientMimeType: 'application/pdf',
          } as Partial<Attachment>),
        ]);
        const createdMessage = createMockMessage({});
        mockMessageRepo.create.mockReturnValue(createdMessage);
        mockMessageRepo.save.mockResolvedValue(createdMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'see file',
          attachmentIds: ['att-1'],
        });

        const written = mockMessageRepo.create.mock.calls[0][0] as {
          metadata: { attachments: Array<Record<string, unknown>> };
        };
        expect(written.metadata.attachments[0].expiresAt).toBe(expiresAt.toISOString());
        expect(written.metadata.attachments[0].clientMimeType).toBe('application/pdf');
      });

      it('引用已过期附件 → 400·12009（R2：死资源不得进新消息索引），且不创建消息', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({
            expiresAt: new Date(Date.now() - 1000),
          } as Partial<Attachment>),
        ]);

        await expect(
          service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
            content: 'see image',
            attachmentIds: ['att-1'],
          }),
        ).rejects.toMatchObject({
          response: { code: ErrorCode.ATTACHMENT_EXPIRED },
        });
        expect(mockMessageRepo.create).not.toHaveBeenCalled();
      });

      it('引用恰好未过期附件（expiresAt = now + 1h）→ 正常绑定（边界不误伤）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({
            expiresAt: new Date(Date.now() + 3600_000),
          } as Partial<Attachment>),
        ]);
        const createdMessage = createMockMessage({});
        mockMessageRepo.create.mockReturnValue(createdMessage);
        mockMessageRepo.save.mockResolvedValue(createdMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        await expect(
          service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
            content: 'see image',
            attachmentIds: ['att-1'],
          }),
        ).resolves.toBeDefined();
      });

      it('任一附件不存在 → 404 ATTACHMENT_NOT_FOUND（12000），且不创建消息', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([]); // att-missing 查无

        await expect(
          service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
            content: 'hi',
            attachmentIds: ['att-missing'],
          }),
        ).rejects.toMatchObject({
          response: { code: ErrorCode.ATTACHMENT_NOT_FOUND },
        });
        expect(mockMessageRepo.create).not.toHaveBeenCalled();
      });

      it('上传者≠发送者 → 403 ATTACHMENT_FORBIDDEN（12004）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({ uploaderId: 'someone-else' }),
        ]);

        await expect(
          service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
            content: 'hi',
            attachmentIds: ['att-1'],
          }),
        ).rejects.toMatchObject({ response: { code: ErrorCode.ATTACHMENT_FORBIDDEN } });
        expect(mockMessageRepo.create).not.toHaveBeenCalled();
      });

      it('绑定他 topic → 403 ATTACHMENT_FORBIDDEN（12004）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({ topicId: 'topic-other' }),
        ]);

        await expect(
          service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
            content: 'hi',
            attachmentIds: ['att-1'],
          }),
        ).rejects.toMatchObject({ response: { code: ErrorCode.ATTACHMENT_FORBIDDEN } });
      });

      it('doc 绑定附件（topicId=null）用于消息 → 403 ATTACHMENT_FORBIDDEN（单绑定模型）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({ topicId: null, docId: 'doc-1' }),
        ]);

        await expect(
          service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
            content: 'hi',
            attachmentIds: ['att-1'],
          }),
        ).rejects.toMatchObject({ response: { code: ErrorCode.ATTACHMENT_FORBIDDEN } });
      });

      it('空数组 → 不查附件表、不写 attachments 键（语义=未传）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const createdMessage = createMockMessage({});
        mockMessageRepo.create.mockReturnValue(createdMessage);
        mockMessageRepo.save.mockResolvedValue(createdMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'hi',
          attachmentIds: [],
        });

        expect(mockAttachmentRepo.find).not.toHaveBeenCalled();
        expect(mockMessageRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({ metadata: {} }),
        );
      });

      it('响应投影（正常路径）：sendMessage 返回含服务端索引的消息 → attachments 恒存在且全字段 + contentUrl（索引无 hasThumbnail → 无条件键）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockAttachmentRepo.find.mockResolvedValue([
          createMockAttachment({ originalName: '图.png', sizeBytes: '2048' }),
        ]);
        // buildMessageResponse 的投影源 = savedMessage.metadata（落库实体），
        // 服务端索引形状（无 contentUrl——索引不含投影 URL，响应层派生）
        const savedMessage = createMockMessage({
          metadata: {
            customKey: 'keep-me',
            attachments: [
              { id: 'att-1', originalName: '图.png', mimeType: 'image/png', sizeBytes: 2048 },
            ],
          },
        });
        mockMessageRepo.create.mockReturnValue(savedMessage);
        mockMessageRepo.save.mockResolvedValue(savedMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'see image',
          attachmentIds: ['att-1'],
        });

        expect(result.attachments).toEqual([
          {
            id: 'att-1',
            originalName: '图.png',
            mimeType: 'image/png',
            clientMimeType: null,
            sizeBytes: 2048,
            expiresAt: null,
            expired: false,
            contentUrl: '/api/v1/attachments/att-1/content',
          },
        ]);
        // 投影只透索引，不透全量 metadata（隐私/体积：customKey 不得外泄）
        expect(result).not.toHaveProperty('metadata');
      });

      it('堵漏：attachmentIds 显式传 [] 但 metadata 自传伪造 attachments 键 → 落库 metadata 不含该键（恒存在投影由响应层派生，落库零索引）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const forged = {
          id: 'att-forged',
          originalName: 'x.png',
          mimeType: 'image/png',
          sizeBytes: 1,
        };
        const createdMessage = createMockMessage({});
        mockMessageRepo.create.mockReturnValue(createdMessage);
        mockMessageRepo.save.mockResolvedValue(createdMessage);
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);
        const dto = {
          content: 'hi',
          attachmentIds: [],
          // DTO 校验放行（metadata 是自由 Record<string, unknown>；attachmentIds 空数组合法）
          metadata: { attachments: [forged], otherKey: 'keep' },
        };

        const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, dto);

        // 堵漏分支：不查附件表；落库 metadata 剔除 attachments 键、其余键保留
        expect(mockAttachmentRepo.find).not.toHaveBeenCalled();
        expect(mockMessageRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({ metadata: { otherKey: 'keep' } }),
        );
        expect(
          (mockMessageRepo.create.mock.calls[0][0] as { metadata: Record<string, unknown> })
            .metadata,
        ).not.toHaveProperty('attachments');
        // 调用方 dto 不被原地污染（展开拷贝防浅拷贝串味——评审 N1）
        expect(dto.metadata).toHaveProperty('attachments', [forged]);
        // 响应投影恒存在（createdMessage.metadata={} → []）
        expect(result.attachments).toEqual([]);
      });

      it('响应投影（replay 路径）：幂等 23505 重放返回与正常路径同形状（全字段 + hasThumbnail 命中的条件键）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        // 事务抛 23505 触发 replay 查找
        const pgError = Object.assign(new Error('duplicate key'), {
          code: '23505',
          constraint: 'uq_idempotency_actor_key',
        });
        mockDataSource.transaction.mockRejectedValueOnce(pgError);
        mockIdempotencyRepo.findOne.mockResolvedValue({
          id: 'rec-3',
          actorId: 'user-1',
          clientRequestId: 'req-msg-003',
          entityType: 'message',
          entityId: 'msg-existing-3',
        } as IdempotencyRecord);
        // 存量消息带服务端索引（replay 读库实体；hasThumbnail: true → 条件第 6 键）
        mockMessageRepo.findOne.mockResolvedValue(
          createMockMessage({
            id: 'msg-existing-3',
            content: 'Existing',
            senderId: 'user-1',
            metadata: {
              attachments: [
                {
                  id: 'att-1',
                  originalName: 'photo.png',
                  mimeType: 'image/png',
                  sizeBytes: 2048,
                  hasThumbnail: true,
                },
              ],
            },
          }),
        );
        mockUserRepo.findBy.mockResolvedValue([{ id: 'user-1', displayName: 'Alice' } as User]);

        const result = await service.sendMessage('topic-1', 'user-1', ActorType.HUMAN, {
          content: 'Hello',
          clientRequestId: 'req-msg-003',
        });

        expect(result).toHaveProperty('idempotentReplay', true);
        // 与正常路径同形状：投影由同一 buildMessageResponse 构建
        expect(result.attachments).toEqual([
          {
            id: 'att-1',
            originalName: 'photo.png',
            mimeType: 'image/png',
            clientMimeType: null,
            sizeBytes: 2048,
            expiresAt: null,
            expired: false,
            contentUrl: '/api/v1/attachments/att-1/content',
            thumbnailContentUrl: '/api/v1/attachments/att-1/thumbnail',
          },
        ]);
        expect(result).not.toHaveProperty('metadata');
      });
    });
  });

  describe('getUnread', () => {
    it('should count non-self messages when no participant record exists (degraded path)', async () => {
      const topic = createMockTopic({ messageCount: 15 });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      // 降级路径（v1.85）：先真 COUNT（排除自发），再取前 limit 条同谓词消息
      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(15),
      };
      // 发送者均为 user-2（非当前 actor）→ 15 条全部算未读
      const msgs = Array.from({ length: 15 }, (_, i) =>
        createMockMessage({ id: `msg-${i + 1}`, senderId: 'user-2', senderType: ActorType.HUMAN }),
      );
      const fetchQbMock = createMockQueryBuilder(msgs, 15);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);
      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-2', displayName: 'Bob', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getUnread('topic-1', { limit: 20 }, 'user-1', ActorType.HUMAN);

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'topic-1' } });
      expect(mockParticipantRepo.findOne).toHaveBeenCalledWith({
        where: { topicId: 'topic-1', participantId: 'user-1' },
      });
      expect(result.topicId).toBe('topic-1');
      expect(result.unreadCount).toBe(15);
      expect(result.messages).toHaveLength(15);
      expect(result.hasMore).toBe(false); // 同口径：15 未读 / 15 返回 → 无更多
      // 降级路径不再取 topic.messageCount，改真 COUNT 且带 sender 排除（与主路径同谓词）
      expect(countQbMock.andWhere).toHaveBeenCalledWith('message.sender_id <> :actorId', {
        actorId: 'user-1',
      });
    });

    it('should count non-self messages when lastReadMessageId is null (degraded path)', async () => {
      const topic = createMockTopic({ messageCount: 20 });
      const participant = createMockParticipant({ lastReadMessageId: null });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);

      // 降级路径（v1.85）：真 COUNT（排除自发）+ 同谓词消息列表，不再读 topic.messageCount
      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(20),
      };
      const msgs = Array.from({ length: 20 }, (_, i) =>
        createMockMessage({ id: `msg-${i + 1}`, senderId: 'user-2', senderType: ActorType.HUMAN }),
      );
      const fetchQbMock = createMockQueryBuilder(msgs, 20);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);
      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-2', displayName: 'Bob', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getUnread('topic-1', { limit: 20 }, 'user-1');

      expect(result.unreadCount).toBe(20);
      expect(result.messages).toHaveLength(20);
      expect(result.hasMore).toBe(false);
      expect(countQbMock.andWhere).toHaveBeenCalledWith('message.sender_id <> :actorId', {
        actorId: 'user-1',
      });
    });

    it('should return unread count based on lastReadMessageId', async () => {
      const topic = createMockTopic({ messageCount: 30 });
      const participant = createMockParticipant({ lastReadMessageId: 'msg-5' });
      const lastReadMessage = createMockMessage({
        id: 'msg-5',
        createdAt: new Date('2024-01-01T10:00:00Z'),
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);
      mockMessageRepo.findOne.mockResolvedValue(lastReadMessage);

      // First createQueryBuilder: count QB (returns 7)
      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(7),
      };
      // Second createQueryBuilder: fetch QB（与 count 同谓词，返回 1 条非自发消息）
      const fetchMsgs = [
        createMockMessage({ id: 'msg-6', senderId: 'user-2', senderType: ActorType.HUMAN }),
      ];
      const fetchQbMock = createMockQueryBuilder(fetchMsgs as Message[], 1);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-2', displayName: 'Bob', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getUnread('topic-1', { limit: 20 }, 'user-1', ActorType.HUMAN);

      expect(mockParticipantRepo.findOne).toHaveBeenCalledWith({
        where: { topicId: 'topic-1', participantId: 'user-1' },
      });
      expect(result.topicId).toBe('topic-1');
      expect(result.unreadCount).toBe(7);
      expect(result.lastReadMessageId).toBe('msg-5');
      expect(result.hasMore).toBe(true); // 7 unread, only 1 returned

      // count QB：tie-break after 行值比较 + sender 排除
      expect(countQbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :anchorId)',
        { anchorId: 'msg-5' },
      );
      expect(countQbMock.andWhere).toHaveBeenCalledWith('message.sender_id <> :actorId', {
        actorId: 'user-1',
      });
      // list QB 同谓词（count / list / hasMore 同口径的唯一来源）
      expect(fetchQbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :anchorId)',
        { anchorId: 'msg-5' },
      );
      expect(fetchQbMock.andWhere).toHaveBeenCalledWith('message.sender_id <> :actorId', {
        actorId: 'user-1',
      });
    });

    it('should return raw topic message total when actorId is not provided (not unread semantics)', async () => {
      const topic = createMockTopic({ messageCount: 10 });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      const result = await service.getUnread('topic-1', { limit: 20 });

      expect(result.topicId).toBe('topic-1');
      // 无 actor 上下文 → 无从定义「谁的未读」，回退话题消息总量（含自发），不参与未读语义
      expect(result.unreadCount).toBe(10);
      expect(result.messages).toEqual([]);
      expect(result.hasMore).toBe(false);
      // 该分支不查参与行、不构造消息查询（行为与 v1.85 前逐字一致）
      expect(mockParticipantRepo.findOne).not.toHaveBeenCalled();
      expect(mockMessageRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getUnread('not-found', { limit: 20 }, 'user-1', ActorType.HUMAN),
      ).rejects.toThrow(NotFoundException);
    });

    it('should use tie-break predicate (created_at, id) for count', async () => {
      const topic = createMockTopic({ messageCount: 30 });
      const participant = createMockParticipant({ lastReadMessageId: 'msg-5' });
      const lastReadMessage = createMockMessage({
        id: 'msg-5',
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);
      mockMessageRepo.findOne.mockResolvedValue(lastReadMessage);

      const qbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(3),
      };
      // fetchUnreadMessages uses a separate QB
      const fetchQbMock = createMockQueryBuilder([], 0);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(qbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);

      await service.getUnread('topic-1', { limit: 20 }, 'user-1', ActorType.HUMAN);

      // count QB: tie-break after 行值比较（参数名随单一谓词构造点统一为 anchorId）
      expect(qbMock.andWhere).toHaveBeenCalledWith(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :anchorId)',
        { anchorId: 'msg-5' },
      );
    });

    it('should return messages from beginning when no anchor', async () => {
      const topic = createMockTopic({ messageCount: 5 });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      // 降级路径两段查询：COUNT（排除自发，此处 5）+ 前 limit 条同谓词消息
      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(5),
      };
      // 发送者都非当前 actor（user-2 / agent-1）
      const msg1 = createMockMessage({
        id: 'msg-1',
        senderId: 'user-2',
        senderType: ActorType.HUMAN,
      });
      const msg2 = createMockMessage({
        id: 'msg-2',
        senderId: 'agent-1',
        senderType: ActorType.AGENT,
      });
      const fetchQbMock = createMockQueryBuilder([msg1, msg2], 2);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-2', displayName: 'Bob', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'agent-1', name: 'Bot', avatarUrl: null } as Agent,
      ]);

      const result = await service.getUnread('topic-1', { limit: 10 }, 'user-1', ActorType.HUMAN);

      expect(result.unreadCount).toBe(5);
      expect(result.messages).toHaveLength(2);
      expect(result.hasMore).toBe(true); // 5 > 2
      expect(result.messages[0].senderName).toBe('Bob');
      expect(result.messages[1].senderName).toBe('Bot');
      // fetchUnreadMessages: ASC + ASC order
      expect(fetchQbMock.orderBy).toHaveBeenCalledWith('message.createdAt', 'ASC');
      expect(fetchQbMock.addOrderBy).toHaveBeenCalledWith('message.id', 'ASC');
    });

    it('should return hasMore=true when unreadCount > messages.length', async () => {
      const topic = createMockTopic({ messageCount: 100 });
      const participant = createMockParticipant({ lastReadMessageId: 'msg-50' });
      const lastReadMessage = createMockMessage({
        id: 'msg-50',
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);
      mockMessageRepo.findOne.mockResolvedValue(lastReadMessage);

      // count QB
      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(80),
      };
      // fetch QB returns only 5 messages (limit)；发送者非当前 actor
      const msgs = Array.from({ length: 5 }, (_, i) =>
        createMockMessage({ id: `msg-${i + 51}`, senderId: 'user-2', senderType: ActorType.HUMAN }),
      );
      const fetchQbMock = createMockQueryBuilder(msgs, 5);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);

      mockUserRepo.findBy.mockResolvedValue([
        { id: 'user-2', displayName: 'Bob', avatarUrl: null } as User,
      ]);
      mockAgentRepo.findBy.mockResolvedValue([]);

      const result = await service.getUnread('topic-1', { limit: 5 }, 'user-1', ActorType.HUMAN);

      expect(result.unreadCount).toBe(80);
      expect(result.messages).toHaveLength(5);
      expect(result.hasMore).toBe(true);
    });

    it('should default limit to 20 when not provided', async () => {
      const topic = createMockTopic({ messageCount: 30 });
      const participant = createMockParticipant({ lastReadMessageId: 'msg-5' });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);
      mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: 'msg-5' }));

      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(10),
      };
      const fetchQbMock = createMockQueryBuilder([], 0);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);

      await service.getUnread('topic-1', {}, 'user-1', ActorType.HUMAN);

      // fetchUnreadMessages should be called with limit 20 (default)
      expect(fetchQbMock.take).toHaveBeenCalledWith(20);
    });

    it('should keep count/list/hasMore in one口径: self-sent only → unreadCount=0 and no messages', async () => {
      // 场景：参与者无游标，topic 里只有他自己发的消息（裸插/历史数据，绕过 sendMessage 游标）
      // → 真 COUNT 为 0、messages 为空、hasMore=false（三口径一致）。旧实现会回退
      // topic.messageCount(=3) 报出非零未读并把自发消息塞进 messages。
      const topic = createMockTopic({ messageCount: 3 });
      const participant = createMockParticipant({ lastReadMessageId: null });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);

      const countQbMock = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(0),
      };
      const fetchQbMock = createMockQueryBuilder([], 0);
      mockMessageRepo.createQueryBuilder
        .mockReturnValueOnce(countQbMock as unknown as SelectQueryBuilder<Message>)
        .mockReturnValueOnce(fetchQbMock as unknown as SelectQueryBuilder<Message>);

      const result = await service.getUnread('topic-1', { limit: 20 }, 'user-1', ActorType.HUMAN);

      expect(result.unreadCount).toBe(0);
      expect(result.messages).toEqual([]);
      expect(result.hasMore).toBe(false);
      // 两个 QB 出自同一谓词构造点 → 带同一 sender 排除条件
      expect(countQbMock.andWhere).toHaveBeenCalledWith('message.sender_id <> :actorId', {
        actorId: 'user-1',
      });
      expect(fetchQbMock.andWhere).toHaveBeenCalledWith('message.sender_id <> :actorId', {
        actorId: 'user-1',
      });
    });
  });

  describe('markAsRead', () => {
    beforeEach(() => {
      mockEntityManager.query.mockResolvedValue([{ participant_id: 'inserted' }]);
    });

    it('should mark as read with provided messageId and return advanced=true', async () => {
      const topic = createMockTopic();
      const message = createMockMessage({ id: 'msg-10' });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockMessageRepo.findOne.mockResolvedValue(message);
      // 无已有 participant 行 → insert
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const savedParticipant = createMockParticipant({ lastReadMessageId: 'msg-10' });
      mockParticipantRepo.create.mockReturnValue(savedParticipant);
      mockParticipantRepo.save.mockResolvedValue(savedParticipant);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-10',
      });

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'msg-10', topicId: 'topic-1' },
        select: ['id'],
        lock: { mode: 'pessimistic_read' },
      });
      expect(mockParticipantRepo.upsert).not.toHaveBeenCalled();
      expect(mockParticipantRepo.findOne).toHaveBeenCalledWith({
        where: { topicId: 'topic-1', participantId: 'user-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(mockParticipantRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          topicId: 'topic-1',
          participantId: 'user-1',
          participantType: ActorType.HUMAN,
          role: 'member',
          lastReadMessageId: 'msg-10',
          // 无行时 insert ACTIVE 新行（自动 join 语义），显式写 joinedAt
          joinedAt: expect.any(Date),
        }),
      );
      expect(result).toEqual({ topicId: 'topic-1', lastReadMessageId: 'msg-10', advanced: true });
    });

    it('should auto-use latest message when messageId not provided', async () => {
      const topic = createMockTopic();
      const latestMessage = createMockMessage({ id: 'msg-99' });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockMessageRepo.findOne
        .mockResolvedValueOnce(latestMessage) // latest
        .mockResolvedValueOnce(latestMessage); // target validation
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const savedParticipant = createMockParticipant({ lastReadMessageId: 'msg-99' });
      mockParticipantRepo.create.mockReturnValue(savedParticipant);
      mockParticipantRepo.save.mockResolvedValue(savedParticipant);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {});

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { topicId: 'topic-1' },
        order: { createdAt: 'DESC', id: 'DESC' as any },
        select: ['id'],
      });
      expect(result).toEqual({ topicId: 'topic-1', lastReadMessageId: 'msg-99', advanced: true });
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.markAsRead('not-found', 'user-1', ActorType.HUMAN, {})).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw NotFoundException when message not found in topic', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne
        .mockResolvedValueOnce(topic) // findById (called in markAsRead)
        .mockResolvedValueOnce(topic); // doesn't matter
      mockMessageRepo.findOne.mockResolvedValue(null);

      await expect(
        service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, { messageId: 'nonexistent' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should return null lastReadMessageId when topic has no messages', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockMessageRepo.findOne.mockResolvedValue(null);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {});

      expect(result).toEqual({ topicId: 'topic-1', lastReadMessageId: null, advanced: false });
    });

    it('locks and preserves the winning cursor when a concurrent first insert wins', async () => {
      mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
      mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: 'msg-1' }));
      mockParticipantRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(createMockParticipant({ lastReadMessageId: 'msg-2' }));
      mockParticipantRepo.create.mockReturnValue(
        createMockParticipant({ lastReadMessageId: 'msg-1' }),
      );
      mockEntityManager.query.mockResolvedValueOnce([]);
      mockMessageRepo.query.mockResolvedValueOnce([{ newer: false }]);
      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-1',
      });
      expect(mockParticipantRepo.findOne).toHaveBeenNthCalledWith(2, {
        where: { topicId: 'topic-1', participantId: 'user-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(result).toMatchObject({ advanced: false, lastReadMessageId: 'msg-2' });
      expect(mockParticipantRepo.update).not.toHaveBeenCalled();
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('should not regress cursor (advanced=false) when target is older', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      // target message: older than existing cursor
      const targetMsg = createMockMessage({
        id: 'msg-5',
        createdAt: new Date('2024-01-01T10:00:00Z'),
      });
      mockMessageRepo.findOne.mockResolvedValue(targetMsg); // target validation only

      // DB 内行值比较：新目标更旧 → newer=false
      mockMessageRepo.query.mockResolvedValue([{ newer: false }]);

      const existingParticipant = createMockParticipant({ lastReadMessageId: 'msg-10' });
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-5',
      });

      expect(mockMessageRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT (n.created_at, n.id) > (o.created_at, o.id) AS newer'),
        ['msg-5', 'msg-10'],
      );
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        topicId: 'topic-1',
        lastReadMessageId: 'msg-10',
        advanced: false,
      });
    });

    it('should mark same message idempotent (advanced=false)', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const sameMsg = createMockMessage({
        id: 'msg-10',
        createdAt: new Date('2024-01-01T10:00:00Z'),
      });
      mockMessageRepo.findOne.mockResolvedValue(sameMsg); // target validation only

      // DB 内行值比较：同消息 → newer=false（幂等）
      mockMessageRepo.query.mockResolvedValue([{ newer: false }]);

      const existingParticipant = createMockParticipant({ lastReadMessageId: 'msg-10' });
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-10',
      });

      expect(mockMessageRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT (n.created_at, n.id) > (o.created_at, o.id) AS newer'),
        ['msg-10', 'msg-10'],
      );
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        topicId: 'topic-1',
        lastReadMessageId: 'msg-10',
        advanced: false,
      });
    });

    it('should advance cursor (advanced=true) when target is newer', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const targetMsg = createMockMessage({
        id: 'msg-20',
        createdAt: new Date('2024-01-01T14:00:00Z'),
      });
      mockMessageRepo.findOne.mockResolvedValue(targetMsg); // target validation only

      // DB 内行值比较：新目标更新 → newer=true
      mockMessageRepo.query.mockResolvedValue([{ newer: true }]);

      const existingParticipant = createMockParticipant({ lastReadMessageId: 'msg-10' });
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-20',
      });

      expect(mockMessageRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT (n.created_at, n.id) > (o.created_at, o.id) AS newer'),
        ['msg-20', 'msg-10'],
      );
      // D9：定点 UPDATE（不是整行 save）
      expect(mockParticipantRepo.update).toHaveBeenCalledWith(
        { topicId: 'topic-1', participantId: 'user-1' },
        { lastReadMessageId: 'msg-20' },
      );
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        topicId: 'topic-1',
        lastReadMessageId: 'msg-20',
        advanced: true,
      });
    });

    it('should NOT touch notificationSettings / role / joinedAt on existing participant (D9 targeted UPDATE)', async () => {
      // D9（v1.96.0-dev）：既有行分支从整行 save() 改定点 update()。
      // 为什么必须锁死：整行 save() 会把内存里读到的整行（含 notification_settings）全列
      // 回写——并发 PATCH notification-settings 刚写的收件偏好会被一次已读操作静默翻回。
      // 本用例断言 update() 的**载荷只含 lastReadMessageId**（结构上不可能碰到其他列）。
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const targetMsg = createMockMessage({
        id: 'msg-20',
        createdAt: new Date('2024-01-01T14:00:00Z'),
      });
      mockMessageRepo.findOne.mockResolvedValue(targetMsg); // target validation only

      // DB 内行值比较：新目标更新 → newer=true
      mockMessageRepo.query.mockResolvedValue([{ newer: true }]);

      // existing participant is an owner, not member; 且已开启静默（settings 必须原样保留）
      const existingParticipant = createMockParticipant({
        lastReadMessageId: 'msg-10',
        role: 'moderator',
        joinedAt: new Date('2024-01-01T00:00:00Z'),
      });
      existingParticipant.notificationSettings = { mute: false, mentions_only: true };
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);

      await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-20',
      });

      // 定点 UPDATE：载荷**只有** lastReadMessageId 一个键——notification_settings 不在其中
      expect(mockParticipantRepo.update).toHaveBeenCalledTimes(1);
      const [, partial] = mockParticipantRepo.update.mock.calls[0];
      expect(partial).toEqual({ lastReadMessageId: 'msg-20' });
      expect(Object.keys(partial)).toEqual(['lastReadMessageId']);
      expect(partial).not.toHaveProperty('notificationSettings');
      expect(partial).not.toHaveProperty('role');
      expect(partial).not.toHaveProperty('joinedAt');
      // 整行 save 一次都不许发生（那才是回写全列的路径）
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      // 内存对象不被就地改写（旧实现会 mutate existingParticipant.lastReadMessageId）
      expect(existingParticipant.role).toBe('moderator');
      expect(existingParticipant.notificationSettings).toEqual({
        mute: false,
        mentions_only: true,
      });
    });

    it('should use tie-break for same-created_at newer detection', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const sameDate = new Date('2024-01-01T12:00:00Z');
      // new target: msg-bbb, same date but lexicographically after
      const targetMsg = createMockMessage({ id: 'msg-bbb', createdAt: sameDate });
      mockMessageRepo.findOne.mockResolvedValue(targetMsg); // target validation only

      // DB 内行值比较：msg-bbb > msg-aaa → newer=true
      mockMessageRepo.query.mockResolvedValue([{ newer: true }]);

      const existingParticipant = createMockParticipant({ lastReadMessageId: 'msg-aaa' });
      mockParticipantRepo.findOne.mockResolvedValue(existingParticipant);
      mockParticipantRepo.save.mockResolvedValue(existingParticipant);

      const result = await service.markAsRead('topic-1', 'user-1', ActorType.HUMAN, {
        messageId: 'msg-bbb',
      });

      // msg-bbb > msg-aaa lexicographically → advanced
      expect(result).toEqual({
        topicId: 'topic-1',
        lastReadMessageId: 'msg-bbb',
        advanced: true,
      });
    });
  });

  describe('updateAgenda', () => {
    it('should update and save topic agenda', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockTopicRepo.save.mockResolvedValue(topic);

      const dto = {
        agenda: [
          { title: 'Item 1', status: 'pending' as const, order: 1 },
          { title: 'Item 2', status: 'in_progress' as const, order: 2 },
        ],
      };
      const result = await service.updateAgenda('topic-1', dto);

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'topic-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(topic.agenda).toEqual(dto.agenda);
      expect(mockTopicRepo.save).toHaveBeenCalledWith(topic);
      expect(result).toEqual(topic);
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.updateAgenda('not-found', { agenda: [] })).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('inviteAgent', () => {
    it('should create participant with invited status', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const newParticipant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.create.mockReturnValue(newParticipant);
      mockParticipantRepo.save.mockResolvedValue(newParticipant);

      const result = await service.inviteAgent('topic-1', 'agent-1');

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'topic-1' } });
      expect(mockParticipantRepo.findOne).toHaveBeenCalledWith({
        where: {
          topicId: 'topic-1',
          participantId: 'agent-1',
        },
      });
      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: 'agent-1',
        role: 'member',
        status: ParticipantStatus.INVITED,
        // v1.69 D3：受邀时刻游标初始化；mock 无消息 → null
        lastReadMessageId: null,
      });
      expect(mockParticipantRepo.insert).toHaveBeenCalledWith([
        expect.objectContaining({ participantId: 'agent-1', status: ParticipantStatus.INVITED }),
      ]);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual(topic);
    });

    it('v1.69 D3：受邀时刻游标初始化（邀请前历史不计未读）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const newParticipant = createMockParticipant({
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.create.mockReturnValue(newParticipant);
      mockParticipantRepo.save.mockResolvedValue(newParticipant);
      mockMessageRepo.findOne.mockResolvedValue({ id: 'msg-latest' } as Message);

      await service.inviteAgent('topic-1', 'agent-1');

      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: 'agent-1',
        role: 'member',
        status: ParticipantStatus.INVITED,
        lastReadMessageId: 'msg-latest',
      });
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.inviteAgent('not-found', 'agent-1')).rejects.toThrow(NotFoundException);
    });

    it('does not overwrite a participant when a concurrent first read wins the insert', async () => {
      mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockParticipantRepo.create.mockReturnValue(
        createMockParticipant({ status: ParticipantStatus.INVITED }),
      );
      mockParticipantRepo.insert.mockRejectedValueOnce({ code: '23505' });
      await expect(service.inviteAgent('topic-1', 'agent-1')).rejects.toMatchObject({
        status: 409,
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
      expect(mockParticipantRepo.update).not.toHaveBeenCalled();
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('should throw ConflictException when agent already invited', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(
        createMockParticipant({
          topicId: 'topic-1',
          participantId: 'agent-1',
          participantType: ActorType.AGENT,
          status: ParticipantStatus.INVITED,
        }),
      );

      await expect(service.inviteAgent('topic-1', 'agent-1')).rejects.toThrow(ConflictException);
      expect(mockParticipantRepo.create).not.toHaveBeenCalled();
    });

    it('should throw ConflictException when agent is already an active participant', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(
        createMockParticipant({
          topicId: 'topic-1',
          participantId: 'agent-1',
          participantType: ActorType.AGENT,
          status: ParticipantStatus.ACTIVE,
        }),
      );

      await expect(service.inviteAgent('topic-1', 'agent-1')).rejects.toThrow(ConflictException);
      expect(mockParticipantRepo.create).not.toHaveBeenCalled();
    });

    it('should allow re-inviting after uninvite', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);

      // First invite: no existing participant
      const newParticipant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockParticipantRepo.create.mockReturnValue(newParticipant);
      mockParticipantRepo.save.mockResolvedValue(newParticipant);

      await service.inviteAgent('topic-1', 'agent-1');

      // Uninvite simulation: participant now has status 'left'
      const leftParticipant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.LEFT,
      });
      mockParticipantRepo.findOne.mockResolvedValue(leftParticipant);
      // 首次 invite 是 insert 分支（save 一次）；下面只统计「re-invite 这一段」的写
      mockParticipantRepo.save.mockClear();

      // Re-invite: should update status from 'left' to 'invited'
      const result = await service.inviteAgent('topic-1', 'agent-1');

      // F1：定点 UPDATE 只写 status 一列——role（left 行可能是 editor）与游标
      // （保留 = 离开期间消息仍计未读）都不动
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-1' },
        ['status'],
      );
      expect(payload.status).toBe(ParticipantStatus.INVITED);
      // re-invite 段（既有行）不再整行 save（save 已 clear，若仍调用即为 1）
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual(topic);
    });

    it('should invite multiple agents', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const newParticipant1 = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockParticipantRepo.create.mockReturnValue(newParticipant1);
      mockParticipantRepo.save.mockResolvedValue(newParticipant1);

      await service.inviteAgent('topic-1', 'agent-1');
      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: 'agent-1',
        role: 'member',
        status: ParticipantStatus.INVITED,
        lastReadMessageId: null,
      });

      const newParticipant2 = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-2',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.create.mockReturnValue(newParticipant2);

      const result = await service.inviteAgent('topic-1', 'agent-2');
      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: 'agent-2',
        role: 'member',
        status: ParticipantStatus.INVITED,
        lastReadMessageId: null,
      });
      expect(result).toEqual(topic);
    });

    it('should throw AGENT_NOT_FOUND when agent does not exist', async () => {
      const topic = createMockTopic({ settings: { invitedAgentIds: [] } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      // 统一批 A2.5：存在性校验改走 assertActorUsable（"从未存在"与"已删除"统一 404）
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.inviteAgent('topic-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('inviteAgent：已软删 agent → 4xx AGENT_NOT_FOUND + message 断言（统一批 A2.5）', async () => {
      const topic = createMockTopic({ settings: { invitedAgentIds: [] } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      mockActorProfileService.assertActorUsable.mockRejectedValue(
        new NotFoundException({
          message: 'Agent not found or deleted',
          code: ErrorCode.AGENT_NOT_FOUND,
        }),
      );

      await expect(service.inviteAgent('topic-1', 'agent-deleted')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      // 校验失败不得写 participant 行
      expect(mockParticipantRepo.create).not.toHaveBeenCalled();
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('uninviteAgent', () => {
    it('should remove invited participant row', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const participant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.findOne.mockResolvedValue(participant);
      mockParticipantRepo.remove.mockResolvedValue(participant);

      const result = await service.uninviteAgent('topic-1', 'agent-1');

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'topic-1' } });
      expect(mockParticipantRepo.findOne).toHaveBeenCalledWith({
        where: { topicId: 'topic-1', participantId: 'agent-1' },
      });
      expect(mockParticipantRepo.remove).toHaveBeenCalledWith(participant);
      expect(result).toEqual(topic);
    });

    it('should set active participant to left status', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const participant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.ACTIVE,
      });
      mockParticipantRepo.findOne.mockResolvedValue(participant);

      const result = await service.uninviteAgent('topic-1', 'agent-1');

      // F1：定点 UPDATE 只写 status + leftAt（不整行回写 settings/role/游标）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-1' },
        ['status', 'leftAt'],
      );
      expect(payload.status).toBe(ParticipantStatus.LEFT);
      expect(payload.leftAt).toBeInstanceOf(Date);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual(topic);
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.uninviteAgent('not-found', 'agent-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw NotFoundException when agent is not invited', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      await expect(service.uninviteAgent('topic-1', 'agent-2')).rejects.toThrow(NotFoundException);
      expect(mockParticipantRepo.remove).not.toHaveBeenCalled();
    });

    it('should throw AGENT_NOT_FOUND when agent does not exist', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockResourceValidator.exists.mockRejectedValue(
        new NotFoundException({ message: 'Agent not found', code: ErrorCode.AGENT_NOT_FOUND }),
      );

      await expect(service.uninviteAgent('topic-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });
  });

  // ─── addEditor / removeEditor（v1.46 TOPIC-PERM：D5 边界语义） ───

  describe('编辑者身份与状态边界', () => {
    it.each([ParticipantStatus.INVITED, ParticipantStatus.ACTIVE])(
      '人类 %s 可提升与撤销：忽略参与行的内存类型，按 Actor 档案记录目标',
      async (status) => {
        mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
        const participantId = 'user-2';
        const row = createMockParticipant({
          participantId,
          status,
          participantType: ActorType.AGENT,
        });
        mockParticipantRepo.findOne.mockResolvedValue(row);

        await service.addEditor('topic-1', participantId, true);
        row.role = TopicParticipantRole.EDITOR;
        await service.removeEditor('topic-1', participantId);
        expect(events.persist.mock.calls.map(([, dto]) => dto)).toEqual([
          expect.objectContaining({
            eventType: EventType.AGENT_JOINED,
            actorId: participantId,
            actorType: ActorType.HUMAN,
            payload: {
              participantId,
              participantType: ActorType.HUMAN,
              role: TopicParticipantRole.EDITOR,
            },
          }),
          expect.objectContaining({
            eventType: EventType.AGENT_LEFT,
            actorId: participantId,
            actorType: ActorType.HUMAN,
            payload: {
              participantId,
              participantType: ActorType.HUMAN,
              role: TopicParticipantRole.MEMBER,
            },
          }),
        ]);
        expect(events.publish).toHaveBeenCalledTimes(2);
        expect(mockResourceValidator.exists).not.toHaveBeenCalled();
      },
    );

    it.each([TopicStatus.CLOSED, TopicStatus.ARCHIVED])(
      '%s 话题拒绝两种角色变更',
      async (status) => {
        mockTopicRepo.findOne.mockResolvedValue(createMockTopic({ status }));
        const conflict = { status: 409, response: { code: ErrorCode.RESOURCE_CONFLICT } };
        await expect(service.addEditor('topic-1', 'agent-1')).rejects.toMatchObject(conflict);
        await expect(service.removeEditor('topic-1', 'user-2')).rejects.toMatchObject(conflict);
        expect(mockParticipantRepo.findOne).not.toHaveBeenCalled();
        expect(events.persist).not.toHaveBeenCalled();
      },
    );

    it('拒绝 system 和不存在的目标，不写角色或事件', async () => {
      mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
      const invalid = { status: 400, response: { code: ErrorCode.VALIDATION_ERROR } };
      await expect(service.addEditor('topic-1', SYSTEM_ACTOR_ID)).rejects.toMatchObject(invalid);
      await expect(service.removeEditor('topic-1', SYSTEM_ACTOR_ID)).rejects.toMatchObject(invalid);
      mockActorRepo.find.mockResolvedValue([]);
      await expect(service.removeEditor('topic-1', 'user-missing')).rejects.toMatchObject({
        status: 404,
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
      expect(mockParticipantRepo.update).not.toHaveBeenCalled();
      expect(events.persist).not.toHaveBeenCalled();
    });

    it('创建者缺少 moderator 行或历史行角色错误，也不允许改写', async () => {
      mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
      mockParticipantRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(createMockParticipant({ role: TopicParticipantRole.EDITOR }));
      await expect(service.addEditor('topic-1', 'user-1')).rejects.toMatchObject({ status: 400 });
      await expect(service.removeEditor('topic-1', 'user-1')).rejects.toMatchObject({
        status: 404,
      });
      expect(mockParticipantRepo.update).not.toHaveBeenCalled();
      expect(events.persist).not.toHaveBeenCalled();
    });
  });

  describe('addEditor', () => {
    it.each([
      { target: 'user-2', requireExisting: false },
      { target: 'agent-1', requireExisting: true },
    ])('缺少参与行时不隐式邀请 $target', async ({ target, requireExisting }) => {
      mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
      mockParticipantRepo.findOne.mockResolvedValue(null);
      await expect(service.addEditor('topic-1', target, requireExisting)).rejects.toMatchObject({
        status: 409,
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
      expect(mockParticipantRepo.insert).not.toHaveBeenCalled();
      expect(events.persist).not.toHaveBeenCalled();
    });

    it('无参与行 → 新建 role=editor + status=invited（invited editor 无需 join 即可编辑，D4）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);
      const newParticipant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.create.mockReturnValue(newParticipant);
      mockParticipantRepo.save.mockResolvedValue(newParticipant);

      const result = await service.addEditor('topic-1', 'agent-1');

      expect(mockParticipantRepo.create).toHaveBeenCalledWith({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        role: 'editor',
        status: ParticipantStatus.INVITED,
        // v1.69 D3：受邀时刻游标初始化；mock 无消息 → null
        lastReadMessageId: null,
      });
      expect(mockParticipantRepo.insert).toHaveBeenCalledWith([
        expect.objectContaining({ participantId: 'agent-1', status: ParticipantStatus.INVITED }),
      ]);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual(topic);
    });

    it('member invited 行 → 置 role=editor，保留原 status（不隐式改状态，铁律 #18）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const member = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        role: 'member',
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.findOne.mockResolvedValue(member);

      await service.addEditor('topic-1', 'agent-1');

      // F1：定点 UPDATE **只写 role 一列** —— status 不进 SET 子句，
      // 「不隐式改状态」（铁律 #18）从"代码没写"升级为"结构上不可能写"
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-1' },
        ['role'],
      );
      expect(payload.role).toBe(TopicParticipantRole.EDITOR);
      expect(payload).not.toHaveProperty('status');
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('member active 行 → 置 role=editor，保留 active', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const member = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        role: 'member',
        status: ParticipantStatus.ACTIVE,
      });
      mockParticipantRepo.findOne.mockResolvedValue(member);

      await service.addEditor('topic-1', 'agent-1');

      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-1' },
        ['role'],
      );
      expect(payload.role).toBe(TopicParticipantRole.EDITOR);
      expect(payload).not.toHaveProperty('status'); // active 保持 active
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('已是 editor → 幂等成功（不重复 save 不抛冲突）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const editor = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        role: 'editor',
        status: ParticipantStatus.ACTIVE,
      });
      mockParticipantRepo.findOne.mockResolvedValue(editor);

      const result = await service.addEditor('topic-1', 'agent-1');

      expect(events.persist).not.toHaveBeenCalled();
      expect(mockParticipantRepo.update).not.toHaveBeenCalled();
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual(topic);
    });

    it('status=left 行 → 409（需先重新 invite，不隐式复活历史行，D5）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(
        createMockParticipant({
          topicId: 'topic-1',
          participantId: 'agent-1',
          participantType: ActorType.AGENT,
          role: 'member',
          status: ParticipantStatus.LEFT,
        }),
      );

      await expect(service.addEditor('topic-1', 'agent-1')).rejects.toMatchObject({
        response: { code: ErrorCode.RESOURCE_CONFLICT },
      });
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('目标是 moderator 行（creator 自己）→ 400（creator 不能被提升为 editor）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(
        createMockParticipant({
          topicId: 'topic-1',
          participantId: 'user-1',
          participantType: ActorType.HUMAN,
          role: 'moderator',
          status: ParticipantStatus.ACTIVE,
        }),
      );

      await expect(service.addEditor('topic-1', 'user-1')).rejects.toMatchObject({
        response: { code: ErrorCode.VALIDATION_ERROR },
      });
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('topic 不存在 → 404', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);
      await expect(service.addEditor('not-found', 'agent-1')).rejects.toThrow(NotFoundException);
    });

    it('agent 不存在 → 404 AGENT_NOT_FOUND', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockActorRepo.find.mockResolvedValue([]);

      await expect(service.addEditor('topic-1', 'agent-missing')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND },
      });
    });

    it('addEditor：已软删 agent → 4xx AGENT_NOT_FOUND + message 断言（统一批 A2.5）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockActorRepo.find.mockResolvedValue([
        { id: 'agent-deleted', type: ActorType.AGENT, deletedAt: new Date() } as Actor,
      ]);

      await expect(service.addEditor('topic-1', 'agent-deleted')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_FOUND, message: 'Agent not found or deleted' },
      });
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('removeEditor', () => {
    it('editor active → 降为 member，保留 status 不踢人（D5）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const editor = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        role: 'editor',
        status: ParticipantStatus.ACTIVE,
      });
      mockParticipantRepo.findOne.mockResolvedValue(editor);

      const result = await service.removeEditor('topic-1', 'agent-1');

      // F1：定点 UPDATE 只写 role —— status/joinedAt 不进 SET（"不踢人"的结构保证）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-1' },
        ['role'],
      );
      expect(payload.role).toBe(TopicParticipantRole.MEMBER);
      expect(payload).not.toHaveProperty('status');
      expect(payload).not.toHaveProperty('joinedAt');
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual(topic);
    });

    it('editor invited → 降为 member（仍是受邀者）', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      const editor = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'agent-1',
        participantType: ActorType.AGENT,
        role: 'editor',
        status: ParticipantStatus.INVITED,
      });
      mockParticipantRepo.findOne.mockResolvedValue(editor);

      await service.removeEditor('topic-1', 'agent-1');

      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'agent-1' },
        ['role'],
      );
      expect(payload.role).toBe(TopicParticipantRole.MEMBER);
      expect(payload).not.toHaveProperty('status'); // invited 保持 invited（仍是受邀者）
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('非 editor 行（member）→ 404', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(
        createMockParticipant({
          topicId: 'topic-1',
          participantId: 'agent-1',
          participantType: ActorType.AGENT,
          role: 'member',
          status: ParticipantStatus.ACTIVE,
        }),
      );

      await expect(service.removeEditor('topic-1', 'agent-1')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_IN_TOPIC },
      });
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });

    it('无参与行 → 404', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      await expect(service.removeEditor('topic-1', 'agent-1')).rejects.toMatchObject({
        response: { code: ErrorCode.AGENT_NOT_IN_TOPIC },
      });
    });

    it('topic 不存在 → 404', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);
      await expect(service.removeEditor('not-found', 'agent-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('uninviteUser', () => {
    it('should set participant isActive to false and emit event', async () => {
      const topic = createMockTopic();
      const participant = createMockParticipant({
        topicId: 'topic-1',
        participantId: 'user-2',
        participantType: ActorType.HUMAN,
        status: 'active',
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(participant);

      const result = await service.uninviteUser('topic-1', 'user-2');

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({ where: { id: 'topic-1' } });
      expect(mockParticipantRepo.findOne).toHaveBeenCalledWith({
        where: {
          topicId: 'topic-1',
          participantId: 'user-2',
        },
      });
      // F1：定点 UPDATE 只写 status + leftAt（不整行回写 settings/role/游标）
      const payload = expectPointUpdate(
        mockParticipantRepo.update,
        { topicId: 'topic-1', participantId: 'user-2' },
        ['status', 'leftAt'],
      );
      expect(payload.status).toBe(ParticipantStatus.LEFT);
      expect(payload.leftAt).toBeInstanceOf(Date);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
      expect(result).toEqual({
        topicId: 'topic-1',
        participantId: 'user-2',
        leftAt: payload.leftAt,
      });
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.uninviteUser('not-found', 'user-2')).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException when user is not a participant', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockParticipantRepo.findOne.mockResolvedValue(null);

      await expect(service.uninviteUser('topic-1', 'user-2')).rejects.toThrow(NotFoundException);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('findOneWithParticipants', () => {
    /** Build a task QueryBuilder stub with chainable methods */
    function createTaskQb(
      overrides: {
        getMany?: any;
        getCount?: number;
      } = {},
    ) {
      return {
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(overrides.getMany ?? []),
        getCount: jest.fn().mockResolvedValue(overrides.getCount ?? 0),
      } as unknown as SelectQueryBuilder<Task>;
    }

    it('should return topic with participants, boards, and task counts via QB', async () => {
      const topic = createMockTopic({
        participants: [
          createMockParticipant({
            participantId: 'user-1',
            role: 'moderator',
            status: ParticipantStatus.ACTIVE,
          }),
          createMockParticipant({
            participantId: 'agent-1',
            role: 'member',
            status: ParticipantStatus.ACTIVE,
          }),
        ],
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);

      // Board mocks
      const boards = [{ id: 'b1', name: 'Board 1', taskCount: 3 }];
      mockBoardRepo.find.mockResolvedValue(boards as Board[]);
      mockBoardRepo.count.mockResolvedValue(1);

      // Task mocks via QB chain (4 createQueryBuilder calls in Promise.all)
      const task1 = { id: 't1', title: 'Task 1', status: 'todo', priority: 'p1' } as Task;
      const task2 = { id: 't2', title: 'Task 2', status: 'done', priority: 'p2' } as Task;

      // Override createQueryBuilder to return pre-configured QBs per call:
      // call 1 → tasks (getMany), call 2 → taskCount (getCount),
      // call 3 → openTaskCount (getCount), call 4 → doneTaskCount (getCount)
      const tasksQb = createTaskQb({ getMany: [task1, task2] });
      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(tasksQb)
        .mockReturnValueOnce(createTaskQb({ getCount: 5 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 3 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 2 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(mockTopicRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'topic-1' },
        relations: ['participants'],
      });

      // Verify QB was created 4 times with correct entity
      expect(mockTaskRepo.createQueryBuilder).toHaveBeenCalledTimes(4);
      expect(mockTaskRepo.createQueryBuilder).toHaveBeenCalledWith('task');

      // 回归守卫（B-51/B-55 同类 bug）：orderBy 必须用实体属性名 createdAt 而非列名
      // created_at，否则 take+join+orderBy 触发 TypeORM 0.3.x
      // createOrderByCombinedWithSelectExpression bug（v1.24.0-dev 生产 500 教训）
      expect(tasksQb.orderBy).toHaveBeenCalledWith('task.createdAt', 'DESC');

      // Verify board queries
      expect(mockBoardRepo.find).toHaveBeenCalledWith({
        where: { topicId: 'topic-1' },
        order: { createdAt: 'DESC' },
        take: 5,
      });
      expect(mockBoardRepo.count).toHaveBeenCalledWith({
        where: { topicId: 'topic-1' },
      });

      // Response shape assertions
      expect(result.participants).toHaveLength(2);
      expect(result.participants![0]).toMatchObject({
        participantId: 'user-1',
        role: 'moderator',
        status: ParticipantStatus.ACTIVE,
      });
      expect(result.boardCount).toBe(1);
      expect(result.taskCount).toBe(5);
      expect(result.openTaskCount).toBe(3);
      expect(result.doneTaskCount).toBe(2);
      expect(result.boards).toEqual([{ id: 'b1', name: 'Board 1', taskCount: 3 }]);
      expect(result.tasks).toEqual([
        { id: 't1', title: 'Task 1', status: 'todo', priority: 'p1' },
        { id: 't2', title: 'Task 2', status: 'done', priority: 'p2' },
      ]);
    });

    it('should handle empty tasks and boards', async () => {
      const topic = createMockTopic({ participants: [] });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);

      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(result.participants).toEqual([]);
      expect(result.boardCount).toBe(0);
      expect(result.taskCount).toBe(0);
      expect(result.openTaskCount).toBe(0);
      expect(result.doneTaskCount).toBe(0);
      expect(result.boards).toEqual([]);
      expect(result.tasks).toEqual([]);
    });

    it('should derive invitedAgentIds from participants with invited status', async () => {
      const topic = createMockTopic({
        participants: [
          createMockParticipant({
            participantId: 'user-1',
            status: ParticipantStatus.ACTIVE,
          }),
          createMockParticipant({
            participantId: 'agent-1',
            participantType: ActorType.AGENT,
            status: ParticipantStatus.INVITED,
          }),
          createMockParticipant({
            participantId: 'agent-2',
            participantType: ActorType.AGENT,
            status: ParticipantStatus.INVITED,
          }),
        ],
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);

      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(result.invitedAgentIds).toEqual(['agent-1', 'agent-2']);
    });

    it('should derive wakePolicy for roundtable topic with explicit broadcast setting', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      // 显式值优先（与 roundtable.service resolveWakePolicy 同规）
      const topic = createMockTopic({
        kind: TopicKind.ROUNDTABLE,
        settings: { wakePolicy: WakePolicy.BROADCAST },
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);
      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(result.wakePolicy).toBe('broadcast');
    });

    it('should default roundtable wakePolicy to mention when settings lack explicit value', async () => {
      jest.spyOn(availability, 'isRoundtableEnabled').mockReturnValue(true);
      const topic = createMockTopic({ kind: TopicKind.ROUNDTABLE, settings: {} });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);
      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(result.wakePolicy).toBe('mention');
    });

    it('should not output wakePolicy for normal topics', async () => {
      // normal topic 零感知：即使 settings 里有 wakePolicy 也不输出（字段只服务圆桌 UI）
      const topic = createMockTopic({ settings: { wakePolicy: 'broadcast' } });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);
      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(result).not.toHaveProperty('wakePolicy');
    });

    it('should throw NotFoundException when topic not found', async () => {
      mockTopicRepo.findOne.mockResolvedValue(null);

      await expect(service.findOneWithParticipants('not-found')).rejects.toThrow(NotFoundException);
      await expect(service.findOneWithParticipants('not-found')).rejects.toMatchObject({
        response: { code: ErrorCode.TOPIC_NOT_FOUND },
      });
    });

    it('should filter out left participants from participant list', async () => {
      const topic = createMockTopic({
        participants: [
          createMockParticipant({
            participantId: 'user-1',
            status: ParticipantStatus.ACTIVE,
          }),
          createMockParticipant({
            participantId: 'user-2',
            status: ParticipantStatus.LEFT,
          }),
        ],
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);

      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      expect(result.participants).toHaveLength(1);
      expect(result.participants![0].participantId).toBe('user-1');
      expect(result.participants![0].status).toBe(ParticipantStatus.ACTIVE);
    });

    it('should filter out SYSTEM sentinel participants（公告通道哨兵不是成员，计数口径=过滤后数组）', async () => {
      const topic = createMockTopic({
        participants: [
          createMockParticipant({
            participantId: 'user-1',
            status: ParticipantStatus.ACTIVE,
          }),
          // 哨兵 actor（sendSystemMessage 为私密桌自动 join，mockActorRepo 默认
          // 非 user-/agent- 前缀归为 SYSTEM）：公告通道实现细节，不是话题成员
          createMockParticipant({
            participantId: '00000000-0000-0000-0000-000000000000',
            status: ParticipantStatus.ACTIVE,
          }),
          createMockParticipant({
            participantId: 'agent-1',
            status: ParticipantStatus.ACTIVE,
          }),
        ],
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);

      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));

      const result = await service.findOneWithParticipants('topic-1');

      // 哨兵被过滤：仅真实成员进入返回数组（参与者面板计数口径 = 过滤后长度）
      expect(result.participants).toHaveLength(2);
      expect(result.participants!.map((p) => p.participantId)).toEqual(['user-1', 'agent-1']);
      // 剩余成员类型映射正确（system 无漏网路径）
      expect(result.participants![0]).toMatchObject({
        participantId: 'user-1',
        participantType: 'human',
      });
      expect(result.participants![1]).toMatchObject({
        participantId: 'agent-1',
        participantType: 'agent',
      });
      // 哨兵行保留在 DB（公告通道需要）：服务不写库，topic.participants 原样
      expect(topic.participants).toHaveLength(3);
    });

    it('软删 agent 与软删 user 重现于参与者列表：真名保留 + deletedAt 非空（R12 契约）', async () => {
      const topic = createMockTopic({
        participants: [
          createMockParticipant({
            participantId: 'agent-1',
            participantType: ActorType.AGENT,
            status: ParticipantStatus.ACTIVE,
          }),
          createMockParticipant({
            participantId: 'user-1',
            participantType: ActorType.HUMAN,
            status: ParticipantStatus.ACTIVE,
          }),
        ],
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);
      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));
      // 软删行：withDeleted 语义经 mock 透传（deletedAt 非空）
      mockActorRepo.find.mockResolvedValueOnce([
        {
          id: 'agent-1',
          type: ActorType.AGENT,
          deletedAt: new Date('2024-06-01T00:00:00Z'),
        } as Actor,
        {
          id: 'user-1',
          type: ActorType.HUMAN,
          deletedAt: new Date('2024-07-01T00:00:00Z'),
        } as Actor,
      ]);

      const result = await service.findOneWithParticipants('topic-1');

      // 软删 actor 不再被过滤（原实现 actors 查询软删过滤 → 漏判），真名 + deletedAt 重现
      expect(result.participants).toHaveLength(2);
      expect(result.participants![0]).toMatchObject({
        participantId: 'agent-1',
        participantType: 'agent',
        name: 'Bot-1',
        deletedAt: '2024-06-01T00:00:00.000Z',
      });
      expect(result.participants![1]).toMatchObject({
        participantId: 'user-1',
        participantType: 'human',
        name: 'Alice',
        deletedAt: '2024-07-01T00:00:00.000Z',
      });
    });

    it('真孤儿参与者被过滤（R12：公共服务不进 map，过滤条件显式挡孤儿）', async () => {
      const topic = createMockTopic({
        participants: [
          createMockParticipant({
            participantId: 'user-1',
            status: ParticipantStatus.ACTIVE,
          }),
          // actors 表无行的真孤儿：不得以 'Unknown Actor' 混入成员面板
          createMockParticipant({
            participantId: 'orphan-1',
            status: ParticipantStatus.ACTIVE,
          }),
        ],
      });
      mockTopicRepo.findOne.mockResolvedValue(topic);
      mockBoardRepo.find.mockResolvedValue([]);
      mockBoardRepo.count.mockResolvedValue(0);
      mockTaskRepo.createQueryBuilder
        .mockReturnValueOnce(createTaskQb({ getMany: [] }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }))
        .mockReturnValueOnce(createTaskQb({ getCount: 0 }));
      // actors 无 orphan-1 行（真孤儿不进 map）
      mockActorRepo.find.mockResolvedValueOnce([{ id: 'user-1', type: ActorType.HUMAN } as Actor]);

      const result = await service.findOneWithParticipants('topic-1');

      expect(result.participants).toHaveLength(1);
      expect(result.participants![0].participantId).toBe('user-1');
    });
  });

  it('暂停时旧链接和删除消息都返回 404，不更改原话题或消息', async () => {
    const row = createMockTopic({ kind: TopicKind.ROUNDTABLE });
    mockTopicRepo.findOne.mockResolvedValue(row);
    await expect(service.findById(row.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.findOneWithParticipants(row.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.removeMessage(row.id, 'msg-1', 'agent-1')).rejects.toMatchObject({
      status: 404,
    });
    expect(mockMessageRepo.softRemove).not.toHaveBeenCalled();
    expect(row.kind).toBe(TopicKind.ROUNDTABLE);
  });

  describe('removeMessage', () => {
    beforeEach(() => {
      mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
    });
    it('should soft remove own message', async () => {
      const message = createMockMessage({ senderId: 'agent-1' });
      mockMessageRepo.findOne.mockResolvedValue(message);
      mockMessageRepo.softRemove.mockResolvedValue(message);

      const result = await service.removeMessage('topic-1', 'msg-1', 'agent-1');

      expect(mockMessageRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'msg-1', topicId: 'topic-1' },
      });
      expect(mockMessageRepo.softRemove).toHaveBeenCalledWith(message);
      // 审计（Phase 2）：DELETE + message；newData 白名单 {messageId, topicId}（无 content）
      expect(mockAuditService.log).toHaveBeenCalledWith({
        action: AuditAction.DELETE,
        entityType: 'message',
        entityId: 'msg-1',
        actorId: 'agent-1',
        newData: { messageId: 'msg-1', topicId: 'topic-1' },
        source: 'api',
      });
      expect(result).toEqual({ messageId: 'msg-1', deleted: true });
    });

    it('should throw NotFoundException when message not found', async () => {
      mockMessageRepo.findOne.mockResolvedValue(null);

      await expect(service.removeMessage('topic-1', 'msg-1', 'agent-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ForbiddenException when deleting others message', async () => {
      const message = createMockMessage({ senderId: 'agent-2' });
      mockMessageRepo.findOne.mockResolvedValue(message);

      await expect(service.removeMessage('topic-1', 'msg-1', 'agent-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockMessageRepo.softRemove).not.toHaveBeenCalled();
    });
  });

  /**
   * ===========================================================================
   * 未读语义批（v1.96.0-dev：D1 发送不冲未读 / D2 发送响应附未读+提及 /
   * D3 写时提及提取 / D4 mentions_only 读路径 / D5 设置端点 / D9 定点更新）
   * ===========================================================================
   *
   * 分层说明：本块锁**领域与 SQL 生成**（service 层）；真 PG 行为（谓词真的命中、
   * jsonb `@>` 语义、并发）由 unread-cursor / agent-unread 两个 e2e 套件锁
   * （铁律 #23：jsonb 查询 mock 测不出 SQL 生成）。
   */
  describe('未读语义批（D1/D2/D3/D4/D5/D9）', () => {
    /**
     * 合法 v4 UUID 常量：sendMessage 的 replyTo 前置校验走 uuidRegex（格式错误 → 400），
     * 故回复类用例必须用真 UUID 形状的字符串，不能像其它 id 那样用 'parent-1' 之类占位。
     */
    const PARENT_UUID = '11111111-1111-4111-8111-111111111111';
    const SYS_PARENT_UUID = '22222222-2222-4222-8222-222222222222';
    const OUT_PARENT_UUID = '33333333-3333-4333-8333-333333333333';

    /** 让 resolveProfiles 能解析出指定 id → 显示名（经 mock 的公共解析链路） */
    function stubProfiles(rows: Array<{ id: string; name: string; type?: ActorType }>): void {
      mockActorRepo.find.mockResolvedValue(
        rows.map((r) => ({ id: r.id, type: r.type ?? ActorType.AGENT, deletedAt: null })) as any,
      );
      mockUserRepo.findBy.mockResolvedValue(
        rows
          .filter((r) => (r.type ?? ActorType.AGENT) === ActorType.HUMAN)
          .map((r) => ({ id: r.id, displayName: r.name, avatarUrl: null })) as any,
      );
      mockAgentRepo.findBy.mockResolvedValue(
        rows
          .filter((r) => (r.type ?? ActorType.AGENT) === ActorType.AGENT)
          .map((r) => ({ id: r.id, name: r.name, avatarUrl: null, description: null })) as any,
      );
    }

    /** 参与者行候选（resolveMentionIds 的取数面） */
    function stubParticipantRows(ids: string[]): void {
      mockParticipantRepo.find.mockResolvedValue(ids.map((id) => ({ participantId: id })) as any);
    }

    /** 空未读计数 QB（buildMessageResponse 的 unreadCount 计算） */
    function stubUnreadCount(count: number): { andWhere: jest.Mock } {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(count),
      };
      mockMessageRepo.createQueryBuilder.mockReturnValue(
        qb as unknown as SelectQueryBuilder<Message>,
      );
      return qb;
    }

    describe('D3 resolveMentionIds（写时提取，经 sendMessage 可观测）', () => {
      it('应把 @显示名 展开为全部同名参与者的 id（name→ids 多值映射，禁单值覆盖）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m1', content: 'hey @Alice please look' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        // 两个同名参与者：单值映射（Map<name,id>）会只保留后者 → 静默漏提
        stubParticipantRows(['a1', 'a2', 'sender-1']);
        stubProfiles([
          { id: 'a1', name: 'Alice' },
          { id: 'a2', name: 'Alice' },
          { id: 'sender-1', name: 'Sender' },
        ]);
        stubUnreadCount(0);

        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'hey @Alice please look',
        });

        const created = mockMessageRepo.create.mock.calls[0][0] as { mentions: string[] };
        expect(created.mentions.sort()).toEqual(['a1', 'a2']);
      });

      it('@all 应记为广播令牌 "*"，且 id 一律小写', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m2' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        // 大写 id：写入侧必须 toLowerCase，否则两读面（PG ::text 小写）漂移
        stubParticipantRows(['ABC-DEF', 'sender-1']);
        stubProfiles([
          { id: 'ABC-DEF', name: 'Bob' },
          { id: 'sender-1', name: 'Sender' },
        ]);
        stubUnreadCount(0);

        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: '@Bob @all ping',
        });

        const created = mockMessageRepo.create.mock.calls[0][0] as { mentions: string[] };
        expect(created.mentions.sort()).toEqual(['*', 'abc-def']);
      });

      it('代码块 / 引用 / inline code 里的 @ 不算提及（复用圆桌剥噪规则）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m3' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['a1', 'sender-1']);
        stubProfiles([
          { id: 'a1', name: 'Alice' },
          { id: 'sender-1', name: 'Sender' },
        ]);
        stubUnreadCount(0);

        const content = ['```', '@Alice', '```', '> @Alice', 'inline `@Alice` here'].join('\n');
        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, { content });

        const created = mockMessageRepo.create.mock.calls[0][0] as { mentions: string[] };
        expect(created.mentions).toEqual([]);
      });

      it('replyTo 闭环：父消息发送者被追加；自己回复自己 / 系统哨兵 / 非参与者一律跳过', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m4' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['parent-sender', 'sender-1']);
        stubProfiles([
          { id: 'parent-sender', name: 'Carol' },
          { id: 'sender-1', name: 'Sender' },
        ]);
        stubUnreadCount(0);
        // replyTo 校验 + 闭环各读一次父消息（校验读 select id/topicId，闭环读 senderId）
        mockMessageRepo.findOne.mockResolvedValue(
          createMockMessage({ id: PARENT_UUID, topicId: 'topic-1', senderId: 'parent-sender' }),
        );

        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'no at-signs here',
          replyTo: PARENT_UUID,
        });

        const created = mockMessageRepo.create.mock.calls[0][0] as { mentions: string[] };
        expect(created.mentions).toEqual(['parent-sender']);
      });

      it('replyTo 指向自己发的消息 → 不追加（自发永不计入自己未读）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m5' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['sender-1']);
        stubProfiles([{ id: 'sender-1', name: 'Sender' }]);
        stubUnreadCount(0);
        mockMessageRepo.findOne.mockResolvedValue(
          createMockMessage({ id: PARENT_UUID, topicId: 'topic-1', senderId: 'sender-1' }),
        );

        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'self reply',
          replyTo: PARENT_UUID,
        });

        const created = mockMessageRepo.create.mock.calls[0][0] as { mentions: string[] };
        expect(created.mentions).toEqual([]);
      });

      it('replyTo 指向系统哨兵 / 已离开（无参与行）的发送者 → 跳过', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m6' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        // 参与行只有 sender-1：system 哨兵与 outsider 都不在候选内
        stubParticipantRows(['sender-1']);
        stubProfiles([{ id: 'sender-1', name: 'Sender' }]);
        stubUnreadCount(0);

        mockMessageRepo.findOne.mockResolvedValue(
          createMockMessage({ id: SYS_PARENT_UUID, topicId: 'topic-1', senderId: SYSTEM_ACTOR_ID }),
        );
        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'x',
          replyTo: SYS_PARENT_UUID,
        });
        expect(
          (mockMessageRepo.create.mock.calls[0][0] as { mentions: string[] }).mentions,
        ).toEqual([]);

        mockMessageRepo.findOne.mockResolvedValue(
          createMockMessage({ id: OUT_PARENT_UUID, topicId: 'topic-1', senderId: 'outsider' }),
        );
        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'y',
          replyTo: OUT_PARENT_UUID,
        });
        expect(
          (mockMessageRepo.create.mock.calls[1][0] as { mentions: string[] }).mentions,
        ).toEqual([]);
      });

      it('fail-open：提取失败 → 不写该列（DB default [] 兜底）+ 响应省略 mentions 键', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m7' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        // 候选取数炸掉 → resolveMentionIds reject → catch 分支
        mockParticipantRepo.find.mockRejectedValue(new Error('participant query blew up'));
        stubUnreadCount(0);

        const result = await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'hello',
        });

        // 不写该列（绝不写 null——jsonb NOT NULL 会 23502）
        expect(mockMessageRepo.create).toHaveBeenCalledWith(
          expect.not.objectContaining({ mentions: expect.anything() }),
        );
        // F8 加严：create 载荷的**键集合**里根本没有 mentions（上一条只证明"值不匹配"，
        // 若有人写成 `mentions: undefined` 仍会带出该键——DB 默认值兜底依赖的是**键缺席**）
        const createPayload = mockMessageRepo.create.mock.calls[0][0] as Record<string, unknown>;
        expect(Object.keys(createPayload)).not.toContain('mentions');
        expect(Object.keys(createPayload)).toEqual([
          'topicId',
          'senderId',
          'senderType',
          'type',
          'content',
          'replyToId',
          'metadata',
        ]);
        // 响应省略 mentions 键（省略 ≠ 无提及）
        expect(result).not.toHaveProperty('mentions');
        expect(Object.keys(result as Record<string, unknown>)).not.toContain('mentions');
      });

      it('幂等路径同样回填 mentions（事务内 create 载荷）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-m8' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        mockIdempotencyRepo.save.mockResolvedValue({ id: 'rec-m8' } as IdempotencyRecord);
        stubParticipantRows(['a1', 'sender-1']);
        stubProfiles([
          { id: 'a1', name: 'Alice' },
          { id: 'sender-1', name: 'Sender' },
        ]);
        stubUnreadCount(0);

        await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: '@Alice hi',
          clientRequestId: 'req-m8',
        });

        expect(mockMessageRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({ mentions: ['a1'] }),
        );
      });
    });

    describe('D4 getUnread mentionsOnly（模式与锚点正交）', () => {
      it('参与行开启 mentions_only 且无游标 → mentionsOnly=true + 谓词追加提及过滤', async () => {
        const topic = createMockTopic({ messageCount: 9 });
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockParticipantRepo.findOne.mockResolvedValue(
          createMockParticipant({
            lastReadMessageId: null,
            notificationSettings: { mute: false, mentions_only: true },
          }),
        );
        const countQb = {
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getCount: jest.fn().mockResolvedValue(2),
        };
        const fetchQb = createMockQueryBuilder([], 2);
        mockMessageRepo.createQueryBuilder
          .mockReturnValueOnce(countQb as unknown as SelectQueryBuilder<Message>)
          .mockReturnValueOnce(fetchQb as unknown as SelectQueryBuilder<Message>);

        const result = await service.getUnread('topic-1', {}, 'user-1', ActorType.HUMAN);

        expect(result.mentionsOnly).toBe(true);
        // 谓词：JSON.stringify([actorId]) + '"*"' 标量广播令牌
        expect(countQb.andWhere).toHaveBeenCalledWith(
          `(message.mentions @> :meMention::jsonb OR message.mentions @> '"*"'::jsonb)`,
          { meMention: JSON.stringify(['user-1']) },
        );
        // count 与 list 必须同口径（否则 hasMore 会撒谎）
        expect(fetchQb.andWhere).toHaveBeenCalledWith(
          `(message.mentions @> :meMention::jsonb OR message.mentions @> '"*"'::jsonb)`,
          { meMention: JSON.stringify(['user-1']) },
        );
      });

      it('无参与行 → mentionsOnly=false（无设置可读）且不追加提及谓词', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockParticipantRepo.findOne.mockResolvedValue(null);
        const countQb = {
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getCount: jest.fn().mockResolvedValue(0),
        };
        mockMessageRepo.createQueryBuilder
          .mockReturnValueOnce(countQb as unknown as SelectQueryBuilder<Message>)
          .mockReturnValueOnce(
            createMockQueryBuilder([], 0) as unknown as SelectQueryBuilder<Message>,
          );

        const result = await service.getUnread('topic-1', {}, 'user-1', ActorType.HUMAN);

        expect(result.mentionsOnly).toBe(false);
        for (const call of countQb.andWhere.mock.calls) {
          expect(String(call[0])).not.toContain('message.mentions @>');
        }
      });

      it('锚点悬空降级分支**沿用该行设置**（模式与锚点正交，禁在悬空时分岔两读面）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        mockParticipantRepo.findOne.mockResolvedValue(
          createMockParticipant({
            lastReadMessageId: 'msg-deleted',
            notificationSettings: { mentions_only: true },
          }),
        );
        // 锚点消息软删 → findOne 返回 null → 降级全量；但模式仍为 true
        mockMessageRepo.findOne.mockResolvedValue(null);
        const countQb = {
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getCount: jest.fn().mockResolvedValue(1),
        };
        mockMessageRepo.createQueryBuilder
          .mockReturnValueOnce(countQb as unknown as SelectQueryBuilder<Message>)
          .mockReturnValueOnce(
            createMockQueryBuilder([], 1) as unknown as SelectQueryBuilder<Message>,
          );

        const result = await service.getUnread('topic-1', {}, 'user-1', ActorType.HUMAN);

        expect(result.mentionsOnly).toBe(true);
        expect(result).not.toHaveProperty('lastReadMessageId'); // 降级分支不回带锚点
        expect(countQb.andWhere).toHaveBeenCalledWith(
          `(message.mentions @> :meMention::jsonb OR message.mentions @> '"*"'::jsonb)`,
          { meMention: JSON.stringify(['user-1']) },
        );
      });

      it('无 actorId 分支也带 mentionsOnly=false（响应形状对调用方恒定）', async () => {
        mockTopicRepo.findOne.mockResolvedValue(createMockTopic({ messageCount: 4 }));

        const result = await service.getUnread('topic-1', {}, undefined);

        expect(result.mentionsOnly).toBe(false);
        expect(result.unreadCount).toBe(4);
      });

      it('脏设置值（字符串 "true"）按 false 处理（严格 === true，与 DB @> 同口径）', async () => {
        mockTopicRepo.findOne.mockResolvedValue(createMockTopic());
        mockParticipantRepo.findOne.mockResolvedValue(
          createMockParticipant({
            lastReadMessageId: null,
            notificationSettings: { mentions_only: 'true' },
          }),
        );
        mockMessageRepo.createQueryBuilder
          .mockReturnValueOnce({
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            getCount: jest.fn().mockResolvedValue(0),
          } as unknown as SelectQueryBuilder<Message>)
          .mockReturnValueOnce(
            createMockQueryBuilder([], 0) as unknown as SelectQueryBuilder<Message>,
          );

        const result = await service.getUnread('topic-1', {}, 'user-1', ActorType.HUMAN);

        expect(result.mentionsOnly).toBe(false);
      });
    });

    describe('D2 发送响应附带字段（fail-open 语义）', () => {
      it('应附 unreadCount（与 GET unread 同源口径，含提及模式）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-r1' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['sender-1']);
        stubProfiles([{ id: 'sender-1', name: 'Sender' }]);
        // resolveUnreadContext：sender 的参与行（锚点 msg-0，开启静默）
        mockParticipantRepo.findOne.mockResolvedValue(
          createMockParticipant({
            lastReadMessageId: 'msg-0',
            notificationSettings: { mentions_only: true },
          }),
        );
        mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: 'msg-0' }));
        const qb = stubUnreadCount(3);

        const result = await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'hello',
        });

        expect(result.unreadCount).toBe(3);
        // 与 GET unread 同谓词：提及模式被带上（不是硬编码 false）
        expect(qb.andWhere).toHaveBeenCalledWith(
          `(message.mentions @> :meMention::jsonb OR message.mentions @> '"*"'::jsonb)`,
          { meMention: JSON.stringify(['sender-1']) },
        );
      });

      it('首次发言 auto-join 例外：INSERT 分支游标落本条 → unreadCount=0（join 语义）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-first' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['sender-1']);
        stubProfiles([{ id: 'sender-1', name: 'Sender' }]);
        // auto-join 后行存在且游标 = 本条消息（与 INSERT 分支同语义）
        mockParticipantRepo.findOne.mockResolvedValue(
          createMockParticipant({ lastReadMessageId: 'msg-first' }),
        );
        mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: 'msg-first' }));
        stubUnreadCount(0);

        const result = await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'first!',
        });

        expect(result.unreadCount).toBe(0);
        // $3 只作用于 INSERT 分支（首发 auto-join 的加入点即已读点）
        expect(mockEntityManager.query).toHaveBeenCalledWith(expect.any(String), [
          'topic-1',
          'sender-1',
          'msg-first',
        ]);
      });

      it('unreadCount 计算失败 → 省略键（省略 ≠ 0）+ 发送仍成功', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-r2' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['sender-1']);
        stubProfiles([{ id: 'sender-1', name: 'Sender' }]);
        mockParticipantRepo.findOne.mockRejectedValue(new Error('count blew up'));

        const result = await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'hi',
        });

        expect(result).not.toHaveProperty('unreadCount');
        expect(result.id).toBe('msg-r2'); // 发送本身成功
      });

      it('响应 mentions 与提取结果一致（提取成功且无提及 → []，不是省略）', async () => {
        const topic = createMockTopic();
        mockTopicRepo.findOne.mockResolvedValue(topic);
        const saved = createMockMessage({ id: 'msg-r3' });
        mockMessageRepo.create.mockReturnValue(saved);
        mockMessageRepo.save.mockResolvedValue(saved);
        stubParticipantRows(['sender-1']);
        stubProfiles([{ id: 'sender-1', name: 'Sender' }]);
        mockParticipantRepo.findOne.mockResolvedValue(createMockParticipant());
        stubUnreadCount(0);

        const result = await service.sendMessage('topic-1', 'sender-1', ActorType.AGENT, {
          content: 'no mentions at all',
        });

        expect(result).toHaveProperty('mentions');
        expect(result.mentions).toEqual([]);
      });
    });

    describe('D5 updateNotificationSettings（逐态逐可见性 + hiddenUnreadCount）', () => {
      /** 走一遍成功路径所需的 mock 装配 */
      function stubSuccessPath(opts: {
        preSettings?: Record<string, unknown>;
        postSettings?: Record<string, unknown>;
        status?: string;
        visibility?: Visibility;
        offCount?: number;
        onCount?: number;
        countThrows?: boolean;
      }) {
        mockTopicRepo.findOne.mockResolvedValue(
          createMockTopic({ settings: { visibility: opts.visibility ?? Visibility.OPEN } }),
        );
        const pre = createMockParticipant({
          status: opts.status ?? 'active',
          notificationSettings: opts.preSettings ?? { mute: false, mentions_only: false },
          lastReadMessageId: 'msg-0',
        });
        const post = createMockParticipant({
          status: opts.status ?? 'active',
          notificationSettings: opts.postSettings ?? { mute: false, mentions_only: true },
          lastReadMessageId: 'msg-0',
        });
        // 第 1 次 = 前置条件；第 2 次 = 写后读回；第 3 次 = resolveUnreadContext
        mockParticipantRepo.findOne
          .mockResolvedValueOnce(pre)
          .mockResolvedValueOnce(post)
          .mockResolvedValue(post);
        mockMessageRepo.findOne.mockResolvedValue(createMockMessage({ id: 'msg-0' }));
        if (opts.countThrows) {
          mockMessageRepo.createQueryBuilder.mockReturnValue({
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            getCount: jest.fn().mockRejectedValue(new Error('count blew up')),
          } as unknown as SelectQueryBuilder<Message>);
        } else {
          mockMessageRepo.createQueryBuilder
            .mockReturnValueOnce({
              where: jest.fn().mockReturnThis(),
              andWhere: jest.fn().mockReturnThis(),
              getCount: jest.fn().mockResolvedValue(opts.offCount ?? 7),
            } as unknown as SelectQueryBuilder<Message>)
            .mockReturnValueOnce({
              where: jest.fn().mockReturnThis(),
              andWhere: jest.fn().mockReturnThis(),
              getCount: jest.fn().mockResolvedValue(opts.onCount ?? 2),
            } as unknown as SelectQueryBuilder<Message>);
        }
      }

      it('话题不存在 → 404 TOPIC_NOT_FOUND(2000)', async () => {
        mockTopicRepo.findOne.mockResolvedValue(null);

        await expect(
          service.updateNotificationSettings('topic-x', 'user-1', { mentionsOnly: true }),
        ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_NOT_FOUND } });
      });

      it('PRIVATE + 非参与者 → 404 TOPIC_NOT_FOUND（安全隐没，message 双候选指引）', async () => {
        mockTopicRepo.findOne.mockResolvedValue(
          createMockTopic({ settings: { visibility: Visibility.PRIVATE } }),
        );
        mockParticipantRepo.findOne.mockResolvedValue(null);

        const err = await service
          .updateNotificationSettings('topic-1', 'stranger', { mentionsOnly: true })
          .catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundException);
        expect(err.response.code).toBe(ErrorCode.TOPIC_NOT_FOUND);
        expect(err.response.message).toContain('ask the topic creator');
        // 隐没路径绝不写库
        expect(mockParticipantRepo.query).not.toHaveBeenCalled();
      });

      it('PRIVATE + left → 404 TOPIC_NOT_FOUND（left 视同无行）', async () => {
        mockTopicRepo.findOne.mockResolvedValue(
          createMockTopic({ settings: { visibility: Visibility.PRIVATE } }),
        );
        mockParticipantRepo.findOne.mockResolvedValue(createMockParticipant({ status: 'left' }));

        await expect(
          service.updateNotificationSettings('topic-1', 'user-1', { mentionsOnly: true }),
        ).rejects.toMatchObject({ response: { code: ErrorCode.TOPIC_NOT_FOUND } });
      });

      it('OPEN + 非参与者 → 403 AGENT_NOT_IN_TOPIC(1006)，message 指向 join', async () => {
        mockTopicRepo.findOne.mockResolvedValue(
          createMockTopic({ settings: { visibility: Visibility.OPEN } }),
        );
        mockParticipantRepo.findOne.mockResolvedValue(null);

        const err = await service
          .updateNotificationSettings('topic-1', 'stranger', { mentionsOnly: true })
          .catch((e) => e);
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.response.code).toBe(ErrorCode.AGENT_NOT_IN_TOPIC);
        expect(err.response.message).toContain('POST /topics/:id/join');
        expect(err.response.message).not.toContain('Re-join');
      });

      it('OPEN + left → 403 AGENT_NOT_IN_TOPIC(1006)，message 指向 re-join（分岔）', async () => {
        mockTopicRepo.findOne.mockResolvedValue(
          createMockTopic({ settings: { visibility: Visibility.OPEN } }),
        );
        mockParticipantRepo.findOne.mockResolvedValue(createMockParticipant({ status: 'left' }));

        const err = await service
          .updateNotificationSettings('topic-1', 'user-1', { mentionsOnly: true })
          .catch((e) => e);
        expect(err.response.code).toBe(ErrorCode.AGENT_NOT_IN_TOPIC);
        expect(err.response.message).toContain('Re-join');
      });

      it('invited 行允许设置（受邀即有行）', async () => {
        stubSuccessPath({ status: 'invited' });

        const result = await service.updateNotificationSettings('topic-1', 'user-1', {
          mentionsOnly: true,
        });

        expect(result.mentionsOnly).toBe(true);
        expect(mockParticipantRepo.query).toHaveBeenCalledTimes(1);
      });

      it('archived / closed 话题允许设置（设置与生命周期正交）', async () => {
        for (const status of [TopicStatus.ARCHIVED, TopicStatus.CLOSED]) {
          mockParticipantRepo.query.mockClear();
          mockTopicRepo.findOne.mockResolvedValue(
            createMockTopic({ status, settings: { visibility: Visibility.OPEN } }),
          );
          mockParticipantRepo.findOne.mockReset();
          stubSuccessPath({});

          const result = await service.updateNotificationSettings('topic-1', 'user-1', {
            mentionsOnly: true,
          });
          expect(result.mentionsOnly).toBe(true);
          expect(mockParticipantRepo.query).toHaveBeenCalledTimes(1);
        }
      });

      it('写走 SQL 侧 jsonb 合并（键名常量插值 + $3::boolean 绑定，保留 mute 等既有键）', async () => {
        stubSuccessPath({ preSettings: { mute: true, mentions_only: false } });

        await service.updateNotificationSettings('topic-1', 'user-1', { mentionsOnly: true });

        const [sql, params] = mockParticipantRepo.query.mock.calls[0];
        // 键名模板插值（裸 SQL 写不出绑定占位符；键名是编译期常量，值面全绑定）
        expect(sql).toContain(`jsonb_build_object('${NOTIFY_KEY_MENTIONS_ONLY}', $3::boolean)`);
        // 合并（||）而不是整体替换 → mute 等既有键被保留
        expect(sql).toContain('notification_settings = notification_settings ||');
        expect(sql).toContain('WHERE topic_id = $1 AND participant_id = $2');
        // 值走参数绑定 + boolean cast（字面量 '"{$v}"' 是非法 SQL）
        expect(params).toEqual(['topic-1', 'user-1', true]);
      });

      it('响应以库读回为准（不是内存推导）：读回 false 就报 false', async () => {
        // 请求 true，但读回的库值仍是 false（模拟并发/写入未生效）→ 响应必须说实话
        stubSuccessPath({
          preSettings: { mentions_only: false },
          postSettings: { mentions_only: false },
        });

        const result = await service.updateNotificationSettings('topic-1', 'user-1', {
          mentionsOnly: true,
        });

        expect(result.mentionsOnly).toBe(false);
        // 结果模式为 false → 省略 hiddenUnreadCount（省略 ≠ 0）
        expect(result).not.toHaveProperty('hiddenUnreadCount');
        // 且不做 hidden 计算（省两次 COUNT）
        expect(mockMessageRepo.createQueryBuilder).not.toHaveBeenCalled();
      });

      it('hiddenUnreadCount = mode off 计数 − mode on 计数（模式为 true 时恒附）', async () => {
        stubSuccessPath({ offCount: 7, onCount: 2 });

        const result = await service.updateNotificationSettings('topic-1', 'user-1', {
          mentionsOnly: true,
        });

        expect(result).toEqual({
          topicId: 'topic-1',
          mentionsOnly: true,
          hiddenUnreadCount: 5,
        });
        // 两次 COUNT 走同一锚点、只有模式不同（定义式：off − on）
        const calls = mockMessageRepo.createQueryBuilder.mock.calls;
        expect(calls).toHaveLength(2);
      });

      it('hiddenUnreadCount 的 COUNT 失败 → 省略键（fail-open）+ 设置写入已生效', async () => {
        stubSuccessPath({ countThrows: true });

        const result = await service.updateNotificationSettings('topic-1', 'user-1', {
          mentionsOnly: true,
        });

        expect(result.mentionsOnly).toBe(true);
        expect(result).not.toHaveProperty('hiddenUnreadCount');
        // 设置写入本身成功（UPDATE 已发出）
        expect(mockParticipantRepo.query).toHaveBeenCalledTimes(1);
      });

      it('幂等：重复提交同一值 → 同结果（合并语义天然幂等）', async () => {
        stubSuccessPath({ offCount: 7, onCount: 2 });
        const first = await service.updateNotificationSettings('topic-1', 'user-1', {
          mentionsOnly: true,
        });

        mockParticipantRepo.findOne.mockReset();
        mockParticipantRepo.query.mockClear();
        stubSuccessPath({ offCount: 7, onCount: 2 });
        const second = await service.updateNotificationSettings('topic-1', 'user-1', {
          mentionsOnly: true,
        });

        expect(second).toEqual(first);
      });
    });
  });

  /**
   * F1 汇总回归锁（v1.96.0-dev 未读语义批终审修复）。
   *
   * 逐处单测（join/leave/removeParticipant/inviteAgent/addEditor/removeEditor/
   * uninviteAgent/uninviteUser）已各自锁了载荷键集合；本用例再把 8 处串成一条链，
   * 锁**同一个不变量**：既有行写路径**永不整行 save()**，且载荷键**永远只落在
   * {status, leftAt, joinedAt, lastReadMessageId, role} 白名单内**。
   *
   * 为什么需要这条：单点测试在「某人把某一处改回 save()」时会红，但若新增第 9 处
   * 整行写路径则无人发现——白名单式反向锁把"新列/新路径"变成显式评审事件。
   */
  describe('F1：既有行写路径不整行回写（并发 PATCH notification-settings 防线）', () => {
    it('8 处操作全部定点 UPDATE，载荷永不出现 notificationSettings，save 零调用', async () => {
      const topic = createMockTopic();
      mockTopicRepo.findOne.mockResolvedValue(topic);
      // 同一参与行带静默设置（= 会被整行 save 静默翻回的那一列），跨 8 个操作复用
      const row = createMockParticipant({
        participantId: 'user-2',
        participantType: ActorType.AGENT,
        role: 'member',
        status: ParticipantStatus.LEFT,
        notificationSettings: { mute: false, mentions_only: true },
      });
      mockParticipantRepo.findOne.mockResolvedValue(row);
      // 让 resolveProfiles（removeParticipant 的 resolveActorTypes 用）能解析出类型
      mockActorRepo.find.mockResolvedValue([
        { id: 'user-2', type: ActorType.AGENT, deletedAt: null },
      ] as any);
      mockAgentRepo.findBy.mockResolvedValue([
        { id: 'user-2', name: 'Agent Two', avatarUrl: null, description: null },
      ] as any);

      // ① join：left → active
      row.status = ParticipantStatus.LEFT;
      await service.join('topic-1', 'user-2', ActorType.AGENT);
      // ② leave：active → left
      row.status = ParticipantStatus.ACTIVE;
      await service.leave('topic-1', 'user-2', ActorType.AGENT);
      // ③ removeParticipant：active → left（操作者是别人）
      row.status = ParticipantStatus.ACTIVE;
      await service.removeParticipant('topic-1', 'operator-1', 'user-2');
      // ④ inviteAgent：left → invited
      row.status = ParticipantStatus.LEFT;
      await service.inviteAgent('topic-1', 'user-2');
      // ⑤ addEditor：member → editor（status 不动）
      row.status = ParticipantStatus.ACTIVE;
      row.role = TopicParticipantRole.MEMBER;
      await service.addEditor('topic-1', 'user-2');
      // ⑥ removeEditor：editor → member（status 不动）
      row.role = TopicParticipantRole.EDITOR;
      await service.removeEditor('topic-1', 'user-2');
      // ⑦ uninviteAgent：active → left
      row.status = ParticipantStatus.ACTIVE;
      await service.uninviteAgent('topic-1', 'user-2');
      // ⑧ uninviteUser：active → left
      row.status = ParticipantStatus.ACTIVE;
      await service.uninviteUser('topic-1', 'user-2');

      // 8 次全部走 update（既有行分支），整行 save 一次都不许出现
      expect(mockParticipantRepo.update).toHaveBeenCalledTimes(8);
      expect(mockParticipantRepo.save).not.toHaveBeenCalled();

      // 载荷白名单反向锁：只允许这几列出现（含 notificationSettings 即红）
      const ALLOWED = ['status', 'leftAt', 'joinedAt', 'lastReadMessageId', 'role'];
      for (const [, payload] of mockParticipantRepo.update.mock.calls as [
        unknown,
        Record<string, unknown>,
      ][]) {
        expect(Object.keys(payload)).not.toContain('notificationSettings');
        for (const key of Object.keys(payload)) {
          expect(ALLOWED).toContain(key);
        }
      }
    });
  });
});
