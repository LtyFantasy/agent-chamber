/**
 * AdminEntityService 单测 —— 行集谓词、稳定排序、counts、白名单与空集。
 *
 * 这里刻意**不 mock 投影**：UserService 用真实实例（仓储桩），Agent 条目由本 service
 * 自己构造，因此「human 不带 preferences / agent 不带运行配置」是真断言而不是替身回声。
 * SQL 语义（EXISTS 配对、ILIKE、`ORDER BY created_at, id`）由
 * test/admin-entities.e2e-spec.ts 打真实 PG 覆盖（铁律 #23）。
 */
import { Brackets, Repository } from 'typeorm';
import { ActorType, AgentStatus, ErrorCode, UserRole } from '@agent-chamber/shared';
import { Actor } from '../../database/entities/actor.entity';
import { Agent } from '../../database/entities/agent.entity';
import { User } from '../../database/entities/user.entity';
import { UserService } from './user.service';
import { AgentService, type AgentListStats } from '../agent/agent.service';
import { AdminEntityService } from './admin-entity.service';

type QbMock = {
  where: jest.Mock;
  andWhere: jest.Mock;
  select: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  skip: jest.Mock;
  take: jest.Mock;
  getMany: jest.Mock;
  getCount: jest.Mock;
};

function createQbMock(result: { rows?: Actor[]; count?: number }): QbMock {
  return {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(result.rows ?? []),
    getCount: jest.fn().mockResolvedValue(result.count ?? 0),
  };
}

/** 取 andWhere 里那个 Brackets，并把它的内部谓词渲染到假 where 累积器上 */
function renderBrackets(qb: QbMock): { where: jest.Mock; andWhere: jest.Mock } {
  const call = qb.andWhere.mock.calls.find(([arg]) => arg instanceof Brackets);
  if (!call) throw new Error('andWhere 没有收到 Brackets —— 行集谓词未按预期构造');
  const inner = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
  };
  (call[0] as Brackets).whereFactory(inner as never);
  return inner;
}

function makeActorRow(id: string, type: ActorType): Actor {
  const actor = new Actor();
  actor.id = id;
  actor.type = type;
  actor.createdAt = new Date('2026-01-01T00:00:00.000Z');
  return actor;
}

function makeUser(
  id: string,
  overrides: Partial<{ displayName: string | null; username: string }> = {},
) {
  const actor = new Actor();
  actor.id = id;
  actor.type = ActorType.HUMAN;
  actor.displayName = overrides.displayName !== undefined ? overrides.displayName : 'Human One';
  actor.status = AgentStatus.ACTIVE;
  actor.createdAt = new Date('2026-01-01T00:00:00.000Z');
  const user = new User();
  user.id = id;
  user.actor = actor;
  user.username = overrides.username ?? 'human1';
  user.email = `${user.username}@example.com`;
  user.role = UserRole.EDITOR;
  user.lastLoginAt = null;
  user.preferences = { theme: 'dark' };
  return user;
}

function makeAgent(
  id: string,
  overrides: {
    ownerActor?: Actor | null;
    ownerUsername?: string;
    description?: string | null;
  } = {},
): Agent {
  const actor = new Actor();
  actor.id = id;
  actor.type = ActorType.AGENT;
  actor.displayName = 'Agent One';
  actor.status = AgentStatus.ACTIVE;
  actor.createdAt = new Date('2026-01-01T00:00:00.000Z');

  const owner = new User();
  owner.id = 'owner-1';
  owner.username = overrides.ownerUsername ?? 'owner1';
  if (overrides.ownerActor !== null) {
    const ownerActor = overrides.ownerActor ?? new Actor();
    ownerActor.id = 'owner-1';
    ownerActor.displayName = 'Owner Display';
    owner.actor = ownerActor;
  }

  const agent = new Agent();
  agent.id = id;
  agent.actor = actor;
  agent.ownerId = owner.id;
  agent.owner = owner;
  agent.name = 'Agent One';
  agent.description = overrides.description ?? 'A test agent';
  agent.capabilities = ['code'];
  agent.systemPrompt = 'TOP SECRET PROMPT';
  agent.modelConfig = { apiKey: 'sk-secret' };
  agent.webhookUrl = 'https://example.com/hook';
  agent.webhookSecret = 'whsec_secret';
  agent.rateLimit = { requests_per_minute: 1 };
  return agent;
}

function emptyStats(): AgentListStats {
  return { topicCountMap: new Map(), messageCountMap: new Map(), keyPrefixMap: new Map() };
}

describe('AdminEntityService', () => {
  let service: AdminEntityService;
  let actorRepo: { createQueryBuilder: jest.Mock };
  let userService: UserService;
  let agentService: {
    findListRowsByIds: jest.Mock;
    loadListStats: jest.Mock;
    countByOwnerIds: jest.Mock;
  };

  beforeEach(() => {
    actorRepo = { createQueryBuilder: jest.fn() };
    // 真实 UserService + 桩仓储：toDirectoryItem 不碰库，findDirectoryUsersByIds
    // 需要 createQueryBuilder 存在（各用例按需 spy 覆写返回值）。
    const userRepo = {
      createQueryBuilder: jest.fn(() => ({
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      })),
    };
    userService = new UserService(
      userRepo as unknown as Repository<User>,
      {
        log: jest.fn(),
      } as never,
    );
    agentService = {
      findListRowsByIds: jest.fn().mockResolvedValue([]),
      loadListStats: jest.fn().mockResolvedValue(emptyStats()),
      countByOwnerIds: jest.fn().mockResolvedValue(new Map()),
    };
    service = new AdminEntityService(
      actorRepo as unknown as Repository<Actor>,
      userService,
      agentService as unknown as AgentService,
    );
  });

  it('在读取 actor 后 profile 消失也返回明确 404', async () => {
    const qb = createQbMock({ rows: [makeActorRow('a1', ActorType.AGENT)] });
    actorRepo.createQueryBuilder.mockReturnValue(qb);
    await expect(service.detail('a1')).rejects.toMatchObject({
      response: { code: ErrorCode.ACTOR_NOT_FOUND },
    });
    expect(qb.andWhere).toHaveBeenCalledWith('actor.id = :id', { id: 'a1' });
  });

  /** 三个 QB：human 计数、agent 计数、分页查询（list 内的同步调用顺序固定） */
  function primeQbs(options: { humanCount?: number; agentCount?: number; rows?: Actor[] } = {}) {
    const humanQb = createQbMock({ count: options.humanCount ?? 0 });
    const agentQb = createQbMock({ count: options.agentCount ?? 0 });
    const pageQb = createQbMock({ rows: options.rows ?? [] });
    actorRepo.createQueryBuilder
      .mockReturnValueOnce(humanQb)
      .mockReturnValueOnce(agentQb)
      .mockReturnValueOnce(pageQb);
    return { humanQb, agentQb, pageQb };
  }

  it('kind=all：谓词为 human ∪ agent，total = human + agent，counts 三类齐全', async () => {
    const { humanQb, agentQb, pageQb } = primeQbs({
      humanCount: 4,
      agentCount: 3,
      rows: [makeActorRow('h1', ActorType.HUMAN)],
    });

    const page = await service.list({ kind: 'all' });

    expect(page.total).toBe(7);
    expect(page.kindCounts).toEqual({ all: 7, human: 4, agent: 3 });
    // 两个计数查询各自只锁一种 kind（all 的 total 由和得出，不额外查第三次）
    expect(renderBrackets(humanQb).where.mock.calls[0][0]).toContain("actor.type = 'human'");
    expect(renderBrackets(agentQb).where.mock.calls[0][0]).toContain("actor.type = 'agent'");
    // 分页查询是 union 谓词
    const pageWhere = renderBrackets(pageQb).where.mock.calls[0][0] as string;
    expect(pageWhere).toContain("actor.type = 'human'");
    expect(pageWhere).toContain("actor.type = 'agent'");
    expect(pageWhere).toContain('EXISTS (SELECT 1 FROM users u WHERE u.id = actor.id)');
    expect(pageWhere).toContain('EXISTS (SELECT 1 FROM agents a WHERE a.id = actor.id)');
  });

  it('kind=human / agent：total 跟随当前 kind，counts 仍与 kind 无关', async () => {
    primeQbs({ humanCount: 9, agentCount: 2 });
    const humanPage = await service.list({ kind: 'human' });
    expect(humanPage.total).toBe(9);
    expect(humanPage.kindCounts).toEqual({ all: 11, human: 9, agent: 2 });

    primeQbs({ humanCount: 9, agentCount: 2 });
    const agentPage = await service.list({ kind: 'agent' });
    expect(agentPage.total).toBe(2);
    expect(agentPage.kindCounts).toEqual({ all: 11, human: 9, agent: 2 });
  });

  it('counts 与 q 同口径：三个计数谓词都收到同一绑定参数', async () => {
    const { humanQb, agentQb, pageQb } = primeQbs({ humanCount: 1, agentCount: 1 });

    await service.list({ kind: 'all', q: '  kimi  ' });

    const humanB = renderBrackets(humanQb);
    const agentB = renderBrackets(agentQb);
    const pageB = renderBrackets(pageQb);
    expect(humanB.andWhere).toHaveBeenCalledWith(expect.any(String), { q: '%kimi%' });
    expect(agentB.andWhere).toHaveBeenCalledWith(expect.any(String), { q: '%kimi%' });
    // all：human 行按人类字段命中，agent 行按 Agent 字段命中（不是两组 OR 混在一起）
    const pageSearchSql = pageB.andWhere.mock.calls[0][0] as string;
    expect(pageSearchSql).toContain('actor.display_name ILIKE :q');
    expect(pageSearchSql).toContain('u.email ILIKE :q');
    expect(pageSearchSql).toContain('u.username ILIKE :q');
    expect(pageSearchSql).toContain('a.name ILIKE :q');
    expect(pageSearchSql).toContain('a.description ILIKE :q');
    expect(pageB.andWhere.mock.calls[0][1]).toEqual({ q: '%kimi%' });
  });

  it('稳定全局序：createdAt DESC + id DESC，skip/take 来自 page/pageSize', async () => {
    const { pageQb } = primeQbs();

    await service.list({ page: 3, pageSize: 10 });

    expect(pageQb.orderBy).toHaveBeenCalledWith('actor.createdAt', 'DESC');
    expect(pageQb.addOrderBy).toHaveBeenCalledWith('actor.id', 'DESC');
    expect(pageQb.skip).toHaveBeenCalledWith(20);
    expect(pageQb.take).toHaveBeenCalledWith(10);
    // 分页根只取三列，不 join 子表
    expect(pageQb.select).toHaveBeenCalledWith(['actor.id', 'actor.type', 'actor.createdAt']);
  });

  it('按 actor 页序重排（不是 human 全部在前、agent 全部在后）', async () => {
    const humanActor = makeActorRow('h1', ActorType.HUMAN);
    const agentActor = makeActorRow('a1', ActorType.AGENT);
    const { pageQb } = primeQbs({ humanCount: 1, agentCount: 1, rows: [agentActor, humanActor] });
    expect(pageQb).toBeDefined();

    agentService.findListRowsByIds.mockResolvedValue([makeAgent('a1')]);
    agentService.loadListStats.mockResolvedValue(emptyStats());
    jest.spyOn(userService, 'findDirectoryUsersByIds').mockResolvedValue([makeUser('h1')]);

    const page = await service.list({ kind: 'all' });

    expect(page.items.map((item) => item.id)).toEqual(['a1', 'h1']);
    expect(page.items.map((item) => item.kind)).toEqual(['agent', 'human']);
  });

  it('human：agentCount 来自批量统计、头像键统一 avatarUrl、不含 preferences', async () => {
    const humanActor = makeActorRow('h1', ActorType.HUMAN);
    primeQbs({ humanCount: 1, agentCount: 0, rows: [humanActor] });
    agentService.countByOwnerIds.mockResolvedValue(new Map([['h1', 2]]));
    // 用真实 UserService 取数（findDirectoryUsersByIds 走 QB，替换为直接返回实体）
    jest
      .spyOn(userService, 'findDirectoryUsersByIds')
      .mockResolvedValue([makeUser('h1', { displayName: 'Alice' })]);

    const page = await service.list({ kind: 'all' });
    const item = page.items[0];

    expect(item).toEqual({
      kind: 'human',
      id: 'h1',
      name: 'Alice',
      email: 'human1@example.com',
      role: UserRole.EDITOR,
      status: AgentStatus.ACTIVE,
      avatarUrl: null,
      createdAt: humanActor.createdAt,
      lastLoginAt: null,
      agentCount: 2,
    });
    expect(item).not.toHaveProperty('preferences');
    expect(item).not.toHaveProperty('avatar');
    expect(agentService.countByOwnerIds).toHaveBeenCalledWith(['h1']);
  });

  it('human：displayName 为空时回落 username', async () => {
    primeQbs({ humanCount: 1, agentCount: 0, rows: [makeActorRow('h1', ActorType.HUMAN)] });
    jest
      .spyOn(userService, 'findDirectoryUsersByIds')
      .mockResolvedValue([makeUser('h1', { displayName: null, username: 'fallback_user' })]);

    const page = await service.list({ kind: 'human' });

    expect(page.items[0].kind).toBe('human');
    expect(page.items[0].name).toBe('fallback_user');
  });

  it('agent：逐字段白名单构造（运行配置与凭证一律不出网）', async () => {
    const agentActor = makeActorRow('a1', ActorType.AGENT);
    primeQbs({ humanCount: 0, agentCount: 1, rows: [agentActor] });
    agentService.findListRowsByIds.mockResolvedValue([makeAgent('a1')]);
    agentService.loadListStats.mockResolvedValue({
      topicCountMap: new Map([['a1', 5]]),
      messageCountMap: new Map([['a1', 42]]),
      keyPrefixMap: new Map(),
    });

    const page = await service.list({ kind: 'agent' });
    const item = page.items[0];

    expect(Object.keys(item).sort()).toEqual(
      [
        'kind',
        'id',
        'name',
        'status',
        'avatarUrl',
        'createdAt',
        'lastActiveAt',
        'ownerId',
        'ownerName',
        'descriptionSnippet',
        'capabilities',
        'topicCount',
        'messageCount',
      ].sort(),
    );
    expect(item).toMatchObject({
      kind: 'agent',
      id: 'a1',
      name: 'Agent One',
      status: AgentStatus.ACTIVE,
      ownerId: 'owner-1',
      ownerName: 'Owner Display',
      descriptionSnippet: 'A test agent',
      capabilities: ['code'],
      topicCount: 5,
      messageCount: 42,
    });
    for (const leaked of [
      'systemPrompt',
      'modelConfig',
      'webhookUrl',
      'webhookSecret',
      'rateLimit',
      'apiKeyPrefix',
      'description',
      'actor',
      'owner',
    ]) {
      expect(item).not.toHaveProperty(leaked);
    }
    // 目录不需要凭证元数据：统计请求必须显式关掉 key 前缀
    expect(agentService.loadListStats).toHaveBeenCalledWith(['a1'], { includeKeyPrefix: false });
  });

  it('agent：owner 软删（actor 为 null）时 ownerName 回落 username', async () => {
    primeQbs({ humanCount: 0, agentCount: 1, rows: [makeActorRow('a1', ActorType.AGENT)] });
    agentService.findListRowsByIds.mockResolvedValue([
      makeAgent('a1', { ownerActor: null, ownerUsername: 'orphan_owner' }),
    ]);

    const page = await service.list({ kind: 'agent' });

    expect(page.items[0]).toMatchObject({ kind: 'agent', ownerName: 'orphan_owner' });
  });

  it('agent：description 截断到 200 字符、capabilities 为 null 时归一成 []', async () => {
    primeQbs({ humanCount: 0, agentCount: 1, rows: [makeActorRow('a1', ActorType.AGENT)] });
    const agent = makeAgent('a1', { description: 'd'.repeat(250) });
    agent.capabilities = null;
    agentService.findListRowsByIds.mockResolvedValue([agent]);

    const page = await service.list({ kind: 'agent' });

    expect(page.items[0]).toMatchObject({
      descriptionSnippet: 'd'.repeat(200),
      capabilities: [],
    });
  });

  it('空集：items 空、total 0、totalPages 0，批量取数收到空数组（被调方短路）', async () => {
    primeQbs({ humanCount: 0, agentCount: 0, rows: [] });

    const page = await service.list({ kind: 'all' });

    expect(page).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
      kindCounts: { all: 0, human: 0, agent: 0 },
    });
    expect(agentService.findListRowsByIds).toHaveBeenCalledWith([]);
    expect(agentService.loadListStats).toHaveBeenCalledWith([], { includeKeyPrefix: false });
    expect(agentService.countByOwnerIds).toHaveBeenCalledWith([]);
  });

  it('取数窗口内 profile 消失：丢弃该行而不是产出半条记录', async () => {
    primeQbs({
      humanCount: 1,
      agentCount: 1,
      rows: [makeActorRow('h1', ActorType.HUMAN), makeActorRow('a1', ActorType.AGENT)],
    });
    // profiles 都取不到（例如刚好被删）
    jest.spyOn(userService, 'findDirectoryUsersByIds').mockResolvedValue([]);
    agentService.findListRowsByIds.mockResolvedValue([]);

    const page = await service.list({ kind: 'all' });

    expect(page.items).toEqual([]);
    // total 仍按计数回显：这是同一时刻快照，不因投影缺行而改写分页事实
    expect(page.total).toBe(2);
  });

  it('直接调用（绕过 ValidationPipe）时用兜底默认值：kind=all、page=1、pageSize=20', async () => {
    const { pageQb } = primeQbs({ humanCount: 1, agentCount: 1 });

    const page = await service.list({});

    expect(pageQb.skip).toHaveBeenCalledWith(0);
    expect(pageQb.take).toHaveBeenCalledWith(20);
    expect(page.page).toBe(1);
    expect(page.pageSize).toBe(20);
    expect(renderBrackets(pageQb).where.mock.calls[0][0]).toContain("actor.type = 'human'");
  });
});
