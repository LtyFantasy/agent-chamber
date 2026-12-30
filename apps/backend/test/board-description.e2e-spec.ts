import request = require('supertest');
import { INestApplication, ValidationPipe, Module, Global } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import * as entities from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { Actor } from '../src/database/entities/actor.entity';
import { User } from '../src/database/entities/user.entity';
import { Agent } from '../src/database/entities/agent.entity';
import { ApiKey } from '../src/database/entities/api-key.entity';
import { Board } from '../src/database/entities/board.entity';
import { BoardMember } from '../src/database/entities/board-member.entity';
import { JwtStrategy } from '../src/modules/auth/jwt.strategy';
import { ApiKeyAuthService } from '../src/common/services/api-key-auth.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { CommonModule } from '../src/common/common.module';
import { PermissionModule } from '../src/common/permission.module';
import { BoardModule } from '../src/modules/board/board.module';
import { HintsModule } from '../src/modules/hints/hints.module';
import {
  API_PREFIX,
  ActorType,
  AgentStatus,
  BoardMemberRole,
  type BoardDirectoryResponse,
  ErrorCode,
  SYSTEM_ACTOR_ID,
  TaskStatus,
  UserRole,
  Visibility,
} from '@agent-chamber/shared';
import { computeDescriptionHash } from '../src/common/utils/description-hash';
import { DB_CONFIG } from './db-config';

const JWT_SECRET = 'board-description-e2e-secret';
const RUN = `bd-${Date.now().toString(36)}`;

@Global()
@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: config.get('jwt.secret'),
        signOptions: { expiresIn: '2h' },
      }),
      inject: [ConfigService],
    }),
    TypeOrmModule.forFeature([User, ApiKey, Agent]),
  ],
  providers: [JwtStrategy, ApiKeyAuthService, JwtAuthGuard, JwtOrApiKeyGuard, RolesGuard],
  exports: [
    JwtModule,
    PassportModule,
    TypeOrmModule,
    ApiKeyAuthService,
    JwtAuthGuard,
    JwtOrApiKeyGuard,
    RolesGuard,
  ],
})
class BoardDescriptionE2eAuthModule {}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [() => ({ jwt: { secret: JWT_SECRET, expiresIn: '2h' } })],
    }),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRoot({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(entities).filter((entity) => typeof entity === 'function'),
      namingStrategy: new SnakeNamingStrategy(),
      synchronize: false,
      migrationsRun: false,
      logging: false,
    }),
    BoardDescriptionE2eAuthModule,
    CommonModule,
    PermissionModule,
    BoardModule,
    HintsModule,
  ],
  providers: [{ provide: APP_INTERCEPTOR, useClass: ResponseInterceptor }],
})
class BoardDescriptionE2eModule {}

interface Envelope<T> {
  code: number;
  message: string;
  data: T;
}

/** Real HTTP, actors and PostgreSQL for the Board contracts. */
describe('Boards HTTP contracts — real PG', () => {
  let app: INestApplication;
  let ds: DataSource;
  let boardId: string;
  let creator: { id: string; key: string };
  let editor: { id: string; key: string };
  let member: { id: string; key: string };
  let outsider: { id: string; key: string };
  let adminToken: string;
  let ownerToken: string;
  let ownerId: string;
  const created = {
    actorIds: [] as string[],
    userIds: [] as string[],
    agentIds: [] as string[],
    keyIds: [] as string[],
    boardIds: [] as string[],
    topicIds: [] as string[],
    requestIds: [] as string[],
  };

  async function createUser(label: string, role: UserRole) {
    const actor = await ds.getRepository(Actor).save(
      ds.getRepository(Actor).create({
        type: ActorType.HUMAN,
        displayName: `Owner ${RUN} ${label}`,
        status: AgentStatus.ACTIVE,
      }),
    );
    created.actorIds.push(actor.id);
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        id: actor.id,
        username: `u-${RUN}-${label}`.slice(0, 50),
        email: `u-${RUN}-${label}@example.com`,
        passwordHash: 'x',
        authProvider: 'local',
        role,
        preferences: {},
      }),
    );
    created.userIds.push(user.id);
    return { id: user.id, actor };
  }

  async function createAgent(label: string, ownerId: string) {
    const actor = await ds.getRepository(Actor).save(
      ds.getRepository(Actor).create({
        type: ActorType.AGENT,
        displayName: `Agent ${RUN} ${label}`,
        status: AgentStatus.ACTIVE,
      }),
    );
    created.actorIds.push(actor.id);
    const agent = await ds.getRepository(Agent).save(
      ds.getRepository(Agent).create({
        id: actor.id,
        actor,
        ownerId,
        name: `Agent ${RUN} ${label}`,
        webhookEvents: [],
        capabilities: null,
        modelConfig: {},
        rateLimit: {},
      }),
    );
    created.agentIds.push(agent.id);
    const rawKey = `ask_bd${RUN}${label}`;
    const key = await ds.getRepository(ApiKey).save(
      ds.getRepository(ApiKey).create({
        agentId: agent.id,
        keyHash: require('crypto').createHash('sha256').update(rawKey).digest('hex'),
        keyPrefix: rawKey.substring(0, 8),
        name: 'Default Key',
        permissions: { scopes: ['read', 'write'] },
        createdBy: ownerId,
      }),
    );
    created.keyIds.push(key.id);
    return { id: agent.id, key: rawKey };
  }

  function asKey(key: string) {
    const agent = request(app.getHttpServer());
    return {
      get: (p: string) => agent.get(`${API_PREFIX}${p}`).set('X-API-Key', key),
      patch: (p: string) => agent.patch(`${API_PREFIX}${p}`).set('X-API-Key', key),
      post: (p: string) => agent.post(`${API_PREFIX}${p}`).set('X-API-Key', key),
    };
  }
  function asJwt(token: string) {
    const user = request(app.getHttpServer());
    return {
      get: (p: string) => user.get(`${API_PREFIX}${p}`).set('Authorization', `Bearer ${token}`),
      patch: (p: string) => user.patch(`${API_PREFIX}${p}`).set('Authorization', `Bearer ${token}`),
      post: (p: string) => user.post(`${API_PREFIX}${p}`).set('Authorization', `Bearer ${token}`),
      delete: (p: string) =>
        user.delete(`${API_PREFIX}${p}`).set('Authorization', `Bearer ${token}`),
    };
  }
  function bodyOf<T>(res: { body: unknown }): T {
    return (res.body as Envelope<T>).data;
  }
  function requestId(label: string) {
    const id = `${RUN}-${label}`;
    created.requestIds.push(id);
    return id;
  }

  async function currentHash(key = creator.key) {
    const res = await asKey(key).get(`/boards/${boardId}`);
    expect(res.status).toBe(200);
    return bodyOf<{ description: string | null; descriptionHash: string }>(res);
  }

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(entities).filter((entity) => typeof entity === 'function'),
      namingStrategy: new SnakeNamingStrategy(),
      synchronize: false,
      logging: false,
    });
    // 硬失败：PG 不可达直接抛，不 skip
    await ds.initialize();

    const owner = await createUser('owner', UserRole.EDITOR);
    ownerId = owner.id;
    // 共享库已有唯一 admin（idx_unique_admin），复用现有 admin 做 bypass 验证
    const admin = await ds.getRepository(User).findOne({ where: { role: UserRole.ADMIN } });
    if (!admin) throw new Error('board-description e2e requires an existing admin user');
    creator = await createAgent('creator', ownerId);
    editor = await createAgent('editor', ownerId);
    member = await createAgent('member', ownerId);
    outsider = await createAgent('outsider', ownerId);

    const board = await ds.getRepository(Board).save(
      ds.getRepository(Board).create({
        name: `Board desc ${RUN}`,
        description: '## Legend\n\ninitial body',
        creatorId: creator.id,
        settings: { visibility: Visibility.PRIVATE },
        taskCount: 0,
        completedTaskCount: 0,
      }),
    );
    boardId = board.id;
    created.boardIds.push(board.id);

    await ds.getRepository(BoardMember).save([
      ds.getRepository(BoardMember).create({
        boardId,
        actorId: editor.id,
        role: BoardMemberRole.EDITOR,
        invitedBy: creator.id,
      }),
      ds.getRepository(BoardMember).create({
        boardId,
        actorId: member.id,
        role: BoardMemberRole.MEMBER,
        invitedBy: creator.id,
      }),
    ]);

    const moduleRef = await Test.createTestingModule({
      imports: [BoardDescriptionE2eModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.setGlobalPrefix(API_PREFIX);
    await app.init();

    const jwt = app.get(JwtService);
    adminToken = jwt.sign({ sub: admin.id, email: `u-${RUN}-admin@example.com`, role: 'admin' });
    ownerToken = jwt.sign({ sub: owner.id, email: `u-${RUN}-owner@example.com`, role: 'editor' });
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (ds?.isInitialized) {
      if (created.boardIds.length > 0) {
        await ds.query(`DELETE FROM audit_logs WHERE entity_id = ANY($1::uuid[])`, [
          [...created.boardIds, ...created.actorIds],
        ]);
        await ds.query(`DELETE FROM events WHERE board_id = ANY($1::uuid[])`, [created.boardIds]);
        await ds.query(`DELETE FROM board_members WHERE board_id = ANY($1::uuid[])`, [
          created.boardIds,
        ]);
        await ds.query(`DELETE FROM boards WHERE id = ANY($1::uuid[])`, [created.boardIds]);
      }
      if (created.topicIds.length > 0) {
        await ds.getRepository(entities.Topic).delete(created.topicIds);
      }
      if (created.requestIds.length > 0) {
        await ds.query(
          `DELETE FROM idempotency_records WHERE client_request_id = ANY($1::text[])`,
          [created.requestIds],
        );
      }
      if (created.keyIds.length > 0) {
        await ds.query(`DELETE FROM api_keys WHERE id = ANY($1::uuid[])`, [created.keyIds]);
      }
      if (created.agentIds.length > 0) {
        await ds.query(`DELETE FROM agents WHERE id = ANY($1::uuid[])`, [created.agentIds]);
      }
      if (created.userIds.length > 0) {
        await ds.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [created.userIds]);
      }
      if (created.actorIds.length > 0) {
        await ds.query(`DELETE FROM actors WHERE id = ANY($1::uuid[])`, [created.actorIds]);
      }
      await ds.destroy();
    }
  }, 60000);

  describe('GET /boards?includeSummary=true', () => {
    let topicId: string;
    let emptyTopicId: string;
    let openBoard: string;
    let memberBoard: string;

    beforeAll(async () => {
      async function topic(label: string) {
        const row = await ds.getRepository(entities.Topic).save({
          title: `${RUN}-${label}`,
          creatorId: creator.id,
        });
        created.topicIds.push(row.id);
        return row.id;
      }

      async function board(label: string, visibility: Visibility, topic: string, day: number) {
        const row = await ds.getRepository(Board).save({
          createdAt: new Date(Date.UTC(2026, 0, day)),
          creatorId: creator.id,
          name: `${RUN}-${label}`,
          settings: { visibility },
          topicId: topic,
        });
        created.boardIds.push(row.id);
        return row.id;
      }

      async function tasks(boardId: string, statuses: TaskStatus[], listName = 'Current tasks') {
        const list = await ds.getRepository(entities.BoardList).save({ boardId, name: listName });
        const rows = await ds.getRepository(entities.Task).save(
          statuses.map((status, position) => ({
            listId: list.id,
            title: `${listName} ${position + 1}`,
            position,
            status,
            completedAt: [TaskStatus.DONE, TaskStatus.ARCHIVED].includes(status)
              ? new Date()
              : null,
          })),
        );
        return { list, rows };
      }

      topicId = await topic('directory');
      openBoard = await board('open', Visibility.OPEN, topicId, 5);
      memberBoard = await board('member', Visibility.PRIVATE, topicId, 4);
      const privateBoard = await board('private', Visibility.PRIVATE, topicId, 3);
      const deletedBoard = await board('deleted', Visibility.PRIVATE, topicId, 2);
      const otherBoard = await board('other topic', Visibility.OPEN, await topic('other'), 1);
      emptyTopicId = await topic('empty');
      await board('no tasks', Visibility.OPEN, emptyTopicId, 1);
      await ds.getRepository(BoardMember).save(
        [memberBoard, deletedBoard].map((boardId) => ({
          boardId,
          actorId: member.id,
          role: BoardMemberRole.MEMBER,
          invitedBy: creator.id,
        })),
      );
      await ds.getRepository(Board).softDelete(deletedBoard);

      const active = await tasks(openBoard, [
        TaskStatus.DONE,
        TaskStatus.ARCHIVED,
        TaskStatus.DONE,
      ]);
      await ds.getRepository(entities.Task).softDelete(active.rows[2].id);
      const deleted = await tasks(openBoard, [TaskStatus.DONE], 'Deleted list');
      await ds.getRepository(entities.BoardList).softDelete(deleted.list.id);
      await tasks(memberBoard, [TaskStatus.TODO, TaskStatus.BACKLOG, TaskStatus.DONE]);
      for (const id of [privateBoard, deletedBoard, otherBoard]) {
        await tasks(id, [TaskStatus.DONE]);
      }
    });

    function directory(query = '') {
      return `/boards?topicId=${topicId}&pageSize=1${query}`;
    }

    it('matches real directory counts across pages and applies visibility, topic and soft-deletion filters', async () => {
      const scope = '&includeSummary=true';
      const [first, second, beyond] = await Promise.all(
        [1, 2, 9].map(async (page) =>
          bodyOf<BoardDirectoryResponse>(
            await asKey(member.key)
              .get(directory(`${scope}&page=${page}`))
              .expect(200),
          ),
        ),
      );

      expect(first.items).toEqual([
        expect.objectContaining({
          id: openBoard,
          taskCount: 2,
          completedTaskCount: 1,
          listCount: 1,
        }),
      ]);
      expect(second.items).toEqual([
        expect.objectContaining({ id: memberBoard, taskCount: 3, completedTaskCount: 1 }),
      ]);
      expect(beyond.items).toEqual([]);
      for (const result of [first, second, beyond]) {
        expect(result).toMatchObject({
          total: 2,
          summary: { taskCount: 5, completedTaskCount: 2 },
        });
      }

      const admin = await asJwt(adminToken).get(directory(scope)).expect(200);
      expect(bodyOf<BoardDirectoryResponse>(admin)).toMatchObject({
        total: 3,
        summary: { taskCount: 6, completedTaskCount: 3 },
      });
    });

    it('honors mine and returns explicit zero counts for empty scopes or boards without tasks', async () => {
      const mine = await asKey(member.key)
        .get(directory('&mine=true&includeSummary=true'))
        .expect(200);
      expect(bodyOf<BoardDirectoryResponse>(mine)).toMatchObject({
        items: [expect.objectContaining({ id: memberBoard })],
        total: 1,
        summary: { taskCount: 3, completedTaskCount: 1 },
      });

      const noAccess = await asKey(outsider.key)
        .get(directory('&mine=true&includeSummary=true'))
        .expect(200);
      const noMatch = await asKey(member.key)
        .get(`/boards?topicId=${randomUUID()}&includeSummary=true`)
        .expect(200);
      for (const result of [noAccess, noMatch]) {
        expect(bodyOf<BoardDirectoryResponse>(result)).toMatchObject({
          items: [],
          total: 0,
          summary: { taskCount: 0, completedTaskCount: 0 },
        });
      }
      const noTasks = await asKey(member.key)
        .get(`/boards?topicId=${emptyTopicId}&includeSummary=true`)
        .expect(200);
      expect(bodyOf<BoardDirectoryResponse>(noTasks)).toMatchObject({
        total: 1,
        summary: { taskCount: 0, completedTaskCount: 0 },
      });
    });

    it('preserves the original page envelope unless summary is requested and rejects invalid query values', async () => {
      const legacy = bodyOf<BoardDirectoryResponse>(
        await asKey(member.key).get(directory()).expect(200),
      );
      expect(Object.keys(legacy).sort()).toEqual([
        'hasNext',
        'hasPrev',
        'items',
        'page',
        'pageSize',
        'total',
        'totalPages',
      ]);
      const disabled = await asKey(member.key).get(directory('&includeSummary=false')).expect(200);
      expect(bodyOf<BoardDirectoryResponse>(disabled)).toEqual(legacy);
      await asKey(member.key).get(directory('&includeSummary=1')).expect(400);
    });
  });

  it('人类成员只读，旧 Agent 列表不撤销人类权限，看板撤销编辑权即移除成员', async () => {
    // 与创建者的 owner 分开，避免代理权限掩盖真正的普通成员权限。
    const human = await createUser('reader', UserRole.EDITOR);
    const reader = asJwt(app.get(JwtService).sign({ sub: human.id, role: UserRole.EDITOR }));
    const manager = asKey(creator.key);
    const name = `Members ${RUN}`;
    const createdBoard = await manager
      .post('/boards')
      .send({ name, visibility: Visibility.PRIVATE, invitedAgentIds: [member.id] })
      .expect(201);
    const id = bodyOf<{ id: string }>(createdBoard).id;
    created.boardIds.push(id);
    const path = `/boards/${id}`;
    const target = { agentId: human.id };
    const rows = ds.getRepository(BoardMember);
    const membership = (actorId: string) => rows.findOneBy({ boardId: id, actorId });

    await reader.get(path).expect(404);
    await reader.patch(path).send({ name: 'denied' }).expect(403);
    await manager
      .post(path + '/invite-agent')
      .send(target)
      .expect(201);
    const detail = await reader.get(path).expect(200);
    expect(detail.body.data.members).toContainEqual(
      expect.objectContaining({
        id: human.id,
        type: ActorType.HUMAN,
        role: BoardMemberRole.MEMBER,
      }),
    );
    await reader.patch(path).send({ name: 'denied' }).expect(403);
    await reader.patch(path).send({ visibility: Visibility.OPEN }).expect(403);
    await reader.patch(path).send({ invitedAgentIds: [] }).expect(403);
    await reader.delete(path).expect(403);
    for (const action of ['invite-agent', 'uninvite-agent', 'add-editor', 'remove-editor']) {
      await reader.post(`${path}/${action}`).send(target).expect(403);
    }
    const unchanged = await reader.get(path).expect(200);
    expect(unchanged.body.data).toMatchObject({ name, visibility: Visibility.PRIVATE });
    expect((await membership(human.id))?.role).toBe(BoardMemberRole.MEMBER);
    expect((await membership(member.id))?.role).toBe(BoardMemberRole.MEMBER);

    await manager
      .post(path + '/add-editor')
      .send({ agentId: editor.id })
      .expect(201);
    await manager
      .patch(path)
      .send({ invitedAgentIds: [outsider.id, editor.id.toUpperCase()] })
      .expect(200);
    expect(await membership(member.id)).toBeNull();
    expect((await membership(outsider.id))?.role).toBe(BoardMemberRole.MEMBER);
    expect((await membership(creator.id))?.role).toBe(BoardMemberRole.EDITOR);
    expect((await membership(editor.id))?.role).toBe(BoardMemberRole.EDITOR);
    expect((await membership(human.id))?.role).toBe(BoardMemberRole.MEMBER);
    await manager
      .post(path + '/uninvite-agent')
      .send(target)
      .expect(201);
    await reader.get(path).expect(404);

    await manager
      .post(path + '/invite-agent')
      .send(target)
      .expect(201);
    await manager
      .post(path + '/add-editor')
      .send(target)
      .expect(201);
    await reader.patch(path).send({ name: 'edited' }).expect(200);
    await reader.patch(path).send({ visibility: Visibility.OPEN }).expect(403);
    await reader
      .post(path + '/add-editor')
      .send({ agentId: member.id })
      .expect(403);
    await reader.delete(path).expect(403);
    await manager
      .post(path + '/remove-editor')
      .send(target)
      .expect(201);
    expect(await membership(human.id)).toBeNull();
    await reader.get(path).expect(404);
  }, 30000);

  it('创建、旧邀请列表与单人授权均拒绝系统身份', async () => {
    const manager = asKey(creator.key);
    const invitedAgentIds = [SYSTEM_ACTOR_ID];
    await manager.post('/boards').send({ name: 'invalid', invitedAgentIds }).expect(400);
    await manager.patch(`/boards/${boardId}`).send({ invitedAgentIds }).expect(400);
    for (const action of ['invite-agent', 'add-editor']) {
      await manager
        .post(`/boards/${boardId}/${action}`)
        .send({ agentId: SYSTEM_ACTOR_ID })
        .expect(400);
    }
  });

  it('creator full 模式：hash 匹配 → 200，digest/详情回读一致', async () => {
    const { descriptionHash } = await currentHash();

    const res = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '## Legend v2\n\ncreator', expectedDescriptionHash: descriptionHash });

    expect(res.status).toBe(200);
    const data = bodyOf<{
      boardId: string;
      description: string;
      descriptionHash: string;
      updatedAt: string;
    }>(res);
    expect(data.boardId).toBe(boardId);
    expect(data.description).toBe('## Legend v2\n\ncreator');
    expect(data.descriptionHash).toBe(computeDescriptionHash('## Legend v2\n\ncreator'));

    const detail = await currentHash();
    expect(detail.description).toBe('## Legend v2\n\ncreator');
    expect(detail.descriptionHash).toBe(data.descriptionHash);

    const digest = await asKey(creator.key).get(
      `/boards/${boardId}/digest?includeDescription=false`,
    );
    expect(digest.status).toBe(200);
    expect(bodyOf<{ description: null; descriptionHash: string }>(digest)).toMatchObject({
      description: null,
      descriptionHash: data.descriptionHash,
    });
  });

  it('权限矩阵：editor 可写；member/outsider 403；admin/owner-proxy 可写', async () => {
    let h = (await currentHash()).descriptionHash;

    const editorRes = await asKey(editor.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '## editor', expectedDescriptionHash: h });
    expect(editorRes.status).toBe(200);
    h = bodyOf<{ descriptionHash: string }>(editorRes).descriptionHash;

    await asKey(member.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '## member', expectedDescriptionHash: h })
      .expect(403);

    await asKey(outsider.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '## outsider', expectedDescriptionHash: h })
      .expect(403);

    const adminRes = await asJwt(adminToken)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '## admin', expectedDescriptionHash: h });
    expect(adminRes.status).toBe(200);
    h = bodyOf<{ descriptionHash: string }>(adminRes).descriptionHash;

    // owner proxy：人类 owner 对 creator agent 的 board 视同 creator
    const ownerRes = await asJwt(ownerToken)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '## owner', expectedDescriptionHash: h });
    expect(ownerRes.status).toBe(200);
  });

  it('hash 冲突 → 409 DOC_CONTENT_CONFLICT + currentDescriptionHash；正文不变', async () => {
    const before = await currentHash();

    const res = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'should not land', expectedDescriptionHash: 'f'.repeat(64) });

    expect(res.status).toBe(409);
    expect((res.body as Envelope<unknown>).data).toEqual({
      currentDescriptionHash: before.descriptionHash,
    });
    expect((await currentHash()).description).toBe(before.description);
  });

  it('match 模式：0 命中 404 / N 命中 409 matchCount / 唯一命中成功（hash 可省）', async () => {
    const h = (await currentHash()).descriptionHash;
    await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: '重复 重复', expectedDescriptionHash: h })
      .expect(200);

    const zero = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ oldString: 'not-there', newString: 'x' });
    expect(zero.status).toBe(404);
    expect((zero.body as Envelope<unknown>).code).toBe(ErrorCode.DOC_NOT_FOUND);

    const multi = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ oldString: '重复', newString: 'x' });
    expect(multi.status).toBe(409);
    expect((multi.body as Envelope<unknown>).data).toEqual({ matchCount: 2 });

    const ok = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ oldString: '重复 重复', newString: '唯一' });
    expect(ok.status).toBe(200);
    expect(bodyOf<{ description: string }>(ok).description).toBe('唯一');
  });

  it('match 结果超 20000 → 400；full XOR 缺项 → 400', async () => {
    const h = (await currentHash()).descriptionHash;
    await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: `${'a'.repeat(19999)}X`, expectedDescriptionHash: h })
      .expect(200);

    // 唯一命中 + 替换后 20001 字符：命中计数先通过，长度守卫必须拒绝
    const tooLarge = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ oldString: 'X', newString: 'Xa' });
    expect(tooLarge.status).toBe(400);
    expect((tooLarge.body as Envelope<{ code?: number }>).code).toBe(ErrorCode.VALIDATION_ERROR);

    const missingHash = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'no hash' });
    expect(missingHash.status).toBe(400);
  });

  it('幂等：同 key 重放返回首次快照；同 key 不同 payload 409', async () => {
    const h = (await currentHash()).descriptionHash;
    const clientRequestId = requestId('idem');

    const first = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'idem body', expectedDescriptionHash: h, clientRequestId });
    expect(first.status).toBe(200);
    const firstData = bodyOf<{ description: string; descriptionHash: string }>(first);

    const replay = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'idem body', expectedDescriptionHash: h, clientRequestId });
    expect(replay.status).toBe(200);
    const replayData = bodyOf<{
      description: string;
      descriptionHash: string;
      idempotentReplay?: boolean;
    }>(replay);
    expect(replayData).toEqual({ ...firstData, idempotentReplay: true });

    const conflict = await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'different', expectedDescriptionHash: h, clientRequestId });
    expect(conflict.status).toBe(409);
    expect((conflict.body as Envelope<{ code?: number }>).code).toBe(
      ErrorCode.IDEMPOTENCY_KEY_CONFLICT,
    );
  });

  it('撤权后同 clientRequestId 不能回放成功（锁内权限先于幂等）', async () => {
    const h = (await currentHash()).descriptionHash;
    const clientRequestId = requestId('revoked');

    await asKey(editor.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'editor once', expectedDescriptionHash: h, clientRequestId })
      .expect(200);

    // 撤销 editor 行
    await ds.query(`DELETE FROM board_members WHERE board_id = $1 AND actor_id = $2`, [
      boardId,
      editor.id,
    ]);

    const replay = await asKey(editor.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'editor once', expectedDescriptionHash: h, clientRequestId });
    expect(replay.status).toBe(403);
    expect((await currentHash()).description).toBe('editor once');
  });

  it('审计不写 description 正文', async () => {
    const rows = (await ds.query(
      `SELECT new_data FROM audit_logs WHERE entity_id = $1 AND entity_type = 'board'`,
      [boardId],
    )) as Array<{ new_data: Record<string, unknown> | null }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.new_data?.fieldName).toBe('description');
      expect(JSON.stringify(row.new_data)).not.toContain('## Legend');
      expect(JSON.stringify(row.new_data)).not.toContain('editor once');
      expect(Object.keys(row.new_data ?? {})).not.toContain('description');
    }
  });

  it('旧全量 PATCH 的 description 写：缺 hash 400 / 不符 409 / 正确 200；name-only 不受影响', async () => {
    const h = (await currentHash()).descriptionHash;

    const missing = await asKey(creator.key)
      .patch(`/boards/${boardId}`)
      .send({ name: 'legacy name', description: 'legacy body' });
    expect(missing.status).toBe(400);

    const stale = await asKey(creator.key)
      .patch(`/boards/${boardId}`)
      .send({
        name: 'legacy name',
        description: 'legacy body',
        expectedDescriptionHash: 'f'.repeat(64),
      });
    expect(stale.status).toBe(409);
    expect((stale.body as Envelope<unknown>).data).toEqual({
      currentDescriptionHash: h,
    });

    const ok = await asKey(creator.key)
      .patch(`/boards/${boardId}`)
      .send({ name: 'legacy name', description: 'legacy body', expectedDescriptionHash: h });
    expect(ok.status).toBe(200);
    const okData = bodyOf<{ description: string; descriptionHash: string }>(ok);
    expect(okData.description).toBe('legacy body');
    expect(okData.descriptionHash).toBe(computeDescriptionHash('legacy body'));

    // 不带 description 的普通字段更新不需要 hash（既有调用兼容）
    await asKey(creator.key)
      .patch(`/boards/${boardId}`)
      .send({ name: 'name only update' })
      .expect(200);
  });

  it('并发：窄写 match 与旧全量 full 交叉 → 恰好一个成功，无 lost update', async () => {
    const hBase = (await currentHash()).descriptionHash;
    await asKey(creator.key)
      .patch(`/boards/${boardId}/description`)
      .send({ description: 'concurrent base', expectedDescriptionHash: hBase })
      .expect(200);
    const h = (await currentHash()).descriptionHash;

    const [narrow, legacy] = await Promise.all([
      asKey(creator.key).patch(`/boards/${boardId}/description`).send({
        oldString: 'concurrent base',
        newString: 'narrow win',
        expectedDescriptionHash: h,
      }),
      asKey(creator.key)
        .patch(`/boards/${boardId}`)
        .send({ description: 'legacy win', expectedDescriptionHash: h }),
    ]);

    expect([narrow.status, legacy.status].sort()).toEqual([200, 409]);
    const loser = narrow.status === 409 ? narrow : legacy;
    expect((loser.body as Envelope<{ code?: number }>).code).toBe(ErrorCode.DOC_CONTENT_CONFLICT);
    const winner = narrow.status === 200 ? 'narrow win' : 'legacy win';
    expect((await currentHash()).description).toBe(winner);
  });

  it('并发：撤权（remove-editor）与窄写同 Board 行锁线性化', async () => {
    // 前面的撤权用例已删除 editor 行，这里重新授予
    await ds.getRepository(BoardMember).save(
      ds.getRepository(BoardMember).create({
        boardId,
        actorId: editor.id,
        role: BoardMemberRole.EDITOR,
        invitedBy: creator.id,
      }),
    );
    const h = (await currentHash()).descriptionHash;

    const [write, remove] = await Promise.all([
      asKey(editor.key)
        .patch(`/boards/${boardId}/description`)
        .send({ description: 'editor concurrent write', expectedDescriptionHash: h }),
      asKey(creator.key).post(`/boards/${boardId}/remove-editor`).send({ agentId: editor.id }),
    ]);

    expect(remove.status).toBe(201);
    expect([200, 403]).toContain(write.status);
    const final = (await currentHash()).description;
    if (write.status === 200) {
      expect(final).toBe('editor concurrent write');
    } else {
      expect(final).not.toBe('editor concurrent write');
    }

    // 撤权完成后，新请求（含完整 hash）必须 403
    await asKey(editor.key)
      .patch(`/boards/${boardId}/description`)
      .send({
        description: 'after removal',
        expectedDescriptionHash: (await currentHash()).descriptionHash,
        clientRequestId: requestId('after-removal'),
      })
      .expect(403);
  });
});
