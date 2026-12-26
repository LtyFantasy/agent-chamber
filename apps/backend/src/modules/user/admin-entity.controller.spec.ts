import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { AdminEntityController } from './admin-entity.controller';
import { AdminEntityService } from './admin-entity.service';
import { AdminEntityQueryDto } from './dto';
import { UserRole } from '@agent-chamber/shared';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';

/**
 * 控制器单测只覆盖三件事：委托、`@Roles(ADMIN)` 元数据、方法级守卫挂载。
 * 403 的**真实拦截证据**在 test/guard-mount.e2e-spec.ts（元数据存在 ≠ 拦得住）。
 */
describe('AdminEntityController', () => {
  let controller: AdminEntityController;
  let service: { list: jest.Mock };

  beforeEach(async () => {
    service = { list: jest.fn() };
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [AdminEntityController],
      providers: [{ provide: AdminEntityService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get<AdminEntityController>(AdminEntityController);
  });

  afterEach(() => jest.clearAllMocks());

  it('把查询参数原样交给 service，并返回其结果', async () => {
    const result = {
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
      kindCounts: { all: 0, human: 0, agent: 0 },
    };
    service.list.mockResolvedValue(result);

    const query: AdminEntityQueryDto = { kind: 'agent', q: 'kimi', page: 2, pageSize: 10 };
    await expect(controller.list(query)).resolves.toBe(result);
    expect(service.list).toHaveBeenCalledWith(query);
  });

  it('@Roles 恰好是 [ADMIN]（放宽到任何额外角色都会红）', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AdminEntityController.prototype.list)).toEqual([
      UserRole.ADMIN,
    ]);
  });

  it('方法级挂载 JwtAuthGuard + RolesGuard', () => {
    const guards = Reflect.getMetadata('__guards__', AdminEntityController.prototype.list) as
      | unknown[]
      | undefined;
    expect(guards).toBeDefined();
    const guardNames = (guards ?? []).map((guard) =>
      (guard as { name?: string }).name
        ? (guard as { name: string }).name
        : ((guard as { constructor?: { name?: string } }).constructor?.name ?? guard),
    );
    expect(guardNames).toContain('JwtAuthGuard');
    expect(guardNames).toContain('RolesGuard');
  });

  it('控制器路由前缀是 admin/entities（URL 变更必须可见）', () => {
    expect(Reflect.getMetadata('path', AdminEntityController)).toBe('admin/entities');
  });
});
