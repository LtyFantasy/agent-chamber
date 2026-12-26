/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 「已知但当前 MCP 暴露面不可用」的能力缺口路由（capability gap routing）
 *   - tools/call 命中缺口时给出的机器可读下一步（mcp-full / REST）
 *
 * [代码职责]
 *   - `buildUnavailableToolIndex`：用**同一批 OpenAPI operations + 真实 full profile
 *     + 实际挂载的 customTools** 装配"full 面有、本面没有"的独立索引（纯函数，无 IO）
 *   - `findUnavailableToolRoute`：只做**归一化后精确工具名**查找（不模糊、不代发）
 *   - `buildUnavailableToolResult`：产出 `isError:true` + JSON text 的错误信封
 *   - `RestAlternative.parameters`：把扁平工具参数按 `paramLocations` 还原成
 *     path / query / body 三类位置（header 不进 tool schema，故不出现）
 *
 * [权威文档]
 *   - 主文档: 线上 docs/integrations/automcp.md §4.3「双实例双入口（worker / full）」
 *   - 补充: 线上 docs/integrations/platform-mcp.md「工具面契约」
 *
 * [关键不变量]
 *   - **索引只由真实事实源派生，禁止手维护工具名单**：原子项来自
 *     `ToolMapper.mapAll(operations, fullProfileFilter)`，语义项来自 `--custom-tools`
 *     模块导出减去 full profile 的 `excludeCustomTools`。任何"把工具名写死在这里"
 *     的实现都会在下次 profile/端点变更后漂移成假承诺
 *   - **REST 的 path 直接取 OpenAPI 原始 path（本项目含 `/api/v1`），不再叠 basePath**：
 *     再拼一次 basePath 会得到 `/api/v1/api/v1/...`。证据 = `http-proxy.ts` 的
 *     basePathname 去重分支（它存在的唯一原因就是 spec path 已含前缀）
 *   - **只有 full 面真实存在、且本面确实缺席的工具才能进索引**：full profile 的
 *     `exclude`（admin / audit / monitoring / sse / backfill）因此天然不出现——
 *     不泄露管理面，也不把"哪里都没有"的工具伪造成可去 full 取
 *   - **custom tool 没有可证明的 REST 等价就只给 mcp-full**：`CustomTool` 没有声明式
 *     operation 关联，任何手写映射都是编造；REST 替代只允许来自同一 OpenAPI
 *     operation 的 `ToolMapping`
 *   - 命中与否只看归一化后的**精确**名字：归一化复用 `normalizeToolName`
 *     （去控制字符 + 128 截断），不做大小写折叠或前缀匹配——否则相邻工具
 *     （`delete_doc` / `delete_doc_route`）会被误导向
 *   - **索引 key 与对外展示名必须分开**：key 是归一化名（用于精确命中），
 *     `UnavailableToolRoute.toolName` / `McpFullAlternative.tool` / message 必须是
 *     full 面 tools/list 里的**原始名**——normalize 是上报/头注入的合法性处理，
 *     把截断或去字符后的 key 当真实工具名会给出一个客户端永远调不通的名字
 *   - **归一化 key 碰撞必须 fail-closed**：两个不同 raw 名落到同一 key（控制字符
 *     清洗 / 128 截断）时无法判定调用目标，该 key 不提供任何缺口路由（回旧
 *     `Tool not found`），禁止按"先写入者获胜"把调用者导向另一个 full 工具
 *   - REST 的位置表**只从 `mapping.paramLocations` + `inputSchema.required` 派生**：
 *     `paramLocations` 已由 tool-mapper 排除 header，`required` 复用同一 inputSchema，
 *     手写映射会在端点/profile 变更后漂移成假承诺
 *   - **本模块只读事实源，绝不进入 tools/list**：缺席工具不得借此"复活"
 *
 * [关联代码]
 *   - serve-runner.ts — 索引装配点（唯一：surface 为 worker 时才装，失败 fail-open）
 *   - server/mcp-server.ts — 消费点（tools/call 的未命中分支）
 *   - mapper/tool-mapper.ts — 原子工具映射与 profile 过滤的唯一实现
 *   - profile/custom-tool-filter.ts — `excludeCustomTools` 精确名过滤
 *   - apps/backend/config/mcp-profiles/{agent,full}.json — 两个面的真实 profile
 *
 * [持久踩坑]
 *   MCP-SURFACE-2(降级工具静默消失): worker 面裁剪过的工具在 tools/call 只回
 *     `Tool not found: X`，Agent 据此判定"平台没有这个能力"并改走 REST 手写请求
 *     或干脆放弃。安全方向: 已知缺口必须带 `TOOL_NOT_AVAILABLE_ON_SURFACE` +
 *     alternatives；但**未知名字与 full 也排除的能力必须保持旧文本**，否则错误
 *     文案本身就成了能力探测面。
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图（双入口的裁剪口径未变）
 *   □ 已核对 [关键不变量]（事实源是否仍为 operations/profile/customTools 三元）
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import type { CustomTool, ToolCallResult, ToolMapping } from '../types';
import { normalizeToolName } from './tool-context';

/**
 * 已知缺口错误的机器可读 code
 *
 * 消费方（Agent / 客户端）按此 code 分支，而不是解析自然语言；与
 * `Tool not found: X` 的纯文本旧形态是**互斥**的两种事实（未知 vs 已知但降级）。
 */
export const TOOL_NOT_AVAILABLE_ON_SURFACE = 'TOOL_NOT_AVAILABLE_ON_SURFACE';

/** full 面的 MCP 暴露面名（与 `serve-runner.PROFILE_SURFACE_MAP` 同词表） */
export const MCP_FULL_SURFACE = 'mcp-full';

/**
 * 扁平工具参数在 REST 请求里的位置（单个参数一条）
 *
 * `arg` 与 `name` 在无重名时相同；body/query/path 重名时 tool-mapper 会给 query/path
 * 加前缀（`query_` / `path_`），只有这张表能把调用参数名还原回 OpenAPI 原名。
 * header 参数不进入 tool schema（由 proxy 的 auth 处理），因此不会出现在这里。
 */
export interface RestParameterLocation {
  /** tools/call 传入的参数名（inputSchema.properties 的键） */
  arg: string;
  /** OpenAPI 原始参数名（构造 REST 请求时用它填 path/query/body） */
  name: string;
  /** 参数位置：path 填占位符、query 拼查询串、body 进 JSON 体 */
  in: 'path' | 'query' | 'body';
  /** 是否必填（来自同一工具 inputSchema 的 required 数组） */
  required: boolean;
}

/**
 * REST 替代通道
 *
 * 全部字段来自 OpenAPI operation 本身，不含服务地址：
 * - `path` 是 spec 里的原始 path（本项目含 `/api/v1` 前缀），**不再拼 basePath**
 * - `pathParams` 给出"调用参数名 → path 占位符名"的映射（扁平化可能给 path 参数加
 *   `path_` 前缀，只有这张表能还原）
 * - `requiredParams` 是该工具 inputSchema 的必填参数名（缺一个 REST 调用就不成立）
 * - `parameters` 是 `pathParams` / `requiredParams` 的**超集**：每个非 header 参数一条，
 *   带位置与必填标记。前两个字段保留是为了兼容既有消费方（同一份事实的三种投影）
 */
export interface RestAlternative {
  /** 通道标识（区分 mcp-full） */
  surface: 'rest';
  /** HTTP 方法（大写，直接可用于请求） */
  method: string;
  /** OpenAPI 原始完整 path（含 `/api/v1`），path 参数仍是占位符形态 */
  path: string;
  /** path 参数：`arg` = 调用参数名，`name` = path 占位符原名 */
  pathParams: Array<{ arg: string; name: string }>;
  /** 必填参数名（来自 inputSchema.required，顺序与声明一致） */
  requiredParams: string[];
  /**
   * 全部非 header 参数的还原表（path → query → body，组内按 arg 升序）
   *
   * 排序只为稳定输出：`paramLocations` 的键序来自 schema 构造顺序，不是契约。
   */
  parameters: RestParameterLocation[];
}

/**
 * MCP full 面替代通道
 *
 * 不携带 URL：客户端配置里的地址是环境相关事实，服务端硬编码会与部署漂移。
 * `tool` 是 full 面 tools/list 的**原始名**（不是归一化 key）；`requiresReconnect:true`
 * 是会话级事实——MCP 工具面在会话启动时定型，改 URL 后必须重开会话才会出现该工具。
 */
export interface McpFullAlternative {
  /** 通道标识 */
  surface: 'mcp-full';
  /** full 面上实际注册的工具名（与 tools/list 中的名字逐字一致） */
  tool: string;
  /** 会话必须重连才能看到该工具（恒为 true） */
  requiresReconnect: true;
}

/** 一条已知缺口的可用替代通道 */
export type SurfaceAlternative = RestAlternative | McpFullAlternative;

/** 单个已知缺口：工具名 + 可用替代通道（至少一条） */
export interface UnavailableToolRoute {
  /**
   * full 面 tools/list 的**原始工具名**（未归一化）
   *
   * 与索引 key 有意不同：key 用于精确命中（去控制字符 + 128 截断），展示名必须是
   * 客户端真正能调到的名字。超长/含控制字符的 custom tool 只有这个字段能还原。
   */
  toolName: string;
  /** 替代通道；原子工具 = [rest, mcp-full]，语义工具 = [mcp-full] */
  alternatives: SurfaceAlternative[];
}

/**
 * 已装配的缺口索引：归一化工具名 → 路由
 *
 * 归一化后发生碰撞的 key 不在映射中（fail-closed），查找未命中即回旧
 * `Tool not found`。
 */
export type UnavailableToolIndex = ReadonlyMap<string, UnavailableToolRoute>;

/**
 * 索引装配入参
 *
 * 三个字段分别对应终稿要求的三个真实事实源；刻意不接受"工具名数组"之类的
 * 派生输入，避免调用方用硬编码名单冒充事实。
 */
export interface UnavailableToolIndexInput {
  /** full profile 过滤后实际注册的原子映射（同一批 operations） */
  fullMappings: ToolMapping[];
  /** full profile 过滤后实际注册的语义工具（模块导出 − excludeCustomTools） */
  fullCustomTools: CustomTool[];
  /** 本面（worker）实际注册的工具名：原子 + 语义 */
  availableToolNames: Iterable<string>;
}

/**
 * 装配"已知但本面不可用"的索引
 *
 * 算法 = full 面工具集合 − 本面工具集合，每一项都附带它在 full 面上的真实去向。
 * 原子工具额外带 REST 通道（同一 OpenAPI operation 即证明）；语义工具只带
 * mcp-full（无声明式 operation 关联，不编造 REST）。
 *
 * 同一工具名在原子与语义两侧同时出现是不可能的（`registerCustomTools` 会在启动期
 * 拒绝完全重名），但仍以"先原子、后语义"的确定性顺序写入，保证索引与注册顺序无关；
 * **完全相同的原始名**重复输入按既有去重语义保留第一次。
 *
 * 索引 key 用归一化名（与 `findUnavailableToolRoute` 同源），而路由里保留 full 面
 * 的原始工具名。**两个不同的原始名归一化后相撞时，该 key 必须整体 fail-closed**：
 * 归一化只是查找手段，碰撞意味着无法判定调用者指的是哪个原始工具，返回任一方的
 * alternatives 都会把调用者导向另一个工具；此时该 key 不提供任何缺口路由，调用方
 * 回旧 `Tool not found`。碰撞过的 key 记入 `ambiguousKeys`，后续同名不得重新加入。
 *
 * @param input - 三个真实事实源
 * @returns 归一化工具名 → 路由的只读映射（无缺口或碰撞时为空 Map）
 */
export function buildUnavailableToolIndex(input: UnavailableToolIndexInput): UnavailableToolIndex {
  const available = new Set<string>();
  for (const name of input.availableToolNames) {
    available.add(normalizeToolName(name));
  }

  const index = new Map<string, UnavailableToolRoute>();

  /**
   * 归一化后发生过碰撞的 key
   *
   * 一旦两个不同的原始工具名落在同一 key，该 key 就无法唯一还原调用目标：保留
   * 任意一方都会误导调用者。此集合让该 key 永久缺席，也防止后续同名重新加入。
   */
  const ambiguousKeys = new Set<string>();

  /**
   * 按归一化 key 写入一条缺口路由
   *
   * 决策顺序（fail-closed 优先）：
   * 1. 已判定碰撞 / 本面已有该工具 → 不写入
   * 2. key 已存在且原始名相同 → 既有去重语义（保留第一次）
   * 3. key 已存在但原始名不同 → 删除已写路由并把 key 标记为碰撞（整体撤下）
   * 4. 其余 → 正常写入
   *
   * @param rawToolName - full 面 tools/list 的原始工具名（展示名来源）
   * @param route - 该工具的替代通道描述
   */
  const registerRoute = (rawToolName: string, route: UnavailableToolRoute): void => {
    const key = normalizeToolName(rawToolName);
    if (ambiguousKeys.has(key) || available.has(key)) {
      return;
    }

    const existing = index.get(key);
    if (existing !== undefined) {
      if (existing.toolName === rawToolName) {
        return;
      }

      // 不同原始名共享归一化 key：无法判定调用者指的是哪一个，整体撤下
      index.delete(key);
      ambiguousKeys.add(key);
      return;
    }

    index.set(key, route);
  };

  // ── 1. 原子工具：REST 替代由同一 operation 直接证明 ──
  for (const mapping of input.fullMappings) {
    const rawToolName = mapping.tool.name;
    registerRoute(rawToolName, {
      toolName: rawToolName,
      // 立即可用的 REST 在前，需要重连会话的 mcp-full 在后
      alternatives: [buildRestAlternative(mapping), buildMcpFullAlternative(rawToolName)],
    });
  }

  // ── 2. 语义工具：没有可证明的 REST 等价，只给 full ──
  for (const customTool of input.fullCustomTools) {
    const rawToolName = customTool.tool.name;
    registerRoute(rawToolName, {
      toolName: rawToolName,
      alternatives: [buildMcpFullAlternative(rawToolName)],
    });
  }

  return index;
}

/**
 * 参数位置的输出顺序（path → query → body）
 *
 * 只影响 `parameters` 的排列，不改变任何语义：消费方按 `in` 分派，顺序稳定是为了
 * 让同一份事实在日志/快照/测试里可逐字比较。
 */
const PARAM_LOCATION_RANK: Record<RestParameterLocation['in'], number> = {
  path: 0,
  query: 1,
  body: 2,
};

/**
 * 构造 REST 替代通道（纯投影，不做任何路径拼接）
 *
 * @param mapping - full 面上该工具的完整映射（含原始 operation 与参数位置表）
 * @returns 直接可用的 REST 调用描述
 */
function buildRestAlternative(mapping: ToolMapping): RestAlternative {
  const required = new Set(mapping.tool.inputSchema.required ?? []);

  // 每个非 header 参数一条：paramLocations 由 tool-mapper 产出，header 在
  // buildInputSchema 阶段就被排除（认证由 proxy 处理），因此这里不会出现 header。
  const parameters: RestParameterLocation[] = Object.entries(mapping.paramLocations)
    .map(([arg, location]) => ({
      arg,
      name: location.name,
      in: location.in,
      required: required.has(arg),
    }))
    .sort(compareParameters);

  // pathParams 是 parameters 的 path 子集，保留给既有消费方（同一份事实的窄投影）
  const pathParams = parameters
    .filter((parameter) => parameter.in === 'path')
    .map(({ arg, name }) => ({ arg, name }));

  return {
    surface: 'rest',
    method: mapping.operation.method.toUpperCase(),
    path: mapping.operation.path,
    pathParams,
    requiredParams: [...required],
    parameters,
  };
}

/**
 * 参数还原表的稳定排序（位置 → 参数名）
 *
 * @param a - 前一个参数
 * @param b - 后一个参数
 * @returns 负数 / 0 / 正数，符合 Array.prototype.sort 约定
 */
function compareParameters(a: RestParameterLocation, b: RestParameterLocation): number {
  const byLocation = PARAM_LOCATION_RANK[a.in] - PARAM_LOCATION_RANK[b.in];
  if (byLocation !== 0) {
    return byLocation;
  }

  return a.arg < b.arg ? -1 : a.arg > b.arg ? 1 : 0;
}

/**
 * 构造 mcp-full 替代通道
 *
 * @param toolName - full 面上的**原始**工具名（不是归一化 key）
 * @returns 需要重连会话才能使用的通道描述
 */
function buildMcpFullAlternative(toolName: string): McpFullAlternative {
  return {
    surface: MCP_FULL_SURFACE,
    tool: toolName,
    requiresReconnect: true,
  };
}

/**
 * 按**归一化后的精确工具名**查找缺口路由
 *
 * 归一化与上报/头注入完全同源（`normalizeToolName`）：控制字符剔除 + 128 截断，
 * 不做大小写折叠、不做前缀/模糊匹配。名字不同就是未知工具，必须回旧文本。
 * 归一化后发生碰撞的 key 已被 `buildUnavailableToolIndex` 整体撤下，因此同样
 * 查不到路由，与未知工具走同一分支。
 *
 * @param index - 已装配的缺口索引
 * @param rawToolName - tools/call 传入的原始工具名
 * @returns 命中的路由；未命中返回 undefined
 */
export function findUnavailableToolRoute(
  index: UnavailableToolIndex,
  rawToolName: string,
): UnavailableToolRoute | undefined {
  return index.get(normalizeToolName(rawToolName));
}

/**
 * 构造已知缺口的 tools/call 结果
 *
 * 契约：
 * - 仍是 `isError:true` 的**成功响应**（JSON-RPC result，不是 -32603）——
 *   与未知工具、参数校验错误同一层，调用链无需改错误处理
 * - 机器可读载荷放 `content[0].text` 的 JSON（错误信封按既有约定不收敛为
 *   structuredContent，见 `mcp-server.withStructuredContent` 分支 2）
 * - 只描述**该工具在 full 面上的真实去向**，不含 URL、不含其它能力清单
 *
 * @param route - 命中的缺口路由
 * @param surface - 本次调用所在面（`mcp` / `unknown`），用于让消费方确认上下文
 * @returns isError 错误信封（text 为 JSON）
 */
export function buildUnavailableToolResult(
  route: UnavailableToolRoute,
  surface: string,
): ToolCallResult {
  const payload = {
    code: TOOL_NOT_AVAILABLE_ON_SURFACE,
    message:
      `Tool "${route.toolName}" is known to this deployment but is not exposed on the ` +
      `"${surface}" MCP surface. Use one of the alternatives below: REST alternatives ` +
      'work immediately; the mcp-full alternative requires reconnecting a session pointed ' +
      'at that surface before tools/list exposes it.',
    tool: route.toolName,
    surface,
    alternatives: route.alternatives,
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  };
}
