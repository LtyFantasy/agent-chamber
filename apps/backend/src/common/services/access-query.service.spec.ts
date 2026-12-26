import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { AsyncLocalStorage } from 'async_hooks';
import { AccessQueryService, ACCESS_QUERY_STORE, AccessQueryStore } from './access-query.service';
import { Topic } from '../../database/entities/topic.entity';
import { Board } from '../../database/entities/board.entity';
import { DocSpace } from '../../database/entities/doc-space.entity';
import { TopicParticipant } from '../../database/entities/topic-participant.entity';
import { BoardMember } from '../../database/entities/board-member.entity';
import { DocSpaceMember } from '../../database/entities/doc-space-member.entity';
import { OwnerProxyService } from './owner-proxy.service';
import { ActorType, UserRole, Visibility } from '@agent-chamber/shared';
import type { UnifiedActor } from '../types/actor.types';

/** 创建一个链式 QueryBuilder mock */
function createMockQueryBuilder() {
  const builder = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orWhere: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    setParameter: jest.fn().mockReturnThis(),
    setParameters: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    getMany: jest.fn().mockResolvedValue([]),
    getRawMany: jest.fn().mockResolvedValue([]),
    getOne: jest.fn().mockResolvedValue(null),
    getCount: jest.fn().mockResolvedValue(0),
  };
  return builder;
}

function createMockRepo<T extends object>() {
  const queryBuilder = createMockQueryBuilder();

  const mock = {
    find: jest.fn(),
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    findAndCount: jest.fn(),
    save: jest.fn((entity) => Promise.resolve(entity)),
    create: jest.fn((entity) => entity),
    delete: jest.fn(),
    softDelete: jest.fn(),
    softRemove: jest.fn(),
    count: jest.fn(),
    countBy: jest.fn(),
    createQueryBuilder: jest.fn(() => queryBuilder),
    manager: {
      createQueryBuilder: jest.fn(() => queryBuilder),
    },
  } as unknown as jest.Mocked<Repository<T>>;

  return { mock, queryBuilder };
}

describe('AccessQueryService', () => {
  let service: AccessQueryService;
  let mockTopicRepo: jest.Mocked<Repository<Topic>>;
  let mockBoardRepo: jest.Mocked<Repository<Board>>;
  let mockDocSpaceRepo: jest.Mocked<Repository<DocSpace>>;
  let mockParticipantRepo: jest.Mocked<Repository<TopicParticipant>>;
  let mockMemberRepo: jest.Mocked<Repository<BoardMember>>;
  let mockDocSpaceMemberRepo: jest.Mocked<Repository<DocSpaceMember>>;
  let mockOwnerProxy: jest.Mocked<OwnerProxyService>;
  let topicQb: ReturnType<typeof createMockQueryBuilder>;
  let boardQb: ReturnType<typeof createMockQueryBuilder>;
  let docSpaceQb: ReturnType<typeof createMockQueryBuilder>;
  let participantQb: ReturnType<typeof createMockQueryBuilder>;
  let memberQb: ReturnType<typeof createMockQueryBuilder>;
  let docSpaceMemberQb: ReturnType<typeof createMockQueryBuilder>;
  let store: AccessQueryStore;

  beforeEach(async () => {
    const topicRepoPair = createMockRepo<Topic>();
    mockTopicRepo = topicRepoPair.mock;
    topicQb = topicRepoPair.queryBuilder;

    const boardRepoPair = createMockRepo<Board>();
    mockBoardRepo = boardRepoPair.mock;
    boardQb = boardRepoPair.queryBuilder;

    const docSpaceRepoPair = createMockRepo<DocSpace>();
    mockDocSpaceRepo = docSpaceRepoPair.mock;
    docSpaceQb = docSpaceRepoPair.queryBuilder;

    const participantRepoPair = createMockRepo<TopicParticipant>();
    mockParticipantRepo = participantRepoPair.mock;
    participantQb = participantRepoPair.queryBuilder;

    const memberRepoPair = createMockRepo<BoardMember>();
    mockMemberRepo = memberRepoPair.mock;
    memberQb = memberRepoPair.queryBuilder;

    const docSpaceMemberRepoPair = createMockRepo<DocSpaceMember>();
    mockDocSpaceMemberRepo = docSpaceMemberRepoPair.mock;
    docSpaceMemberQb = docSpaceMemberRepoPair.queryBuilder;

    // OwnerProxy mock：默认无 owned agents（白名单 creator = 本人）
    mockOwnerProxy = {
      getOwnedAgentIds: jest.fn().mockResolvedValue([]),
      isOwnerProxy: jest.fn().mockResolvedValue(false),
    } as unknown as jest.Mocked<OwnerProxyService>;

    store = new AsyncLocalStorage<Map<string, Promise<string[] | null>>>();

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AccessQueryService,
        { provide: getRepositoryToken(Topic), useValue: mockTopicRepo },
        { provide: getRepositoryToken(Board), useValue: mockBoardRepo },
        { provide: getRepositoryToken(DocSpace), useValue: mockDocSpaceRepo },
        { provide: getRepositoryToken(TopicParticipant), useValue: mockParticipantRepo },
        { provide: getRepositoryToken(BoardMember), useValue: mockMemberRepo },
        { provide: getRepositoryToken(DocSpaceMember), useValue: mockDocSpaceMemberRepo },
        { provide: ACCESS_QUERY_STORE, useValue: store },
        { provide: OwnerProxyService, useValue: mockOwnerProxy },
      ],
    }).compile();

    service = moduleRef.get<AccessQueryService>(AccessQueryService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('getAccessibleTopicIds', () => {
    it('should return null for admin', async () => {
      const admin: UnifiedActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      const result = await service.getAccessibleTopicIds(admin);
      expect(result).toBeNull();
      expect(mockTopicRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('should return only OPEN topics for anonymous actor', async () => {
      topicQb.getRawMany.mockResolvedValueOnce([{ id: 'topic-open' }]);

      const result = await service.getAccessibleTopicIds(undefined);

      expect(result).toEqual(['topic-open']);
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should return OPEN + creator + accessible topics for normal actor', async () => {
      // Batch 2: invited + active via topic_participants.status (single query replaces old jsonb invited)
      topicQb.getRawMany
        .mockResolvedValueOnce([{ id: 'topic-open' }])
        .mockResolvedValueOnce([{ id: 'topic-creator' }]);
      participantQb.getRawMany.mockResolvedValueOnce([{ id: 'topic-accessible' }]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleTopicIds(actor);

      expect(result).toEqual(
        expect.arrayContaining(['topic-open', 'topic-creator', 'topic-accessible']),
      );
      expect(result).toHaveLength(3);
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockParticipantRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      // open 与 creator 两路必须独立排除停用话题，participant 不能经参与关系补回。
      expect(
        topicQb.andWhere.mock.calls.filter(([clause]) => clause === "t.kind = 'normal'"),
      ).toHaveLength(2);
      expect(participantQb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('hidden_topic.id = tp.topic_id'),
      );
    });

    it('should deduplicate topic ids across conditions', async () => {
      topicQb.getRawMany
        .mockResolvedValueOnce([{ id: 'topic-shared' }])
        .mockResolvedValueOnce([{ id: 'topic-shared' }]);
      participantQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleTopicIds(actor);

      expect(result).toEqual(['topic-shared']);
    });

    it('should include topics created by owned agents (owner proxy whitelist)', async () => {
      // 人类 owner 拥有 agent-1 / agent-2：其创建的私有话题进入白名单
      mockOwnerProxy.getOwnedAgentIds.mockResolvedValue(['agent-1', 'agent-2']);
      topicQb.getRawMany
        .mockResolvedValueOnce([{ id: 'topic-open' }])
        .mockResolvedValueOnce([{ id: 'topic-agent-created' }]);
      participantQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleTopicIds(actor);

      expect(result).toEqual(expect.arrayContaining(['topic-open', 'topic-agent-created']));
      expect(result).toHaveLength(2);
      // creator 查询按 IN (本人 + owned agent ids) 过滤
      expect(topicQb.setParameter).toHaveBeenCalledWith('creatorIds', [
        'user-1',
        'agent-1',
        'agent-2',
      ]);
      expect(mockOwnerProxy.getOwnedAgentIds).toHaveBeenCalledWith(actor);
    });

    it('should not query owned agent ids for agent actor', async () => {
      topicQb.getRawMany
        .mockResolvedValueOnce([{ id: 'topic-open' }])
        .mockResolvedValueOnce([{ id: 'topic-creator' }]);
      participantQb.getRawMany.mockResolvedValueOnce([]);

      const agentActor: UnifiedActor = { id: 'agent-9', type: ActorType.AGENT };
      const result = await service.getAccessibleTopicIds(agentActor);

      expect(result).toEqual(expect.arrayContaining(['topic-open', 'topic-creator']));
      // agent actor：不触发 owner 代理查询（性能短路）
      expect(mockOwnerProxy.getOwnedAgentIds).not.toHaveBeenCalled();
    });
  });

  describe('getAccessibleBoardIds', () => {
    it('should return null for admin', async () => {
      const admin: UnifiedActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      const result = await service.getAccessibleBoardIds(admin);
      expect(result).toBeNull();
      expect(mockBoardRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('should return only OPEN boards for anonymous actor', async () => {
      boardQb.getRawMany.mockResolvedValueOnce([{ id: 'board-open' }]);

      const result = await service.getAccessibleBoardIds(undefined);

      expect(result).toEqual(['board-open']);
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should return accessible boards for normal actor', async () => {
      // Batch 2: 3 sources — open boards, creator boards, member boards (via board_members)
      boardQb.getRawMany
        .mockResolvedValueOnce([{ id: 'board-open' }])
        .mockResolvedValueOnce([{ id: 'board-creator' }]);
      memberQb.getRawMany.mockResolvedValueOnce([{ id: 'board-member' }]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleBoardIds(actor);

      expect(result).toEqual(
        expect.arrayContaining(['board-open', 'board-creator', 'board-member']),
      );
      expect(result).toHaveLength(3);
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should return empty when actor has no boards', async () => {
      boardQb.getRawMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      memberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleBoardIds(actor);

      expect(result).toEqual([]);
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should include boards created by owned agents (owner proxy whitelist)', async () => {
      mockOwnerProxy.getOwnedAgentIds.mockResolvedValue(['agent-1']);
      boardQb.getRawMany
        .mockResolvedValueOnce([{ id: 'board-open' }])
        .mockResolvedValueOnce([{ id: 'board-agent-created' }]);
      memberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleBoardIds(actor);

      expect(result).toEqual(expect.arrayContaining(['board-open', 'board-agent-created']));
      expect(result).toHaveLength(2);
      expect(boardQb.setParameter).toHaveBeenCalledWith('creatorIds', ['user-1', 'agent-1']);
    });

    it('creator 成员行（4b1ddd1c）经 member 路径命中且与 creator 路径去重', async () => {
      // create() 起 creator 也落 board_members 行：member 路径对 creator 同板命中，
      // 与 creator 路径并集去重后不重复计数
      boardQb.getRawMany
        .mockResolvedValueOnce([]) // open boards（PRIVATE 板不进 open 集）
        .mockResolvedValueOnce([{ id: 'board-own' }]); // creator 路径
      memberQb.getRawMany.mockResolvedValueOnce([{ id: 'board-own' }]); // member 路径（creator 行）

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleBoardIds(actor);

      expect(result).toEqual(['board-own']);
    });
  });

  describe('getMyTopicIds (mine-only, v1.70)', () => {
    it('should exclude OPEN topics and include creator + participant topics', async () => {
      // mine 不查 open 源：creator 1 条 + participant 1 条
      topicQb.getRawMany.mockResolvedValueOnce([{ id: 'topic-creator' }]);
      participantQb.getRawMany.mockResolvedValueOnce([{ id: 'topic-accessible' }]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getMyTopicIds(actor);

      expect(result).toEqual(['topic-creator', 'topic-accessible']);
      // 未构建 open 查询（accessible 路径会调用 2 次 topicRepo.createQueryBuilder）
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(mockParticipantRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(topicQb.where).not.toHaveBeenCalledWith(
        "COALESCE(t.settings->>'visibility', 'open') = :open",
      );
    });

    it('should return empty for anonymous actor (open source excluded)', async () => {
      const result = await service.getMyTopicIds(undefined);
      expect(result).toEqual([]);
      expect(mockTopicRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(mockParticipantRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('should include topics created by owned agents (owner proxy whitelist in mine)', async () => {
      mockOwnerProxy.getOwnedAgentIds.mockResolvedValue(['agent-1']);
      topicQb.getRawMany.mockResolvedValueOnce([{ id: 'topic-agent-created' }]);
      participantQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getMyTopicIds(actor);

      expect(result).toEqual(['topic-agent-created']);
      expect(topicQb.setParameter).toHaveBeenCalledWith('creatorIds', ['user-1', 'agent-1']);
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('admin mine: no null short-circuit — creator+participant 身份计算', async () => {
      topicQb.getRawMany.mockResolvedValueOnce([{ id: 'topic-admin-created' }]);
      participantQb.getRawMany.mockResolvedValueOnce([]);

      const admin: UnifiedActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      const result = await service.getMyTopicIds(admin);

      expect(result).toEqual(['topic-admin-created']);
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(mockParticipantRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });
  });

  describe('getMyBoardIds (mine-only, v1.70)', () => {
    it('should exclude OPEN boards and include creator + member boards', async () => {
      boardQb.getRawMany.mockResolvedValueOnce([{ id: 'board-creator' }]);
      memberQb.getRawMany.mockResolvedValueOnce([{ id: 'board-member' }]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getMyBoardIds(actor);

      expect(result).toEqual(['board-creator', 'board-member']);
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(mockMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(boardQb.where).not.toHaveBeenCalledWith(
        "COALESCE(b.settings->>'visibility', 'open') = :open",
      );
    });

    it('should return empty for anonymous actor (open source excluded)', async () => {
      const result = await service.getMyBoardIds(undefined);
      expect(result).toEqual([]);
      expect(mockBoardRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(mockMemberRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('should include boards created by owned agents (owner proxy whitelist in mine)', async () => {
      mockOwnerProxy.getOwnedAgentIds.mockResolvedValue(['agent-1']);
      boardQb.getRawMany.mockResolvedValueOnce([{ id: 'board-agent-created' }]);
      memberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getMyBoardIds(actor);

      expect(result).toEqual(['board-agent-created']);
      expect(boardQb.setParameter).toHaveBeenCalledWith('creatorIds', ['user-1', 'agent-1']);
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('admin mine: no null short-circuit — creator+member 身份计算', async () => {
      boardQb.getRawMany.mockResolvedValueOnce([{ id: 'board-admin-created' }]);
      memberQb.getRawMany.mockResolvedValueOnce([]);

      const admin: UnifiedActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      const result = await service.getMyBoardIds(admin);

      expect(result).toEqual(['board-admin-created']);
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(mockMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });
  });

  describe('getAccessibleDocSpaceIds', () => {
    it('should return null for admin', async () => {
      const admin: UnifiedActor = { id: 'admin-1', type: ActorType.HUMAN, role: UserRole.ADMIN };
      const result = await service.getAccessibleDocSpaceIds(admin);
      expect(result).toBeNull();
      expect(mockDocSpaceRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('should return only OPEN spaces for anonymous actor', async () => {
      docSpaceQb.getRawMany.mockResolvedValueOnce([{ id: 'space-open' }]);

      const result = await service.getAccessibleDocSpaceIds(undefined);

      expect(result).toEqual(['space-open']);
      expect(mockDocSpaceRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should return OPEN + creator + member spaces for normal actor', async () => {
      docSpaceQb.getRawMany
        .mockResolvedValueOnce([{ id: 'space-open' }])
        .mockResolvedValueOnce([{ id: 'space-creator' }]);
      docSpaceMemberQb.getRawMany.mockResolvedValueOnce([{ id: 'space-member' }]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleDocSpaceIds(actor);

      expect(result).toEqual(
        expect.arrayContaining(['space-open', 'space-creator', 'space-member']),
      );
      expect(result).toHaveLength(3);
      expect(mockDocSpaceRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockDocSpaceMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should return empty when actor has no spaces', async () => {
      docSpaceQb.getRawMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      docSpaceMemberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleDocSpaceIds(actor);

      expect(result).toEqual([]);
      expect(mockDocSpaceRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockDocSpaceMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should include spaces created by owned agents (owner proxy whitelist)', async () => {
      mockOwnerProxy.getOwnedAgentIds.mockResolvedValue(['agent-1']);
      docSpaceQb.getRawMany
        .mockResolvedValueOnce([{ id: 'space-open' }])
        .mockResolvedValueOnce([{ id: 'space-agent-created' }]);
      docSpaceMemberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleDocSpaceIds(actor);

      expect(result).toEqual(expect.arrayContaining(['space-open', 'space-agent-created']));
      expect(result).toHaveLength(2);
      expect(docSpaceQb.setParameter).toHaveBeenCalledWith('creatorIds', ['user-1', 'agent-1']);
    });

    it('creator 成员行（4b1ddd1c）经 member 路径命中且与 creator 路径去重', async () => {
      docSpaceQb.getRawMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'space-own' }]);
      docSpaceMemberQb.getRawMany.mockResolvedValueOnce([{ id: 'space-own' }]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };
      const result = await service.getAccessibleDocSpaceIds(actor);

      expect(result).toEqual(['space-own']);
    });
  });

  describe('request-level cache', () => {
    it('should cache topic ids within the same request context', async () => {
      topicQb.getRawMany
        .mockResolvedValueOnce([{ id: 'topic-open' }])
        .mockResolvedValueOnce([{ id: 'topic-creator' }]);
      participantQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };

      await store.run(new Map(), async () => {
        const first = await service.getAccessibleTopicIds(actor);
        const second = await service.getAccessibleTopicIds(actor);
        expect(first).toEqual(['topic-open', 'topic-creator']);
        expect(second).toEqual(['topic-open', 'topic-creator']);
      });

      // 3 parallel queries total (2 topic + 1 participant)，缓存命中后不再查 DB
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockParticipantRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should cache board ids within the same request context', async () => {
      boardQb.getRawMany.mockResolvedValueOnce([{ id: 'board-open' }]).mockResolvedValueOnce([]);
      memberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };

      await store.run(new Map(), async () => {
        const first = await service.getAccessibleBoardIds(actor);
        const second = await service.getAccessibleBoardIds(actor);
        expect(first).toEqual(['board-open']);
        expect(second).toEqual(['board-open']);
      });

      // 3 parallel queries total (2 board + 1 member)，缓存命中后不再查 DB
      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });
    it('should cache docspace ids within the same request context', async () => {
      docSpaceQb.getRawMany.mockResolvedValueOnce([{ id: 'space-open' }]).mockResolvedValueOnce([]);
      docSpaceMemberQb.getRawMany.mockResolvedValueOnce([]);

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };

      await store.run(new Map(), async () => {
        const first = await service.getAccessibleDocSpaceIds(actor);
        const second = await service.getAccessibleDocSpaceIds(actor);
        expect(first).toEqual(['space-open']);
        expect(second).toEqual(['space-open']);
      });

      // 3 parallel queries total (2 space + 1 member)，缓存命中后不再查 DB
      expect(mockDocSpaceRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
      expect(mockDocSpaceMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('should keep mine and default topic whitelists in separate cache buckets', async () => {
      topicQb.getRawMany
        .mockResolvedValueOnce([{ id: 'topic-open' }]) // default: open
        .mockResolvedValueOnce([{ id: 'topic-creator' }]) // default: creator
        .mockResolvedValueOnce([{ id: 'topic-creator' }]); // mine: creator
      participantQb.getRawMany
        .mockResolvedValueOnce([]) // default: participant
        .mockResolvedValueOnce([]); // mine: participant

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };

      await store.run(new Map(), async () => {
        const accessible = await service.getAccessibleTopicIds(actor);
        const mineFirst = await service.getMyTopicIds(actor);
        const mineSecond = await service.getMyTopicIds(actor);
        // mine 与默认口径同请求不串缓存：mine 仍排除 open（若键碰撞会返回默认集）
        expect(accessible).toEqual(['topic-open', 'topic-creator']);
        expect(mineFirst).toEqual(['topic-creator']);
        expect(mineSecond).toEqual(['topic-creator']);
      });

      // default: 2 topic + 1 participant；mine 首次: 1 topic + 1 participant；第二次缓存命中
      expect(mockTopicRepo.createQueryBuilder).toHaveBeenCalledTimes(3);
      expect(mockParticipantRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    });

    it('should keep mine and default board whitelists in separate cache buckets', async () => {
      boardQb.getRawMany
        .mockResolvedValueOnce([{ id: 'board-open' }]) // default: open
        .mockResolvedValueOnce([]) // default: creator
        .mockResolvedValueOnce([]); // mine: creator
      memberQb.getRawMany
        .mockResolvedValueOnce([{ id: 'board-member' }]) // default: member
        .mockResolvedValueOnce([{ id: 'board-member' }]); // mine: member

      const actor: UnifiedActor = { id: 'user-1', type: ActorType.HUMAN };

      await store.run(new Map(), async () => {
        await service.getAccessibleBoardIds(actor);
        const mine = await service.getMyBoardIds(actor);
        // mine 与默认口径同请求不串缓存：mine 仍排除 open（default 集含 board-open）
        expect(mine).toEqual(['board-member']);
      });

      expect(mockBoardRepo.createQueryBuilder).toHaveBeenCalledTimes(3);
      expect(mockMemberRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    });
  });
});
