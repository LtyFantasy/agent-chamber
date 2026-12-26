/**
 * Real HTTP + owned PostgreSQL: production authentication/scope/throttle order, local guard,
 * CurrentActor and real DocSpacePolicy. Only the CPU renderer and unrelated doc methods are
 * stubbed. 库不可用（或 REQUIRE_DB=0）时本套件报 **skipped** 而不是红（收集期由 `describeDb`
 * 读 globalSetup 探针结果判定）；no guard is overridden or actor forged.
 * Contract: Agent Chamber / plans/security-batches-20261110.md §2 and API §2.1/16.20.
 */
import {
  Controller,
  Get,
  INestApplication,
  NotFoundException,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ThrottlerGuard,
  ThrottlerModule,
  ThrottlerStorageService,
  getStorageToken,
} from '@nestjs/throttler';
import { createHash, randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import request = require('supertest');
import { ActorType, ErrorCode, UserRole, Visibility } from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import { Actor, Agent, ApiKey, User, DocSpace, Doc } from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { JwtStrategy } from '../src/modules/auth/jwt.strategy';
import { ApiKeyAuthService } from '../src/common/services/api-key-auth.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { ApiKeyScopeGuard } from '../src/common/guards/api-key-scope.guard';
import { CurrentActor } from '../src/common/decorators/current-actor.decorator';
import { UnifiedActor } from '../src/common/types/actor.types';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { PermissionModule } from '../src/common/permission.module';
import { PermissionService } from '../src/common/services/permission.service';
import { DiagramController } from '../src/modules/docspace/diagram.controller';
import { DiagramService } from '../src/modules/docspace/diagram.service';
import { DiagramRendererService } from '../src/modules/docspace/diagram-renderer.service';
import { DocService } from '../src/modules/docspace/doc.service';
import { DocSpaceService } from '../src/modules/docspace/docspace.service';
import { DB_CONFIG, dbTargetOf, describeDb } from './require-db.guard';

/** Uses the same local guard and decorator as business controllers, exposing selected identity. */
@Controller('security-actor')
@UseGuards(JwtOrApiKeyGuard)
class SelectedActorController {
  /** Return the authenticated actor for explicit identity consistency assertions. */
  @Get()
  selected(@CurrentActor() actor: UnifiedActor) {
    return actor;
  }
}

/** Test-owned signing secret, never a deployment credential. */
const SECRET = 'diagram-resource-security-test-only';
/** Real renderer invocation boundary; authentication/permission must run before it. */
const render = jest.fn(async () => ({ ok: true, diagnostics: [], checks: [] }));

describeDb('Diagram resource protection / real authentication HTTP', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let storage: ThrottlerStorageService;
  let permission: jest.SpyInstance;
  /** JWT 通道的人类身份（admin 座位）。id 在 beforeAll 里由 {@link resolveAdminSeat} 定夺。 */
  let humanId: string;
  const outsiderId = randomUUID();
  const agentIds = Array.from({ length: 5 }, () => randomUUID());
  const spaces: string[] = [];
  const keys: string[] = [];
  let secondKey: string;
  let expiredKey: string;
  let revokedKey: string;
  let disabledKey: string;
  let privateHumanSpace: string;
  let privateAgentSpace: string;
  let token: string;
  let outsiderToken: string;
  let htmlDocId: string;
  let htmlService: DiagramService;
  let htmlRenderer: DiagramRendererService;

  /** Mint an actual hashed API Key row; callers choose scope/lifecycle independently. */
  async function key(agentId: string, overrides: Partial<ApiKey> = {}): Promise<string> {
    const raw = `ask_${randomUUID().replace(/-/g, '')}`;
    await ds.getRepository(ApiKey).save({
      agentId,
      keyHash: createHash('sha256').update(raw).digest('hex'),
      keyPrefix: raw.slice(0, 8),
      name: 'A fixture',
      permissions: { scopes: ['read'] },
      ...overrides,
    });
    return raw;
  }

  /**
   * 只认 `users` 上 **admin 座位**那一条唯一约束的 23505（约束名 `idx_unique_admin`）。
   *
   * 为什么必须按**约束名**判断，而不是「凡是 23505 都当竞态」：建号路径插的是 `users` 行，
   * 这张表上还有 username / email / id 三条唯一索引（实测 dev 库：
   * `IDX_fe0bb3f6520ee0469504521e71`(username)、`IDX_97672ac88f789774dd47f7c8be`(email)、
   * `users_pkey`(id)）。只判 SQLSTATE 会把「username 撞了」「email 撞了」这类**与本套件
   * 无关的真实缺陷**一并吞掉：删掉自己刚插的 actor、悄悄改用库里的 admin，套件照旧
   * 16/16 绿，错误被永久掩盖（上一版就是这样，reviewer 用已存在的 username
   * `admin_105c` 造了一个非 admin 索引的 23505 反证过：那一版仍然全绿）。故此处逐字比对
   * 约束名，其它唯一冲突一律原样抛出。
   *
   * 属性落点：TypeORM 的 `QueryFailedError` 既挂 `driverError`（pg 原始错误），又把 driver
   * 错误的属性 `Object.assign` 到自身上（`typeorm/error/QueryFailedError.js`）。两处都读，
   * 免得依赖某一版的复制行为。
   */
  function isAdminSeatConflict(err: unknown): boolean {
    const e = err as {
      code?: string;
      constraint?: string;
      driverError?: { code?: string; constraint?: string };
    };
    const pg = e.driverError ?? e;
    return pg.code === '23505' && pg.constraint === 'idx_unique_admin';
  }

  /**
   * 解析 JWT 通道的人类身份 = 库里那个 admin 座位（`role='admin'`）。
   *
   * 为什么不能无条件建：`idx_unique_admin` 是 users 表上的**全库唯一**部分索引
   * （`UNIQUE (role) WHERE role = 'admin'`，见 migrations/1780917029000 与
   * 1781364902335），一个库至多一个 admin。本机 dev 库已有 1 个 admin，所以此前那句
   * `User.save({ role: ADMIN })` 每次运行都撞 `23505 duplicate key ... "idx_unique_admin"`
   * （复现实测 16 failed / 16 total），全量 e2e 因此永远带一支红。
   *
   * 取舍：**先查后复用，库里没有任何可用 admin 才现建**；不选「本套件独占一个隔离库」——
   * 那要为一支只读复用 admin 座位的安全套件付一次 `CREATE DATABASE` + 全量迁移成本，
   * 而本套件的隔离需求（随机 agent/space/doc id + afterAll 逐行回收）与库级隔离无关。
   *   - 复用判据**必须** join actors 并校验 `status='active'` ∧ `deleted_at IS NULL`
   *     （逐字对齐兄弟套件 experience / memory / usage-stats 的 `resolveAdmin()`）：
   *     只按 `users.role='admin'` 取会复用一个已停用/已软删的 actor，JWT 过不了
   *     JwtStrategy 的 actor 校验，测试会以「401」这种看不出真因的方式红。
   *   - 复用来的行**只读**：不改任何列、afterAll 不删（见 afterAll 注释）。
   *
   * 并发/幂等：先查后建本身有竞态（两个进程同时查空 → 同时插），故建号路径只对
   * `idx_unique_admin` 这一条约束的 23505 兜底（见 `isAdminSeatConflict`；**别的唯一
   * 冲突必须原样抛出**）——撞了就删掉自己刚插的 actor（此时它还无任何引用），改取
   * 胜出者的 id。于是「已有 admin 的库」「干净库」「同一库连跑两次」三种起点都收敛到
   * 同一行。
   */
  async function resolveAdminSeat(): Promise<{ id: string; created: boolean }> {
    const findActiveAdmin = async (): Promise<string | undefined> => {
      const rows = (await ds.query(
        `SELECT u.id AS id FROM users u JOIN actors a ON a.id = u.id
          WHERE u.role = 'admin' AND a.status = 'active' AND a.deleted_at IS NULL
          ORDER BY u.id LIMIT 1`,
      )) as Array<{ id: string }>;
      return rows[0]?.id;
    };
    const existing = await findActiveAdmin();
    if (existing) return { id: existing, created: false };
    const id = randomUUID();
    await ds.getRepository(Actor).save({ id, type: ActorType.HUMAN, status: 'active' });
    try {
      await ds.getRepository(User).save({
        id,
        username: `a-${id}`,
        email: `${id}@test.invalid`,
        role: UserRole.ADMIN,
      });
      return { id, created: true };
    } catch (err) {
      if (!isAdminSeatConflict(err)) throw err;
      await ds.getRepository(Actor).delete(id);
      const winner = await findActiveAdmin();
      if (!winner) throw err;
      return { id: winner, created: false };
    }
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ jwt: { secret: SECRET } })],
        }),
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: SECRET }),
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...DB_CONFIG,
          entities: Object.values(entities).filter((entity) => typeof entity === 'function'),
          namingStrategy: new SnakeNamingStrategy(),
          synchronize: false,
          migrationsRun: false,
        }),
        TypeOrmModule.forFeature([User, ApiKey, Agent]),
        PermissionModule,
        ThrottlerModule.forRoot([
          { ttl: 60_000, limit: 100_000 },
          { name: 'actor', ttl: 60_000, limit: 100_000 },
        ]),
      ],
      controllers: [DiagramController, SelectedActorController],
      providers: [
        JwtStrategy,
        ApiKeyAuthService,
        JwtOrApiKeyGuard,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: ApiKeyScopeGuard },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        {
          provide: DiagramService,
          useValue: {
            validateDiagram: render,
            getDiagramHtml: (id: string, lang?: 'en' | 'zh-CN') =>
              htmlService.getDiagramHtml(id, lang),
          },
        },
        {
          provide: DocService,
          inject: [DataSource],
          useFactory: (source: DataSource) => ({
            findById: (id: string) => source.getRepository(Doc).findOneByOrFail({ id }),
          }),
        },
        {
          provide: DocSpaceService,
          inject: [DataSource],
          useFactory: (source: DataSource) => ({
            async findById(id: string) {
              const space = await source.getRepository(DocSpace).findOneBy({ id });
              if (!space) throw new NotFoundException('Space not found');
              return space;
            },
          }),
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    // Same one-hop trusted reverse proxy as main.ts. Rightmost XFF is appended peer.
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    try {
      await app.init();
    } catch (err) {
      // 只有门探测为可用时本套件才会执行；TypeOrmModule 直到建连才暴露连接失败，
      // 这里补上本套件视角，避免退化成一句裸 ECONNREFUSED。
      throw new Error(
        `[diagram-resource-security] 门探测为可用，本套件连接 ${dbTargetOf(DB_CONFIG)} 却失败：${(err as Error).message}`,
      );
    }
    ds = app.get(DataSource);
    jwt = app.get(JwtService);
    storage = app.get(getStorageToken());
    permission = jest.spyOn(app.get(PermissionService), 'ensureCan');
    const adminSeat = await resolveAdminSeat();
    humanId = adminSeat.id;
    console.info(
      `[diagram-resource-security] admin seat ${adminSeat.created ? 'created' : 'reused'}: ${humanId}`,
    );
    // outsider 是本套件自造的行（EDITOR，走非 admin 的对照通道），随 afterAll 回收。
    await ds.getRepository(Actor).save({
      id: outsiderId,
      type: ActorType.HUMAN,
      status: 'active',
    });
    await ds.getRepository(User).save({
      id: outsiderId,
      username: `a-${outsiderId}`,
      email: `${outsiderId}@test.invalid`,
      role: UserRole.EDITOR,
    });
    for (const [index, id] of agentIds.entries()) {
      await ds.getRepository(Actor).save({ id, type: ActorType.AGENT, status: 'active' });
      await ds.getRepository(Agent).save({ id, name: `A fixture ${index}`, ownerId: humanId });
      keys.push(await key(id));
    }
    secondKey = await key(agentIds[0]);
    expiredKey = await key(agentIds[0], { expiresAt: new Date(1) });
    revokedKey = await key(agentIds[0], { revokedAt: new Date() });
    disabledKey = await key(agentIds[4]);
    await ds.getRepository(Actor).update(agentIds[4], { status: 'disabled' });
    for (let i = 0; i < 4; i++) {
      const space = await ds.getRepository(DocSpace).save({
        name: 'A security fixture',
        slug: randomUUID(),
        creatorId: i === 2 ? humanId : agentIds[0],
        settings: { visibility: i >= 2 ? Visibility.PRIVATE : Visibility.OPEN },
      });
      spaces.push(space.id);
    }
    privateHumanSpace = spaces[2];
    privateAgentSpace = spaces[3];
    const ir = JSON.stringify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'T', locale: 'en' },
      components: [],
      connections: [],
    });
    htmlDocId = (
      await ds.getRepository(Doc).save({
        spaceId: spaces[0],
        path: 'fallback.json',
        title: 'T',
        createdBy: agentIds[0],
        docType: 'diagram',
        diagramType: 'architecture',
        renderedHtml: '<html>stored</html>',
        renderMeta: { qualityProfile: 'standard' },
        contentHash: createHash('sha256').update(ir).digest('hex'),
      })
    ).id;
    htmlRenderer = new DiagramRendererService();
    htmlService = new DiagramService(
      { getContent: async () => ({ content: ir }) } as unknown as DocService,
      htmlRenderer,
      ds.getRepository(entities.IdempotencyRecord),
      ds.getRepository(Doc),
    );
    token = jwt.sign({ sub: humanId });
    outsiderToken = jwt.sign({ sub: outsiderId });
    console.info('[diagram-resource-security] real PG and JWT/API Key guards active');
  });

  beforeEach(() => {
    render.mockClear();
    permission.mockClear();
    // Cancel old callbacks before removing entries: independent cases use a fresh window.
    storage.onApplicationShutdown();
    for (const key of Object.keys(storage.storage)) delete storage.storage[key];
  });

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (htmlDocId) await ds.getRepository(Doc).delete(htmlDocId);
      for (const id of spaces) await ds.getRepository(DocSpace).delete(id);
      for (const id of agentIds) await ds.getRepository(Agent).delete(id);
      // 只回收本套件自造的行（outsider + 5 个 agent 的 actor/user 面）。
      //
      // ⚠️ admin 座位（humanId）**刻意不删**，两种来源都不删：
      //   ① 复用来的行是别人的真实账号（dev 库那个 admin），动它就是越权改数据；
      //   ② 本套件在空库上现建的那一行也不删——`idx_unique_admin` 保证全库只有一个
      //      admin，它是 **schema 不变量**而不是本套件的 fixture：jest 的 worker 并行
      //      跑兄弟套件时，它们随时可能刚复用这一行并持有它的 JWT / 以它为 owner 的
      //      agent（`agents.owner_id` 是 ON DELETE RESTRICT），此刻删它会让别人以
      //      「401」「FK violation」这种看不出真因的方式红。空库验证用的临时库整库
      //      随后 DROP，所以这一行也不会留在任何长期库上。
      await ds.getRepository(User).delete(outsiderId);
      for (const id of [...agentIds, outsiderId]) await ds.getRepository(Actor).delete(id);
    }
    await app?.close();
    jest.restoreAllMocks();
  });

  /** Valid body, selectable key/space and trusted proxy appended peer IP. */
  function validate(raw = keys[0], space = spaces[0], peer = '198.51.100.10', bearer?: string) {
    const req = request(app.getHttpServer())
      .post(`/doc-spaces/${space}/diagrams/validate`)
      .set('X-Forwarded-For', peer)
      .set('X-API-Key', raw);
    if (bearer) req.set('Authorization', `Bearer ${bearer}`);
    return req.send({
      ir: { schema_version: 1, diagram_type: 'architecture', meta: { title: 'T' } },
    });
  }

  it('read key and JWT alone use their actual CurrentActor and space permission', async () => {
    expect((await validate()).status).toBe(201);
    expect(permission.mock.calls[0][1]).toMatchObject({ id: agentIds[0], type: ActorType.AGENT });
    expect(
      (
        await request(app.getHttpServer())
          .get('/security-actor')
          .set('Authorization', `Bearer ${token}`)
      ).body,
    ).toMatchObject({ id: humanId, type: ActorType.HUMAN });
    expect(
      (await request(app.getHttpServer()).get('/security-actor').set('X-API-Key', keys[0])).body,
    ).toMatchObject({ id: agentIds[0], type: ActorType.AGENT });
    expect((await validate('', spaces[0], '198.51.100.10', token)).status).toBe(201);
  });

  it('anonymous fails 401; real key without private-space read is denied before rendering', async () => {
    expect(
      (
        await request(app.getHttpServer())
          .post(`/doc-spaces/${spaces[0]}/diagrams/validate`)
          .send({ ir: {} })
      ).status,
    ).toBe(401);
    expect((await validate(keys[0], privateHumanSpace)).status).toBe(404);
    expect(render).not.toHaveBeenCalled();
  });

  it('two valid channels choose key for CurrentActor and permission, even with admin JWT', async () => {
    const actor = await request(app.getHttpServer())
      .get('/security-actor')
      .set('X-API-Key', keys[0])
      .set('Authorization', `Bearer ${token}`);
    expect(actor.body).toMatchObject({ id: agentIds[0], type: ActorType.AGENT });
    expect((await validate(keys[0], privateHumanSpace, '198.51.100.10', token)).status).toBe(404);
    expect(render).not.toHaveBeenCalled();
    // Reverse visibility: the unrelated human cannot read; the selected key can.
    expect((await validate('', privateAgentSpace, '198.51.100.10', outsiderToken)).status).toBe(
      404,
    );
    expect(
      (await validate(keys[0], privateAgentSpace, '198.51.100.10', outsiderToken)).status,
    ).toBe(201);
  });

  it.each(['invalid', 'expired', 'revoked', 'disabled'])(
    'valid JWT plus %s key keeps global strict 401, never JWT fallback',
    async (kind) => {
      const raw = {
        invalid: 'ask_invalid',
        expired: expiredKey,
        revoked: revokedKey,
        disabled: disabledKey,
      }[kind]!;
      const res = await validate(raw, spaces[0], '198.51.100.10', token);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(
        kind === 'expired'
          ? ErrorCode.TOKEN_EXPIRED
          : kind === 'disabled'
            ? ErrorCode.AGENT_DISABLED
            : ErrorCode.INVALID_API_KEY,
      );
      expect(render).not.toHaveBeenCalled();
    },
  );

  it.each(['invalid', 'non-session'])('%s Bearer plus valid key uses only key', async (kind) => {
    const bearer = kind === 'invalid' ? 'invalid-token' : jwt.sign({ aid: humanId });
    expect((await validate(keys[0], spaces[0], '198.51.100.10', bearer)).status).toBe(201);
    expect(permission.mock.calls[0][1]).toMatchObject({ id: agentIds[0], type: ActorType.AGENT });
  });

  it('read-only key plus admin JWT cannot write (global scopes remain 403/1011)', async () => {
    const res = await request(app.getHttpServer())
      .put(`/doc-spaces/${spaces[0]}/diagrams`)
      .set('X-API-Key', keys[0])
      .set('Authorization', `Bearer ${token}`)
      .send({ path: 'x', ir: {} });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(ErrorCode.AGENT_SCOPE_INSUFFICIENT);
  });

  it('real renderer busy falls back through HTTP with the fallback header and unchanged stored snapshot', async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processSpy = jest.spyOn(htmlRenderer as never, 'runProcess' as never) as jest.SpyInstance;
    processSpy.mockImplementation(async () => {
      await wait;
      return { code: null, killed: true, signal: 'SIGTERM', stdout: '', stderr: '' };
    });
    const ir = {
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Hold' },
      components: [],
      connections: [],
    };
    const pending = [htmlRenderer.validateAndRender(ir), htmlRenderer.validateAndRender(ir)];
    // Observe held failures immediately; the blocked first phase is released in finally.
    const settled = Promise.allSettled(pending);
    const before = await ds.query('SELECT * FROM docs WHERE id=$1', [htmlDocId]);
    try {
      const response = await request(app.getHttpServer())
        .get(`/docs/${htmlDocId}/diagram.html?lang=zh-CN`)
        .set('X-API-Key', keys[0]);
      expect(response.status).toBe(200);
      expect(response.headers['x-diagram-lang-fallback']).toBe('1');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.text).toBe('<html>stored</html>');
      expect(await ds.query('SELECT * FROM docs WHERE id=$1', [htmlDocId])).toEqual(before);
    } finally {
      release();
      await settled;
      processSpy.mockRestore();
    }
  });

  it('a signed non-session JWT without key fails 401 instead of selecting the first user', async () => {
    const res = await request(app.getHttpServer())
      .get('/security-actor')
      .set('Authorization', `Bearer ${jwt.sign({ aid: humanId, scope: 'attachment:content' })}`);
    expect(res.status).toBe(401);
  });

  it('JWT users also aggregate actor quota across IPs independently of Agent keys', async () => {
    for (let i = 0; i < 30; i++)
      expect((await validate('', spaces[i % 2], `198.51.100.${i + 1}`, token)).status).toBe(201);
    const limited = await validate('', spaces[0], '198.51.100.90', token);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after-actor'])).toBeGreaterThan(0);
    expect((await validate('', spaces[0], '198.51.100.90', outsiderToken)).status).toBe(201);
  });

  it('actor 30/min aggregates different keys, IPs and spaces; shared-IP other actors still work', async () => {
    for (let i = 0; i < 30; i++) {
      expect(
        (await validate(i % 2 ? secondKey : keys[0], spaces[i % 2], `198.51.100.${10 + i}`, token))
          .status,
      ).toBe(201);
    }
    const res = await validate(secondKey, spaces[1], '198.51.100.99', token);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe(ErrorCode.RATE_LIMITED);
    expect(Number(res.headers['retry-after-actor'])).toBeGreaterThan(0);
    expect(render).toHaveBeenCalledTimes(30);
    expect((await validate(keys[1], spaces[0], '198.51.100.10')).status).toBe(201);
  });

  it('IP 120/min aggregates actors and ignores forged XFF left prefix behind one trusted hop', async () => {
    for (let i = 0; i < 120; i++) {
      expect(
        (await validate(keys[i % 4], spaces[i % 2], `203.0.113.${i + 1}, 198.51.100.200`)).status,
      ).toBe(201);
    }
    const res = await validate(keys[0], spaces[0], '192.0.2.1, 198.51.100.200');
    expect(res.status).toBe(429);
    expect(res.body.code).toBe(ErrorCode.RATE_LIMITED);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(render).toHaveBeenCalledTimes(120);
  });

  it('the real 60-second window expires and the actor can validate again', async () => {
    for (let i = 0; i < 30; i++) expect((await validate()).status).toBe(201);
    expect((await validate()).status).toBe(429);
    expect(render).toHaveBeenCalledTimes(30);
    // Real wall-clock storage expiry, not mutable counters or shortened decorator metadata.
    await new Promise<void>((resolve) => setTimeout(resolve, 60_100));
    expect((await validate()).status).toBe(201);
    expect(render).toHaveBeenCalledTimes(31);
  }, 90_000);
});
