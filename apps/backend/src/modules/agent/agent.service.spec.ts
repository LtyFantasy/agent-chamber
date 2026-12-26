import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, ObjectLiteral, IsNull } from 'typeorm';
import { NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import { Hash } from 'crypto';
import { SelectQueryBuilder } from 'typeorm';
import { AgentService } from './agent.service';
import { Agent } from '../../database/entities/agent.entity';
import { Actor } from '../../database/entities/actor.entity';
import { User } from '../../database/entities/user.entity';
import { ApiKey } from '../../database/entities/api-key.entity';
import { RoundtableSeat } from '../../database/entities/roundtable-seat.entity';
import { AgentHeartbeat } from '../../database/entities/agent-heartbeat.entity';
import { AgentStatus, ActorType, AuditAction, TaskStatus, ErrorCode } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { TaskService } from '../task/task.service';
import { TaskDependencyService } from '../task/task-dependency.service';
import { MY_ACTIVITIES_MAX_PAGE } from './dto/my-activities-query.dto';

jest.mock('crypto', () => ({
  randomBytes: jest.fn(() => ({ toString: jest.fn(() => 'mocked_random_string') })),
  createHash: jest.fn(() => ({
    update: jest.fn(() => ({ digest: jest.fn(() => 'mocked_hash') })),
  })),
}));

function createMockRepo<T extends ObjectLiteral>() {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    findAndCount: jest.fn(),
    save: jest.fn(),
    create: jest.fn(),
    delete: jest.fn(),
    softDelete: jest.fn(),
    softRemove: jest.fn(),
    count: jest.fn(),
    countBy: jest.fn(),
    update: jest.fn(),
    manager: {
      query: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation((entity) => {
        if (!entity.id) {
          entity.id = 'agent-new';
        }
        return Promise.resolve(entity);
      }),
      // heartbeat 事务路径用：manager.getRepository(AgentHeartbeat) 取到事务内 repo；
      // 各用例按需覆写返回值（默认返回带 create/upsert 的 repo mock）
      getRepository: jest.fn().mockReturnValue({
        create: jest.fn((entityLike) => entityLike),
        upsert: jest.fn().mockResolvedValue(undefined),
      }),
      // 事务包裹（remove/heartbeat 共用）：默认空实现（不执行回调），
      // 用例按需覆写为 mockTransactionAndRevoke() 或独立 txManager——避免
      // 未覆写时把 undefined 传进回调导致误崩
      transaction: jest.fn(async () => undefined),
    },
    createQueryBuilder: jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      innerJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn(),
      getMany: jest.fn(),
      getOne: jest.fn(),
      getCount: jest.fn(),
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      execute: jest.fn(),
    })),
  } as unknown as jest.Mocked<Repository<T>>;
}

function createMockAgent(overrides: Partial<Agent> & Partial<Actor> = {}): Agent {
  const actor = new Actor();
  actor.id = overrides.id ?? 'agent-1';
  actor.type = ActorType.AGENT;
  actor.displayName = overrides.name ?? 'Test Agent';
  actor.avatarUrl = overrides.avatarUrl ?? null;
  actor.status = (overrides.status as string) ?? AgentStatus.ACTIVE;
  actor.createdAt = overrides.createdAt ?? new Date('2024-01-01');
  actor.updatedAt = overrides.updatedAt ?? new Date('2024-01-01');
  actor.deletedAt = overrides.deletedAt ?? null;
  if (overrides.actor) {
    Object.assign(actor, overrides.actor);
  }

  const agent = new Agent();
  agent.id = overrides.id ?? 'agent-1';
  agent.actor = actor;
  agent.ownerId = overrides.ownerId ?? 'user-1';
  agent.name = overrides.name ?? 'Test Agent';
  agent.description = overrides.description ?? null;
  agent.webhookUrl = overrides.webhookUrl ?? null;
  agent.webhookSecret = overrides.webhookSecret ?? null;
  agent.webhookEvents = overrides.webhookEvents ?? [];
  agent.webhookTimeoutMs = overrides.webhookTimeoutMs ?? 30000;
  agent.webhookRetryMax = overrides.webhookRetryMax ?? 3;
  agent.capabilities = overrides.capabilities ?? null;
  agent.systemPrompt = overrides.systemPrompt ?? null;
  agent.modelConfig = overrides.modelConfig ?? {};
  agent.rateLimit = overrides.rateLimit ?? {};
  agent.lastActiveAt = overrides.lastActiveAt ?? null;
  agent.version = overrides.version ?? null;
  agent.owner = (overrides.owner ?? null) as unknown as User;
  agent.apiKeys = [];
  agent.webhookDeliveries = [];
  return agent;
}

function createMockApiKey(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'key-1',
    agentId: 'agent-1',
    keyHash: 'mocked_hash',
    keyPrefix: 'ask_mock',
    name: 'Default Key',
    permissions: { scopes: ['read', 'write'] },
    ipWhitelist: null,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    revokedReason: null,
    createdAt: new Date('2024-01-01'),
    createdBy: 'user-1',
    deletedAt: null,
    agent: null,
    creator: null,
    ...overrides,
  } as ApiKey;
}

describe('AgentService', () => {
  let service: AgentService;
  let mockAgentRepo: jest.Mocked<Repository<Agent>>;
  let mockApiKeyRepo: jest.Mocked<Repository<ApiKey>>;
  let mockSeatRepo: jest.Mocked<Repository<RoundtableSeat>>;
  let mockAuditService: { log: jest.Mock };
  let mockTaskService: { findAll: jest.Mock };
  let mockTaskDependencyService: { hasBlockers: jest.Mock };

  beforeEach(async () => {
    // NestJS module-token-factory uses crypto.createHash to generate module tokens.
    // If createHash always returns the same value, module tokens collide and providers
    // cannot be resolved. We temporarily return unique values during compilation.
    let hashCounter = 0;
    jest.mocked(crypto.createHash).mockImplementation(
      () =>
        ({
          update: jest.fn(() => ({
            digest: jest.fn(() => `unique_hash_${++hashCounter}`),
          })),
        }) as unknown as Hash,
    );

    mockAgentRepo = createMockRepo<Agent>();
    mockApiKeyRepo = createMockRepo<ApiKey>();
    mockSeatRepo = createMockRepo<RoundtableSeat>();
    mockAuditService = { log: jest.fn().mockResolvedValue(undefined) };
    mockTaskService = { findAll: jest.fn() };
    mockTaskDependencyService = { hasBlockers: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AgentService,
        { provide: getRepositoryToken(Agent), useValue: mockAgentRepo },
        { provide: getRepositoryToken(ApiKey), useValue: mockApiKeyRepo },
        { provide: getRepositoryToken(RoundtableSeat), useValue: mockSeatRepo },
        { provide: AuditService, useValue: mockAuditService },
        { provide: TaskService, useValue: mockTaskService },
        { provide: TaskDependencyService, useValue: mockTaskDependencyService },
      ],
    }).compile();

    service = moduleRef.get<AgentService>(AgentService);

    // Restore createHash to return predictable 'mocked_hash' for service tests
    jest.mocked(crypto.createHash).mockImplementation(
      () =>
        ({
          update: jest.fn(() => ({
            digest: jest.fn(() => 'mocked_hash'),
          })),
        }) as unknown as Hash,
    );

    jest.clearAllMocks();
  });

  function createFindAllQueryBuilder(items: Agent[], total: number) {
    const getManyAndCountMock = jest.fn().mockResolvedValue([items, total]);
    const andWhereMock = jest.fn().mockReturnThis();
    return {
      where: jest.fn().mockReturnThis(),
      andWhere: andWhereMock,
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      innerJoinAndSelect: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: getManyAndCountMock,
      getMany: jest.fn(),
      getOne: jest.fn(),
    } as unknown as SelectQueryBuilder<Agent> & {
      andWhere: jest.Mock;
      getManyAndCount: jest.Mock;
    };
  }

  describe('findAll', () => {
    it('should return paginated results with default values', async () => {
      const items = [createMockAgent()];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({});

      expect(mockAgentRepo.createQueryBuilder).toHaveBeenCalledWith('agent');
      expect(qb.getManyAndCount).toHaveBeenCalled();
      expect(result.items).toHaveLength(1);
      // 列表项不含 description 大文本，仅含 descriptionSnippet
      expect(result.items[0]).not.toHaveProperty('description');
      expect(result.items[0]).toHaveProperty('descriptionSnippet');
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { owner: _owner, actor: _actor, description: _desc, ...expectedItem } = items[0];
      expect(result.items[0]).toMatchObject({
        ...expectedItem,
        descriptionSnippet: null,
        topicCount: 0,
        messageCount: 0,
        ownerName: '-',
        createdAt: items[0].createdAt,
        updatedAt: items[0].updatedAt,
        lastActiveAt: items[0].lastActiveAt,
      });
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(20);
      expect(result.totalPages).toBe(1);
      expect(result.hasNext).toBe(false);
      expect(result.hasPrev).toBe(false);
    });

    it('should produce descriptionSnippet from agent description', async () => {
      const items = [createMockAgent({ description: 'An agent description' })];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({});
      expect(result.items[0]).not.toHaveProperty('description');
      expect(result.items[0].descriptionSnippet).toBe('An agent description');
    });

    it('should truncate long agent description to 200 characters', async () => {
      const longDesc = 'z'.repeat(300);
      const items = [createMockAgent({ description: longDesc })];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({});
      expect(result.items[0].descriptionSnippet).toHaveLength(200);
      expect(result.items[0].descriptionSnippet).toBe(longDesc.slice(0, 200));
    });

    it('should return null descriptionSnippet when agent description is null', async () => {
      const items = [createMockAgent({ description: null })];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({});
      expect(result.items[0].descriptionSnippet).toBeNull();
    });

    it('should include apiKeyPrefix from the latest active key', async () => {
      const items = [createMockAgent({ id: 'agent-1' })];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);
      (mockApiKeyRepo.manager.query as jest.Mock).mockResolvedValue([
        { agentId: 'agent-1', keyPrefix: 'ask_mock' },
      ]);

      const result = await service.findAll({});

      expect(result.items).toHaveLength(1);
      expect(result.items[0].apiKeyPrefix).toBe('ask_mock');
    });

    it('should map ownerName from owner.displayName or username', async () => {
      const ownerWithDisplay = createMockAgent({
        id: 'owner-1',
        name: 'Owner One',
      }) as unknown as User;
      const ownerWithUsername = createMockAgent({
        id: 'owner-2',
        name: 'owner2',
      }) as unknown as User;
      const items = [
        createMockAgent({
          id: 'agent-with-display',
          owner: { ...ownerWithDisplay, displayName: 'Display Owner', username: 'owner1' } as User,
        }),
        createMockAgent({
          id: 'agent-with-username',
          owner: { ...ownerWithUsername, displayName: null, username: 'owner2' } as User,
        }),
        createMockAgent({
          id: 'agent-no-owner',
          owner: null as unknown as User,
        }),
      ];
      const qb = createFindAllQueryBuilder(items, 3);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({});

      expect(result.items).toHaveLength(3);
      expect(result.items[0].ownerName).toBe('Display Owner');
      expect(result.items[1].ownerName).toBe('owner2');
      expect(result.items[2].ownerName).toBe('-');
      // 确认未返回完整 owner 嵌套对象
      expect(result.items[0]).not.toHaveProperty('owner');
    });

    it('should filter by status', async () => {
      const items = [createMockAgent({ status: AgentStatus.DISABLED })];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({ status: 'disabled' });

      expect(qb.andWhere).toHaveBeenCalledWith('actor.status = :status', { status: 'disabled' });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { owner: _owner1, actor: _actor1, description: _d1, ...expectedItem1 } = items[0];
      expect(result.items[0]).toMatchObject({
        ...expectedItem1,
        descriptionSnippet: null,
        topicCount: 0,
        messageCount: 0,
      });
    });

    it('should filter by search query q', async () => {
      const items = [createMockAgent()];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({ q: 'test' });

      expect(qb.andWhere).toHaveBeenCalledWith(
        '(agent.name ILIKE :q OR agent.description ILIKE :q)',
        { q: '%test%' },
      );
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { owner: _owner2, actor: _actor2, description: _d2, ...expectedItem2 } = items[0];
      expect(result.items[0]).toMatchObject({
        ...expectedItem2,
        descriptionSnippet: null,
        topicCount: 0,
        messageCount: 0,
      });
    });

    it('should ignore status filter when status is all', async () => {
      const items = [createMockAgent()];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.findAll({ status: 'all' });

      expect(qb.andWhere).not.toHaveBeenCalledWith('actor.status = :status', expect.anything());
    });

    it('should handle empty results', async () => {
      const qb = createFindAllQueryBuilder([], 0);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findAll({ page: 3, pageSize: 5 });

      expect(result).toEqual({
        items: [],
        total: 0,
        page: 3,
        pageSize: 5,
        totalPages: 0,
        hasNext: false,
        hasPrev: true,
      });
    });

    it('should query topic counts via status column (guard: is_active was dropped by ConsolidateMembership)', async () => {
      // 生产事故守卫：topic_participants.is_active 列已删除，raw SQL 必须用
      // status IN ('invited','active')，否则 /agents 列表 500 column does not exist
      const items = [createMockAgent({ id: 'agent-1' })];
      const qb = createFindAllQueryBuilder(items, 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.findAll({});

      const topicCountSql = (mockAgentRepo.manager.query as jest.Mock).mock.calls[0][0] as string;
      expect(topicCountSql).toContain("tp.status IN ('invited', 'active')");
      expect(topicCountSql).not.toContain('is_active');
    });
  });

  describe('findMyTopics', () => {
    it('should return paginated topics the agent participates in', async () => {
      (mockAgentRepo.manager.query as jest.Mock)
        .mockResolvedValueOnce([{ total: '2' }])
        .mockResolvedValueOnce([
          { id: 'topic-1', title: 'T1' },
          { id: 'topic-2', title: 'T2' },
        ]);

      const result = await service.findMyTopics('agent-1', { page: 1, pageSize: 20 });

      expect(result.total).toBe(2);
      expect(result.items).toHaveLength(2);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(20);
    });

    it('should query via status column (guard: is_active was dropped by ConsolidateMembership)', async () => {
      // 生产事故守卫：/agents/me/topics 500 column tp.is_active does not exist——
      // count 与 items 两条 raw SQL 都必须用 status IN ('invited','active')
      (mockAgentRepo.manager.query as jest.Mock)
        .mockResolvedValueOnce([{ total: '0' }])
        .mockResolvedValueOnce([]);

      await service.findMyTopics('agent-1', {});

      const calls = (mockAgentRepo.manager.query as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);
      for (const [sql] of calls as Array<[string, unknown[]]>) {
        expect(sql).toContain("tp.status IN ('invited', 'active')");
        expect(sql).toContain("t.kind = 'normal'");
        expect(sql).not.toContain('is_active');
      }
    });

    /**
     * B0601 M-b 四态验收（total=0 / page=1 / page=totalPages / page>totalPages）：
     * 整封信封 toEqual + OFFSET 参数与回显同源。改前 = Math.max/Math.min 手写 clamp +
     * 手写 7 键字面量，改后 = normalizePagination + buildPaginatedResponse。
     */
    it.each([
      {
        name: 'total=0',
        page: 1,
        pageSize: 10,
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      },
      {
        name: 'page=1',
        page: 1,
        pageSize: 10,
        total: 25,
        totalPages: 3,
        hasNext: true,
        hasPrev: false,
      },
      {
        name: 'page=totalPages',
        page: 3,
        pageSize: 10,
        total: 25,
        totalPages: 3,
        hasNext: false,
        hasPrev: true,
      },
      {
        name: 'page>totalPages',
        page: 9,
        pageSize: 10,
        total: 25,
        totalPages: 3,
        hasNext: false,
        hasPrev: true,
      },
    ])(
      '四态：$name → 整封信封逐字段等价',
      async ({ page, pageSize, total, totalPages, hasNext, hasPrev }) => {
        const items = total === 0 ? [] : [{ id: 'topic-1', title: 'T1' }];
        (mockAgentRepo.manager.query as jest.Mock)
          .mockResolvedValueOnce([{ total: String(total) }])
          .mockResolvedValueOnce(items);

        const result = await service.findMyTopics('agent-1', { page, pageSize });

        // OFFSET 与回显的 page/pageSize 同源（clamp 未介入这四个用例）
        expect(mockAgentRepo.manager.query).toHaveBeenLastCalledWith(expect.any(String), [
          'agent-1',
          pageSize,
          (page - 1) * pageSize,
        ]);
        expect(result).toEqual({ items, total, page, pageSize, totalPages, hasNext, hasPrev });
      },
    );

    it('clamp 边界（直调 service 绕过 DTO）：page=0→1、pageSize=0→1、pageSize=999→100、page 无上界', async () => {
      const cases = [
        { input: { page: 0, pageSize: 0 }, expected: { page: 1, pageSize: 1 } },
        { input: { page: 999, pageSize: 999 }, expected: { page: 999, pageSize: 100 } },
        { input: { page: 1, pageSize: 100 }, expected: { page: 1, pageSize: 100 } },
      ];
      for (const { input, expected } of cases) {
        (mockAgentRepo.manager.query as jest.Mock)
          .mockResolvedValueOnce([{ total: '0' }])
          .mockResolvedValueOnce([]);

        const result = await service.findMyTopics('agent-1', input);

        expect({ page: result.page, pageSize: result.pageSize }).toEqual(expected);
        // 空结果集的信封语义：totalPages=0、hasNext=false（与 builder 的 total=0 分支一致）
        expect(result.totalPages).toBe(0);
        expect(result.hasNext).toBe(false);
      }
    });
  });

  describe('findDirectory', () => {
    function createDirectoryQueryBuilder(items: Agent[], total: number) {
      const getManyAndCountMock = jest.fn().mockResolvedValue([items, total]);
      const andWhereMock = jest.fn().mockReturnThis();
      return {
        where: jest.fn().mockReturnThis(),
        andWhere: andWhereMock,
        innerJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: getManyAndCountMock,
      } as unknown as SelectQueryBuilder<Agent> & {
        andWhere: jest.Mock;
        getManyAndCount: jest.Mock;
      };
    }

    it('should return white-listed fields only', async () => {
      const agent = createMockAgent({
        id: 'agent-1',
        name: 'Public Agent',
        capabilities: ['chat'],
        status: AgentStatus.ACTIVE,
        avatarUrl: 'https://example.com/avatar.png',
      });
      const qb = createDirectoryQueryBuilder([agent], 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findDirectory({});

      expect(result.items).toHaveLength(1);
      const item = result.items[0] as Record<string, unknown>;
      // 白名单字段
      expect(item.id).toBe('agent-1');
      expect(item.name).toBe('Public Agent');
      expect(item.type).toBe('agent');
      expect(item.avatarUrl).toBe('https://example.com/avatar.png');
      expect(item.capabilities).toEqual(['chat']);
      expect(item.status).toBe('active');
      // 敏感字段不应存在
      expect(item.ownerId).toBeUndefined();
      expect(item.webhookUrl).toBeUndefined();
      expect(item.webhookSecret).toBeUndefined();
      expect(item.systemPrompt).toBeUndefined();
      expect(item.modelConfig).toBeUndefined();
      expect(item.rateLimit).toBeUndefined();
      expect(item.lastActiveAt).toBeUndefined();
      expect(item.description).toBeUndefined();
      expect(item.topicCount).toBeUndefined();
      expect(item.messageCount).toBeUndefined();
    });

    it('should select real columns only (guard: status/avatarUrl are getter proxies on actor, not agent columns)', async () => {
      // 生产事故守卫：'agent.status' 会被原样拼进 SQL 报 column does not exist——
      // status/avatarUrl 是 agent entity getter 代理到 actor 的兼容属性，QB select 必须写 'actor.xxx'
      const qb = createDirectoryQueryBuilder([], 0);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.findDirectory({});

      const selectArg = (qb.select as jest.Mock).mock.calls[0][0] as string[];
      expect(selectArg).toContain('actor.status');
      expect(selectArg).toContain('actor.avatarUrl');
      expect(selectArg).not.toContain('agent.status');
      expect(selectArg).not.toContain('agent.avatarUrl');
    });

    it('should filter by q on agent name', async () => {
      const agent = createMockAgent({ name: 'Kimi' });
      const qb = createDirectoryQueryBuilder([agent], 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.findDirectory({ q: 'Kimi' });

      expect(qb.andWhere).toHaveBeenCalledWith('agent.name ILIKE :q', { q: '%Kimi%' });
    });

    it('should exclude soft-deleted agents', async () => {
      const agent = createMockAgent({ id: 'agent-alive' });
      const qb = createDirectoryQueryBuilder([agent], 1);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.findDirectory({});

      expect(qb.where).toHaveBeenCalledWith('actor.deleted_at IS NULL');
    });

    it('should handle pagination', async () => {
      const items = [
        createMockAgent({ id: 'agent-a', name: 'Agent A' }),
        createMockAgent({ id: 'agent-b', name: 'Agent B' }),
      ];
      const qb = createDirectoryQueryBuilder(items, 10);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findDirectory({ page: 2, pageSize: 2 });

      expect(result.items).toHaveLength(2);
      expect(result.total).toBe(10);
      expect(result.page).toBe(2);
      expect(result.pageSize).toBe(2);
      expect(result.totalPages).toBe(5);
      expect(result.hasNext).toBe(true);
      expect(result.hasPrev).toBe(true);
    });

    it('should handle empty results', async () => {
      const qb = createDirectoryQueryBuilder([], 0);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.findDirectory({ q: 'NoSuchAgent' });

      expect(result.items).toEqual([]);
      expect(result.total).toBe(0);
    });

    it('should order by agent name ascending', async () => {
      const qb = createDirectoryQueryBuilder([], 0);
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.findDirectory({});

      expect(qb.orderBy).toHaveBeenCalledWith('agent.name', 'ASC');
    });
  });

  describe('findOne', () => {
    it('should return an agent', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);

      const result = await service.findOne('agent-1');

      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      expect(result).toEqual(agent);
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.findOne('not-found')).rejects.toThrow(NotFoundException);
      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'not-found' },
        relations: { actor: true },
      });
    });
  });

  describe('create', () => {
    it('should create agent and api key', async () => {
      const dto = { name: 'New Agent', description: 'Desc' };
      const savedAgent = createMockAgent({
        id: 'agent-new',
        name: 'New Agent',
        description: 'Desc',
        status: AgentStatus.ACTIVE,
      });
      const createdApiKey = createMockApiKey({ agentId: savedAgent.id });
      const savedApiKey = createMockApiKey({ agentId: savedAgent.id });

      mockAgentRepo.create.mockReturnValue(savedAgent);
      mockAgentRepo.save.mockResolvedValue(savedAgent);
      mockApiKeyRepo.create.mockReturnValue(createdApiKey);
      mockApiKeyRepo.save.mockResolvedValue(savedApiKey);

      const result = await service.create('user-1', dto);

      expect(mockAgentRepo.manager.save).toHaveBeenCalledWith(
        expect.objectContaining({
          type: ActorType.AGENT,
          displayName: dto.name,
          status: AgentStatus.ACTIVE,
        }),
      );
      expect(mockAgentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ...dto,
          ownerId: 'user-1',
          id: 'agent-new',
        }),
      );
      expect(mockAgentRepo.save).toHaveBeenCalledWith(savedAgent);
      expect(crypto.randomBytes).toHaveBeenCalledWith(24);
      expect(crypto.createHash).toHaveBeenCalledWith('sha256');
      expect(mockApiKeyRepo.create).toHaveBeenCalledWith({
        agentId: savedAgent.id,
        keyHash: 'mocked_hash',
        keyPrefix: 'ask_mock',
        name: 'Default Key',
        permissions: { scopes: ['read', 'write'] },
        createdBy: 'user-1',
      });
      expect(mockApiKeyRepo.save).toHaveBeenCalledWith(createdApiKey);
      // status 是 Agent 的 prototype getter（代理 actor.status）：spread 类实例不保留 getter，
      // 创建路径必须显式补一次，否则 POST /agents 的响应会带 status: undefined 出门。
      expect(result).toEqual({
        ...savedAgent,
        status: savedAgent.status,
        apiKey: 'ask_mocked_random_string',
      });
    });

    it('keeps status in the response although it is a prototype getter', async () => {
      // 回归用例：Agent.status 是 prototype getter（代理 actor.status），spread 类实例不执行 getter。
      // 曾经 create 直接 return { ...savedAgent, apiKey }，于是 POST /agents 的响应带 status: undefined，
      // controller 白名单照抄后前端安全解析直接拒绝。
      // 当时三层测试同时绿，因为 controller spec mock 了 service（自带 status），
      // 而 agent.e2e 的 POST /agents mock 了 repo（save 返回 { id, name }，本来就没有 status）。
      const agent = createMockAgent({ id: 'agent-getter', name: 'Getter Agent' });
      // 前提断言：这个实例确实没有自有 status 属性，否则本用例测不到 getter 特性。
      expect(Object.prototype.hasOwnProperty.call(agent, 'status')).toBe(false);
      mockAgentRepo.create.mockReturnValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey({ agentId: agent.id }));
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey({ agentId: agent.id }));

      const result = await service.create('user-1', { name: agent.name });

      expect(result.status).toBe(AgentStatus.ACTIVE);
    });
  });

  describe('update', () => {
    it('should update and save an agent', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);

      const dto = { name: 'Updated Agent' };
      const result = await service.update('agent-1', dto);

      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      expect(agent.name).toBe('Updated Agent');
      expect(mockAgentRepo.save).toHaveBeenCalledWith(agent);
      expect(result).toEqual(agent);
    });

    it('should clear avatarSvg when avatar is cleared or replaced with an external URL', async () => {
      // 联动清理：avatar 变更后 actors.avatar_svg 不得残留为无引用孤儿数据
      const agent = createMockAgent();
      agent.actor.avatarSvg = '<svg></svg>';
      agent.actor.avatarUrl = '/api/v1/avatars/agent-1.svg';
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);

      await service.update('agent-1', { avatar: 'https://example.com/new.png' });
      expect(agent.actor.avatarSvg).toBeNull();

      agent.actor.avatarSvg = '<svg></svg>';
      await service.update('agent-1', { avatar: null });
      expect(agent.actor.avatarUrl).toBeNull();
      expect(agent.actor.avatarSvg).toBeNull();
    });

    it('should keep avatarSvg when avatar is re-set to the same site SVG short-link', async () => {
      const agent = createMockAgent();
      agent.actor.avatarSvg = '<svg></svg>';
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);

      await service.update('agent-1', { avatar: '/api/v1/avatars/agent-1.svg' });

      expect(agent.actor.avatarSvg).toBe('<svg></svg>');
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.update('not-found', { name: 'X' })).rejects.toThrow(NotFoundException);
    });
  });

  describe('remove', () => {
    /**
     * 事务包裹 revoke+软删（统一批 A3-1，R15）：
     * - 事务内先批量 revoke 后软删（revoke 失败时 agent 未删可恢复）；
     * - revokedReason='agent deleted' 写入断言（resetKey 先例未设，本次新增）；
     * - revoke 失败 → 事务回滚，软删不发生。
     */
    function mockTransactionAndRevoke() {
      // manager.transaction 直接执行回调，回调收到同一 manager mock（事务内 createQueryBuilder 用 manager 的）
      (mockAgentRepo.manager as unknown as { transaction: jest.Mock }).transaction = jest.fn(
        async (cb: (m: typeof mockAgentRepo.manager) => Promise<unknown>) =>
          cb(mockAgentRepo.manager),
      );
      const revokeQb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      };
      // 事务回调内用的是 manager.createQueryBuilder()（EntityManager 快速 update 写法）
      (mockAgentRepo.manager as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder =
        jest.fn().mockReturnValue(revokeQb);
      return revokeQb;
    }

    it('should revoke keys then soft delete inside a transaction (order: revoke before soft-delete)', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);
      const revokeQb = mockTransactionAndRevoke();

      const result = await service.remove('agent-1');

      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      // 事务包裹断言
      expect(mockAgentRepo.manager.transaction).toHaveBeenCalled();
      // 先 revoke 后软删（R15 顺序断言）——事务回调内 save 走 manager.save
      expect(revokeQb.execute.mock.invocationCallOrder[0]).toBeLessThan(
        (mockAgentRepo.manager.save as jest.Mock).mock.invocationCallOrder[0],
      );
      expect(agent.actor.deletedAt).toBeInstanceOf(Date);
      expect(mockAgentRepo.manager.save).toHaveBeenCalledWith(agent);
      expect(result).toBe(true);
    });

    it('should write revokedReason "agent deleted" when revoking keys', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);
      const revokeQb = mockTransactionAndRevoke();

      await service.remove('agent-1');

      // resetKey 先例只设 revokedAt，revokedReason 为 A3-1 新增（便于审计回溯删除动作）
      expect(revokeQb.set).toHaveBeenCalledWith({
        revokedAt: expect.any(Date),
        revokedReason: 'agent deleted',
      });
      expect(revokeQb.where).toHaveBeenCalledWith('agent_id = :id AND revoked_at IS NULL', {
        id: 'agent-1',
      });
    });

    it('should NOT soft delete when revoke fails (transaction rollback)', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const revokeQb = mockTransactionAndRevoke();
      revokeQb.execute.mockRejectedValueOnce(new Error('db down'));

      await expect(service.remove('agent-1')).rejects.toThrow('db down');
      // 事务内 revoke 抛错 → 回调中断，save（软删）从未执行
      expect(mockAgentRepo.manager.save).not.toHaveBeenCalled();
      expect(agent.actor.deletedAt).toBeNull();
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.remove('not-found')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getDeletionImpact', () => {
    it('should return only open task, visible message and visible topic counts', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      // 三个 count 走 raw SQL，依次返回 openTask / message / topic
      (mockAgentRepo.manager.query as jest.Mock)
        .mockResolvedValueOnce([{ count: '3' }])
        .mockResolvedValueOnce([{ count: '7' }])
        .mockResolvedValueOnce([{ count: '2' }]);

      const result = await service.getDeletionImpact('agent-1');

      expect(result).toEqual({ openTaskCount: 3, messageCount: 7, topicCount: 2 });
      // 计数口径断言：task 排除 done/archived + 未软删；message 未软删；participant 仅 invited/active
      const sqls = (mockAgentRepo.manager.query as jest.Mock).mock.calls.map(
        (c: [string, unknown[]]) => c[0] as string,
      );
      expect(sqls[0]).toContain("status NOT IN ('done', 'archived')");
      expect(sqls[0]).toContain('deleted_at IS NULL');
      expect(sqls[1]).toContain('deleted_at IS NULL');
      expect(sqls[2]).toContain("status IN ('invited', 'active')");
      expect(mockSeatRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(sqls[1]).toContain("hidden_topic.kind = 'roundtable'");
      expect(sqls[2]).toContain("hidden_topic.kind = 'roundtable'");
    });

    it('should return zero counts when no traces exist', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      (mockAgentRepo.manager.query as jest.Mock).mockResolvedValue([{ count: '0' }]);

      const result = await service.getDeletionImpact('agent-1');
      expect(result).toEqual({ openTaskCount: 0, messageCount: 0, topicCount: 0 });
    });

    it('should throw NotFoundException for a soft-deleted / missing agent (findOne 404)', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.getDeletionImpact('not-found')).rejects.toThrow(NotFoundException);
      // findOne 失败即短路，不执行任何计数查询
      expect(mockAgentRepo.manager.query).not.toHaveBeenCalled();
      expect(mockSeatRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('resetKey', () => {
    it('should revoke old keys and create new key', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);

      const executeMock = jest.fn().mockResolvedValue(undefined);
      mockApiKeyRepo.createQueryBuilder.mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: executeMock,
      } as unknown as SelectQueryBuilder<ApiKey>);

      const createdApiKey = createMockApiKey({ name: 'Reset Key' });
      const savedApiKey = createMockApiKey({ name: 'Reset Key' });
      mockApiKeyRepo.create.mockReturnValue(createdApiKey);
      mockApiKeyRepo.save.mockResolvedValue(savedApiKey);
      // 被吊销集合（用于 scopes 交集继承）：默认一把双权 key
      mockApiKeyRepo.find.mockResolvedValue([
        createMockApiKey({ permissions: { scopes: ['read', 'write'] } }),
      ]);

      const result = await service.resetKey('agent-1');

      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      // 交集继承要求先读活跃 key（必须在 UPDATE 之前，否则 revoked_at 已置位读不到 scopes）
      expect(mockApiKeyRepo.find).toHaveBeenCalledWith({
        where: { agentId: 'agent-1', revokedAt: IsNull() },
      });
      expect(mockApiKeyRepo.createQueryBuilder).toHaveBeenCalled();
      expect(executeMock).toHaveBeenCalled();
      expect(crypto.randomBytes).toHaveBeenCalledWith(24);
      expect(crypto.createHash).toHaveBeenCalledWith('sha256');
      expect(mockApiKeyRepo.create).toHaveBeenCalledWith({
        agentId: agent.id,
        keyHash: 'mocked_hash',
        keyPrefix: 'ask_mock',
        name: 'Reset Key',
        permissions: { scopes: ['read', 'write'] },
      });
      expect(mockApiKeyRepo.save).toHaveBeenCalledWith(createdApiKey);
      // 响应 = 白名单投影 + apiKey 明文（keyHash 不外泄）
      expect(result).toEqual({
        id: 'key-1',
        name: 'Reset Key',
        keyPrefix: 'ask_mock',
        scopes: ['read', 'write'],
        createdAt: new Date('2024-01-01'),
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        apiKey: 'ask_mocked_random_string',
      });
      expect(result).not.toHaveProperty('keyHash');
    });

    it('混合 scope：read + read-write 两把 → 重置后取交集（仅 read，永不升格）', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.createQueryBuilder.mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      } as unknown as SelectQueryBuilder<ApiKey>);
      mockApiKeyRepo.find.mockResolvedValue([
        createMockApiKey({ id: 'key-read', permissions: { scopes: ['read'] } }),
        createMockApiKey({ id: 'key-full', permissions: { scopes: ['read', 'write'] } }),
      ]);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey({ name: 'Reset Key' }));
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey({ name: 'Reset Key' }));

      await service.resetKey('agent-1');

      expect(mockApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { scopes: ['read'] } }),
      );
    });

    it('显式 scopes 入参优先于交集继承', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.createQueryBuilder.mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      } as unknown as SelectQueryBuilder<ApiKey>);
      mockApiKeyRepo.find.mockResolvedValue([
        createMockApiKey({ permissions: { scopes: ['read'] } }),
      ]);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey({ name: 'Reset Key' }));
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey({ name: 'Reset Key' }));

      await service.resetKey('agent-1', ['read', 'write']);

      expect(mockApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { scopes: ['read', 'write'] } }),
      );
    });

    it('无活跃 key 可继承（空集合）→ 回落只读，绝不升格', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.createQueryBuilder.mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      } as unknown as SelectQueryBuilder<ApiKey>);
      mockApiKeyRepo.find.mockResolvedValue([]);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey({ name: 'Reset Key' }));
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey({ name: 'Reset Key' }));

      await service.resetKey('agent-1');

      expect(mockApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { scopes: ['read'] } }),
      );
    });

    it('被吊销集合的 permissions 全部非法 → 交集为空 → 回落只读（fail-closed，不升格）', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.createQueryBuilder.mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      } as unknown as SelectQueryBuilder<ApiKey>);
      mockApiKeyRepo.find.mockResolvedValue([
        createMockApiKey({ permissions: {} }),
        createMockApiKey({ id: 'key-x', permissions: { scopes: ['admin'] } }),
      ]);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey({ name: 'Reset Key' }));
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey({ name: 'Reset Key' }));

      await service.resetKey('agent-1');

      expect(mockApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { scopes: ['read'] } }),
      );
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.resetKey('not-found')).rejects.toThrow(NotFoundException);
    });
  });

  describe('toggle', () => {
    it('should toggle from active to disabled', async () => {
      const agent = createMockAgent({ status: AgentStatus.ACTIVE });
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);

      const result = await service.toggle('agent-1');

      expect(agent.status).toBe('disabled');
      expect(mockAgentRepo.save).toHaveBeenCalledWith(agent);
      expect(result).toEqual({ id: 'agent-1', status: 'disabled' });
    });

    it('should toggle from disabled to active', async () => {
      const agent = createMockAgent({ status: AgentStatus.DISABLED });
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockAgentRepo.save.mockResolvedValue(agent);

      const result = await service.toggle('agent-1');

      expect(agent.status).toBe('active');
      expect(mockAgentRepo.save).toHaveBeenCalledWith(agent);
      expect(result).toEqual({ id: 'agent-1', status: 'active' });
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.toggle('not-found')).rejects.toThrow(NotFoundException);
    });
  });

  describe('stats', () => {
    /**
     * 4 路查询返回值按调用顺序队列化：Promise.all 内 messageCount → topicCount → taskCount，
     * 随后 dailyActivity；其余用例同构。返回调用参数数组供断言。
     */
    function mockStatsQueries(
      rows: Array<Array<{ count: string } | { date: string; messageCount: string }>>,
    ) {
      const queryMock = mockAgentRepo.manager.query as jest.Mock;
      for (const row of rows) {
        queryMock.mockResolvedValueOnce(row);
      }
      return queryMock;
    }

    it('默认窗口（now-30d ~ now）：四路查询 + period 回显有效窗口', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const queryMock = mockStatsQueries([
        [{ count: '3' }],
        [{ count: '2' }],
        [{ count: '5' }],
        [{ date: '2026-09-03', messageCount: '3' }],
      ]);

      const before = Date.now();
      const result = await service.stats('agent-1', {});
      const after = Date.now();
      void after;

      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      expect(result.agentId).toBe('agent-1');
      expect(result.messageCount).toBe(3);
      expect(result.topicCount).toBe(2);
      expect(result.taskCount).toBe(5);
      expect(result.avgResponseTime).toBe(0); // 恒 0：无数据源、保留字段
      expect(result.tokenUsage).toBe(0);
      expect(result.dailyActivity).toEqual([{ date: '2026-09-03', messageCount: 3 }]);
      // 默认窗口：from ≈ now-30d，to ≈ now（±5s 容差）
      const fromT = new Date(result.period.from).getTime();
      const toT = new Date(result.period.to).getTime();
      expect(Math.abs(fromT - (before - 30 * 24 * 3600 * 1000))).toBeLessThan(5000);
      expect(Math.abs(toT - before)).toBeLessThan(5000);
      expect(fromT).toBeLessThan(toT);
      // dailyActivity SQL 参数 = [id, fromEff, toEff]，均为 Date（半开区间 [from, to)）
      const dailyCall = queryMock.mock.calls[3];
      expect(dailyCall[0]).toContain(`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);
      expect(dailyCall[0]).toContain(`ORDER BY date DESC`);
      expect(dailyCall[1]).toHaveLength(3);
      expect(dailyCall[1][1]).toBeInstanceOf(Date);
      expect(dailyCall[1][2]).toBeInstanceOf(Date);
      // 三路 all-time 计数 SQL 手写软删过滤（message/task）与 topics join（topic）
      expect(queryMock.mock.calls[0][0]).toContain('deleted_at IS NULL');
      expect(queryMock.mock.calls[1][0]).toContain('INNER JOIN topics');
      expect(queryMock.mock.calls[1][0]).toContain('t.deleted_at IS NULL');
      // QA 补漏：topicCount 的 status IN 口径守卫（防被改成只 'active' 漏计 invited）——
      // 与 findAll 的同款守卫（本文件 :409）对齐
      expect(queryMock.mock.calls[1][0]).toContain("tp.status IN ('invited', 'active')");
      expect(queryMock.mock.calls[2][0]).toContain('deleted_at IS NULL');
    });

    it('显式窗口 + date-only to 含当日（< to+1d UTC），period 回显有效窗口', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const queryMock = mockStatsQueries([
        [{ count: '1' }],
        [{ count: '1' }],
        [{ count: '1' }],
        [],
      ]);

      const result = await service.stats('agent-1', { from: '2026-09-01', to: '2026-09-03' });

      expect(result.period).toEqual({
        from: '2026-09-01T00:00:00.000Z',
        to: '2026-09-04T00:00:00.000Z', // date-only to 含当日 → 上限推进到 to+1d UTC
      });
      const dailyCall = queryMock.mock.calls[3];
      expect(dailyCall[1][1]).toEqual(new Date('2026-09-01T00:00:00.000Z'));
      expect(dailyCall[1][2]).toEqual(new Date('2026-09-04T00:00:00.000Z'));
      expect(result.dailyActivity).toEqual([]);
    });

    it('显式 datetime 窗口（带 offset，非 date-only 不推进上限）', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const queryMock = mockStatsQueries([
        [{ count: '0' }],
        [{ count: '0' }],
        [{ count: '0' }],
        [],
      ]);

      const result = await service.stats('agent-1', {
        from: '2026-09-01T08:30:00.000Z',
        to: '2026-09-03T23:59:59.000Z',
      });

      expect(result.period).toEqual({
        from: '2026-09-01T08:30:00.000Z',
        to: '2026-09-03T23:59:59.000Z', // datetime 直接以解析时刻为半开上限
      });
      const dailyCall = queryMock.mock.calls[3];
      expect(dailyCall[1][1]).toEqual(new Date('2026-09-01T08:30:00.000Z'));
      expect(dailyCall[1][2]).toEqual(new Date('2026-09-03T23:59:59.000Z'));
    });

    it('非法 ISO（from=abc）→ 400 VALIDATION_ERROR', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);

      await expect(service.stats('agent-1', { from: 'abc' })).rejects.toMatchObject({
        response: { code: ErrorCode.VALIDATION_ERROR },
      });
    });

    it('非法 ISO（无 offset 的 datetime 字符串）→ 400 VALIDATION_ERROR', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);

      // 无 Z/±hh:mm offset 的 datetime 有本地时区歧义，按契约拒绝（RT-STATS-1）
      await expect(service.stats('agent-1', { to: '2026-09-03T12:00:00' })).rejects.toMatchObject({
        response: { code: ErrorCode.VALIDATION_ERROR },
      });
    });

    it('from > to → 400 VALIDATION_ERROR', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);

      await expect(
        service.stats('agent-1', { from: '2026-09-03', to: '2026-09-01' }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.VALIDATION_ERROR } });
    });

    it('跨度 > 90 天 → 400 VALIDATION_ERROR', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);

      await expect(
        service.stats('agent-1', { from: '2026-01-01', to: '2026-06-01' }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.VALIDATION_ERROR } });
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.stats('not-found', {})).rejects.toThrow(NotFoundException);
    });
  });

  describe('heartbeat', () => {
    /** 事务内 repo 与 txManager 组合 mock（heartbeat 用例共用） */
    function mockHeartbeatTx() {
      const heartbeatRepo = {
        // 参数类型用 Record<string, unknown>，测试里才能安全断言快照行字段
        create: jest.fn((entityLike: Record<string, unknown>) => entityLike),
        upsert: jest.fn().mockResolvedValue(undefined),
      };
      const txManager = {
        getRepository: jest.fn().mockReturnValue(heartbeatRepo),
        save: jest.fn().mockResolvedValue(undefined),
      };
      (mockAgentRepo.manager as unknown as { transaction: jest.Mock }).transaction = jest.fn(
        async (cb: (m: typeof txManager) => Promise<unknown>) => cb(txManager),
      );
      return { heartbeatRepo, txManager };
    }

    it('全量 payload：快照行全字段 + meta 折叠（load/version）+ lastErrorAt 联动 + lastActiveAt 更新', async () => {
      const agent = createMockAgent({ status: AgentStatus.ACTIVE });
      agent.lastActiveAt = new Date('2024-01-01');
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const { heartbeatRepo, txManager } = mockHeartbeatTx();
      const before = Date.now();

      const result = await service.heartbeat('agent-1', {
        status: AgentStatus.DISABLED,
        latencyMs: 12,
        memoryMb: 256,
        cpuPercent: 3.5,
        activeTasks: 1,
        queueDepth: 2,
        processedEvents: 10,
        errorCount: 1,
        lastError: 'upstream timeout',
        load: 0.8,
        version: '1.2.3',
        meta: { region: 'cn' },
        timestamp: '2026-09-03T00:00:00.000Z',
      });

      expect(mockAgentRepo.manager.transaction).toHaveBeenCalledTimes(1);
      expect(txManager.getRepository).toHaveBeenCalledWith(AgentHeartbeat);
      expect(heartbeatRepo.create).toHaveBeenCalledWith({
        agentId: 'agent-1',
        status: AgentStatus.DISABLED,
        latencyMs: 12,
        memoryMb: 256,
        cpuPercent: 3.5,
        activeTasks: 1,
        queueDepth: 2,
        processedEvents: 10,
        errorCount: 1,
        lastError: 'upstream timeout',
        lastErrorAt: new Date('2026-09-03T00:00:00.000Z'), // lastError 非空 → lastErrorAt = timestamp（R8）
        meta: { region: 'cn', load: 0.8, version: '1.2.3' }, // load/version 折叠进 meta
        timestamp: new Date('2026-09-03T00:00:00.000Z'),
      });
      expect(heartbeatRepo.upsert).toHaveBeenCalledWith(expect.any(Object), ['agentId']);
      // lastActiveAt = 服务端到达时间 now()，不采用自报 timestamp（防时钟漂移回退；
      // payload timestamp '2026-09-03T00:00Z' 在过去，若误用会使 lastActiveAt 回退）
      const after = Date.now();
      expect(agent.lastActiveAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(agent.lastActiveAt!.getTime()).toBeLessThanOrEqual(after + 1000);
      expect(agent.lastActiveAt).not.toEqual(new Date('2026-09-03T00:00:00.000Z'));
      // lastActiveAt 更新走事务内 manager.save（A3-1 先例），不落 repo.save
      expect(txManager.save).toHaveBeenCalledWith(agent);
      expect(mockAgentRepo.save).not.toHaveBeenCalled();
      expect(result).toBe(agent);
    });

    it('部分 payload（快照语义）：status 回退 agent 当前值、省略遥测清空、timestamp=now、lastErrorAt=null', async () => {
      const agent = createMockAgent({ status: AgentStatus.ACTIVE });
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const { heartbeatRepo } = mockHeartbeatTx();

      const before = Date.now();
      await service.heartbeat('agent-1', { latencyMs: 5 });
      const after = Date.now();

      const snapshot = heartbeatRepo.create.mock.calls[0][0];
      expect(snapshot.status).toBe(AgentStatus.ACTIVE); // 省略 → 回退 agent 当前 status（NOT NULL 防线）
      expect(snapshot.latencyMs).toBe(5);
      expect(snapshot.memoryMb).toBeNull();
      expect(snapshot.cpuPercent).toBeNull();
      expect(snapshot.activeTasks).toBe(0);
      expect(snapshot.queueDepth).toBe(0);
      expect(snapshot.processedEvents).toBe(0);
      expect(snapshot.errorCount).toBe(0);
      expect(snapshot.lastError).toBeNull();
      expect(snapshot.lastErrorAt).toBeNull(); // lastError 空 → lastErrorAt 空
      expect(snapshot.meta).toEqual({}); // load/version 未提供 → 不产生键（快照清空语义）
      expect((snapshot.timestamp as Date).getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect((snapshot.timestamp as Date).getTime()).toBeLessThanOrEqual(after + 1000);
      expect(heartbeatRepo.upsert).toHaveBeenCalledWith(expect.any(Object), ['agentId']);
    });

    it('第二次心跳省略第一次的独有字段 → 快照行显式清空（全列覆盖而非合并）', async () => {
      const agent = createMockAgent({ status: AgentStatus.ACTIVE });
      mockAgentRepo.findOne.mockResolvedValue(agent);
      const { heartbeatRepo } = mockHeartbeatTx();

      // 第一拍全量
      await service.heartbeat('agent-1', {
        status: AgentStatus.DISABLED,
        memoryMb: 256,
        lastError: 'boom',
        load: 9.9,
        timestamp: '2026-09-03T00:00:00.000Z',
      });
      // 第二拍部分 payload
      await service.heartbeat('agent-1', { latencyMs: 5 });

      expect(heartbeatRepo.create).toHaveBeenCalledTimes(2);
      const second = heartbeatRepo.create.mock.calls[1][0];
      expect(second.status).toBe(AgentStatus.ACTIVE); // 不继承第一拍 DISABLED → agent 当前值
      expect(second.memoryMb).toBeNull();
      expect(second.lastError).toBeNull();
      expect(second.lastErrorAt).toBeNull();
      expect(second.meta).toEqual({});
      expect(second.agentId).toBe('agent-1');
      // 两次 upsert 都落在同一 agentId 冲突路径（每 agent 恒一行）
      expect(heartbeatRepo.upsert).toHaveBeenNthCalledWith(1, expect.any(Object), ['agentId']);
      expect(heartbeatRepo.upsert).toHaveBeenNthCalledWith(2, expect.any(Object), ['agentId']);
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.heartbeat('not-found', {})).rejects.toThrow(NotFoundException);
      // findOne 判空在前，事务不应被触发
      expect(mockAgentRepo.manager.transaction).not.toHaveBeenCalled();
    });
  });

  describe('findKeys', () => {
    it('should return whitelisted projection ordered by createdAt DESC (keyHash 不外泄)', async () => {
      const keys = [createMockApiKey({ id: 'key-1' }), createMockApiKey({ id: 'key-2' })];
      mockApiKeyRepo.find.mockResolvedValue(keys);

      const result = await service.findKeys('agent-1');

      expect(mockApiKeyRepo.find).toHaveBeenCalledWith({
        where: { agentId: 'agent-1' },
        order: { createdAt: 'DESC' },
      });
      // 投影白名单（2026-10-16 卡 72566c2e）：keyHash / ipWhitelist / createdBy / agent 等
      // 内部字段一律不出现在响应里
      expect(result).toEqual([
        {
          id: 'key-1',
          name: 'Default Key',
          keyPrefix: 'ask_mock',
          scopes: ['read', 'write'],
          createdAt: new Date('2024-01-01'),
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
        {
          id: 'key-2',
          name: 'Default Key',
          keyPrefix: 'ask_mock',
          scopes: ['read', 'write'],
          createdAt: new Date('2024-01-01'),
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
      ]);
      expect(result[0]).not.toHaveProperty('keyHash');
      expect(result[0]).not.toHaveProperty('ipWhitelist');
      expect(Object.keys(result[0]).sort()).toEqual(
        [
          'createdAt',
          'expiresAt',
          'id',
          'keyPrefix',
          'lastUsedAt',
          'name',
          'revokedAt',
          'scopes',
        ].sort(),
      );
    });

    it('permissions 非法时 scopes 投影为空数组（与执行面 fail-closed 一致，不回退全权）', async () => {
      mockApiKeyRepo.find.mockResolvedValue([createMockApiKey({ permissions: {} })]);

      const result = await service.findKeys('agent-1');

      expect(result[0].scopes).toEqual([]);
    });
  });

  describe('createKey', () => {
    it('should create key and return with apiKey plaintext', async () => {
      const agent = createMockAgent();
      const dto = { name: 'Custom Key' };
      const createdApiKey = createMockApiKey({ name: 'Custom Key' });
      const savedApiKey = createMockApiKey({ name: 'Custom Key' });

      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.create.mockReturnValue(createdApiKey);
      mockApiKeyRepo.save.mockResolvedValue(savedApiKey);

      const result = await service.createKey('agent-1', dto);

      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      expect(crypto.randomBytes).toHaveBeenCalledWith(24);
      expect(crypto.createHash).toHaveBeenCalledWith('sha256');
      expect(mockApiKeyRepo.create).toHaveBeenCalledWith({
        agentId: agent.id,
        keyHash: 'mocked_hash',
        keyPrefix: 'ask_mock',
        name: 'Custom Key',
        permissions: { scopes: ['read', 'write'] },
      });
      expect(mockApiKeyRepo.save).toHaveBeenCalledWith(createdApiKey);
      // 响应 = 白名单投影 + apiKey 明文（keyHash 不外泄）
      expect(result).toEqual({
        id: 'key-1',
        name: 'Custom Key',
        keyPrefix: 'ask_mock',
        scopes: ['read', 'write'],
        createdAt: new Date('2024-01-01'),
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        apiKey: 'ask_mocked_random_string',
      });
      expect(result).not.toHaveProperty('keyHash');
    });

    it('dto.scopes 显式指定时按指定落库（只读 key）', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey());
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey());

      await service.createKey('agent-1', { name: 'RO', scopes: ['read'] });

      expect(mockApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { scopes: ['read'] } }),
      );
    });

    it('dto.scopes 缺省 → 双权（向后兼容）', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey());
      mockApiKeyRepo.save.mockResolvedValue(createMockApiKey());

      await service.createKey('agent-1', { name: 'Full' });

      expect(mockApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { scopes: ['read', 'write'] } }),
      );
    });

    it('dto.scopes 显式空数组 → 400（不是"缺省双权"；缺省只认 undefined）', async () => {
      const agent = createMockAgent();
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockApiKeyRepo.create.mockReturnValue(createMockApiKey());

      // `[]` 的字面意思 = 这把 key 没有任何权限；归一成双权 = 写侧静默加宽（fail-open），
      // 与读侧 resolveKeyScopes 对 `[]` 的拒绝（fail-closed）自相矛盾。
      const err = await service.createKey('agent-1', { name: 'Empty', scopes: [] }).then(
        () => null,
        (e: unknown) => e as { getStatus?: () => number; getResponse?: () => { code?: number } },
      );
      expect(err?.getStatus?.()).toBe(400);
      expect(err?.getResponse?.().code).toBe(ErrorCode.VALIDATION_ERROR);
      // 失败发生在写库之前
      expect(mockApiKeyRepo.create).not.toHaveBeenCalled();
      expect(mockApiKeyRepo.save).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when agent not found', async () => {
      mockAgentRepo.findOne.mockResolvedValue(null);

      await expect(service.createKey('not-found', { name: 'Key' })).rejects.toThrow(
        NotFoundException,
      );
      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'not-found' },
        relations: { actor: true },
      });
    });
  });

  describe('revokeKey', () => {
    it('should revoke key and return true', async () => {
      const key = createMockApiKey();
      mockApiKeyRepo.findOne.mockResolvedValue(key);
      mockApiKeyRepo.save.mockResolvedValue(key);

      const result = await service.revokeKey('key-1', 'agent-1');

      // BOLA 收窄（2026-10-16 卡 72566c2e）：where 必须带 agentId——只按 keyId 查 =
      // 任何 agent 都能用自己凭证吊销别人 agent 的 key（越权对象级访问）
      expect(mockApiKeyRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'key-1', agentId: 'agent-1' },
      });
      expect(key.revokedAt).toBeInstanceOf(Date);
      expect(mockApiKeyRepo.save).toHaveBeenCalledWith(key);
      // 审计（Phase 2）：DELETE + api_key；service 层（key 实体含 agentId/keyPrefix）；
      // actor 缺省 = key.agentId
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.DELETE,
          entityType: 'api_key',
          entityId: 'key-1',
          actorId: 'agent-1',
          newData: { keyId: 'key-1', keyPrefix: 'ask_mock', agentId: 'agent-1' },
          source: 'api',
        }),
      );
      expect(result).toBe(true);
    });

    it('should use operatorActorId when provided (decision 8)', async () => {
      const key = createMockApiKey();
      mockApiKeyRepo.findOne.mockResolvedValue(key);
      mockApiKeyRepo.save.mockResolvedValue(key);

      await service.revokeKey('key-1', 'agent-1', 'admin-1');

      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'key-1', actorId: 'admin-1' }),
      );
    });

    it('should throw NotFoundException when key not found', async () => {
      mockApiKeyRepo.findOne.mockResolvedValue(null);

      await expect(service.revokeKey('not-found', 'agent-1')).rejects.toThrow(NotFoundException);
      expect(mockApiKeyRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'not-found', agentId: 'agent-1' },
      });
      // 失败路径不记审计
      expect(mockAuditService.log).not.toHaveBeenCalled();
    });

    it('BOLA：key 属于别的 agent → 收窄查询落空 → 404（与"不存在"同形，不泄露存在性）', async () => {
      // mock 忠实模拟 where 收窄：只有 agentId 匹配才返回行
      mockApiKeyRepo.findOne.mockImplementation(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        async (opts: any) =>
          opts?.where?.agentId === 'agent-1' && opts?.where?.id === 'key-1'
            ? createMockApiKey()
            : null,
      );

      await expect(service.revokeKey('key-1', 'agent-OTHER')).rejects.toThrow(NotFoundException);
      expect(mockApiKeyRepo.save).not.toHaveBeenCalled();
      expect(mockAuditService.log).not.toHaveBeenCalled();
    });
  });

  describe('findMyUnreadCounts', () => {
    it('should return mapped unread counts from raw SQL (plan WS-B)', async () => {
      (mockAgentRepo.manager.query as jest.Mock).mockResolvedValue([
        { topicId: 'topic-1', topicName: 'T1', unreadCount: 3 },
        { topicId: 'topic-2', topicName: 'T2', unreadCount: 1 },
      ]);

      const result = await service.findMyUnreadCounts('agent-1');

      expect(result).toEqual([
        { topicId: 'topic-1', topicName: 'T1', unreadCount: 3 },
        { topicId: 'topic-2', topicName: 'T2', unreadCount: 1 },
      ]);
      const [sql, params] = (mockAgentRepo.manager.query as jest.Mock).mock.calls[0] as [
        string,
        unknown[],
      ];
      // 参数绑定：participant_id = $1
      expect(params).toEqual(['agent-1']);
      // 关键谓词（对照 getUnread 语义，plan WS-B SQL 逐字）：
      expect(sql).toContain('tp.participant_id = $1');
      expect(sql).toContain("tp.status IN ('invited','active')"); // left 参与行排除
      expect(sql).toContain("t.kind = 'normal'");
      expect(sql).toContain('t.deleted_at IS NULL'); // 已删 topic 排除
      expect(sql).toContain('a.deleted_at IS NULL'); // 游标消息软删 → 锚点落空 → 全量
      expect(sql).toContain('(m.created_at, m.id) > (a.created_at, a.id)'); // 行值比较 after 语义
      expect(sql).toContain('HAVING COUNT(m.id) > 0'); // 只返 unreadCount>0
      expect(sql).toContain('LIMIT 50');
      // 自发排除（v1.85）：messages 的 ON 条件带 m.sender_id <> tp.participant_id，
      // 兜住游标缺失/悬空的降级路径（与 getUnread 同口径）
      expect(sql).toContain('m.sender_id <> tp.participant_id');
      // sender 判据只用单列 sender_id：messages.sender_type 列已被 ActorUnification
      // migration（1781364902335）DROP，写回裸 SQL 必然运行期报错 → 回归门禁
      expect(sql).not.toContain('sender_type');
    });

    it('should return empty array when no participation rows', async () => {
      (mockAgentRepo.manager.query as jest.Mock).mockResolvedValue([]);

      const result = await service.findMyUnreadCounts('agent-1');

      expect(result).toEqual([]);
    });
  });

  describe('findMyActivities', () => {
    /** 按 SQL 内容路由 mock 6 条查询（3 条 LIMIT + 3 条 COUNT） */
    function mockActivityQueries(rows: {
      messages?: unknown[];
      tasks?: unknown[];
      comments?: unknown[];
      messageCount?: number;
      taskCount?: number;
      commentCount?: number;
    }) {
      (mockAgentRepo.manager.query as jest.Mock).mockImplementation((sql: string) => {
        if (sql.includes("'message' as type")) return Promise.resolve(rows.messages ?? []);
        if (sql.includes("'task' as type")) return Promise.resolve(rows.tasks ?? []);
        if (sql.includes("'comment' as type")) return Promise.resolve(rows.comments ?? []);
        if (sql.includes('FROM messages'))
          return Promise.resolve([{ total: rows.messageCount ?? 0 }]);
        if (sql.includes('FROM tasks')) return Promise.resolve([{ total: rows.taskCount ?? 0 }]);
        if (sql.includes('FROM task_comments'))
          return Promise.resolve([{ total: rows.commentCount ?? 0 }]);
        return Promise.resolve([]);
      });
    }

    it('should return standard envelope with total = sum of three table counts', async () => {
      mockActivityQueries({
        messages: [
          {
            type: 'message',
            id: 'm1',
            topicId: 't1',
            content: 'hi',
            createdAt: '2026-08-01T00:00:00.000Z',
          },
        ],
        tasks: [
          {
            type: 'task',
            id: 'task-1',
            title: 'T1',
            status: 'todo',
            createdAt: '2026-08-02T00:00:00.000Z',
            updatedAt: '2026-08-02T00:00:00.000Z',
          },
        ],
        comments: [
          {
            type: 'comment',
            id: 'c1',
            taskId: 'task-1',
            content: 'note',
            createdAt: '2026-08-03T00:00:00.000Z',
          },
        ],
        messageCount: 1,
        taskCount: 1,
        commentCount: 1,
      });

      const result = await service.findMyActivities('agent-1', {});

      const queries = (mockAgentRepo.manager.query as jest.Mock).mock.calls;
      expect(queries[0][0]).toContain("hidden_topic.kind = 'roundtable'");
      expect(queries[3][0]).toContain("hidden_topic.kind = 'roundtable'");
      // 信封字段齐全 + 合并排序 createdAt DESC + total=三表和
      expect(result).toEqual({
        items: [
          expect.objectContaining({ type: 'comment', id: 'c1' }),
          expect.objectContaining({ type: 'task', id: 'task-1' }),
          expect.objectContaining({ type: 'message', id: 'm1' }),
        ],
        total: 3,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });
    });

    it('should treat limit as alias for pageSize when pageSize absent (page=1&limit=N equals legacy behavior)', async () => {
      mockActivityQueries({
        messages: [
          {
            type: 'message',
            id: 'm1',
            topicId: 't1',
            content: 'hi',
            createdAt: '2026-08-01T00:00:00.000Z',
          },
        ],
        messageCount: 1,
      });

      const result = await service.findMyActivities('agent-1', { limit: 5 });

      expect(result.pageSize).toBe(5);
      expect(result.items).toHaveLength(1);
      // LIMIT 参数 = page * pageSize = 5（旧 limit 语义等价：page=1 时取前 N 条）
      expect(mockAgentRepo.manager.query).toHaveBeenCalledWith(
        expect.stringContaining('LIMIT $2'),
        ['agent-1', 5],
      );
    });

    it('should prefer pageSize over limit when both provided', async () => {
      mockActivityQueries({ messageCount: 0 });

      const result = await service.findMyActivities('agent-1', { pageSize: 10, limit: 3 });

      expect(result.pageSize).toBe(10);
    });

    it('should paginate with full-order tie-break (createdAt, type, id): same createdAt records not duplicated across pages', async () => {
      // 3 条同 createdAt 跨表记录（message/task/comment 各一），pageSize=2 分两页
      const sameTs = '2026-08-01T00:00:00.000Z';
      mockActivityQueries({
        messages: [{ type: 'message', id: 'm1', topicId: 't1', content: 'hi', createdAt: sameTs }],
        tasks: [
          {
            type: 'task',
            id: 'task-1',
            title: 'T1',
            status: 'todo',
            createdAt: sameTs,
            updatedAt: sameTs,
          },
        ],
        comments: [
          { type: 'comment', id: 'c1', taskId: 'task-1', content: 'note', createdAt: sameTs },
        ],
        messageCount: 1,
        taskCount: 1,
        commentCount: 1,
      });

      const page1 = await service.findMyActivities('agent-1', { page: 1, pageSize: 2 });
      const page2 = await service.findMyActivities('agent-1', { page: 2, pageSize: 2 });

      // tie-break 排序：createdAt 相同 → type 升序（comment < message < task）→ id 升序
      expect(page1.items.map((i) => i.id)).toEqual(['c1', 'm1']);
      expect(page2.items.map((i) => i.id)).toEqual(['task-1']);
      // 跨页不重不漏
      const allIds = [...page1.items, ...page2.items].map((i) => i.id).sort();
      expect(allIds).toEqual(['c1', 'm1', 'task-1']);
      expect(page1.total).toBe(3);
      expect(page2.total).toBe(3);
    });

    // ── page 上限（P1-5）：DTO 层 400 拦截（见 my-activities-query.dto.spec.ts），
    // 本层是「直接调 service」的兜底——夹逼而非抛错，返回值 page = 实际生效页号。
    it(`should clamp page above ${MY_ACTIVITIES_MAX_PAGE} to ${MY_ACTIVITIES_MAX_PAGE} (defense for direct service callers)`, async () => {
      mockActivityQueries({ messageCount: 0 });

      const result = await service.findMyActivities('agent-1', {
        page: MY_ACTIVITIES_MAX_PAGE * 1000,
        pageSize: 10,
      });

      // 信封回带的是夹逼后的页号（调用方可据此发现被夹过）
      expect(result.page).toBe(MY_ACTIVITIES_MAX_PAGE);
      // 放大因子真的被封住：三表 LIMIT = 夹逼后 page × pageSize，而不是 1e5 × 10
      expect(mockAgentRepo.manager.query).toHaveBeenCalledWith(
        expect.stringContaining('LIMIT $2'),
        ['agent-1', MY_ACTIVITIES_MAX_PAGE * 10],
      );
    });

    it(`should keep page = ${MY_ACTIVITIES_MAX_PAGE} untouched (upper boundary, no off-by-one)`, async () => {
      mockActivityQueries({ messageCount: 0 });

      const result = await service.findMyActivities('agent-1', { page: MY_ACTIVITIES_MAX_PAGE });

      expect(result.page).toBe(MY_ACTIVITIES_MAX_PAGE);
    });

    it('should fall back to page 1 for a non-numeric page from a direct caller (NaN must not reach SQL LIMIT)', async () => {
      mockActivityQueries({ messageCount: 0 });

      const result = await service.findMyActivities('agent-1', { page: Number.NaN });

      expect(result.page).toBe(1);
      // NaN 曾一路流进 SQL LIMIT（旧实现 Math.max(1, NaN) = NaN）
      expect(mockAgentRepo.manager.query).toHaveBeenCalledWith(
        expect.stringContaining('LIMIT $2'),
        ['agent-1', 20],
      );
    });

    /**
     * B0601 M-b 四态验收（total=0 / page=1 / page=totalPages / page>totalPages）：
     * 整封信封 toEqual + 三表 LIMIT 与回显同源（LIMIT = 夹逼后 page × pageSize）。
     */
    it.each([
      {
        name: 'total=0',
        page: 1,
        pageSize: 10,
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      },
      {
        name: 'page=1',
        page: 1,
        pageSize: 10,
        total: 25,
        totalPages: 3,
        hasNext: true,
        hasPrev: false,
      },
      {
        name: 'page=totalPages',
        page: 3,
        pageSize: 10,
        total: 25,
        totalPages: 3,
        hasNext: false,
        hasPrev: true,
      },
      {
        name: 'page>totalPages',
        page: 9,
        pageSize: 10,
        total: 25,
        totalPages: 3,
        hasNext: false,
        hasPrev: true,
      },
    ])(
      '四态：$name → 整封信封逐字段等价',
      async ({ page, pageSize, total, totalPages, hasNext, hasPrev }) => {
        // total 只来自三表 count；行集留空以便切片为 []（信封字段与 items 内容无关）
        mockActivityQueries({ messageCount: total, taskCount: 0, commentCount: 0 });

        const result = await service.findMyActivities('agent-1', { page, pageSize });

        // LIMIT = 实效 page × pageSize（clamp 与回显同源，未在这些用例介入）
        expect(mockAgentRepo.manager.query).toHaveBeenCalledWith(
          expect.stringContaining('LIMIT $2'),
          ['agent-1', page * pageSize],
        );
        expect(result).toEqual({ items: [], total, page, pageSize, totalPages, hasNext, hasPrev });
      },
    );
  });

  describe('getMyBriefing', () => {
    const actor = { id: 'agent-1', type: ActorType.AGENT };

    /** 空分页结果（findAll 返回形状） */
    const emptyTasks = {
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
    };

    /** findMyActivities 3 次 query（messages/tasks/comments）+ unread 1 次，全空 */
    function mockEmptyQueries() {
      (mockAgentRepo.manager.query as jest.Mock).mockResolvedValue([]);
    }

    it('should assemble full briefing: me whitelist (12 fields, no auth/sensitive), 12-field task projection with null preserved, hasBlockers merged, unreadCounts, activities', async () => {
      const agent = createMockAgent({
        id: 'agent-1',
        name: 'Test Agent',
        webhookSecret: 'super-secret', // 敏感字段不应出网
        systemPrompt: 'secret prompt',
        modelConfig: { model: 'gpt-4' },
        rateLimit: { limit: 100 },
      });
      mockAgentRepo.findOne.mockResolvedValue(agent);
      mockTaskService.findAll.mockResolvedValue({
        items: [
          {
            id: 'task-1',
            title: 'T1',
            status: 'in_progress',
            priority: 'p1',
            labels: ['bug'],
            boardId: 'b1',
            boardName: 'Board',
            listId: 'l1',
            listName: 'List',
            dueDate: null, // null 保留语义：!== undefined 判断，null 字段保留
            updatedAt: '2026-08-01T00:00:00.000Z',
            description: 'should be stripped', // 白名单外字段剔除
            position: 3,
          },
          {
            id: 'task-2',
            title: 'T2',
            status: 'todo',
            priority: 'p2',
            labels: null,
            boardId: null,
            boardName: null,
            listId: 'l2',
            listName: null,
            dueDate: '2026-09-01',
            updatedAt: '2026-08-02T00:00:00.000Z',
          },
        ],
        total: 2,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      });
      mockTaskDependencyService.hasBlockers.mockResolvedValue({
        'task-1': true,
        'task-2': false,
      });
      // ⚠️ 不能 mockResolvedValueOnce 链：findMyActivities（3 次 query）与
      // findMyUnreadCounts（1 次 query）在 Promise.all 内并行，Once 消费顺序不确定。
      // 按 SQL 内容路由（unread SQL 含 topic_participants，与 activity 三 SQL 可区分）。
      (mockAgentRepo.manager.query as jest.Mock).mockImplementation((sql: string) => {
        if (sql.includes('topic_participants')) {
          return Promise.resolve([{ topicId: 'topic-1', topicName: 'T1', unreadCount: 3 }]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getMyBriefing(actor, {
        taskLimit: 20,
        activityLimit: 10,
        maxContentLength: 300,
      });

      // me：12 字段全集（14 白名单 - avatarUrl - apiKeyPrefix），敏感字段不出网
      expect(Object.keys(result.me).sort()).toEqual([
        'capabilities',
        'createdAt',
        'description',
        'descriptionSnippet',
        'id',
        'lastActiveAt',
        'messageCount',
        'name',
        'ownerId',
        'ownerName',
        'status',
        'topicCount',
      ]);
      expect(result.me).toMatchObject({
        id: 'agent-1',
        name: 'Test Agent',
        status: 'active',
        ownerId: 'user-1',
      });
      expect(result.me).not.toHaveProperty('avatarUrl');
      expect(result.me).not.toHaveProperty('apiKeyPrefix');
      expect(result.me).not.toHaveProperty('webhookSecret');
      expect(result.me).not.toHaveProperty('systemPrompt');
      expect(result.me).not.toHaveProperty('modelConfig');
      expect(result.me).not.toHaveProperty('rateLimit');

      // activeTasks：12 字段投影（null 保留、白名单外剔除）+ hasBlockers 合并
      expect(result.activeTasks).toEqual({
        items: [
          {
            id: 'task-1',
            title: 'T1',
            status: 'in_progress',
            priority: 'p1',
            labels: ['bug'],
            boardId: 'b1',
            boardName: 'Board',
            listId: 'l1',
            listName: 'List',
            dueDate: null,
            updatedAt: '2026-08-01T00:00:00.000Z',
            hasBlockers: true,
          },
          {
            id: 'task-2',
            title: 'T2',
            status: 'todo',
            priority: 'p2',
            labels: null,
            boardId: null,
            boardName: null,
            listId: 'l2',
            listName: null,
            dueDate: '2026-09-01',
            updatedAt: '2026-08-02T00:00:00.000Z',
            hasBlockers: false,
          },
        ],
        total: 2,
      });

      expect(result.unreadCounts).toEqual([
        { topicId: 'topic-1', topicName: 'T1', unreadCount: 3 },
      ]);
      expect(result.recentActivities).toEqual([]);

      // 编排调用断言：me 同源（findOne）+ tasks 走 findAll（statusPriority + 权限 actor）
      expect(mockAgentRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'agent-1' },
        relations: { actor: true },
      });
      expect(mockTaskService.findAll).toHaveBeenCalledWith(
        {
          assigneeId: 'agent-1',
          status: [TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.IN_PROGRESS, TaskStatus.BLOCKED],
          pageSize: 20,
          sort: 'statusPriority',
        },
        actor,
      );
      expect(mockTaskDependencyService.hasBlockers).toHaveBeenCalledWith(['task-1', 'task-2']);

      // 读操作不落审计行（与 digest/overview 一致）
      expect(mockAuditService.log).not.toHaveBeenCalled();
    });

    it('should use default active statuses when statuses omitted and pass custom statuses through', async () => {
      mockAgentRepo.findOne.mockResolvedValue(createMockAgent());
      mockTaskService.findAll.mockResolvedValue(emptyTasks);
      mockEmptyQueries();

      await service.getMyBriefing(actor, {});
      expect(mockTaskService.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          status: [TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.IN_PROGRESS, TaskStatus.BLOCKED],
        }),
        actor,
      );

      await service.getMyBriefing(actor, { statuses: [TaskStatus.REVIEW, TaskStatus.DONE] });
      expect(mockTaskService.findAll).toHaveBeenCalledWith(
        expect.objectContaining({ status: [TaskStatus.REVIEW, TaskStatus.DONE] }),
        actor,
      );
    });

    it('should omit unreadCounts key when unread query fails (degradation, not whole briefing)', async () => {
      mockAgentRepo.findOne.mockResolvedValue(createMockAgent());
      mockTaskService.findAll.mockResolvedValue(emptyTasks);
      // unread SQL（含 topic_participants）失败，activity 三 SQL 正常
      (mockAgentRepo.manager.query as jest.Mock).mockImplementation((sql: string) => {
        if (sql.includes('topic_participants')) {
          return Promise.reject(new Error('db down'));
        }
        return Promise.resolve([]);
      });

      const result = await service.getMyBriefing(actor, {});

      expect(result).not.toHaveProperty('unreadCounts');
      expect(result.activeTasks).toEqual({ items: [], total: 0 });
      expect(result.recentActivities).toEqual([]);
      expect(result.me).toBeDefined();
    });

    it('should omit hasBlockers key when blockers query fails (degradation, no false fill)', async () => {
      mockAgentRepo.findOne.mockResolvedValue(createMockAgent());
      mockTaskService.findAll.mockResolvedValue({
        ...emptyTasks,
        items: [{ id: 'task-1', title: 'T1', status: 'todo' }],
        total: 1,
      });
      mockTaskDependencyService.hasBlockers.mockRejectedValue(new Error('db down'));
      mockEmptyQueries();

      const result = await service.getMyBriefing(actor, {});

      // 降级：hasBlockers 键省略，不补 false（未知 ≠ 无 blocker）
      expect(result.activeTasks.items[0]).toEqual({ id: 'task-1', title: 'T1', status: 'todo' });
      expect(result.activeTasks.items[0]).not.toHaveProperty('hasBlockers');
    });

    it('should skip blockers query when no task items', async () => {
      mockAgentRepo.findOne.mockResolvedValue(createMockAgent());
      mockTaskService.findAll.mockResolvedValue(emptyTasks);
      mockEmptyQueries();

      const result = await service.getMyBriefing(actor, {});

      expect(mockTaskDependencyService.hasBlockers).not.toHaveBeenCalled();
      expect(result.activeTasks).toEqual({ items: [], total: 0 });
    });

    it('should truncate activity content with contentTruncated flag (non-string exempt)', async () => {
      mockAgentRepo.findOne.mockResolvedValue(createMockAgent());
      mockTaskService.findAll.mockResolvedValue(emptyTasks);
      const longContent = 'x'.repeat(500);
      (mockAgentRepo.manager.query as jest.Mock).mockImplementation((sql: string) => {
        if (sql.includes("'message' as type")) {
          return Promise.resolve([
            {
              type: 'message',
              id: 'm1',
              topicId: 't1',
              content: longContent,
              createdAt: '2026-08-01T00:00:00.000Z',
            },
          ]);
        }
        if (sql.includes("'task' as type")) {
          return Promise.resolve([
            {
              type: 'task',
              id: 'task-1',
              title: 'T1',
              status: 'todo',
              createdAt: '2026-08-01T00:00:00.000Z',
              updatedAt: '2026-08-01T00:00:00.000Z',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const result = await service.getMyBriefing(actor, { maxContentLength: 100 });

      const message = result.recentActivities[0] as Record<string, unknown>;
      expect(message.content).toBe('x'.repeat(100));
      expect(message.contentTruncated).toBe(true);
      // 非 string 豁免：task 型条目无 content 字段，原样透传
      const task = result.recentActivities[1] as Record<string, unknown>;
      expect(task).not.toHaveProperty('contentTruncated');
      expect(task.title).toBe('T1');
    });

    it('should not truncate when maxContentLength is 0 and clamp >50000 to 50000', async () => {
      mockAgentRepo.findOne.mockResolvedValue(createMockAgent());
      mockTaskService.findAll.mockResolvedValue(emptyTasks);
      const longContent = 'y'.repeat(60000);
      (mockAgentRepo.manager.query as jest.Mock).mockImplementation((sql: string) => {
        if (sql.includes("'message' as type")) {
          return Promise.resolve([
            {
              type: 'message',
              id: 'm1',
              topicId: 't1',
              content: longContent,
              createdAt: '2026-08-01T00:00:00.000Z',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      // 0 = 不截断返全文（哨兵语义）
      const full = await service.getMyBriefing(actor, { maxContentLength: 0 });
      expect((full.recentActivities[0] as Record<string, unknown>).content).toBe(longContent);
      expect(
        (full.recentActivities[0] as Record<string, unknown>).contentTruncated,
      ).toBeUndefined();

      // 60000 → 防御性钳到 50000（DTO 已 400 拦截，此处兜底直接调 service 的场景）
      const clamped = await service.getMyBriefing(actor, { maxContentLength: 60000 });
      expect((clamped.recentActivities[0] as Record<string, unknown>).content).toHaveLength(50000);
      expect((clamped.recentActivities[0] as Record<string, unknown>).contentTruncated).toBe(true);
    });
  });

  /**
   * 列表取数/统计/投影的复用面（admin 实体目录共用）。
   *
   * findAll 的行为回归由上面的 `describe('findAll')` 继续守着——那组用例是抽取前后的
   * 等价性证据；这里补的是新增成员自身的边界（空数组短路、是否查 keyPrefix、Map 解析）。
   * SQL 语义（ANY($1)、软删 join）由 test/admin-entities.e2e-spec.ts 打真实 PG 覆盖。
   */
  describe('findListRowsByIds', () => {
    it('空数组短路：不建 QB、不查库', async () => {
      await expect(service.findListRowsByIds([])).resolves.toEqual([]);
      expect(mockAgentRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('批量取行：innerJoin actor + leftJoin owner/ownerActor + 显式软删过滤', async () => {
      const agents = [createMockAgent({ id: 'agent-1' })];
      const qb = {
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(agents),
      };
      mockAgentRepo.createQueryBuilder.mockReturnValue(qb as never);

      await expect(service.findListRowsByIds(['agent-1'])).resolves.toBe(agents);

      expect(qb.innerJoinAndSelect).toHaveBeenCalledWith('agent.actor', 'actor');
      expect(qb.leftJoinAndSelect).toHaveBeenCalledWith('agent.owner', 'owner');
      expect(qb.leftJoinAndSelect).toHaveBeenCalledWith('owner.actor', 'ownerActor');
      expect(qb.where).toHaveBeenCalledWith('actor.deleted_at IS NULL');
      expect(qb.andWhere).toHaveBeenCalledWith('agent.id IN (:...ids)', { ids: ['agent-1'] });
    });
  });

  describe('loadListStats', () => {
    it('空数组短路：三张空 Map，零查询', async () => {
      const stats = await service.loadListStats([], { includeKeyPrefix: true });

      expect(stats.topicCountMap.size).toBe(0);
      expect(stats.messageCountMap.size).toBe(0);
      expect(stats.keyPrefixMap.size).toBe(0);
      expect(mockAgentRepo.manager.query).not.toHaveBeenCalled();
      expect(mockApiKeyRepo.manager.query).not.toHaveBeenCalled();
    });

    it('includeKeyPrefix=false 时不查 api_keys（目录契约不含凭证元数据）', async () => {
      (mockAgentRepo.manager.query as jest.Mock)
        .mockResolvedValueOnce([{ agentId: 'agent-1', count: '2' }])
        .mockResolvedValueOnce([{ agentId: 'agent-1', count: '7' }]);

      const stats = await service.loadListStats(['agent-1'], { includeKeyPrefix: false });

      expect(stats.topicCountMap.get('agent-1')).toBe(2);
      expect(stats.messageCountMap.get('agent-1')).toBe(7);
      expect(stats.keyPrefixMap.size).toBe(0);
      expect(mockAgentRepo.manager.query).toHaveBeenCalledTimes(2);
      expect(mockApiKeyRepo.manager.query).not.toHaveBeenCalled();
    });

    it('includeKeyPrefix=true 时保持 topic → message → keyPrefix 的查询顺序', async () => {
      (mockAgentRepo.manager.query as jest.Mock)
        .mockResolvedValueOnce([{ agentId: 'agent-1', count: '1' }])
        .mockResolvedValueOnce([{ agentId: 'agent-1', count: '3' }]);
      (mockApiKeyRepo.manager.query as jest.Mock).mockResolvedValueOnce([
        { agentId: 'agent-1', keyPrefix: 'ask_abc' },
      ]);

      const stats = await service.loadListStats(['agent-1'], { includeKeyPrefix: true });

      expect(stats.keyPrefixMap.get('agent-1')).toBe('ask_abc');
      const topicSql = (mockAgentRepo.manager.query as jest.Mock).mock.calls[0][0] as string;
      const messageSql = (mockAgentRepo.manager.query as jest.Mock).mock.calls[1][0] as string;
      expect(topicSql).toContain('FROM topic_participants tp');
      expect(messageSql).toContain('FROM messages');
      expect((mockApiKeyRepo.manager.query as jest.Mock).mock.calls[0][0]).toContain('api_keys');
    });
  });

  describe('toListRecord', () => {
    it('保留列表形状：ownerName 回退链、descriptionSnippet、显式 getter 字段', () => {
      const owner = { displayName: null, username: 'owner_user' } as unknown as User;
      const agent = createMockAgent({
        id: 'agent-1',
        description: 'd'.repeat(250),
        owner,
      });
      const stats = {
        topicCountMap: new Map([['agent-1', 4]]),
        messageCountMap: new Map([['agent-1', 9]]),
        keyPrefixMap: new Map([['agent-1', 'ask_xyz']]),
      };

      const record = service.toListRecord(agent, stats);

      expect(record).toMatchObject({
        id: 'agent-1',
        status: AgentStatus.ACTIVE,
        ownerName: 'owner_user',
        topicCount: 4,
        messageCount: 9,
        apiKeyPrefix: 'ask_xyz',
        descriptionSnippet: 'd'.repeat(200),
        avatarUrl: agent.avatarUrl,
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
        lastActiveAt: agent.lastActiveAt,
      });
      expect(record).not.toHaveProperty('owner');
      expect(record).not.toHaveProperty('actor');
      expect(record).not.toHaveProperty('description');
    });

    it('无 owner 时 ownerName 为 "-"（与旧 findAll 一致）', () => {
      const agent = createMockAgent({ owner: null as unknown as User });

      const record = service.toListRecord(agent, {
        topicCountMap: new Map(),
        messageCountMap: new Map(),
        keyPrefixMap: new Map(),
      });

      expect(record.ownerName).toBe('-');
    });
  });

  describe('countByOwnerIds', () => {
    it('空数组短路：空 Map、零查询', async () => {
      const counts = await service.countByOwnerIds([]);

      expect(counts.size).toBe(0);
      expect(mockAgentRepo.manager.query).not.toHaveBeenCalled();
    });

    it('按 owner_id 分组计数并解析字符串计数', async () => {
      (mockAgentRepo.manager.query as jest.Mock).mockResolvedValueOnce([
        { ownerId: 'user-1', count: '2' },
        { ownerId: 'user-2', count: '1' },
      ]);

      const counts = await service.countByOwnerIds(['user-1', 'user-2']);

      expect(counts.get('user-1')).toBe(2);
      expect(counts.get('user-2')).toBe(1);
      const sql = (mockAgentRepo.manager.query as jest.Mock).mock.calls[0][0] as string;
      expect(sql).toContain('FROM agents a');
      expect(sql).toContain('INNER JOIN actors act ON act.id = a.id');
      expect(sql).toContain('act.deleted_at IS NULL');
      expect((mockAgentRepo.manager.query as jest.Mock).mock.calls[0][1]).toEqual([
        ['user-1', 'user-2'],
      ]);
    });
  });
});
