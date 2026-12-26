/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - `GET /admin/entities` 的**真实 PG + 真实 HTTP** 契约：混合实体分页、kind、q、
 *     kindCounts、human agentCount、Agent topic/message 统计、软删/SYSTEM/未配对 actor
 *     排除、敏感字段缺席、admin 200 / editor 403。
 *
 * [代码职责]
 *   - 真实 `AdminEntityController` + 真实 `RolesGuard`（只替换认证守卫 JwtAuthGuard）；
 *     数据直连开发库（DB_CONFIG），服务层用生产类而非替身。
 *
 * [关键不变量]
 *   - **必须打真 PG**：行集谓词是 `EXISTS` 子查询 + `ILIKE`，分页序是 SQL `ORDER BY`，
 *     统计是 `= ANY($1)` 聚合——mock 单测证不了这些语义（铁律 #23）。
 *   - 本套件不 import `./test-setup`：它会全局替换 RolesGuard，403 用例立刻变假绿。
 *   - 测试数据用一次性 token 打标（q=token 精确圈定），避免开发库既有行影响计数。
 *   - createdAt 显式写入，用来验证 `created_at DESC, id DESC` 的稳定全局序。
 *
 * [关联代码]
 *   - apps/backend/src/modules/user/admin-entity.controller.ts / admin-entity.service.ts
 *   - apps/backend/src/modules/agent/agent.service.ts（findListRowsByIds/loadListStats/countByOwnerIds）
 *   - test/guard-mount.e2e-spec.ts（守卫挂载矩阵）
 *
 * [修改检查]
 *   □ 改行集谓词/排序/统计口径时同步本套件与服务层注释
 *   □ 清理逻辑按 FK 依赖逆序，且不得删非本套件创建的行
 * =============================================================================
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource } from 'typeorm';
import {
  ADMIN_ENTITY_KINDS,
  ActorType,
  ErrorCode,
  MessageType,
  TopicStatus,
  UserRole,
} from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { AdminEntityController } from '../src/modules/user/admin-entity.controller';
import { AdminEntityService } from '../src/modules/user/admin-entity.service';
import { UserService } from '../src/modules/user/user.service';
import { AgentService } from '../src/modules/agent/agent.service';
import { AuditService } from '../src/modules/audit/audit.service';
import { TaskService } from '../src/modules/task/task.service';
import { TaskDependencyService } from '../src/modules/task/task-dependency.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { Actor } from '../src/database/entities/actor.entity';
import { User } from '../src/database/entities/user.entity';
import { Agent } from '../src/database/entities/agent.entity';
import { ApiKey } from '../src/database/entities/api-key.entity';
import { RoundtableSeat } from '../src/database/entities/roundtable-seat.entity';
import { Topic } from '../src/database/entities/topic.entity';
import { TopicParticipant } from '../src/database/entities/topic-participant.entity';
import { Message } from '../src/database/entities/message.entity';

type Principal = UserRole.ADMIN | UserRole.EDITOR | ActorType.AGENT;

const ADMIN_ID = '00000000-0000-4000-8000-0000000ae001';
const EDITOR_ID = '00000000-0000-4000-8000-0000000ae002';

let principal: Principal = UserRole.ADMIN;

/**
 * 只替换**认证**：把身份挂到 req.user / req.agent。RolesGuard 保持生产实现，
 * 所以 403 的文案与分支都是真实守卫给出的。
 */
const fakeAuthGuard = {
  canActivate(context: import('@nestjs/common').ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    if (principal === ActorType.AGENT) {
      req.agent = { id: ADMIN_ID, name: 'agent-principal' };
    } else {
      req.user = {
        userId: principal === UserRole.ADMIN ? ADMIN_ID : EDITOR_ID,
        email: `${principal}@admin-entities.test`,
        role: principal,
      };
    }
    return true;
  },
};

describeDb('GET /admin/entities — 统一实体目录（真实 PG + 真实路由）', () => {
  let app: INestApplication;
  let ds: DataSource;

  /** 本轮一次性标记：所有断言通过 q 圈定，避免开发库既有行污染计数 */
  const token = `ae2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const created = {
    actorIds: [] as string[],
    userIds: [] as string[],
    agentIds: [] as string[],
    topicIds: [] as string[],
  };

  /** 本轮的四条目录行（createdAt 递增，用于验证 DESC 顺序） */
  let humanA: string; // 最早
  let humanB: string;
  let agentA: string;
  let agentB: string; // 最晚
  let orphanOwnerAgent: string;
  const excludedIds: string[] = [];

  const repo = () => ({
    actor: ds.getRepository(Actor),
    user: ds.getRepository(User),
    agent: ds.getRepository(Agent),
    topic: ds.getRepository(Topic),
    participant: ds.getRepository(TopicParticipant),
    message: ds.getRepository(Message),
  });

  async function createHuman(
    displayName: string,
    createdAt: Date,
    role: UserRole = UserRole.EDITOR,
  ): Promise<string> {
    const actor = Object.assign(new Actor(), {
      type: ActorType.HUMAN,
      displayName,
      status: 'active',
      avatarUrl: null,
      createdAt,
      updatedAt: createdAt,
    });
    await repo().actor.save(actor);
    const suffix = Math.random().toString(36).slice(2, 8);
    const user = repo().user.create({
      id: actor.id,
      email: `${token}-${suffix}@example.com`,
      username: `${token}-${suffix}`,
      role,
      lastLoginAt: null,
    });
    await repo().user.save(user);
    created.actorIds.push(actor.id);
    created.userIds.push(actor.id);
    return actor.id;
  }

  async function createAgent(
    name: string,
    ownerId: string,
    createdAt: Date,
    description: string | null,
  ): Promise<string> {
    const actor = Object.assign(new Actor(), {
      type: ActorType.AGENT,
      displayName: name,
      status: 'active',
      createdAt,
      updatedAt: createdAt,
    });
    await repo().actor.save(actor);
    const agent = repo().agent.create({
      id: actor.id,
      ownerId,
      name,
      description,
      capabilities: ['code'],
    });
    await repo().agent.save(agent);
    created.actorIds.push(actor.id);
    created.agentIds.push(actor.id);
    return actor.id;
  }

  async function createTopicWithActivity(agentId: string, messages: number): Promise<string> {
    const topic = await repo().topic.save(
      repo().topic.create({
        title: `${token} topic`,
        creatorId: humanA,
        status: TopicStatus.ACTIVE,
      }),
    );
    created.topicIds.push(topic.id);
    await repo().participant.save(
      repo().participant.create({
        topicId: topic.id,
        participantId: agentId,
        role: 'member',
        status: 'active',
        joinedAt: new Date(),
      }),
    );
    for (let i = 0; i < messages; i += 1) {
      await repo().message.save(
        repo().message.create({
          topicId: topic.id,
          senderId: agentId,
          type: MessageType.CHAT,
          content: `${token} message ${i}`,
        }),
      );
    }
    return topic.id;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...DB_CONFIG,
          entities: Object.values(entities).filter((e) => typeof e === 'function'),
          synchronize: false,
          logging: false,
          namingStrategy: new SnakeNamingStrategy(),
        }),
        TypeOrmModule.forFeature([Actor, User, Agent, ApiKey, RoundtableSeat]),
      ],
      controllers: [AdminEntityController],
      providers: [
        AdminEntityService,
        UserService,
        AgentService,
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: TaskService, useValue: {} },
        { provide: TaskDependencyService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(fakeAuthGuard)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    ds = app.get(DataSource);

    // 四条主数据：createdAt 递增 ⇒ 期望顺序 agentB > agentA > humanB > humanA
    humanA = await createHuman(`${token} Human A`, new Date('2026-10-01T00:00:01.000Z'));
    humanB = await createHuman(`${token} Human B`, new Date('2026-10-01T00:00:02.000Z'));
    agentA = await createAgent(
      `${token} Agent A`,
      humanA,
      new Date('2026-10-01T00:00:03.000Z'),
      `${token} uniqdesc marker`,
    );
    agentB = await createAgent(
      `${token} Agent B`,
      humanB,
      new Date('2026-10-01T00:00:04.000Z'),
      null,
    );

    // 计数/统计/排除面的补充数据
    orphanOwnerAgent = await createAgent(
      `${token} Agent C`,
      humanA,
      new Date('2026-10-01T00:00:05.000Z'),
      null,
    );
    await createTopicWithActivity(agentA, 2);

    // 不该出现在目录里的行：
    // ① 软删 human（token 在展示名里，若过滤失效会被 q 命中）
    const softDeletedHuman = await createHuman(
      `${token} Deleted Human`,
      new Date('2026-10-01T00:00:06.000Z'),
    );
    await ds.query('UPDATE actors SET deleted_at = NOW() WHERE id = $1', [softDeletedHuman]);
    // ② 软删 agent
    const softDeletedAgent = await createAgent(
      `${token} Deleted Agent`,
      humanA,
      new Date('2026-10-01T00:00:07.000Z'),
      null,
    );
    await ds.query('UPDATE actors SET deleted_at = NOW() WHERE id = $1', [softDeletedAgent]);
    // ③ SYSTEM actor
    const systemActor = Object.assign(new Actor(), {
      type: ActorType.SYSTEM,
      displayName: `${token} System`,
      status: 'active',
    });
    await repo().actor.save(systemActor);
    created.actorIds.push(systemActor.id);
    // ④ type/profile 不配对（human 无 users 行、agent 无 agents 行）
    const orphanHuman = Object.assign(new Actor(), {
      type: ActorType.HUMAN,
      displayName: `${token} Orphan Human`,
      status: 'active',
    });
    await repo().actor.save(orphanHuman);
    created.actorIds.push(orphanHuman.id);
    const orphanAgent = Object.assign(new Actor(), {
      type: ActorType.AGENT,
      displayName: `${token} Orphan Agent`,
      status: 'active',
    });
    await repo().actor.save(orphanAgent);
    created.actorIds.push(orphanAgent.id);
    excludedIds.push(
      softDeletedHuman,
      softDeletedAgent,
      systemActor.id,
      orphanHuman.id,
      orphanAgent.id,
    );
  }, 60000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    for (const topicId of created.topicIds) {
      await ds.getRepository(Message).delete({ topicId });
      await ds.getRepository(TopicParticipant).delete({ topicId });
      await ds.getRepository(Topic).delete({ id: topicId });
    }
    for (const agentId of created.agentIds) {
      await ds.getRepository(Agent).delete({ id: agentId });
    }
    for (const userId of created.userIds) {
      await ds.getRepository(User).delete({ id: userId });
    }
    for (const actorId of created.actorIds) {
      await ds.getRepository(Actor).delete({ id: actorId });
    }
    await app?.close();
  }, 60000);

  beforeEach(() => {
    principal = UserRole.ADMIN;
  });

  function get(query: string) {
    return request(app.getHttpServer()).get(`/admin/entities?${query}`);
  }

  it('ownerId 与 q、kind 组合，分页和计数只含该 Owner 的有效 Agent', async () => {
    const scoped = `ownerId=${humanA}&pageSize=1`;
    const first = await get(scoped).expect(200);
    expect(first.body).toMatchObject({
      total: 2,
      kindCounts: { all: 2, agent: 2, human: 0 },
      items: [{ id: orphanOwnerAgent }],
    });
    const second = await get(`${scoped}&page=2`).expect(200);
    expect(second.body.items).toMatchObject([{ id: agentA }]);
    const filtered = await get(`${scoped}&kind=human&q=uniqdesc`).expect(200);
    expect(filtered.body).toMatchObject({
      total: 0,
      items: [],
      kindCounts: { all: 1, agent: 1, human: 0 },
    });
    await get('ownerId=bad').expect(400);
  });

  it('单实体逐字段等于目录投影；排除软删、无 profile、SYSTEM、缺失与非管理员', async () => {
    const path = '/admin/entities/';
    const page = await get(`q=${token}`).expect(200);
    for (const id of [humanA, agentA]) {
      const response = await request(app.getHttpServer())
        .get(path + id)
        .expect(200);
      expect(response.body).toEqual(page.body.items.find((item: { id: string }) => item.id === id));
    }
    for (const id of [...excludedIds, '00000000-0000-4000-8000-00000000dead']) {
      const missing = await request(app.getHttpServer())
        .get(path + id)
        .expect(404);
      expect(missing.body.code).toBe(ErrorCode.ACTOR_NOT_FOUND);
    }
    await request(app.getHttpServer())
      .get(path + 'bad')
      .expect(400);
    for (const role of [UserRole.EDITOR, ActorType.AGENT] as const) {
      principal = role;
      await request(app.getHttpServer())
        .get(path + agentA)
        .expect(403);
      await get(`ownerId=${humanA}`).expect(403);
    }
  });

  it('混合实体全局分页：createdAt DESC 稳定序、跨页无重叠', async () => {
    const page1 = await get(`kind=all&q=${token}&page=1&pageSize=2`).expect(200);
    // 期望顺序：agentC > agentB > agentA > humanB > humanA（同一 token 的 5 条）
    expect(page1.body.items.map((item: { kind: string; id: string }) => item.kind)).toEqual([
      'agent',
      'agent',
    ]);
    expect(page1.body.items[0].id).toBe(orphanOwnerAgent);
    expect(page1.body.items[1].id).toBe(agentB);
    expect(page1.body).toMatchObject({
      total: 5,
      page: 1,
      pageSize: 2,
      totalPages: 3,
      hasNext: true,
      hasPrev: false,
      kindCounts: { all: 5, human: 2, agent: 3 },
    });

    const page3 = await get(`kind=all&q=${token}&page=3&pageSize=2`).expect(200);
    expect(page3.body.items.map((item: { id: string }) => item.id)).toEqual([humanA]);
    expect(page3.body.hasNext).toBe(false);
    expect(page3.body.hasPrev).toBe(true);

    const all = await get(`kind=all&q=${token}&pageSize=100`).expect(200);
    expect(all.body.items.map((item: { id: string }) => item.id)).toEqual([
      orphanOwnerAgent,
      agentB,
      agentA,
      humanB,
      humanA,
    ]);
  });

  it('kind=human / agent 只筛对应类型，kindCounts 与 kind 无关', async () => {
    const humanPage = await get(`kind=human&q=${token}`).expect(200);
    expect(humanPage.body.total).toBe(2);
    expect(
      humanPage.body.items.every(
        (item: { kind: string }) => item.kind === ADMIN_ENTITY_KINDS.HUMAN,
      ),
    ).toBe(true);
    expect(humanPage.body.kindCounts).toEqual({ all: 5, human: 2, agent: 3 });

    const agentPage = await get(`kind=agent&q=${token}`).expect(200);
    expect(agentPage.body.total).toBe(3);
    expect(
      agentPage.body.items.every(
        (item: { kind: string }) => item.kind === ADMIN_ENTITY_KINDS.AGENT,
      ),
    ).toBe(true);
    expect(agentPage.body.kindCounts).toEqual({ all: 5, human: 2, agent: 3 });
  });

  it('q 按 kind 隔离字段：human 命中 email、agent 命中 description', async () => {
    const userRow = await ds.query<Array<{ email: string }>>(
      'SELECT email FROM users WHERE id = $1',
      [humanB],
    );
    const email = userRow[0].email as string;

    const byEmail = await get(`kind=all&q=${encodeURIComponent(email)}`).expect(200);
    expect(byEmail.body.items.map((item: { id: string }) => item.id)).toEqual([humanB]);
    expect(byEmail.body.kindCounts).toEqual({ all: 1, human: 1, agent: 0 });

    // 反过来：用 agent 的 description 里的词搜，human 侧不命中
    const byDescription = await get(`kind=all&q=uniqdesc`).expect(200);
    expect(byDescription.body.items.map((item: { id: string }) => item.id)).toEqual([agentA]);

    // 搜 human 的 username 也能命中
    const byUsername = await get(`kind=human&q=${encodeURIComponent(`${token}-`)}`).expect(200);
    expect(byUsername.body.total).toBe(2);
  });

  it('kindCounts 与 q 同口径：软删/SYSTEM/未配对 actor 既不在 items 也不在计数里', async () => {
    // 未配对 actor（type 有值但子表行不存在）——q 只圈本轮数据，避免开发库既有行干扰
    const res = await get(`kind=all&q=${encodeURIComponent(`${token} Orphan`)}`).expect(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.kindCounts).toEqual({ all: 0, human: 0, agent: 0 });

    const system = await get(`kind=all&q=${encodeURIComponent(`${token} System`)}`).expect(200);
    expect(system.body.items).toEqual([]);

    const deleted = await get(`kind=all&q=${encodeURIComponent(`${token} Deleted`)}`).expect(200);
    expect(deleted.body.items).toEqual([]);
  });

  it('human agentCount 只数未软删的 Agent', async () => {
    const res = await get(`kind=human&q=${token}`).expect(200);
    const humanAItem = res.body.items.find((item: { id: string }) => item.id === humanA);
    const humanBItem = res.body.items.find((item: { id: string }) => item.id === humanB);

    // humanA 名下有 agentA / agentC / 软删的 agent（不算）
    expect(humanAItem.agentCount).toBe(2);
    expect(humanBItem.agentCount).toBe(1);
  });

  it('Agent 条目：topicCount / messageCount / ownerName / capabilities 真实聚合', async () => {
    const res = await get(`kind=agent&q=${encodeURIComponent(`${token} Agent A`)}`).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      kind: 'agent',
      id: agentA,
      name: `${token} Agent A`,
      status: 'active',
      ownerId: humanA,
      ownerName: `${token} Human A`,
      descriptionSnippet: `${token} uniqdesc marker`,
      capabilities: ['code'],
      topicCount: 1,
      messageCount: 2,
    });
  });

  it('Agent 条目字段白名单：运行配置与凭证字段缺席', async () => {
    const res = await get(`kind=agent&q=${encodeURIComponent(`${token} Agent B`)}`).expect(200);
    const item = res.body.items[0];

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
    for (const leaked of [
      'apiKeyPrefix',
      'systemPrompt',
      'modelConfig',
      'webhookUrl',
      'webhookSecret',
      'webhookEvents',
      'rateLimit',
      'description',
      'deletedAt',
    ]) {
      expect(item).not.toHaveProperty(leaked);
    }
  });

  it('human 条目不返回 preferences', async () => {
    const res = await get(`kind=human&q=${token}`).expect(200);
    expect(res.body.items[0]).not.toHaveProperty('preferences');
    expect(res.body.items[0]).toHaveProperty('avatarUrl');
  });

  it('admin 200 / editor 403 / agent 403（真实 RolesGuard 文案）', async () => {
    principal = UserRole.ADMIN;
    await get(`q=${token}`).expect(200);
    await get('').expect(200);

    principal = UserRole.EDITOR;
    const editorRes = await get(`q=${token}`).expect(403);
    expect(editorRes.body).toEqual({
      message: 'Permission denied: insufficient role',
      code: ErrorCode.PERMISSION_DENIED,
    });

    principal = ActorType.AGENT;
    const agentRes = await get(`q=${token}`).expect(403);
    expect(agentRes.body).toEqual({
      message: 'Permission denied: Agent cannot access admin endpoints',
      code: ErrorCode.PERMISSION_DENIED,
    });
  });

  it('参数校验：非法 kind / pageSize>100 / 超长 q 均为 400', async () => {
    await get('kind=bogus').expect(400);
    await get('pageSize=101').expect(400);
    await get(`q=${'x'.repeat(201)}`).expect(400);
  });
});
