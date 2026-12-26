/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - hint 可行动契约的**原子工具侧守卫**：`PLATFORM_HINT_ACTION_TOOLS`（shared 单源）
 *     中命中 worker profile include 的名字，必须在**真实后端 OpenAPI** 里存在，且
 *     动作参数所需的路径参数确实必填。
 *   - 语义工具（customTools）由 `packages/platform-mcp/src/hint-actions.spec.ts` 认领；
 *     两侧并集覆盖由该 spec 断言。本 spec 只证明 atomic 认领不是空头支票。
 *
 * [代码职责]
 *   - 用真实 `TaskController` / `MemoryController` 的装饰器生成 OpenAPI（service 依赖
 *     用空替身，文档生成不调用它们）；
 *   - 把 operationId 按 automcp 的 snake_case 规则转成 MCP 工具名（**本文件内镜像**该
 *     纯函数：backend 不反向依赖 automcp 包）。镜像漂移不会自动红——automcp 改规则时
 *     需人工同步本文件；当前没有低成本的跨包 import 路径。
 *   - 断言这些操作有必填 path 参数 `id`——生产构造器给出的 `{ id }` 不是猜的。
 *
 * [权威文档]
 *   - 线上 docs/modules/hint-system.md（hint 动作契约）
 *   - shared `packages/shared/src/dto/hint-action.dto.ts`（HintActionData 语义）
 *
 * [关键不变量]
 *   - **禁止用快照文件代替真实生成**：本 spec 每次从 controller 装饰器重新生成，DTO/路由
 *     改名会当场红。
 *   - **toSnakeCase 是人工镜像**：规则单源仍是 `packages/automcp/src/utils.ts`；automcp
 *     改规则时本 spec **不会自动红**，同步责任在改动者（注释与实现必须一起看）。
 *   - 词表中未命中 worker include 的名字由 platform-mcp spec 按发行投影认领
 *     （custom，或 OSS 明确排除的 memory），本 spec 不重复判断。
 *
 * [关联代码]
 *   - ../../../../config/mcp-profiles/agent.json — worker profile include
 *   - packages/platform-mcp/src/hint-actions.spec.ts — custom 侧守卫与并集覆盖
 *   - packages/shared/src/dto/hint-action.dto.ts — 词表单源
 * =============================================================================
 */
import { Topic } from '../../database/entities/topic.entity';
import * as fs from 'fs';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { PLATFORM_HINT_ACTION_TOOLS } from '@agent-chamber/shared';
import { TaskController } from '../task/task.controller';
import { TaskService } from '../task/task.service';
import { TaskDependencyService } from '../task/task-dependency.service';
import { MilestoneService } from '../task/milestone.service';
import { PermissionService } from '../../common/services/permission.service';
import { AuditService } from '../audit/audit.service';
import { MemoryController } from '../memory/memory.controller';
import { MemoryProjectService } from '../memory/memory-project.service';
import { MemoryFormationService } from '../memory/memory-formation.service';
import { MemoryRecallService } from '../memory/memory-recall.service';
import { MemoryCorrectionService } from '../memory/memory-correction.service';
import { MemoryViewsService } from '../memory/memory-views.service';
import { MemoryUsageService } from '../memory/memory-usage.service';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import { ApiKeyAuthService } from '../../common/services/api-key-auth.service';
import { User } from '../../database/entities/user.entity';

const AGENT_PROFILE_PATH = path.join(__dirname, '../../../config/mcp-profiles/agent.json');

/** worker profile include 面（正则 pattern） */
function loadAgentInclude(): string[] {
  const profile = JSON.parse(fs.readFileSync(AGENT_PROFILE_PATH, 'utf8')) as {
    include?: unknown;
  };
  if (!Array.isArray(profile.include)) {
    throw new Error('agent.json include 缺失或不是数组');
  }
  return profile.include as string[];
}

/**
 * automcp `toSnakeCase` 的镜像（backend 不依赖 automcp 包）。
 * 规则单源：`packages/automcp/src/utils.ts`。
 */
function toSnakeCase(value: string): string {
  return value
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

/** 与 automcp `matchesAnyPattern` 同语义（非法正则视为不匹配） */
function matchesAnyPattern(value: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern).test(value);
    } catch {
      return false;
    }
  });
}

interface OperationLike {
  operationId?: string;
  parameters?: Array<{
    name: string;
    in: string;
    required?: boolean;
    schema?: { type?: unknown; minimum?: unknown; maximum?: unknown };
  }>;
}

describe('hint action vocabulary ↔ 真实后端 OpenAPI', () => {
  let operations: Array<{ method: string; path: string; op: OperationLike }> = [];

  beforeAll(async () => {
    const stubs = [
      TaskService,
      TaskDependencyService,
      MilestoneService,
      PermissionService,
      AuditService,
      MemoryProjectService,
      MemoryFormationService,
      MemoryRecallService,
      MemoryCorrectionService,
      MemoryViewsService,
      MemoryUsageService,
    ].map((provide) => ({ provide, useValue: {} }));

    const moduleRef = await Test.createTestingModule({
      controllers: [TaskController, MemoryController],
      providers: [
        { provide: getRepositoryToken(Topic), useValue: { find: jest.fn().mockResolvedValue([]) } },
        ...stubs,
        // 方法级 JwtOrApiKeyGuard 在文档生成时也会被实例化（Nest 解析 guard 依赖）
        { provide: JwtService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: getRepositoryToken(User), useValue: {} },
        { provide: ApiKeyAuthService, useValue: {} },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('T').setDescription('T').setVersion('1').build(),
    );
    await app.close();

    const paths = (document.paths ?? {}) as Record<
      string,
      Record<string, OperationLike | undefined>
    >;
    operations = [];
    for (const [routePath, methods] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (!op || typeof op !== 'object') continue;
        operations.push({ method, path: routePath, op });
      }
    }
  });

  it('命中 worker include 的词表名都能在真实 OpenAPI 中找到（operationId → snake_case）', () => {
    const include = loadAgentInclude();
    const atomicNames = PLATFORM_HINT_ACTION_TOOLS.filter((name) =>
      matchesAnyPattern(name, include),
    );

    // 至少要有原子动作被认领（否则 union 覆盖会退化成“全是 custom”）
    expect(atomicNames.length).toBeGreaterThan(0);

    for (const name of atomicNames) {
      const matched = operations.filter(
        (entry) => toSnakeCase(String(entry.op.operationId ?? '')) === name,
      );
      expect({ name, matched: matched.length }).toEqual({ name, matched: 1 });
    }
  });

  it('原子动作的 path 参数 `id` 在 OpenAPI 中必填（生产构造器给 { id } 不是猜的）', () => {
    const include = loadAgentInclude();
    const atomicNames = new Set<string>(
      PLATFORM_HINT_ACTION_TOOLS.filter((name) => matchesAnyPattern(name, include)),
    );

    const checked = operations.filter((entry) =>
      atomicNames.has(toSnakeCase(String(entry.op.operationId ?? ''))),
    );
    expect(checked.length).toBe(atomicNames.size);

    for (const entry of checked) {
      const idParam = (entry.op.parameters ?? []).find(
        (param) => param.in === 'path' && param.name === 'id',
      );
      expect({
        tool: toSnakeCase(String(entry.op.operationId)),
        hasRequiredId: idParam?.required,
      }).toEqual({ tool: toSnakeCase(String(entry.op.operationId)), hasRequiredId: true });
    }
  });

  it('memory 原子动作的分页 query 参数名与数值边界（page / pageSize）', () => {
    const memoryTool = 'memory_controller_list_nominations';
    const entry = operations.find(
      (candidate) => toSnakeCase(String(candidate.op.operationId ?? '')) === memoryTool,
    );
    expect(entry).toBeDefined();

    const parameters = entry!.op.parameters ?? [];
    const page = parameters.find((param) => param.in === 'query' && param.name === 'page');
    const pageSize = parameters.find((param) => param.in === 'query' && param.name === 'pageSize');

    // 生产构造器给的是 { id, page: 1, pageSize: 10 }；这里钉住参数名与 DTO 边界
    // Swagger 对 @Type(() => Number) 的数值参数落 `type: 'number'`（不是 integer）
    expect(page?.schema).toMatchObject({ type: 'number', minimum: 1 });
    // QueryNominationsDto 的 pageSize 边界 = 1..100（service 负责越界钳制）
    expect(pageSize?.schema).toMatchObject({ type: 'number', minimum: 1, maximum: 100 });
  });

  it('JwtOrApiKeyGuard 可解析（文档生成未因守卫依赖缺失而静默跳过端点）', () => {
    // 生成成功且至少覆盖到两个 controller 的代表性路由，防“零端点假绿”
    expect(operations.some((entry) => entry.path === '/tasks/{id}/dependents')).toBe(true);
    expect(operations.some((entry) => entry.path === '/memory/projects/{id}/nominations')).toBe(
      true,
    );
  });
});
