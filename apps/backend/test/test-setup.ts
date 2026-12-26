import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, ObjectLiteral, DataSource } from 'typeorm';
import * as entities from '../src/database/entities';
import { AppModule } from '../src/app.module';
import { AttachmentStorageService } from '../src/modules/attachments/storage.service';
import { UsageStatsBufferService } from '../src/modules/usage-stats/usage-stats-buffer.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import * as crypto from 'crypto';

jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: jest.fn().mockResolvedValue(true),
}));

jest.mock('crypto', () => {
  const actual = jest.requireActual('crypto');
  return {
    ...actual,
    createHash: jest.fn(() => ({
      update: jest.fn().mockReturnThis(),
      digest: jest.fn().mockReturnValue('mocked-hash'),
    })),
  };
});

function createMockRepo<T extends ObjectLiteral = any>(EntityClass?: any, manager?: any) {
  const wrapWithPrototype = (fn: jest.Mock, proto: any) => {
    const original = fn;
    return jest.fn(async (...args: any[]) => {
      const result = await original(...args);
      if (!proto || !result || typeof result !== 'object') return result;
      const applyProto = (item: any) => {
        if (item && typeof item === 'object' && !item.constructor?.prototype?.name) {
          Object.setPrototypeOf(item, proto);
        }
        return item;
      };
      if (Array.isArray(result)) {
        return result.map(applyProto);
      }
      return applyProto(result);
    });
  };

  const mock: any = {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    findAndCount: jest.fn(),
    findBy: jest.fn().mockResolvedValue([]),
    save: jest.fn((entity) => Promise.resolve(entity)),
    insert: jest.fn().mockResolvedValue({ identifiers: [], generatedMaps: [], raw: [] }),
    create: jest.fn((entity) => entity),
    delete: jest.fn(),
    softDelete: jest.fn(),
    softRemove: jest.fn(),
    count: jest.fn(),
    countBy: jest.fn(),
    query: jest.fn(),
    /** 对齐 Repository.update 的 Promise 合同，支持认证遥测的异步 catch。 */
    update: jest.fn().mockResolvedValue({ affected: 1, raw: [], generatedMaps: [] }),
    upsert: jest.fn(),
    findByIds: jest.fn(),
    createQueryBuilder: jest.fn(() => {
      const qb = {
        setLock: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        addGroupBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        // 统一批 A1 公共解析服务（actor-profile.service.ts）依赖 withDeleted——
        // mock e2e 链缺失会导致 resolveProfiles 500（topic/board/docspace e2e 回归源）
        withDeleted: jest.fn().mockReturnThis(),
        setParameter: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        whereInIds: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
        getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
        getMany: jest.fn().mockResolvedValue([]),
        getOne: jest.fn().mockResolvedValue(null),
        getRawMany: jest.fn().mockResolvedValue([]),
        // 默认 resolve undefined，模拟空表 SUM 场景（service 端有 ?? '0' 兜底）
        getRawOne: jest.fn().mockResolvedValue(undefined),
        getCount: jest.fn(),
        clone: jest.fn().mockReturnThis(),
      };
      if (EntityClass?.prototype) {
        qb.getManyAndCount = wrapWithPrototype(qb.getManyAndCount, EntityClass.prototype);
        qb.getMany = wrapWithPrototype(qb.getMany, EntityClass.prototype);
        qb.getOne.mockImplementation(async () => {
          // Placement locks re-read the current fixture; plain queries retain their empty default.
          if (!qb.setLock.mock.calls.length) return null;
          return mock.findOne({ where: { id: qb.where.mock.calls.at(-1)?.[1]?.id } });
        });
        qb.getMany.mockImplementation(async () =>
          qb.setLock.mock.calls.length ? mock.find({}) : [],
        );
        qb.getOne = wrapWithPrototype(qb.getOne, EntityClass.prototype);
      }
      return qb;
    }),
  };

  if (EntityClass?.prototype) {
    mock.find = wrapWithPrototype(mock.find, EntityClass.prototype);
    mock.findOne = wrapWithPrototype(mock.findOne, EntityClass.prototype);
    mock.findOneBy = wrapWithPrototype(mock.findOneBy, EntityClass.prototype);
    mock.findAndCount = wrapWithPrototype(mock.findAndCount, EntityClass.prototype);
    mock.findBy = wrapWithPrototype(mock.findBy, EntityClass.prototype);
    mock.findByIds = wrapWithPrototype(mock.findByIds, EntityClass.prototype);
  }

  mock.manager = manager;

  return mock as unknown as jest.Mocked<Repository<T>>;
}

export interface CreateTestingAppOptions {
  /**
   * 让控制器级守卫替身按**生产口径**分流 API Key 请求（M21 / M13 P2）。
   *
   * - 省略（历史默认）：替身对**所有**请求注入人类 observer（`request.user`）。适合
   *   「不关心身份、只验业务逻辑」的套件——但它会把 API Key 主体**伪装成人类**。
   * - 传值 = agent actor id：请求带 `X-API-Key` 时注入 `request.agent` 且**不注入**
   *   `request.user`（镜像生产 `jwt-or-api-key.guard.ts`；`resolveRequestActor` 人类优先，
   *   两条都注入等于永远是人类）。不传这个开关时，M13 的「只封 API Key、不误伤人类」
   *   闸门在 e2e 里根本不可见——断言会退化成恒真的假绿。
   */
  apiKeyActorId?: string;
}

export async function createTestingApp(options: CreateTestingAppOptions = {}): Promise<{
  app: INestApplication;
  mockRepos: Record<string, jest.Mocked<Repository<any>>>;
}> {
  // NestJS module-token-factory uses crypto.createHash to generate module tokens.
  // We temporarily restore the real implementation so module tokens are generated
  // deterministically (same input → same hash). This avoids token collisions while
  // keeping dynamic-module imports/exports consistent.
  const { createHash: realCreateHash } = jest.requireActual('crypto');
  jest.mocked(crypto.createHash).mockImplementation(realCreateHash as any);

  const builder = Test.createTestingModule({
    imports: [AppModule],
  });

  const mockRepos: Record<string, jest.Mocked<Repository<any>>> = {};

  /**
   * 链式 queryBuilder 桩（EntityManager 版）。
   *
   * 为什么必须有默认实现：`em.createQueryBuilder().update(X).set(...).where(...)`
   * 是 service 层"事务内批量写"的通用形态（如 TopicService.remove 连带软删附件），
   * 裸 `jest.fn()`（无返回值）会让此类端点整条 500——那是 mock 缺口被误报成产品缺陷。
   * 默认 `execute()` 返回 `{affected: 0}`（"无行命中"），需要计数断言的用例自行
   * `mockReturnValue` 覆盖（agent.e2e-spec 先例）。
   */
  function createMockManagerQueryBuilder(): any {
    const qb: any = {
      update: jest.fn(() => qb),
      set: jest.fn(() => qb),
      where: jest.fn(() => qb),
      andWhere: jest.fn(() => qb),
      orderBy: jest.fn(() => qb),
      delete: jest.fn(() => qb),
      from: jest.fn(() => qb),
      execute: jest.fn(async () => ({ affected: 0, raw: [] })),
      getMany: jest.fn(async () => []),
      getOne: jest.fn(async () => null),
      getCount: jest.fn(async () => 0),
    };
    return qb;
  }

  const managerMock: any = {
    // 默认没有命中已停用的话题。真实过滤与历史数据保全由 PG 用例覆盖。
    exists: jest.fn().mockResolvedValue(false),
    query: jest.fn().mockResolvedValue([]),
    save: jest.fn((entity: any) => {
      if (entity && typeof entity === 'object' && !entity.id) {
        entity.id = '00000000-0000-0000-0000-000000000000';
      }
      return Promise.resolve(entity);
    }),
    create: jest.fn((EntityClass: any, entity: any) => entity),
    // EntityManager 支持 transaction(work) 与 transaction(isolation, work) 两种调用。
    transaction: jest.fn(async (levelOrWork: any, work?: any) =>
      (typeof levelOrWork === 'function' ? levelOrWork : work)(transactionManagerMock),
    ),
    createQueryBuilder: jest.fn(() => createMockManagerQueryBuilder()),
    getRepository: jest.fn(),
    // 事务内实体级写（TopicService.remove 的 em.softRemove(topic) 等）
    softRemove: jest.fn(async (entity: any) => entity),
    remove: jest.fn(async (entity: any) => entity),
    softDelete: jest.fn(async () => ({ affected: 1 })),
    delete: jest.fn(async () => ({ affected: 1 })),
  };

  // 只有事务回调收到的 manager 拥有活动事务，普通读写仍使用未绑定事务的 manager。
  const transactionManagerMock = { ...managerMock, queryRunner: { isTransactionActive: true } };

  const dataSourceMock = {
    isInitialized: true,
    initialize: jest.fn().mockResolvedValue(undefined),
    destroy: jest.fn().mockResolvedValue(undefined),
    manager: managerMock,
    transaction: jest.fn((cb: any) => cb(transactionManagerMock)),
    // service 内经 dataSource 取仓库的路径（如 TaskService.create/reportResult 的
    // 幂等记录读写）→ 按实体类名映射到 mockRepos 中对应的 mock repo
    getRepository: jest.fn((entityClass: any) => mockRepos[entityClass?.name]),
  };

  for (const [name, EntityClass] of Object.entries(entities)) {
    if (typeof EntityClass === 'function') {
      const mock = createMockRepo(EntityClass, managerMock);
      mockRepos[name] = mock;
      builder.overrideProvider(getRepositoryToken(EntityClass as any)).useValue(mock);
    }
  }

  // 事务内仓储：BoardService 等以 manager.getRepository(Entity) 读写时映射到同一套 mockRepos
  // （否则默认 mock 返回 undefined → 500）。必须在 mockRepos 装配完成后接线。
  managerMock.getRepository.mockImplementation((entityClass: any) => mockRepos[entityClass?.name]);

  // Prevent TypeORM from connecting to a real database
  builder.overrideProvider(DataSource).useValue(dataSourceMock as any);

  // 这里只验证路由与业务编排。真实附件、统计分别由 attachments、usage-stats
  // 的独立应用覆盖。不要让模拟 crypto 的请求去初始化真实桶，或让统计定时器
  // 在关停时对仓储替身执行 SQL。未声明的存储操作必须明确失败。
  function unexpectedStorage(): never {
    throw new Error('createTestingApp has no object storage. Use the isolated attachment suite.');
  }
  builder.overrideProvider(AttachmentStorageService).useValue({
    getBucket: unexpectedStorage,
    putObject: unexpectedStorage,
    putObjectStream: unexpectedStorage,
    getObject: unexpectedStorage,
    removeObject: unexpectedStorage,
    listObjects: unexpectedStorage,
  } satisfies Omit<AttachmentStorageService, 'onModuleInit'>);
  builder.overrideProvider(UsageStatsBufferService).useValue({
    recordHttpCall: jest.fn(),
    recordInvocation: jest.fn(),
  } satisfies Pick<UsageStatsBufferService, 'recordHttpCall' | 'recordInvocation'>);

  const dummyAuthGuard = {
    canActivate: (context: any) => {
      const req = context.switchToHttp().getRequest();
      // faithful 分流（见 CreateTestingAppOptions.apiKeyActorId）：带 X-API-Key 的请求
      // 只能拿到 agent 身份。生产 guard 里两条身份分支互斥（人类优先解析），这里必须
      // 同样互斥——否则 API Key 主体被伪造成人类，M13 的身份类别闸门在 e2e 里不可见。
      if (options.apiKeyActorId && req.headers?.['x-api-key']) {
        req.agent = {
          id: options.apiKeyActorId,
          name: 'Fixture API key agent',
          keyPrefix: 'ask_test',
        };
        return true;
      }
      req.user = {
        userId: '00000000-0000-4000-8000-000000000005',
        email: 'test@example.com',
        role: 'observer',
        name: 'Test User',
      };
      return true;
    },
  };

  builder
    .overrideGuard(JwtAuthGuard)
    .useValue(dummyAuthGuard)
    .overrideGuard(JwtOrApiKeyGuard)
    .useValue(dummyAuthGuard)
    .overrideGuard(RolesGuard)
    .useValue({ canActivate: () => true });

  // JwtStrategy (called by the APP_GUARD/global JwtAuthGuard) requires the loaded
  // User to have an active Actor. Provide a default valid user for E2E auth contexts.
  mockRepos.User.findOne.mockResolvedValue({
    id: '00000000-0000-4000-8000-000000000005',
    email: 'test@example.com',
    username: 'testuser',
    role: 'observer',
    status: 'active',
    deletedAt: null,
    actor: { status: 'active' },
  } as any);

  const moduleRef: TestingModule = await builder.compile();

  // Restore createHash to return predictable 'mocked-hash' for service tests
  jest.mocked(crypto.createHash).mockImplementation(
    () =>
      ({
        update: jest.fn().mockReturnThis(),
        digest: jest.fn().mockReturnValue('mocked-hash'),
      }) as any,
  );

  const app = moduleRef.createNestApplication();

  // 与 main.ts 对齐注册 WsAdapter：M1阶段3 起 AppModule 含 runner WS gateway，
  // E2E 绕开 main.ts 引导，缺 WS driver 会在 app.init() 抛
  // "No driver (WebSockets) has been selected"（6 suites 全灭的既有债）
  app.useWebSocketAdapter(new WsAdapter(app));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  await app.init();

  return { app, mockRepos };
}
