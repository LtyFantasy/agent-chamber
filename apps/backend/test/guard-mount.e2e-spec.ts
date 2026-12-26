/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - `@Roles(ADMIN)` 的**挂载覆盖**：证明角色闸不是"元数据存在"，而是"真的挂上了、真的拦得住"
 *
 * [代码职责]
 *   - 用**真实 controller 类**（含生产代码里的 `@UseGuards(... RolesGuard)` 装饰器 +
 *     `@Roles(ADMIN)` 元数据）+ 真实 HTTP 请求，断言非 admin 得 403、admin 得 200
 *   - 结构证据（`__guards__` / `ROLES_KEY` / 所属 `@Module` 的 controllers）作为**补充**，
 *     绝不作为唯一证据（反射只能证明"写着"，证明不了"拦得住"）
 *
 * [关键不变量]
 *   - **本文件不得 import `./test-setup`**：该文件 `:243` 用 `canActivate: () => true`
 *     全局替换了 RolesGuard（11 个 e2e 套件共享），一旦引入，本套件立刻退化成"永远绿"。
 *   - **不修改 `test-setup.ts` 的全局 override**：dashboard / monitoring / webhook 等
 *     **类级** `@Roles(ADMIN)` 端点会对非 admin 整类 403，而该 helper 的 dummy 用户是
 *     `role: 'observer'`（`test-setup.ts:229-234`），11 个套件会大面积变红。
 *     这是**推理结论**（并未实测拆 override），支撑是：本套件用同一个 RolesGuard
 *     实测 editor / agent 均得 403（见「请求证据」）。
 *   - 403 的来源必须可判别：断言响应用的是 RolesGuard 自己的错误体
 *     （`code = ErrorCode.PERMISSION_DENIED` + `message` 两分支文案），而不是"任意 403"。
 *
 * [覆盖矩阵]（口径：全仓真实 `@Roles` 装饰器 = 13 处，落在 **9 个** controller 文件）
 *   已覆盖 **9 处**（实体目录的两个读取方法各有守卫；admin-user 的 4 处中覆盖 GET）：
 *     ① DashboardController     GET /dashboard/stats       类级 @UseGuards + 类级 @Roles
 *     ② MonitoringController    GET /system/overview       类级（B-50 越权修复面）
 *     ③ ApiUsageController      GET /system/api-usage?groupBy=tool 类级（三元组不变量）
 *     ④ WebhookController       GET /webhooks              类级
 *     ⑤ AdminUserController     GET /admin/users           方法级（4 处 @Roles 的代表）
 *     ⑥ NotificationsController GET /notifications/deliveries 方法级
 *     ⑦ AuditController         GET /audit                方法级
 *     ⑧ AdminEntityController   GET /admin/entities        方法级，实体目录
 *     ⑨ AdminEntityController   GET /admin/entities/:id    方法级，单实体详情
 *   未覆盖 **4 处**（原因：与已覆盖形态完全同构，加一份只是重复，不增加判别力）：
 *     - AuthController（POST /auth/register）1 处：方法级三元组，与 ⑤⑥⑦ 同构；且 200 分支
 *       会真写用户表，超出"守卫挂载"这一层能诚实断言的范围
 *     - AdminUserController 其余 3 处（POST / PATCH / DELETE）：同一 controller 同构
 *   非 `@Roles` 对象（不计入上面 13 处）：ExperienceController 已无 `@Roles` 装饰器
 *   （只剩注释残留），无可覆盖对象。
 *   计数校对：已覆盖 9 + 未覆盖 4 = 13（实体目录 2 处，其余七个 controller 各覆盖 1 处）。
 *
 * [净增量]（2026-11-11 grep 复核，避免后人误判"从零覆盖"）
 *   - `modules/notifications/notifications.controller.spec.ts`：**真实** RolesGuard +
 *     `UserRole.EDITOR` + supertest HTTP → 已覆盖 notifications deliveries 的拒绝面。
 *   - `modules/usage-stats/api-usage.controller.spec.ts`：直接 `new RolesGuard(new Reflector())`
 *     并断言 `canActivate` 抛 ForbiddenException（不走 HTTP）。
 *   - `monitoring` / `webhook` 的 controller.spec 显式 `overrideGuard(RolesGuard)`；
 *     `dashboard` / `admin-user` / `audit` 的 controller.spec 保留真实守卫但**只用 admin 身份**，
 *     没有任何拒绝用例。
 *   ⇒ 本套件的净增量 = ①给 dashboard / monitoring / webhook / admin-user / audit 这 5 条路由
 *     补上真实 HTTP 的 **403 拒绝面**（此前无）；②一处**跨 controller 的挂载矩阵**——同一组断言
 *     同时覆盖"类级装饰器"与"方法级装饰器"两种挂载位置；③200/403 成对 + handler spy 计数。
 *
 * [已知盲区]（下面这些「权限放宽」形状，本套件仍是假绿或覆盖不到——别把它当全量保险）
 *   - **放宽发生在未覆盖的 4 处**（auth register / admin-user 的写端点）：本套件根本
 *     没有对应断言，怎么改都绿。
 *   - **方法级 @Roles 覆盖类级**：RolesGuard 用 `getAllAndOverride([handler, class])`，
 *     方法级优先。本套件只断言被覆盖的那一个 handler；同一 controller 的**其他方法**
 *     若被单独放宽，矩阵看不见（例如 admin-user 只锁了 GET）。
 *   - **同一宿主重复 @Roles**：最终值仍会被 `toEqual([ADMIN])` 看到（能挡住净放宽），
 *     但「先放宽、后收紧」的中间态历史不留痕（装饰器只保留最后一个值）。
 *   - **RolesGuard 之外的新拦截层**：全局 APP_GUARD 的增删/位次调整、方法级再挂一层
 *     守卫，都不在本套件命题内。
 *
 * [铁律关联] #8(测试绑定) #17(测试契约) #18(不变量检查)
 *
 * [详细踩坑]
 *   GUARD-OVERRIDE-FALSE-GREEN: `test-setup.ts:243` 把 RolesGuard 替换成恒 true，
 *     11 个 e2e 因此**证不了守卫挂没挂**——它们绿只说明 controller 被调用到。
 *     本文件刻意绕开该 helper，自己搭 TestingModule，把 RolesGuard 留在真实位置。
 *
 * [修改检查]
 *   □ 本文件禁止 import `./test-setup`
 *   □ 新增覆盖时同步更新上面的 [覆盖矩阵]
 *   □ 任何"用 Reflection 就算覆盖"的改动都不接受——必须有真实请求断言
 * =============================================================================
 */
import {
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';
import { ErrorCode, UserRole } from '@agent-chamber/shared';
import request from 'supertest';

import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { Roles, ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { DashboardController } from '../src/modules/dashboard/dashboard.controller';
import { DashboardModule } from '../src/modules/dashboard/dashboard.module';
import { DashboardService } from '../src/modules/dashboard/dashboard.service';
import { MonitoringController } from '../src/modules/monitoring/monitoring.controller';
import { MonitoringModule } from '../src/modules/monitoring/monitoring.module';
import { MonitoringService } from '../src/modules/monitoring/monitoring.service';
import { ApiUsageController } from '../src/modules/usage-stats/api-usage.controller';
import { ApiUsageQueryService } from '../src/modules/usage-stats/api-usage-query.service';
import { UsageStatsModule } from '../src/modules/usage-stats/usage-stats.module';
import { WebhookController } from '../src/modules/webhook/webhook.controller';
import { WebhookModule } from '../src/modules/webhook/webhook.module';
import { WebhookService } from '../src/modules/webhook/webhook.service';
import { AuditService } from '../src/modules/audit/audit.service';
import { AuditController } from '../src/modules/audit/audit.controller';
import { AuditModule } from '../src/modules/audit/audit.module';
import { AdminUserController } from '../src/modules/user/admin-user.controller';
import { AdminEntityController } from '../src/modules/user/admin-entity.controller';
import { AdminEntityService } from '../src/modules/user/admin-entity.service';
import { UserModule } from '../src/modules/user/user.module';
import { UserService } from '../src/modules/user/user.service';
import { NotificationsController } from '../src/modules/notifications/notifications.controller';
import { NotificationsModule } from '../src/modules/notifications/notifications.module';
import { NotifyDeliveryRepository } from '../src/modules/notifications/notify-delivery.repository';
import { NotifyDirectService } from '../src/modules/notifications/notify-direct.service';

// ─── 身份夹具 ────────────────────────────────────────────────────────────────

/** 独立 TestingModule 的冷启动（导入 7 个模块的类 + 装配 7 个 controller）比单测慢，放宽超时 */
jest.setTimeout(60_000);

/**
 * 测试主体四态。
 *
 * 为什么需要 `agent` 这一态：RolesGuard 有**两条**不同的拒绝分支（`req.user` 角色不足 /
 * `req.agent` 存在），两条的错误文案不同——只测 editor 就无法证明 agent 分支真的在
 * 守卫里（而 API Key 认证的 Agent 正是本项目的主要调用方）。
 *
 * 为什么拒绝用例用 `editor` 而不是 `observer`：`UserRole`（`packages/shared/src/enums`）
 * **只有** `ADMIN='admin'` / `EDITOR='editor'`；`observer` 是历史值，迁移
 * `1780917029000-UpdateUserRoleToEditor` 已把存量数据全量升级为 `editor`。
 * 用非枚举值做拒绝用例会制造一种假绿：把 `@Roles(ADMIN)` 放宽成 `@Roles(ADMIN, EDITOR)` 时，
 * 真实 editor 用户已经能进 admin 端点，而套件仍全绿（因为夹具角色根本不是枚举值）。
 */
type Principal = 'admin' | 'editor' | 'agent' | 'legacy-observer';

/**
 * JWT 人类主体的夹具形状。
 *
 * `role` 显式声明为 `UserRole` 枚举（不是 string / 字面量联合）——这样未来枚举改名或删除
 * （例如 EDITOR → VIEWER）会在**编译期**炸，而不是让拒绝用例拿一个不存在的角色值继续绿。
 * 历史值 `observer` 只允许出现在 `legacy-observer` 这一条防御用例里，且必须显式 cast。
 */
type UserPrincipalFixture = {
  userId: string;
  email?: string;
  role: UserRole;
  name?: string;
};

/** admin 主体：唯一被 `@Roles(UserRole.ADMIN)` 放行的角色 */
const ADMIN_FIXTURE: UserPrincipalFixture = {
  userId: '00000000-0000-4000-8000-00000000ad01',
  email: 'admin@guard-mount.test',
  role: UserRole.ADMIN,
  name: 'Admin Principal',
};

/** editor 主体：合法枚举值，但**不是** admin —— 主拒绝用例的身份 */
const EDITOR_FIXTURE: UserPrincipalFixture = {
  userId: '00000000-0000-4000-8000-0000000ed001',
  email: 'editor@guard-mount.test',
  role: UserRole.EDITOR,
  name: 'Editor Principal',
};

/** 当前请求要伪装的身份（每个用例内设置；守卫在请求期读取） */
let principal: Principal = 'admin';

/**
 * JwtAuthGuard 的替身：**只负责装配身份**，不做认证。
 *
 * 为什么不连真实 JwtAuthGuard：本套件的命题是「RolesGuard 挂没挂住」，
 * 真实 JWT 校验会引入 passport / ApiKeyAuthService / 密钥，让失败原因混杂。
 * 注意这里被替换的是**认证**守卫，`RolesGuard` 保持生产实现——见 [自我反证] §1。
 */
const fakeAuthGuard = {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    switch (principal) {
      case 'admin':
        req.user = ADMIN_FIXTURE;
        break;
      case 'editor':
        req.user = EDITOR_FIXTURE;
        break;
      case 'legacy-observer':
        // 历史角色值（迁移 1780917029000 已全量升级为 editor）。保留这条只为钉住
        // 「不在词表里的角色值不会被当成 admin」；显式 cast 是刻意的——枚举漂移必须在
        // 这里可见，而不是在业务代码里爆炸。
        req.user = {
          ...EDITOR_FIXTURE,
          userId: '00000000-0000-4000-8000-0000000ob001',
          email: 'legacy-observer@guard-mount.test',
          role: 'observer' as unknown as UserRole,
        };
        break;
      default:
        req.agent = { id: '00000000-0000-4000-8000-00000000ag01', name: 'agent-principal' };
    }
    return true;
  },
};

/** RolesGuard 的两条拒绝文案（production 单一事实来源在 roles.guard.ts，此处按契约断言） */
const DENY_ROLE_INSUFFICIENT = 'Permission denied: insufficient role';
const DENY_AGENT_ADMIN_BLOCKED = 'Permission denied: Agent cannot access admin endpoints';

// ─── handler 替身（证明请求真的走到 handler，而不是被中间层短路） ──────────────

const reached = (handler: string) => ({ reached: handler });

const dashboardService = { stats: jest.fn(async () => reached('dashboard.stats')) };
const monitoringService = { getOverview: jest.fn(async () => reached('monitoring.overview')) };
const apiUsageQueryService = { query: jest.fn(async () => reached('usage-stats.api-usage')) };
const webhookService = { findAll: jest.fn(async () => reached('webhook.findAll')) };
const userService = { findAll: jest.fn(async () => reached('admin-user.findAll')) };
const adminEntityService = {
  list: jest.fn(async () => reached('admin-entities.list')),
  detail: jest.fn(async () => reached('admin-entities.detail')),
};
const auditService = { findScoped: jest.fn(async () => reached('audit.findAll')) };
const notifyDeliveryRepository = {
  findAll: jest.fn(async () => reached('notifications.deliveries')),
};

// ─── 对照组：证明"拦得住"的是 RolesGuard，不是别的东西 ────────────────────────

/**
 * 对照 controller（仅测试内声明，不进生产）。
 *
 * 两个端点刻意构成"元数据 vs 守卫"的对照（身份一律用 editor）：
 *   - `@Roles(ADMIN)` + **没有** RolesGuard → editor 应得 200（元数据不拦截）
 *   - 无 `@Roles` + 有 RolesGuard            → editor 应得 200（守卫无角色要求即放行）
 * 若这两条不是 200，说明 403 来自本套件自己引入的某个"全局拦截"，而非被测守卫。
 */
@Controller('__guard-mount-control')
class GuardMountControlController {
  constructor() {}

  @Get('roles-without-guard')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.ADMIN)
  rolesWithoutGuard() {
    return reached('control.roles-without-guard');
  }

  @Get('guard-without-roles')
  @UseGuards(JwtAuthGuard, RolesGuard)
  guardWithoutRoles() {
    return reached('control.guard-without-roles');
  }
}

// ─── 覆盖矩阵（每条 = 一个真实路由 + 它的装饰器所在位置 + 所属模块） ──────────

type CoveredRoute = {
  /** controller 名（用例标题用） */
  name: string;
  /** HTTP 方法 + 路径（与 controller 装饰器同源） */
  method: 'get';
  path: string;
  /** 真实 controller 类（不是 mock） */
  controller: any;
  /** `@Roles` / `@UseGuards` 元数据所在的宿主：类级 = 类本身；方法级 = 处理器函数 */
  metaHost: any;
  /** 生产装配点：该 controller 必须出现在这个 module 的 controllers 里 */
  module: any;
  /** handler 替身的 spy（断言 200 时真被调用） */
  spy: jest.Mock;
  /** 元数据层级，仅用于用例命名 */
  level: 'class' | 'method';
};

const COVERED_ROUTES: CoveredRoute[] = [
  {
    name: 'DashboardController',
    method: 'get',
    path: '/dashboard/stats',
    controller: DashboardController,
    metaHost: DashboardController,
    module: DashboardModule,
    spy: dashboardService.stats,
    level: 'class',
  },
  {
    name: 'MonitoringController',
    method: 'get',
    path: '/system/overview',
    controller: MonitoringController,
    metaHost: MonitoringController,
    module: MonitoringModule,
    spy: monitoringService.getOverview,
    level: 'class',
  },
  {
    name: 'ApiUsageController',
    method: 'get',
    path: '/system/api-usage?groupBy=tool',
    controller: ApiUsageController,
    metaHost: ApiUsageController,
    module: UsageStatsModule,
    spy: apiUsageQueryService.query,
    level: 'class',
  },
  {
    name: 'WebhookController',
    method: 'get',
    path: '/webhooks',
    controller: WebhookController,
    metaHost: WebhookController,
    module: WebhookModule,
    spy: webhookService.findAll,
    level: 'class',
  },
  {
    name: 'AdminUserController',
    method: 'get',
    path: '/admin/users',
    controller: AdminUserController,
    metaHost: AdminUserController.prototype.findAll,
    module: UserModule,
    spy: userService.findAll,
    level: 'method',
  },
  {
    name: 'AdminEntityController',
    method: 'get',
    path: '/admin/entities',
    controller: AdminEntityController,
    metaHost: AdminEntityController.prototype.list,
    module: UserModule,
    spy: adminEntityService.list,
    level: 'method',
  },
  {
    name: 'AdminEntityController (detail)',
    method: 'get',
    path: '/admin/entities/00000000-0000-4000-8000-000000000001',
    controller: AdminEntityController,
    metaHost: AdminEntityController.prototype.detail,
    module: UserModule,
    spy: adminEntityService.detail,
    level: 'method',
  },
  {
    name: 'NotificationsController',
    method: 'get',
    path: '/notifications/deliveries',
    controller: NotificationsController,
    metaHost: NotificationsController.prototype.findAll,
    module: NotificationsModule,
    spy: notifyDeliveryRepository.findAll,
    level: 'method',
  },
  {
    name: 'AuditController',
    method: 'get',
    path: '/audit',
    controller: AuditController,
    metaHost: AuditController.prototype.findAll,
    module: AuditModule,
    spy: auditService.findScoped,
    level: 'method',
  },
];

// ─── 套件 ────────────────────────────────────────────────────────────────────

describe('Guard mount — @Roles(ADMIN) 的挂载覆盖（独立 spec，不使用 test-setup）', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [
        // 真实生产 controller：路由、`@UseGuards`、`@Roles` 全部取自源码
        DashboardController,
        MonitoringController,
        ApiUsageController,
        WebhookController,
        AdminUserController,
        AdminEntityController,
        NotificationsController,
        AuditController,
        // 仅测试内存在的对照组
        GuardMountControlController,
      ],
      providers: [
        // 只替换 handler 的下游依赖（服务层），**不替换任何 guard**
        { provide: DashboardService, useValue: dashboardService },
        { provide: MonitoringService, useValue: monitoringService },
        { provide: ApiUsageQueryService, useValue: apiUsageQueryService },
        { provide: WebhookService, useValue: webhookService },
        { provide: AuditService, useValue: auditService },
        { provide: UserService, useValue: userService },
        { provide: AdminEntityService, useValue: adminEntityService },
        { provide: NotifyDirectService, useValue: {} },
        { provide: NotifyDeliveryRepository, useValue: notifyDeliveryRepository },
      ],
    })
      // 认证守卫换成"只装配身份"的替身；**RolesGuard 不做任何替换**
      .overrideGuard(JwtAuthGuard)
      .useValue(fakeAuthGuard)
      .overrideGuard(JwtOrApiKeyGuard)
      .useValue(fakeAuthGuard)
      .compile();

    app = moduleRef.createNestApplication();
    // 与 test-setup / main.ts 的管道对齐（本套件路由不带非法参数，纯粹保持同构）
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    principal = 'admin';
    jest.clearAllMocks();
  });

  // ── 结构证据（补充，不作为唯一证据） ──────────────────────────────────────
  describe('结构证据（补充）：守卫与角色元数据确实写在生产源码里', () => {
    it.each(COVERED_ROUTES)(
      '$name：@Roles 含 ADMIN、__guards__ 含 RolesGuard、controller 已注册到所属 module',
      (route) => {
        const roles = Reflect.getMetadata(ROLES_KEY, route.metaHost);
        expect(Array.isArray(roles)).toBe(true);
        expect(roles).toContain(UserRole.ADMIN);

        const guards = (Reflect.getMetadata(GUARDS_METADATA, route.metaHost) ?? []) as unknown[];
        expect(guards).toContain(RolesGuard);

        // 边界：这条只证明「该 controller 出现在**所属 module** 的 controllers 里」；
        // 「AppModule 是否 import 了该 module」不在本断言内（为它 boot AppModule 不值得，
        // 会引入 TypeORM/Config 的启动面）。root 可达性由 app.module.ts 的 import 清单保证。
        const controllers = (Reflect.getMetadata('controllers', route.module) ?? []) as unknown[];
        expect(controllers).toContain(route.controller);
      },
    );

    /**
     * 「放宽」锁：上面的 toContain 挡不住把 `@Roles(ADMIN)` 改成 `@Roles(ADMIN, EDITOR)`——
     * 那种改动会让**真实 editor 用户**获得 admin 端点访问权，而集合包含关系仍然成立。
     * 这里锁死**集合相等**，任何额外角色都会让本用例变红。
     */
    it.each(COVERED_ROUTES)(
      '$name：@Roles 必须恰好是 [ADMIN]（放宽到 EDITOR 等任何额外角色都会红）',
      (route) => {
        expect(Reflect.getMetadata(ROLES_KEY, route.metaHost)).toEqual([UserRole.ADMIN]);
      },
    );
  });

  // ── 请求证据（主证据） ────────────────────────────────────────────────────
  describe.each(COVERED_ROUTES)('$name（$level 级装饰器）→ $path', (route) => {
    it('admin：放行到 handler（200）', async () => {
      principal = 'admin';
      const res = await request(app.getHttpServer())[route.method](route.path).expect(200);

      expect(res.body).toEqual(reached(expect.any(String)));
      expect(route.spy).toHaveBeenCalledTimes(1);
    });

    it('editor（人类非 admin，合法枚举 UserRole.EDITOR）：RolesGuard 拒绝（403 + PERMISSION_DENIED/角色不足）', async () => {
      principal = 'editor';
      const res = await request(app.getHttpServer())[route.method](route.path).expect(403);

      expect(res.body).toEqual({
        message: DENY_ROLE_INSUFFICIENT,
        code: ErrorCode.PERMISSION_DENIED,
      });
      // 守卫在 handler 之前短路：服务层一次都不该被调用
      expect(route.spy).not.toHaveBeenCalled();
    });

    it('agent（API Key 主体）：RolesGuard 走 req.agent 分支拒绝（403 + Agent 专用文案）', async () => {
      principal = 'agent';
      const res = await request(app.getHttpServer())[route.method](route.path).expect(403);

      expect(res.body).toEqual({
        message: DENY_AGENT_ADMIN_BLOCKED,
        code: ErrorCode.PERMISSION_DENIED,
      });
      expect(route.spy).not.toHaveBeenCalled();
    });
  });

  // ── 对照组：把"403 真的来自 RolesGuard"钉死 ────────────────────────────────
  describe('对照组：元数据与守卫各自缺一不可', () => {
    it('有 @Roles 但没挂 RolesGuard：editor 得到 200（元数据本身不拦截）', async () => {
      principal = 'editor';
      const res = await request(app.getHttpServer())
        .get('/__guard-mount-control/roles-without-guard')
        .expect(200);

      expect(res.body).toEqual(reached('control.roles-without-guard'));
    });

    it('挂了 RolesGuard 但无 @Roles：editor 得到 200（守卫无角色要求即放行）', async () => {
      principal = 'editor';
      const res = await request(app.getHttpServer())
        .get('/__guard-mount-control/guard-without-roles')
        .expect(200);

      expect(res.body).toEqual(reached('control.guard-without-roles'));
    });
  });

  // ── 历史角色值防御（补充，不是主拒绝用例） ────────────────────────────────
  describe('历史角色值防御：不在 UserRole 词表里的值不会被放行', () => {
    it('`observer`（迁移 1780917029000 前的历史值）同样 403，不会被当作"未知即放行"', async () => {
      principal = 'legacy-observer';
      const res = await request(app.getHttpServer()).get('/dashboard/stats').expect(403);

      expect(res.body).toEqual({
        message: DENY_ROLE_INSUFFICIENT,
        code: ErrorCode.PERMISSION_DENIED,
      });
    });
  });
});
