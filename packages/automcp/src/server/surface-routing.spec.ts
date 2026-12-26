/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: 线上 docs/integrations/automcp.md §4.3「双实例双入口（worker / full）」
 *   - 补充: packages/automcp/src/server/surface-routing.ts 的 [关键不变量]
 *
 * [踩坑索引] -
 *
 * [铁律关联] #7(编译优先) #11(注释强制)
 *
 * [详细踩坑]（最多 5 条最近/最严重的，LRU 淘汰）
 *   -
 *
 * [修改检查]（固定模板，不逐文件定制）
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #11）
 *   □ 如需修复 bug，先执行完整的根因分析流程（影响面评估 → 测试覆盖 → 验证）
 * =============================================================================
 */

import { ToolMapper } from '../mapper/tool-mapper';
import { normalizeToolName } from './tool-context';
import {
  MCP_FULL_SURFACE,
  TOOL_NOT_AVAILABLE_ON_SURFACE,
  buildUnavailableToolIndex,
  buildUnavailableToolResult,
  findUnavailableToolRoute,
  type RestAlternative,
} from './surface-routing';
import type { CustomTool, ParsedOperation, ToolFilterOptions, ToolMapping } from '../types';

/**
 * 构造一个最小可映射的 OpenAPI operation
 *
 * 所有断言都建立在 `ToolMapper` 的真实映射产物上（不手写 paramLocations），
 * 这样"REST 替代与真实映射同源"本身也进入被测范围。
 *
 * @param overrides - operation 字段覆盖
 * @returns 可交给 ToolMapper.mapAll 的 operation
 */
function makeOperation(
  overrides: Pick<ParsedOperation, 'operationId' | 'method' | 'path'> & Partial<ParsedOperation>,
): ParsedOperation {
  return {
    summary: overrides.operationId,
    parameters: [],
    responses: {},
    ...overrides,
  };
}

/**
 * 构造一个语义工具（custom tool），handler 不参与本 spec
 *
 * @param name - 工具名
 * @returns CustomTool
 */
function makeCustomTool(name: string): CustomTool {
  return {
    tool: {
      name,
      description: `Custom ${name}`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    handler: () => Promise.resolve({ content: [{ type: 'text', text: '{}' }] }),
  };
}

/** 生产形态的 path 前缀（本项目 spec 的原始 path 已含它，不能再叠） */
const API_PREFIX = '/api/v1';

/**
 * 本 spec 的 operation 集合：一个 worker 面缺席的原子工具、一个两面都在的原子工具、
 * 一个 full 面明确排除的管理端点、一个双 path 参数端点，以及一个同时带
 * path/query/header/body 的端点（用于验证参数还原表）。
 */
const OPERATIONS: ParsedOperation[] = [
  makeOperation({
    operationId: 'TaskController_update',
    method: 'patch',
    path: `${API_PREFIX}/tasks/{id}`,
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    requestBody: {
      required: true,
      contentType: 'application/json',
      schema: {
        type: 'object',
        properties: { title: { type: 'string' }, status: { type: 'string' } },
      },
    },
  }),
  makeOperation({
    operationId: 'TaskController_findOne',
    method: 'get',
    path: `${API_PREFIX}/tasks/{id}`,
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'verbose', in: 'query', required: false, schema: { type: 'boolean' } },
    ],
  }),
  makeOperation({
    operationId: 'DocController_get',
    method: 'get',
    path: `${API_PREFIX}/doc-spaces/{spaceId}/docs/{docId}`,
    parameters: [
      { name: 'spaceId', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'docId', in: 'path', required: true, schema: { type: 'string' } },
    ],
  }),
  makeOperation({
    operationId: 'BoardController_create',
    method: 'post',
    path: `${API_PREFIX}/boards/{boardId}/tasks`,
    parameters: [
      { name: 'boardId', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'dryRun', in: 'query', required: false, schema: { type: 'boolean' } },
      // header 参数由 proxy 的 auth 处理，不进入 tool schema（也不得出现在还原表）
      { name: 'x-trace-id', in: 'header', required: false, schema: { type: 'string' } },
    ],
    requestBody: {
      required: true,
      contentType: 'application/json',
      schema: {
        type: 'object',
        properties: { title: { type: 'string' }, priority: { type: 'string' } },
        required: ['title'],
      },
    },
  }),
  makeOperation({
    operationId: 'AdminUserController_findAll',
    method: 'get',
    path: `${API_PREFIX}/admin/users`,
    tags: ['admin'],
  }),
];

/** worker 面过滤：只保留 `TaskController_findOne`（等价于 agent.json 的 include 收窄） */
const WORKER_FILTER: ToolFilterOptions = { include: ['^task_controller_find_one$'] };

/** full 面过滤：真实 full profile 的形态（全量 include + 显式排除 admin） */
const FULL_FILTER: ToolFilterOptions = { include: ['.*'], exclude: ['^admin_user_controller_'] };

/**
 * 用真实映射器产出两个面的工具集合
 *
 * @param filter - profile 过滤选项
 * @returns 映射结果
 */
function mapWith(filter: ToolFilterOptions): ToolMapping[] {
  return new ToolMapper().mapAll(OPERATIONS, filter);
}

describe('surface-routing（worker 面能力缺口路由）', () => {
  const fullMappings = mapWith(FULL_FILTER);
  const workerMappings = mapWith(WORKER_FILTER);
  const workerNames = workerMappings.map((m) => m.tool.name);

  /**
   * 用两个面的真实映射装配一次索引（原子 + 一个被 worker 排除的语义工具）
   *
   * @param fullCustomTools - full 面语义工具
   * @param availableToolNames - 本面已注册工具名
   * @returns 索引
   */
  function buildIndex(
    fullCustomTools: CustomTool[] = [makeCustomTool('import_docs')],
    availableToolNames: string[] = workerNames,
  ) {
    return buildUnavailableToolIndex({
      fullMappings,
      fullCustomTools,
      availableToolNames,
    });
  }

  describe('索引装配（事实源 = operations / profile / customTools）', () => {
    it('降级原子工具：同时给 REST 与 mcp-full', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'task_controller_update');

      expect(route).toBeDefined();
      expect(route!.toolName).toBe('task_controller_update');
      expect(route!.alternatives.map((a) => a.surface)).toEqual(['rest', MCP_FULL_SURFACE]);
    });

    it('本面已注册的工具不进索引（原子）', () => {
      expect(findInDefaultIndex('task_controller_find_one')).toBeUndefined();
    });

    it('本面已注册的工具不进索引（语义）', () => {
      const index = buildIndex([makeCustomTool('read_doc')], [...workerNames, 'read_doc']);
      expect(findUnavailableToolRoute(index, 'read_doc')).toBeUndefined();
    });

    it('索引随 full 面 profile 过滤变化，而非硬编码名单', () => {
      // 同一个 operation 在 full 面被排除后必须消失（这里用 admin 之外的自定义排除证明）
      const narrowed = new ToolMapper().mapAll(OPERATIONS, {
        include: ['.*'],
        exclude: ['^task_controller_update$'],
      });
      const narrowedIndex = buildUnavailableToolIndex({
        fullMappings: narrowed,
        fullCustomTools: [],
        availableToolNames: workerNames,
      });

      expect(findUnavailableToolRoute(buildIndex(), 'task_controller_update')).toBeDefined();
      expect(findUnavailableToolRoute(narrowedIndex, 'task_controller_update')).toBeUndefined();
    });

    it('索引随 customTools 集合变化，而非硬编码名单', () => {
      const withTool = buildIndex([makeCustomTool('import_docs')]);
      const withoutTool = buildIndex([]);

      expect(findUnavailableToolRoute(withTool, 'import_docs')).toBeDefined();
      expect(findUnavailableToolRoute(withoutTool, 'import_docs')).toBeUndefined();
    });

    it('降级语义工具：只给 mcp-full（无可证明的 REST 等价）', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'import_docs');

      expect(route).toBeDefined();
      expect(route!.alternatives).toHaveLength(1);

      const [alternative] = route!.alternatives;
      expect(alternative).toEqual({
        surface: MCP_FULL_SURFACE,
        tool: 'import_docs',
        requiresReconnect: true,
      });
      // 语义工具没有 OpenAPI operation 可证明 → 任何 REST 字段都是编造
      expect(alternative).not.toHaveProperty('path');
      expect(alternative).not.toHaveProperty('method');
    });
  });

  describe('REST 替代通道（直接取 spec 原始 path）', () => {
    it('method / path / pathParams / requiredParams 全部来自同一 operation', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'task_controller_update')!;
      const rest = route.alternatives[0];

      expect(rest).toEqual({
        surface: 'rest',
        method: 'PATCH',
        path: '/api/v1/tasks/{id}',
        pathParams: [{ arg: 'id', name: 'id' }],
        requiredParams: ['id'],
        parameters: [
          { arg: 'id', name: 'id', in: 'path', required: true },
          { arg: 'status', name: 'status', in: 'body', required: false },
          { arg: 'title', name: 'title', in: 'body', required: false },
        ],
      });
    });

    it('path 是 spec 原值：不叠 basePath、不出现 /api/v1/api/v1', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'task_controller_update')!;
      const rest = route.alternatives[0] as { path: string };

      expect(rest.path.startsWith(`${API_PREFIX}/`)).toBe(true);
      expect(rest.path).not.toContain(`${API_PREFIX}${API_PREFIX}`);
      // 与真实 operation 逐字一致（映射层没有做任何重写）
      const operation = OPERATIONS.find((op) => op.operationId === 'TaskController_update')!;
      expect(rest.path).toBe(operation.path);
    });

    it('多 path 参数全量列出（arg = 调用参数名，name = 占位符名）', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'doc_controller_get')!;
      const rest = route.alternatives[0] as {
        pathParams: Array<{ arg: string; name: string }>;
        requiredParams: string[];
      };

      expect(rest.pathParams).toEqual([
        { arg: 'docId', name: 'docId' },
        { arg: 'spaceId', name: 'spaceId' },
      ]);
      expect(rest.requiredParams).toEqual(['spaceId', 'docId']);
    });

    it('parameters 还原 path/query/body：含可选参数，header 不出现，required 同源', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'board_controller_create')!;
      const rest = route.alternatives[0] as RestAlternative;

      // 顺序 = path → query → body，组内按 arg 升序（稳定输出）
      expect(rest.parameters).toEqual([
        { arg: 'boardId', name: 'boardId', in: 'path', required: true },
        { arg: 'dryRun', name: 'dryRun', in: 'query', required: false },
        { arg: 'priority', name: 'priority', in: 'body', required: false },
        { arg: 'title', name: 'title', in: 'body', required: true },
      ]);
      // header 参数由 proxy 的 auth 处理，绝不进 tool schema / 还原表
      expect(rest.parameters.some((parameter) => parameter.name === 'x-trace-id')).toBe(false);
      // 窄投影与全量投影必须讲同一件事
      expect(rest.requiredParams).toEqual(['title', 'boardId']);
      expect(rest.pathParams).toEqual([{ arg: 'boardId', name: 'boardId' }]);
    });

    it('path 参数被扁平化改名时仍给出还原表（arg ≠ name）', () => {
      // body 与 path 同名 `id` → tool-mapper 给 path 参数加 `path_` 前缀
      const collisionOps = [
        makeOperation({
          operationId: 'TopicController_update',
          method: 'patch',
          path: `${API_PREFIX}/topics/{id}`,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: false,
            contentType: 'application/json',
            schema: { type: 'object', properties: { id: { type: 'string' } } },
          },
        }),
      ];
      const collisionFull = new ToolMapper().mapAll(collisionOps, FULL_FILTER);
      const index = buildUnavailableToolIndex({
        fullMappings: collisionFull,
        fullCustomTools: [],
        availableToolNames: [],
      });

      const rest = findUnavailableToolRoute(index, 'topic_controller_update')!
        .alternatives[0] as RestAlternative;

      expect(rest.pathParams).toEqual([{ arg: 'path_id', name: 'id' }]);
      expect(rest.parameters).toEqual([
        { arg: 'path_id', name: 'id', in: 'path', required: true },
        { arg: 'id', name: 'id', in: 'body', required: false },
      ]);
    });
  });

  describe('精确名与归一化', () => {
    it('归一化后的精确名命中（去控制字符 + 128 截断）', () => {
      const index = buildIndex();

      expect(findUnavailableToolRoute(index, '\u0000task_controller_update')?.toolName).toBe(
        'task_controller_update',
      );
      expect(normalizeToolName('\u0000task_controller_update')).toBe('task_controller_update');
    });

    it('不做大小写折叠 / 前缀 / 模糊匹配', () => {
      const index = buildIndex();

      expect(findUnavailableToolRoute(index, 'TASK_CONTROLLER_UPDATE')).toBeUndefined();
      expect(findUnavailableToolRoute(index, 'task_controller_updat')).toBeUndefined();
      expect(findUnavailableToolRoute(index, 'task_controller_update_extra')).toBeUndefined();
      expect(findUnavailableToolRoute(index, '')).toBeUndefined();
    });

    it('未知工具与 full 面排除项都不在索引里（不泄露管理面）', () => {
      const index = buildIndex();

      expect(findUnavailableToolRoute(index, 'nonexistent_tool')).toBeUndefined();
      expect(findUnavailableToolRoute(index, 'admin_user_controller_find_all')).toBeUndefined();
      expect([...index.keys()].some((key) => key.includes('admin'))).toBe(false);
    });
  });

  describe('full 面原始名（索引 key 归一化，展示名不归一化）', () => {
    it('控制字符：key 去掉字符，toolName / mcp-full.tool / message 保留原名', () => {
      const raw = 'import\u0000docs';
      const index = buildIndex([makeCustomTool(raw)]);
      const route = findUnavailableToolRoute(index, raw)!;

      expect([...index.keys()]).toContain('importdocs');
      expect(route.toolName).toBe(raw);
      expect(route.alternatives).toEqual([
        { surface: MCP_FULL_SURFACE, tool: raw, requiresReconnect: true },
      ]);

      const payload = JSON.parse(buildUnavailableToolResult(route, 'mcp').content[0].text) as {
        tool: string;
        message: string;
      };
      expect(payload.tool).toBe(raw);
      expect(payload.message).toContain(raw);
      // 调用名仍按归一化精确命中，但返回的展示名是原始名
      expect(findUnavailableToolRoute(index, 'importdocs')!.toolName).toBe(raw);
    });

    it('超过 128 字符：key 截断，展示名保留完整原名', () => {
      const raw = `zz_${'x'.repeat(140)}`;
      const index = buildIndex([makeCustomTool(raw)]);
      const route = findUnavailableToolRoute(index, raw)!;

      expect(normalizeToolName(raw)).toBe(raw.slice(0, 128));
      expect(normalizeToolName(raw)).not.toBe(raw);
      expect(route.toolName).toBe(raw);
      expect(route.alternatives).toEqual([
        { surface: MCP_FULL_SURFACE, tool: raw, requiresReconnect: true },
      ]);
    });

    it('不同 raw 名归一化后同 key：该 key 整体 fail-closed，两侧都不得被路由', () => {
      const sharedPrefix = 'z'.repeat(128);
      const rawLongA = `${sharedPrefix}_a`;
      const rawLongB = `${sharedPrefix}_b`;
      // 两个不同 raw 名都截断到同一个 128 字符 key
      expect(normalizeToolName(rawLongA)).toBe(sharedPrefix);
      expect(normalizeToolName(rawLongB)).toBe(sharedPrefix);

      const longIndex = buildIndex([makeCustomTool(rawLongA), makeCustomTool(rawLongB)]);
      expect(longIndex.has(sharedPrefix)).toBe(false);
      // 任一侧都不得拿到另一侧的 alternatives（fail-closed = 回旧 Tool not found）
      expect(findUnavailableToolRoute(longIndex, rawLongA)).toBeUndefined();
      expect(findUnavailableToolRoute(longIndex, rawLongB)).toBeUndefined();
      expect(findUnavailableToolRoute(longIndex, sharedPrefix)).toBeUndefined();

      // 控制字符清洗同样会与干净名相撞：同一套 fail-closed 规则
      const rawWithControl = 'import\u0000docs';
      const controlIndex = buildIndex([
        makeCustomTool(rawWithControl),
        makeCustomTool('importdocs'),
      ]);
      expect(controlIndex.has('importdocs')).toBe(false);
      expect(findUnavailableToolRoute(controlIndex, rawWithControl)).toBeUndefined();
      expect(findUnavailableToolRoute(controlIndex, 'importdocs')).toBeUndefined();
    });

    it('原子与语义跨来源碰撞也整体撤下（不是先写入者获胜）', () => {
      // 原子原始名与只差一个控制字符的语义名归一化到同一 key
      const atomicRaw = 'task_controller_update';
      const semanticRaw = `${atomicRaw}\u0000`;
      expect(normalizeToolName(semanticRaw)).toBe(atomicRaw);

      const index = buildIndex([makeCustomTool(semanticRaw)]);

      expect(index.has(atomicRaw)).toBe(false);
      expect(findUnavailableToolRoute(index, atomicRaw)).toBeUndefined();
      expect(findUnavailableToolRoute(index, semanticRaw)).toBeUndefined();
    });

    it('完全相同的 raw 名重复输入仍按既有去重（不误判为碰撞）', () => {
      const raw = 'import\u0000docs';
      const index = buildIndex([makeCustomTool(raw), makeCustomTool(raw)]);

      // 同 raw 不是碰撞：key 仍存在且仍映射到该原始名（其余原子路由不受影响）
      expect(index.has('importdocs')).toBe(true);
      expect(findUnavailableToolRoute(index, raw)?.toolName).toBe(raw);
    });
  });

  describe('错误信封（机器可读）', () => {
    it('isError:true + text 为 JSON，含 code / tool / surface / alternatives', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'task_controller_update')!;
      const result = buildUnavailableToolResult(route, 'mcp');

      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      // 错误信封不收敛为 structuredContent（与 withStructuredContent 分支 2 一致）
      expect(result.structuredContent).toBeUndefined();

      const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;
      expect(payload.code).toBe(TOOL_NOT_AVAILABLE_ON_SURFACE);
      expect(payload.tool).toBe('task_controller_update');
      expect(payload.surface).toBe('mcp');
      expect(payload.alternatives).toEqual(route.alternatives);
      expect(typeof payload.message).toBe('string');
      // reconnect 语义只属于 mcp-full：REST 是立即可用的，不能被文案暗示成也要重连
      expect(payload.message).toContain('REST alternatives work immediately');
      expect(payload.message).toContain('mcp-full alternative requires reconnecting');
    });

    it('alternatives 里没有 URL 字段（客户端配置是环境事实，不在服务端硬编码）', () => {
      const route = findUnavailableToolRoute(buildIndex(), 'import_docs')!;
      const payload = JSON.parse(
        buildUnavailableToolResult(route, 'mcp').content[0].text,
      ) as { alternatives: Array<Record<string, unknown>> };

      for (const alternative of payload.alternatives) {
        expect(alternative).not.toHaveProperty('url');
        expect(alternative).not.toHaveProperty('baseUrl');
      }
    });
  });

  /**
   * 便捷包装：在默认索引里查找（保持断言可读）
   *
   * @param name - 工具名
   * @returns 命中的路由或 undefined
   */
  function findInDefaultIndex(name: string) {
    return findUnavailableToolRoute(buildIndex(), name);
  }
});
