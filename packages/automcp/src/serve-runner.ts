/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - serve 命令启动管线：spec → profile 过滤 → tools 映射 → Express + HttpProxy + McpServer
 *   - 接口调用频率统计的暴露面（surface）解析点：MCP 实例身份 `mcp` / `mcp-full` / `unknown`
 *
 * [代码职责]
 *   - 解析启动参数（spec / 认证 / profile）→ 组装依赖 → 注册 tools → 启动
 *   - `resolveSurface()`：按 `MCP_SURFACE` env > `--surface` > profile 名映射 > `'unknown'`
 *     决定本实例的 surface，并交给 McpServer（进入 ALS 上下文 + 上报载荷）
 *   - `attachUnavailableToolRouting()`：**仅 worker 面**用同一批 operations + 真实
 *     full profile + 实际 customTools 装配"已知但本面不可用"索引；失败只 WARN（fail-open），
 *     语义侧过滤失败不拖垮已成功的原子路由
 *   - `resolveFullProfilePath()`：自定义 `--profile-path` 只认同目录 `full.json`
 *     （缺失即抛错 → 外层 fail-open），内置 `--profile` 仍走既有搜索目录
 *
 * [权威文档]
 *   - 主文档: docs/api-definition.md §Usage Stats — surface 词表与合法取名源
 *   - 补充: docs/architecture.md §automcp — 双实例（8745 worker / 8746 full）
 *   - 补充: 线上 docs/integrations/automcp.md §4.3 — 双入口与降级路由
 *
 * [关键不变量]
 *   - **surface 的取名源禁用 profile JSON 的 `name` 字段**：那是人类可读标签
 *     （实值如 "Platform Agent (Worker)"），不是实例标识——用它会让全部流量落
 *     `unknown`，而聚合表没有明细可回填。合法源只有：MCP_SURFACE / --surface /
 *     文件名（`--profile <name>` 的字面值，或 `--profile-path` 的 basename 剥 `.json`）
 *   - surface 必须是后端封闭词表内的值（不含 `''`——空串语义是"非 MCP 流量"）。
 *     非法显式输入终局归 `'unknown'`（不回落下一个源）：后端 DTO 是严格制，
 *     发出非法值 = 该行 400 → 计数永久丢失
 *   - profile 文件名按**字面值**映射，不读文件内容（解析因此不依赖 IO）
 *   - **能力缺口索引只在 surface === 'mcp'（worker）时装配**：full 面自己就是完整面，
 *     unknown 面无法承诺"这是降级"；装配失败必须 fail-open，绝不阻断启动
 *   - **fail-open 的粒度必须与事实源一致**：full profile / OpenAPI→原子映射失败 =
 *     整体缺席；仅 customTools 过滤失败 = 只丢语义路由。把后者升级成整体失败会因一个
 *     可选模块的配置错误丢掉确定可证的 REST 替代
 *   - **自定义 profile 目录不得回落 cwd 搜索**：`--profile-path` 已把事实源钉在某个
 *     目录，兄弟 `full.json` 缺失时回落到 cwd 会读到无关部署的 profile，产出错误路由
 *   - **full 面的过滤口径只取 full profile**，不与 worker 的 CLI `--include/--exclude`
 *     合并：worker 的临时收窄会把真正的缺口静默漏报
 *
 * [关联代码]
 *   - cli.ts — `--profile` / `--profile-path` / `--surface` 参数入口（env 由进程提供）
 *   - server/mcp-server.ts — surface 的消费方（ALS 上下文 + 上报载荷）
 *   - server/json-body.ts — JSON 请求体上限与 UTF-8 严格校验的唯一实现
 *
 * [持久踩坑]
 *   MCP-BODY-1(express.json 默认 100kb 卡死大文档 upsert, 须显式 limit):
 *     2026-08-15 实锤（backlog f4fe0a59）——裸 express.json() 默认 100kb，
 *     113KB 文档 upsert_doc 经 MCP 通道 413；backend main.ts 是 5mb，两侧必须对齐语义。
 *     修复 = 显式 10mb（现由 server/json-body.ts `JSON_BODY_LIMIT` 单源提供，
 *     与 backend common/bootstrap/json-body.ts 同契约；改上限必须两侧同批）。
 *   MCP-SURFACE-1(profile name 误用): 拿 profile JSON 的 `name` 当实例标识会全落
 *     unknown，事后不可回填。安全方向: 只用文件名/字面值，单测用仓库真实 profile
 *     文件断言"name 字段与解析结果无关"。
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面（取名源是否仍不含 profile name）
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import express from 'express';
import path from 'path';
import { existsSync } from 'fs';
import type { Application } from 'express';
import { OpenApiParser } from './parser/openapi-parser';
import { ToolMapper } from './mapper/tool-mapper';
import { McpServer } from './server/mcp-server';
import { createJsonBodyParser, jsonBodyErrorHandler } from './server/json-body';
import { HttpProxy } from './proxy/http-proxy';
import { loadProfile, resolveProfilePath } from './profile/profile-loader';
import { filterCustomTools } from './profile/custom-tool-filter';
import { buildUnavailableToolIndex } from './server/surface-routing';
import type {
  ServeOptions,
  AuthConfig,
  ToolFilterOptions,
  ToolProfile,
  CustomTool,
  CustomToolsModule,
  ParsedOperation,
  ToolMapping,
} from './types';

/**
 * Serve 命令执行结果
 */
export interface ServeResult {
  /** 服务器访问 URL */
  url: string;
  /** 注册的 tool 数量（自动映射 + 过滤后实际注册的 custom tools） */
  toolCount: number;
  /**
   * 被 profile `excludeCustomTools` 排除的 custom tool 数量
   *
   * 单独返回而不是只体现在 toolCount 差额里：降级是**显式策略**，运维日志/测试
   * 需要能区分"模块本来就少"与"被 profile 排除了 N 个"。
   */
  customToolsExcluded: number;
  /**
   * 装配进「已知但本面不可用」索引的工具数（0 = 未启用或装配失败）
   *
   * worker 面才有值；full 面与 unknown 面恒 0。运维日志需要能区分
   * "索引为空（全量可用）"与"索引装配失败回退旧文案"——后者会打 WARN。
   */
  unavailableToolRoutes: number;
  /** Express 应用实例（供测试使用） */
  app: Application;
  /** 停止服务器的回调 */
  stop: () => Promise<void>;
}

/**
 * profile 名字面值 → surface 词表映射（D4c）
 *
 * 键 = 部署时实际使用的 profile 文件名（`--profile agent` 或
 * `--profile-path …/agent.json`）；值 = 后端封闭词表内的 surface。
 * 新增 MCP 实例时在此补一行，并同步 systemd 的启动参数。
 */
const PROFILE_SURFACE_MAP = new Map<string, string>([
  ['agent', 'mcp'],
  ['full', 'mcp-full'],
]);

/** automcp 可发出的 surface（后端词表去掉 `''`——空串语义是"非 MCP 流量"） */
const EMITTABLE_SURFACE_VALUES: readonly string[] = ['mcp', 'mcp-full', 'unknown'];

/** 无法判定时的终局 surface（词表内合法值：MCP 但暴露面不明） */
const SURFACE_UNKNOWN = 'unknown';

/** worker 面（能力缺口路由只在它上面开启） */
const WORKER_SURFACE = 'mcp';

/** full 面 profile 的文件名字面值（`--profile full` 或 `<dir>/full.json`） */
const FULL_PROFILE_NAME = 'full';

/**
 * 解析本实例的 MCP 暴露面（D4c）
 *
 * 优先级：`MCP_SURFACE` env > `--surface` > profile 名映射 > `'unknown'`。
 * 前两级是操作者的显式声明；profile 名是兜底推断——取**文件名**而不是 profile JSON
 * 里的 `name` 字段（后者是人类可读标签，实值如 "Platform Agent (Worker)"，
 * 拿它当实例标识会让全量流量落 unknown）。
 *
 * @param options - serve 选项（只读 `surface` / `profile` / `profilePath`）
 * @param env - 环境变量来源（默认 process.env；可注入以便单测）
 * @returns 后端词表内的 surface 值
 */
export function resolveSurface(
  options: Pick<ServeOptions, 'surface' | 'profile' | 'profilePath'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = normalizeExplicitSurface(env.MCP_SURFACE);
  if (fromEnv !== undefined) {
    return fromEnv;
  }

  const fromCli = normalizeExplicitSurface(options.surface);
  if (fromCli !== undefined) {
    return fromCli;
  }

  const profileName = resolveProfileName(options);
  const mapped = profileName === undefined ? undefined : PROFILE_SURFACE_MAP.get(profileName);

  return mapped ?? SURFACE_UNKNOWN;
}

/**
 * 归一化显式声明的 surface（`MCP_SURFACE` env / `--surface`）
 *
 * 非法值（不在词表内）终局归 `'unknown'` 而非回落下一个源：操作者明明写了值，
 * 却被静默替换成另一个源的推断结果，比"归为 unknown"更难排查；且后端 DTO 是严格制，
 * 非法值一旦发出，该行计数直接 400 丢失。
 *
 * @param raw - 原始字符串（可能 undefined / 空白 / 大小写不一）
 * @returns 词表内的值；未提供时返回 undefined（表示"继续看下一个源"）
 */
function normalizeExplicitSurface(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') {
    return undefined;
  }

  return EMITTABLE_SURFACE_VALUES.includes(trimmed) ? trimmed : SURFACE_UNKNOWN;
}

/**
 * 提取 profile 名字面值（surface 推断用）
 *
 * 优先级与 `loadProfileForServe` 一致：`--profile-path` 的 basename（剥 `.json`）
 * 优先于 `--profile` 的字面值。**不读文件内容**——surface 解析因此不依赖 IO。
 *
 * @param options - serve 选项（只读 profile 相关两个字段）
 * @returns 归一化（小写）后的 profile 名；两者都未提供时 undefined
 */
function resolveProfileName(
  options: Pick<ServeOptions, 'profile' | 'profilePath'>,
): string | undefined {
  if (options.profilePath !== undefined && options.profilePath !== '') {
    return path.basename(options.profilePath, '.json').toLowerCase();
  }

  if (options.profile !== undefined && options.profile !== '') {
    return options.profile.toLowerCase();
  }

  return undefined;
}

/**
 * 解析 full 面 profile 的路径（能力缺口索引的事实源之一）
 *
 * 两种模式，**刻意不互相回退**：
 * 1. `--profile-path` 已给定 → 只接受**同目录的 full.json**（自定义 profile 目录的
 *    约定布局）。兄弟文件缺失直接抛错，由调用方 fail-open——绝不回落到 cwd 搜索，
 *    否则会把机器上无关的默认 full profile 当成本目录的"完整面"事实源
 * 2. 未给 `--profile-path`（生产 worker 用 `--profile agent`）→ 沿用既有
 *    `resolveProfilePath` 的搜索目录找 `full.json`
 *
 * 抛错不会阻断启动：`attachUnavailableToolRouting` 捕获后只 WARN，索引退化回旧文案。
 *
 * @param options - serve 选项（只读 profile / profilePath）
 * @param cwd - 相对 profilePath 的解析根与标准搜索根（默认 process.cwd；可注入以便单测，不 chdir）
 * @returns full profile 的绝对路径
 * @throws 自定义目录缺兄弟 full.json，或标准搜索目录全部缺失时抛出
 */
export function resolveFullProfilePath(
  options: Pick<ServeOptions, 'profile' | 'profilePath'>,
  cwd: string = process.cwd(),
): string {
  if (options.profilePath !== undefined && options.profilePath !== '') {
    const sibling = path.resolve(
      path.dirname(path.resolve(cwd, options.profilePath)),
      `${FULL_PROFILE_NAME}.json`,
    );
    if (!existsSync(sibling)) {
      throw new Error(
        `Full profile not found next to custom profile "${options.profilePath}": ` +
          `expected "${sibling}". A custom --profile-path directory must contain full.json; ` +
          'falling back to the cwd profile search could pick an unrelated profile.',
      );
    }
    return sibling;
  }

  return resolveProfilePath(FULL_PROFILE_NAME, cwd);
}

/**
 * 执行 serve 命令的完整 pipeline
 *
 * 1. 解析 OpenAPI spec
 * 2. 映射为 MCP tools（应用过滤规则）
 * 3. 创建 Express app + HTTP Proxy + MCP Server
 * 4. 注册 tools 并启动服务器
 *
 * @param options - CLI serve 选项（已解析并转换类型）
 * @returns 服务器启动结果
 * @throws 当 spec 解析失败、base-url 无效或端口冲突时抛出错误
 */
export async function runServe(options: ServeOptions): Promise<ServeResult> {
  // ─── 1. 解析 spec ───
  const parser = new OpenApiParser(options.spec);
  const operations = await parser.parse();

  // ─── 2. 加载 profile 并构建过滤选项 ───
  const profile = await loadProfileForServe(options);
  const filter = buildFilterOptions(options, profile);

  // ─── 3. 映射 tools ───
  const mapper = new ToolMapper();
  const mappings = mapper.mapAll(operations, filter);

  // ─── 4. 创建依赖 ───
  const app = express();
  // JSON 请求体：上限 10mb + 强制 UTF-8（RFC 8259 §8.1），唯一实现在
  // server/json-body.ts（MCP-BODY-1：默认 100kb 会拒绝大文档 upsert；与后端
  // common/bootstrap/json-body.ts 同契约，两侧不得单边放宽）。
  // 错误处理器必须紧跟 parser：本包没有 Nest 全局过滤器，编码错误在此直接回
  // JSON-RPC 信封（400 invalid_utf8 / 415 unsupported_charset）。
  app.use(createJsonBodyParser());
  app.use(jsonBodyErrorHandler());

  const auth = buildAuthConfig(options);
  const proxy = new HttpProxy(options.baseUrl, auth);
  // surface 解析一次后全程不变（D4c）：进 ALS 上下文 → 两头与上报载荷都取自它。
  // 认证显式注入 server：启动不带 --custom-tools 时没有任何人会调 registerCustomTools
  // （带该参数时它写的是同一字段，见步骤 6——所以本调用不能省），
  // 不注入则 fallbackAuth 恒 undefined → invocation 上报因无凭据被整片跳过。
  const surface = resolveSurface(options);
  const server = new McpServer(
    app,
    options.port,
    proxy,
    options.basePath,
    options.baseUrl,
    surface,
  );
  server.setFallbackAuth(auth);

  // ─── 5. 注册并启动 ───
  server.registerTools(mappings);

  // ─── 6. 加载 custom tools（可选）───
  let customToolCount = 0;
  let customToolsExcluded = 0;
  /** 已加载的 custom tools 模块（能力缺口索引复用同一份导出，不重复 import） */
  let customToolsModule: CustomToolsModule | undefined;
  /** 本面实际注册的语义工具名（缺口索引的「本面已有」侧） */
  let registeredCustomToolNames: string[] = [];
  // profile 声明的排除表（供"未挂 custom tools"的 WARN 分支使用；避免窄化失败）
  const declaredExcludes = profile?.excludeCustomTools ?? [];
  if (options.customTools !== undefined && options.customTools !== '') {
    customToolsModule = await loadCustomToolsModule(options.customTools);
    // 语义工具降级：profile 的 excludeCustomTools 在注册前生效（未知名直接抛错）。
    // 必须在 registerCustomTools 之前——注册后再删会让 mcp-server 的重名校验与
    // tools/list 顺序都依赖调用时序，且失败时已产生半注册状态。
    const customTools = filterCustomTools(customToolsModule.customTools, declaredExcludes);
    customToolsExcluded = customToolsModule.customTools.length - customTools.length;
    server.registerCustomTools(customTools, auth);
    customToolCount = customTools.length;
    registeredCustomToolNames = customTools.map((ct) => ct.tool.name);
  } else if (declaredExcludes.length > 0) {
    // 静默失效是配置事故的温床：profile 声明了降级意图，但本实例没挂 custom tools 模块，
    // 排除表完全不起作用（也没有任何工具可被排除）。打 WARN 让运维看到"配置未生效"，
    // 与 custom-tool-filter 的关键不变量（排除必须可验证）对齐；不 throw——
    // 不带 custom tools 的实例本身可能是合法用法（例如只暴露原子工具的定制实例）。
    // console 在本包被 lint 禁用（no-console）；此处与 usage-reporter、
    // warnUnavailableRouting 同一处置——告警要进 systemd journal。
    // eslint-disable-next-line no-console
    console.warn(
      `[automcp] WARNING: profile declares ${declaredExcludes.length} excludeCustomTools entr(ies) ` +
        'but --custom-tools is not set; the exclusion is inert',
    );
  }

  // ─── 7. 能力缺口路由（仅 worker 面；装配失败 fail-open）───
  // 只在 worker 面开启：full 面自己就是"完整面"，unknown 面无法承诺"这是降级"。
  const unavailableToolRoutes =
    surface === WORKER_SURFACE
      ? await attachUnavailableToolRouting({
          options,
          operations,
          registeredAtomicToolNames: mappings.map((m) => m.tool.name),
          registeredCustomToolNames,
          customToolsModule,
          server,
        })
      : 0;

  const url = await server.start();

  // custom tools 计入总数，日志分行打印以区分来源
  const toolCount = mappings.length + customToolCount;

  return {
    url,
    toolCount,
    customToolsExcluded,
    unavailableToolRoutes,
    app,
    stop: () => server.stop(),
  };
}

/**
 * 装配并注册「已知但 worker 面不可用」的能力缺口索引（fail-open）
 *
 * 三个事实源都是**本进程已经掌握的真实数据**，不做第二份名单：
 * - 原子侧：同一批 `operations` + 真实 full profile 过滤后的 `ToolMapper.mapAll`
 * - 语义侧：`--custom-tools` 模块的真实导出减去 full profile 的 `excludeCustomTools`
 * - 本面已有：步骤 5/6 实际注册的工具名
 *
 * 失败粒度是分级的（越靠前越致命）：
 * - full profile 缺失/非法、OpenAPI→原子映射失败 → 整个索引缺席（WARN，返回 0），
 *   未命中分支与历史逐字一致（`Tool not found: X`）
 * - 仅语义侧过滤失败（full profile 的 `excludeCustomTools` 与模块导出对不上）→
 *   只丢弃语义路由（WARN），已成功构建的原子路由照常注册——否则一个可选模块的
 *   配置错误会把确定能证明的 REST 替代一起拖没
 *
 * 无论哪种失败都不阻断启动：**索引是增强，不是启动前提**。
 *
 * @param params - 装配所需的本进程事实
 * @returns 索引条目数（0 = 原子侧失败或全量可用）
 */
async function attachUnavailableToolRouting(params: {
  options: ServeOptions;
  operations: ParsedOperation[];
  registeredAtomicToolNames: string[];
  registeredCustomToolNames: string[];
  customToolsModule?: CustomToolsModule;
  server: McpServer;
}): Promise<number> {
  let fullProfile: ToolProfile;
  let fullMappings: ToolMapping[];

  try {
    fullProfile = await loadProfile(resolveFullProfilePath(params.options));
    fullMappings = new ToolMapper().mapAll(params.operations, buildProfileFilter(fullProfile));
  } catch (error) {
    warnUnavailableRouting(
      'index unavailable',
      error,
      'tools/call keeps the plain "Tool not found" text',
    );
    return 0;
  }

  try {
    const index = buildUnavailableToolIndex({
      fullMappings,
      fullCustomTools: resolveFullCustomTools(params.customToolsModule, fullProfile),
      availableToolNames: [
        ...params.registeredAtomicToolNames,
        ...params.registeredCustomToolNames,
      ],
    });

    params.server.registerUnavailableToolRoutes(index);
    return index.size;
  } catch (error) {
    // 索引构建/注册都是纯内存动作；理论上不会失败，但索引整体是可选增强，
    // 任何意外都不能让已经走到这里的 MCP 启动失败。
    warnUnavailableRouting(
      'index build failed',
      error,
      'tools/call keeps the plain "Tool not found" text',
    );
    return 0;
  }
}

/**
 * 解析 full 面的语义工具集合（失败只降级语义路由）
 *
 * full profile 的 `excludeCustomTools` 是给完整 platform-mcp 模块写的排除表；定制实例
 * 可能只挂一个子集模块，此时 `filterCustomTools` 会因"排除项不存在"抛错。语义工具
 * 没有可证明的 REST 等价，缺了它只少一条 mcp-full 路由；原子路由的事实源（OpenAPI +
 * full profile）与这个错误无关，必须继续注册。
 *
 * @param module - 已加载的 custom tools 模块（未挂载时为 undefined）
 * @param fullProfile - 已成功加载的 full profile
 * @returns full 面的语义工具；过滤失败时为空数组
 */
function resolveFullCustomTools(
  module: CustomToolsModule | undefined,
  fullProfile: ToolProfile,
): CustomTool[] {
  if (module === undefined) {
    return [];
  }

  try {
    return filterCustomTools(module.customTools, fullProfile.excludeCustomTools);
  } catch (error) {
    warnUnavailableRouting('semantic routes unavailable', error, 'atomic routes stay registered');
    return [];
  }
}

/**
 * 能力缺口索引的 fail-open 告警出口
 *
 * 统一前缀与后果说明，便于运维检索；**永不抛出**——调用方已经处在"索引可选"的语境。
 *
 * @param reason - 失败环节（索引整体 / 语义侧）
 * @param error - 原始错误（消息进日志，便于对账 profile 路径或排除表）
 * @param consequence - 对调用方可见的后果（明确退化到哪一层）
 */
function warnUnavailableRouting(reason: string, error: unknown, consequence: string): void {
  const message = error instanceof Error ? error.message : String(error);
  // console 在本包被 lint 禁用（no-console），此处与 usage-reporter 的告警同一处置。
  // eslint-disable-next-line no-console
  console.warn(`[automcp] WARNING: degraded-tool routing ${reason} (${message}); ${consequence}`);
}

/**
 * 从**单个 profile** 构建过滤选项（能力缺口索引的 full 面口径）
 *
 * 与 `buildFilterOptions` 的差异：这里**不并入 CLI 参数**。worker 进程可能带
 * `--exclude` 之类的临时收窄，混进 full 面会把"worker 临时关掉"误判成"full 也没有"，
 * 于是真正的缺口被静默漏报。full 面的事实只能由 full profile 自己决定。
 *
 * @param profile - 已加载的 full profile
 * @returns 过滤选项；profile 三项皆空时 undefined（= 不过滤）
 */
function buildProfileFilter(profile: ToolProfile): ToolFilterOptions | undefined {
  if (
    profile.tags === undefined &&
    profile.include === undefined &&
    (profile.exclude === undefined || profile.exclude.length === 0)
  ) {
    return undefined;
  }

  return {
    tags: profile.tags,
    include: profile.include,
    exclude: profile.exclude,
  };
}

/**
 * 根据 serve 选项加载 profile
 *
 * 优先级：--profile-path > --profile。两者都未提供时返回 undefined。
 */
async function loadProfileForServe(options: ServeOptions): Promise<ToolProfile | undefined> {
  if (options.profilePath) {
    return loadProfile(options.profilePath);
  }

  if (options.profile) {
    const resolved = resolveProfilePath(options.profile);
    return loadProfile(resolved);
  }

  return undefined;
}

/**
 * 从 ServeOptions 与 profile 构建 ToolFilterOptions
 *
 * 合并规则：
 * - tags：CLI 显式传入则优先，否则使用 profile.tags
 * - include：CLI 显式传入则优先，否则使用 profile.include
 * - exclude：CLI 与 profile 的 exclude 取并集（两者都能排除更多 tools）
 *
 * 仅当最终 tags / include / exclude 任一存在时才返回 filter 对象。
 */
function buildFilterOptions(
  options: ServeOptions,
  profile?: ToolProfile,
): ToolFilterOptions | undefined {
  const tags = options.tags ?? profile?.tags;
  const include = options.include ?? profile?.include;

  const cliExclude = options.exclude ?? [];
  const profileExclude = profile?.exclude ?? [];
  const exclude =
    cliExclude.length > 0 || profileExclude.length > 0
      ? [...new Set([...profileExclude, ...cliExclude])]
      : undefined;

  if (
    tags === undefined &&
    include === undefined &&
    (exclude === undefined || exclude.length === 0)
  ) {
    return undefined;
  }

  return {
    tags,
    include,
    exclude,
  };
}

/**
 * 从 ServeOptions 构建 AuthConfig
 *
 * 优先级：apiKey > bearerToken。两者皆无时返回 undefined。
 */
function buildAuthConfig(options: ServeOptions): AuthConfig | undefined {
  if (options.apiKey !== undefined && options.apiKey !== '') {
    return { type: 'apiKey', apiKey: options.apiKey };
  }

  if (options.bearerToken !== undefined && options.bearerToken !== '') {
    return { type: 'bearer', bearerToken: options.bearerToken };
  }

  return undefined;
}

/**
 * 动态加载 custom tools 模块并校验导出形状
 *
 * 相对路径按 process.cwd() resolve。校验规则：
 * - 模块须导出 `customTools` 数组
 * - 数组每项须包含 `tool.name`、`tool.inputSchema`、`handler`（函数）
 *
 * @param modulePath - 模块文件绝对/相对路径或包名
 * @returns 校验通过的 CustomToolsModule
 * @throws 模块不存在、导出形状非法时抛出明确错误
 */
async function loadCustomToolsModule(modulePath: string): Promise<CustomToolsModule> {
  // 相对路径按 process.cwd() resolve
  const resolvedPath = path.isAbsolute(modulePath)
    ? modulePath
    : path.resolve(process.cwd(), modulePath);

  let raw: unknown;
  try {
    raw = await import(resolvedPath);
  } catch (importError) {
    const message = importError instanceof Error ? importError.message : String(importError);
    throw new Error(`Failed to load custom tools module "${resolvedPath}": ${message}`);
  }

  if (raw === null || typeof raw !== 'object') {
    throw new Error(`Custom tools module "${resolvedPath}" must export an object`);
  }

  const mod = raw as Record<string, unknown>;

  if (!Array.isArray(mod.customTools)) {
    throw new Error(`Custom tools module "${resolvedPath}" must export "customTools" as an array`);
  }

  const tools = mod.customTools as unknown[];

  for (let i = 0; i < tools.length; i++) {
    const item = tools[i] as Record<string, unknown> | null | undefined;
    if (item === null || typeof item !== 'object') {
      throw new Error(`customTools[${i}] in module "${resolvedPath}" must be an object`);
    }

    const tool = item.tool as Record<string, unknown> | undefined;
    if (tool === undefined || tool === null || typeof tool !== 'object') {
      throw new Error(`customTools[${i}] in module "${resolvedPath}" is missing "tool" definition`);
    }

    if (typeof tool.name !== 'string' || tool.name === '') {
      throw new Error(
        `customTools[${i}] in module "${resolvedPath}" must have a non-empty "tool.name"`,
      );
    }

    if (tool.inputSchema === undefined || tool.inputSchema === null) {
      throw new Error(
        `customTools[${i}] "${String(tool.name)}" in module "${resolvedPath}" is missing "tool.inputSchema"`,
      );
    }

    if (typeof item.handler !== 'function') {
      throw new Error(
        `customTools[${i}] "${String(tool.name)}" in module "${resolvedPath}" must have a "handler" function`,
      );
    }
  }

  return mod as unknown as CustomToolsModule;
}
