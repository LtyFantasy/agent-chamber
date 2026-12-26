/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - MCP JSON-RPC over HTTP 服务器（initialize / tools/list / tools/call）
 *   - 接口调用频率统计的 MCP 侧采集点（上下文建立 + invocation 上报）
 *
 * [代码职责]
 *   - 手工 JSON-RPC 分发（不依赖 @modelcontextprotocol/sdk）+ MCP client 认证解析
 *   - `handleToolsCall` = tools/call 的**唯一出口**：structuredContent 归一化、
 *     ALS 上下文建立（toolName / surface）、每次调用恰好一次 fire-and-forget 上报
 *   - `fallbackAuth`（server 默认认证）与 `extractClientAuth`（client 头透传）共同
 *     决定生效凭据，也决定上报走哪条凭据、是否标 viaFallbackAuth
 *   - tools/call 入参白名单校验（`validateToolArguments`）——映射工具与 custom tool
 *     同一口径，未知键 fail-closed
 *   - 未命中分支的**能力缺口路由**：worker 面被 profile 裁剪的已知工具返回
 *     `TOOL_NOT_AVAILABLE_ON_SURFACE` + alternatives（索引见 server/surface-routing.ts）
 *
 * [权威文档]
 *   - 主文档: docs/api-definition.md §Usage Stats — 上报契约 + 统计口径专章
 *   - 补充: docs/architecture.md §automcp — MCP 通道在链路中的位置
 *   - 补充: docs/integrations/automcp.md §5.2 — 内容格式、对象根包装与错误保真
 *   - 补充: docs/integrations/automcp.md §9.1 — JSON-RPC 错误码与写入边界
 *
 * [关键不变量]
 *   - **上报在 `handleToolsCall` 整层包裹，四个出口恰好一次**（自动映射 / custom /
 *     tool-not-found / 两个 pre-name 出口）；`executeToolCall` 内部不得再包一层——
 *     重复上报 = 计数翻倍且不报错，属静默数据污染
 *   - **无凭据不上报**（clientAuth 与 fallbackAuth 皆空）：未认证调用在 REST 与上报
 *     两条通道均不可见，这是刻意的口径代价（文档口径专章）
 *   - `viaFallbackAuth = clientAuth 缺失且存在服务端默认认证`：后端据此落
 *     actor_type='system'（共享 --api-key 时 distinctActors 失真，此标记是其过滤器）
 *   - 上报失败绝不影响工具响应（fail-open，实现见 usage-reporter）
 *   - tools/call 的内容格式只由 Mcp-Content-Format 决定，缺省完整 text；协议版本
 *     不代表应用消费能力。显式 structured 才启用对象根 SC，非对象 JSON 包 {result:value}
 *   - handler 自填 SC 同样归一化；去重按包装前完整 JSON 深等价，不能丢独立内容
 *   - isError 始终无损 text 化（含 SC-only），不得只删字段或把错误文字替换成占位
 *   - **tools/call 的 arguments 只接受 inputSchema.properties 声明的键**（fail-closed）：
 *     未知键 → isError 结果且**不发上游请求**；properties 缺失/为空即"无参工具"。
 *     理由——请求按 paramLocations 逐名装配，未声明键会被静默丢弃（"看似成功、
 *     输入被吃掉"）；REST 侧 ValidationPipe 的 forbidNonWhitelisted 是同一语义
 *   - **唯一例外是 `additionalProperties: true`**（作者显式 opt-in 自由参数）：
 *     运行时整条键校验跳过、注册期不覆盖成 false。不得把该例外删掉"统一收紧"——
 *     那是破坏 author 声明的合同
 *   - advertised schema 与运行时校验必须说同一件事：映射工具的
 *     additionalProperties:false 由 tool-mapper 产出；custom tool 由
 *     `registerCustomTools` **仅在作者未声明时**补 false（且构造新对象，不改写调用方的
 *     schema——同一模块可能被多个 server 实例挂载）
 *   - **缺口索引绝不参与 tools/list**，且只对"确实注册在 full 面、本面确实缺席"的名字
 *     生效（未知名字与 full 也排除的管理能力必须保持旧 `Tool not found` 文案）
 *
 * [关联代码]
 *   - server/tool-context.ts — ALS 上下文与头名常量的单一定义点
 *   - server/usage-reporter.ts — 上报发送（本文件只做认证解析与出口挂载）
 *   - proxy/http-proxy.ts — 原子映射工具执行 + 头注入点 ①
 *   - mapper/tool-mapper.ts — 映射工具 inputSchema 产出（含 additionalProperties:false）
 *   - packages/platform-mcp/src/tools/* — custom tool handler；只允许读取 schema 声明的键
 *
 * [持久踩坑]
 *   - MCP-ARG-1(未知参数静默丢弃): memory_controller_nominate 误传 `content`（正确键
 *     `contentOverride`），键被静默丢弃、记忆建成但正文为空。安全方向：保持未知键
 *     fail-closed 并给出合法键清单，禁止回退成"原样透传"
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面（四出口是否仍恰好上报一次）
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import type { Application, Request, Response } from 'express';
import type {
  JsonRpcRequest,
  JsonRpcResponse,
  JSONSchema,
  ToolMapping,
  ToolCallParams,
  InitializeResult,
  ToolListResult,
  ToolCallResult,
  AuthConfig,
  CustomTool,
  CustomToolContext,
} from '../types';
import { HttpProxy } from '../proxy/http-proxy';
import { INVALID_TOOL_NAME, normalizeToolName, runWithToolContext } from './tool-context';
import { reportToolInvocation } from './usage-reporter';
import {
  buildUnavailableToolResult,
  findUnavailableToolRoute,
  type UnavailableToolIndex,
} from './surface-routing';
import {
  negotiateProtocolVersion,
  resolveToolResultMode,
  type ToolResultMode,
} from './protocol-version';

/**
 * 未声明参数的去向（决定报错文案里"此前会怎样"的分支）
 *
 * - `'upstream-request'`：自动映射工具——请求按 paramLocations 逐名装配，未声明的键
 *   根本不进 REST 请求
 * - `'tool-handler'`：custom tool——原始 arguments 原样进 handler，但 handler 只读
 *   声明过的键，其余键被忽略
 *
 * 两者的事故形态相同（"看似成功、输入被吃掉"），机制不同，文案不能混用。
 */
type ToolArgumentConsumer = 'upstream-request' | 'tool-handler';

/**
 * 错误文案里最多列出的未知键个数
 *
 * 超过则折叠为 `… and N more`：一轮误传十几个键（如整段 DSL 被当参数塞进来）时，
 * 完整清单会淹没"合法键"提示本身。
 */
const MAX_LISTED_UNKNOWN_ARGS = 10;

/** 响应出错只中断当前未完成的传输，避免误伤已正常结束的 keep-alive 连接。 */
function abortResponse(res: Response): void {
  if (!res.destroyed && !res.closed && !res.writableEnded) {
    res.destroy();
  }
}

/** 工具执行期间客户端可能断开。已提交的部分响应只能中断，不能补写第二个信封。 */
function canSendJson(res: Response): boolean {
  return (
    !res.headersSent &&
    !res.writableEnded &&
    !res.closed &&
    !res.destroyed &&
    res.writable &&
    !res.socket?.destroyed
  );
}

/**
 * 解析完整 JSON 值，包含数组、scalar 与 null；undefined 仅表示非 JSON。
 * @param text - 原始文本（成功时仍保留原字节供 text 模式使用）
 * @returns JSON 原值，解析失败时 undefined
 */
function tryParseStructuredContent(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 将合法 JSON 数字 token 化为精确十进制比较键，不展开指数对应的幂。
 * @param token - 已由 JSON 语法验证的数字，或 Number 的 JSON 序列化结果
 * @returns 去掉系数前导/尾零并调整指数的比较键；全零直接归 0
 */
function decimalValueKey(token: string): string {
  const [significand, exponent = '0'] = token.toLowerCase().split('e');
  const negative = significand.startsWith('-');
  const [integer, fraction = ''] = (negative ? significand.slice(1) : significand).split('.');
  const digits = (integer + fraction).replace(/^0+/, '');
  if (digits === '') return '0';
  const coefficient = digits.replace(/0+$/, '');
  /** BigInt 只计算指数偏移，不构造巨大十进制数；长度相对于输入是线性的。 */
  const scale =
    BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - coefficient.length);
  return `${negative ? '-' : ''}${coefficient}e${scale}`;
}

/**
 * 判断 JSON.parse → JSON.stringify 能否保持每个数字 token 的精确十进制数值。
 * JSON.parse 的 Number 舍入不能作为“等价”的证据；不确定时保留原 text。
 * @param text - 已成功 JSON.parse 的原文；扫描只识别 string/number token，不另写 JSON parser
 * @returns 数字都能精确往返时 true；舍入、上溢、下溢时 false
 */
function hasLosslessJsonNumbers(text: string): boolean {
  /** 字符串整段先匹配并跳过，里面的数字、转义引号与反斜杠都不是数字 token。 */
  const tokens = /"(?:\\.|[^"\\])*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  for (const match of text.matchAll(tokens)) {
    const token = match[1];
    if (token === undefined) continue;
    const serialized = JSON.stringify(Number(token));
    if (serialized === 'null') return false;
    if (serialized === '0') {
      /** 全零即使指数极大也无需解析指数；非零系数变成 0 则是有损下溢。 */
      if (/[1-9]/.test(token.split(/[eE]/, 1)[0])) return false;
      continue;
    }
    if (decimalValueKey(token) !== decimalValueKey(serialized)) return false;
  }
  return true;
}

/**
 * 比较完整 JSON 值，忽略对象键序但保留数组顺序、类型与所有字段。
 * 必须在非对象包装前比较，否则数组与原生 {result:数组} 会被误当同一业务值。
 * @param left - 已解析的 JSON 值
 * @param right - 已解析的 JSON 值
 * @returns 两个完整值深等价时 true，不采用字段子集或文本包含匹配
 */
function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonValuesEqual(value, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        jsonValuesEqual(leftRecord[key], rightRecord[key]),
    )
  );
}

/**
 * structuredContent 的 wire 根必须是对象；原生对象（即使含 result 字段）保持根形状。
 * @param value - 包装前的 JSON 原值
 * @returns 对象原根，或统一的 {result:value} 包装
 */
function structuredObjectRoot(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { result: value };
}

/**
 * 按显式内容格式归一化所有工具结果，handler 自填 SC 也不能绕过统一合同。
 *
 * 默认/text 与所有错误恢复完整可读 text；显式 structured 仅移除已证明与原 SC 深等价
 * 的 JSON 块。说明、不同 JSON 数据、原文本字节和其他块顺序不变。没有 SC 的多块
 * 内容无法安全推断整体含义，因此不自动合并；单 JSON 没有大小阈值。数字无法精确
 * 往返时同样保留原 text，不将舍入结果当作完整数据或深等价证明。
 *
 * @param result - handler / proxy 的原始结果；本函数不修改它
 * @param mode - Mcp-Content-Format 已解析的模式，与协议版本无关
 * @returns 无损归一化的新结果，或无需转换的原结果
 */
function withStructuredContent(result: ToolCallResult, mode: ToolResultMode): ToolCallResult {
  const useText = mode === 'text' || result.isError === true;
  if (result.structuredContent === undefined) {
    if (useText || result.content.length !== 1) return result;
    const parsed = tryParseStructuredContent(result.content[0].text);
    if (parsed === undefined || !hasLosslessJsonNumbers(result.content[0].text)) return result;
    return {
      ...result,
      content: [{ type: 'text', text: '[structured]' }],
      structuredContent: structuredObjectRoot(parsed),
    };
  }

  /** 与实际 JSON wire 使用同一原值，再比较；不拿包装后的 SC 去匹配 text。 */
  const structuredText = JSON.stringify(result.structuredContent);
  const rawStructured: unknown = JSON.parse(structuredText);
  const equivalent = result.content.map((block) => {
    const parsed = tryParseStructuredContent(block.text);
    return (
      parsed !== undefined &&
      hasLosslessJsonNumbers(block.text) &&
      jsonValuesEqual(parsed, rawStructured)
    );
  });

  if (useText) {
    const { structuredContent: _structuredContent, ...plainResult } = result;
    let restored = equivalent.some(Boolean);
    const content: ToolCallResult['content'] = [];
    for (const block of result.content) {
      /** 只识别精确框架标记，不能吞掉包含该词的独立说明。 */
      if (block.text === '[structured]') {
        if (!restored) {
          content.push({ ...block, text: structuredText });
          restored = true;
        }
      } else {
        content.push(block);
      }
    }
    if (!restored) content.push({ type: 'text', text: structuredText });
    return { ...plainResult, content };
  }

  const content = result.content.filter((_block, index) => !equivalent[index]);
  return {
    ...result,
    content: content.length > 0 ? content : [{ type: 'text', text: '[structured]' }],
    structuredContent: structuredObjectRoot(rawStructured),
  };
}

/**
 * MCP Server (HTTP 传输)
 *
 * 基于 Express 手动实现 JSON-RPC over HTTP，不依赖 @modelcontextprotocol/sdk。
 * 处理 initialize 握手、tools/list 查询、tools/call 调用。
 */
export class McpServer {
  private readonly app: Application;
  private readonly port: number;
  private readonly proxy: HttpProxy;
  private readonly basePath: string;
  private readonly baseUrl: string;
  /**
   * 本实例的 MCP 暴露面（`mcp` / `mcp-full` / `unknown`）
   *
   * 由 serve 启动参数解析一次后全程不变（D4c），随每次 tools/call 进入 ALS 上下文，
   * 最终以 `X-MCP-Surface` 头与上报载荷两种形式抵达后端。
   */
  private readonly surface: string;
  private toolMappings: ToolMapping[] = [];
  private customTools: CustomTool[] = [];
  /**
   * 「已知但本面不可用」的缺口索引（默认空 = 完全回旧文案）
   *
   * 由 serve 入口在本实例确认为 worker 面时注入；空索引下 tools/call 的未命中分支
   * 与历史行为逐字一致（`Tool not found: X`）。本索引**不参与** tools/list。
   */
  private unavailableToolRoutes: UnavailableToolIndex = new Map();
  private fallbackAuth?: AuthConfig;
  private server?: ReturnType<Application['listen']>;

  /**
   * 创建 MCP Server 实例
   * @param app - Express 应用实例
   * @param port - 监听端口
   * @param proxy - HTTP 代理器实例（用于转发 tool call）
   * @param basePath - MCP JSON-RPC endpoint 的 base path（默认 /mcp）
   * @param baseUrl - 目标 API 的基础 URL（custom tools 上下文 + invocation 上报的 base URL）
   * @param surface - MCP 暴露面（默认 `'unknown'`：MCP 但暴露面不明，刻意不用空串——
   *                  空串在统计口径里表示"非 MCP 流量"）
   */
  constructor(
    app: Application,
    port: number,
    proxy: HttpProxy,
    basePath = '/mcp',
    baseUrl = '',
    surface = 'unknown',
  ) {
    this.app = app;
    this.port = port;
    this.proxy = proxy;
    this.basePath = basePath;
    this.baseUrl = baseUrl;
    this.surface = surface;
  }

  /**
   * 注册所有 tool mappings
   * @param mappings - Tool 映射结果数组
   */
  registerTools(mappings: ToolMapping[]): void {
    this.toolMappings = mappings;
  }

  /**
   * 注册手写 custom tools（与 OpenAPI 自动映射 tools 并存）
   *
   * - 与已注册 toolMappings 或 customTools 内部重名 → 立即 throw（fail fast，避免静默歧义）
   * - fallbackAuth：server 启动配置的默认 auth（client 未透传时使用）
   *
   * @param tools - CustomTool 数组
   * @param fallbackAuth - server 默认认证（可选）
   * @throws 当 tool 名称与自动映射 tool 或 custom tools 内部重名时抛出 Error
   */
  registerCustomTools(tools: CustomTool[], fallbackAuth?: AuthConfig): void {
    // 收集自动映射 tool 的名称集合
    const autoNames = new Set(this.toolMappings.map((m) => m.tool.name));

    for (const ct of tools) {
      const name = ct.tool.name;

      // 与自动映射 tool 重名检查
      if (autoNames.has(name)) {
        throw new Error(
          `Custom tool "${name}" conflicts with an automatically-mapped tool of the same name`,
        );
      }

      // custom tools 内部重名检查（基于已加入的集合）
      const existing = this.customTools.find((t) => t.tool.name === name);
      if (existing !== undefined) {
        throw new Error(
          `Duplicate custom tool name "${name}": each custom tool must have a unique name`,
        );
      }

      // 只补齐"作者没写"的 additionalProperties，绝不覆盖显式声明：
      // - 省略（手写 schema 的常态）→ 补 false，与运行时 fail-closed 一致（否则客户端
      //   没有任何依据知道"多传的键会被拒"）
      // - 显式 true → 作者 opt-in 自由参数，运行时随之放行（validateToolArguments 见 true 即跳过）
      // - 显式 false → 原样保留
      // advertised 与运行时必须说同一件事；单点归一化优于逐个改 50 个 custom tool 文件
      // （custom tools 来自 --custom-tools 动态模块，可能是仓库外代码）。
      // 注意构造新对象而非原地改写：入参 ct.tool.inputSchema 属于调用方（模块导出对象），
      // 注册不得污染它（同一模块可能被两个 server 实例以不同策略挂载）。
      this.customTools.push({
        ...ct,
        tool: {
          ...ct.tool,
          inputSchema: {
            ...ct.tool.inputSchema,
            ...(ct.tool.inputSchema.additionalProperties === undefined
              ? { additionalProperties: false }
              : {}),
          },
        },
      });
    }

    // 只在显式传入时更新默认认证：省略该参数不应清空既有配置——serve 入口先
    // setFallbackAuth(auth) 再 registerCustomTools(tools)，若这里被 undefined 覆盖，
    // invocation 上报会因"无凭据"被整片跳过（静默丢计数，无任何报错）
    if (fallbackAuth !== undefined) {
      this.fallbackAuth = fallbackAuth;
    }
  }

  /**
   * 注册「已知但本面不可用」的缺口索引（worker 面能力缺口路由）
   *
   * 只影响 tools/call 的**未命中分支**：命中索引的工具得到机器可读的
   * `TOOL_NOT_AVAILABLE_ON_SURFACE` + alternatives；未命中仍回旧文案
   * `Tool not found: X`。tools/list 永远是本面真实注册集合，缺口工具不会出现。
   *
   * 索引来源必须是真实事实源（见 surface-routing 的 [关键不变量]）——本方法只接收
   * 装配结果，不做任何推导，避免把"手写映射"藏进 server 层。
   *
   * @param index - 归一化工具名 → 路由（装配失败时调用方传空 Map / 不调用）
   */
  registerUnavailableToolRoutes(index: UnavailableToolIndex): void {
    this.unavailableToolRoutes = index;
  }

  /**
   * 设置 server 默认认证（fallbackAuth）
   *
   * 由 serve 入口在构造后立即注入，使 `/mcp`（无 custom tools）与 `/mcp-full` 两种
   * 实例都持有同一份默认认证——usage 上报与 custom tools 的 `ctx.auth` 都依赖它
   * （`clientAuth ?? fallbackAuth`）。`registerCustomTools` 会写入同一字段，两者
   * 取值同源（都来自 serve 的 `--api-key` / `--bearer-token`），重复赋值无副作用。
   *
   * @param auth - 服务端默认认证；无默认认证时传 undefined（上报随之跳过）
   */
  setFallbackAuth(auth?: AuthConfig): void {
    this.fallbackAuth = auth;
  }

  /**
   * 启动 HTTP 服务器，配置 JSON-RPC 路由
   * @returns 启动成功后的 URL 字符串
   */
  async start(): Promise<string> {
    this.setupRoutes();

    return new Promise((resolve, reject) => {
      this.server = this.app.listen(this.port, () => {
        const address = this.server!.address();
        const actualPort =
          address === null || typeof address === 'string' ? this.port : address.port;
        resolve(`http://localhost:${actualPort}`);
      });

      this.server.on('error', (err: Error) => {
        reject(err);
      });
    });
  }

  /**
   * 停止服务器
   */
  async stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.server === undefined) {
        resolve();
        return;
      }

      this.server.close((err?: Error) => {
        if (err) {
          reject(err);
        } else {
          this.server = undefined;
          resolve();
        }
      });
    });
  }

  /**
   * 配置 Express 路由
   */
  private setupRoutes(): void {
    // 健康检查
    this.app.get('/health', (_req: Request, res: Response) => {
      res.json({ status: 'ok' });
    });

    // JSON-RPC endpoint
    this.app.post(this.basePath, (req: Request, res: Response) => {
      // Express 4 不接管异步拒绝；流的 error 事件也不会进入 Promise 的 catch。
      const abort = () => abortResponse(res);
      res.on('error', abort);
      void this.handleJsonRpc(req, res).catch(abort);
    });
  }

  /**
   * 处理 JSON-RPC 请求
   */
  private async handleJsonRpc(req: Request, res: Response): Promise<void> {
    // 解析 JSON-RPC 请求
    let request: JsonRpcRequest;
    try {
      request = this.parseRequest(req.body);
    } catch (parseError) {
      const message = parseError instanceof Error ? parseError.message : String(parseError);
      this.sendError(res, null, -32700, `Parse error: ${message}`);
      return;
    }

    // 校验请求结构
    if (!this.isValidRequest(request)) {
      this.sendError(res, request.id ?? null, -32600, 'Invalid request: missing method or id');
      return;
    }

    // 根据 method 分发
    switch (request.method) {
      case 'initialize': {
        const result = this.handleInitialize(request.params);
        this.sendResult(res, request.id, result);
        break;
      }
      case 'tools/list': {
        const result = this.handleToolsList();
        this.sendResult(res, request.id, result);
        break;
      }
      case 'tools/call': {
        let result: ToolCallResult;
        try {
          result = await this.handleToolsCall(req, request.params);
        } catch (callError) {
          const message = callError instanceof Error ? callError.message : String(callError);
          this.sendError(res, request.id, -32603, `Internal error: ${message}`);
          return;
        }
        this.sendResult(res, request.id, result);
        break;
      }
      default: {
        this.sendError(res, request.id, -32601, `Method not found: ${request.method}`);
      }
    }
  }

  /**
   * 解析请求体为 JsonRpcRequest
   *
   * 只做结构提取，不做业务校验（method/id 空值留给 isValidRequest 处理）。
   */
  private parseRequest(body: unknown): JsonRpcRequest {
    if (typeof body !== 'object' || body === null) {
      throw new Error('Request body must be a JSON object');
    }

    const obj = body as Record<string, unknown>;

    if (obj.jsonrpc !== '2.0') {
      throw new Error('Invalid jsonrpc version');
    }

    const id = obj.id;
    const validId = typeof id === 'number' || typeof id === 'string' ? id : null;

    const method = typeof obj.method === 'string' ? obj.method : '';

    return {
      jsonrpc: '2.0',
      id: validId,
      method,
      params:
        typeof obj.params === 'object' && obj.params !== null
          ? (obj.params as Record<string, unknown>)
          : undefined,
    };
  }

  /**
   * 校验请求是否包含必需的 method 和 id
   */
  private isValidRequest(req: JsonRpcRequest): boolean {
    return req.method !== undefined && req.method !== '' && req.id !== undefined && req.id !== null;
  }

  /**
   * 处理 initialize 请求（按客户端请求协商协议版本）
   *
   * 规范语义：客户端请求的版本在本端支持列表内 → 原样回该版本；否则回本端最高版本。
   * 协商只描述传输协议；应用内容格式由独立的 Mcp-Content-Format 显式选择。
   *
   * @param params - initialize 的 params（读 `protocolVersion`；缺失/畸形按不协商处理）
   * @returns initialize result（protocolVersion 为协商结果）
   */
  private handleInitialize(params: Record<string, unknown> | undefined): InitializeResult {
    return {
      // 受支持版本原样回，否则回最高版本；不得据此推断 structuredContent 消费能力。
      protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
      capabilities: {
        tools: {
          listChanged: false,
        },
      },
      serverInfo: {
        name: 'automcp',
        version: '0.1.0',
      },
    };
  }

  /**
   * 处理 tools/list 请求
   * 返回自动映射 tools + custom tools（custom tools 排在尾部，保持稳定顺序）
   */
  private handleToolsList(): ToolListResult {
    return {
      tools: [
        ...this.toolMappings.map((mapping) => mapping.tool),
        ...this.customTools.map((ct) => ct.tool),
      ],
    };
  }

  /**
   * 处理 tools/call 请求
   *
   * 统一出口：自动映射、custom、tool-not-found 与 pre-name 错误都经过归一化。
   * Mcp-Content-Format 缺省完整 text，显式 structured 才选择对象根 SC；协议版本
   * 独立协商。所有错误无损恢复 text，非 JSON / 无 SC 多块保留原样。
   *
   * 同时是 usage stats 的唯一采集点（D4b），一次调用做两件事：
   * 1. 用 ALS 把 `{toolName, surface}` 建立为本次调用的上下文——下游两个注入点
   *    （http-proxy / platform-client）据此加 `X-MCP-Tool` / `X-MCP-Surface` 头；
   * 2. 执行完成后 fire-and-forget 上报一次 invocation（成败、耗时、凭据来源）。
   *
   * 包裹点刻意放在**本层整层**：executeToolCall 内部的任一分支再包一层都会让同一次
   * 调用上报两次（计数翻倍且无任何报错）。
   */
  private async handleToolsCall(
    req: Request,
    params: Record<string, unknown> | undefined,
  ): Promise<ToolCallResult> {
    const toolName = this.resolveToolName(params);
    /** 只在本层消费格式头；不把它传入 proxy / custom context 或后端。 */
    const resultMode = resolveToolResultMode(req.header('Mcp-Content-Format'));

    return runWithToolContext({ toolName, surface: this.surface }, async () => {
      const startedAt = Date.now();
      let result: ToolCallResult;

      try {
        result = withStructuredContent(await this.executeToolCall(req, params), resultMode);
      } catch (error) {
        // executeToolCall 内部已把 handler 异常收敛为 isError 信封，正常不会走到这里；
        // 真抛了（如代理层意外错误）也要留一次失败计数再放行给 handleJsonRpc → -32603
        this.reportInvocation(req, toolName, false, Date.now() - startedAt);
        throw error;
      }

      // ok 语义 = MCP 结果信封的成败（工具自身/上游的 4xx-5xx 都体现为 isError:true）
      this.reportInvocation(req, toolName, result.isError !== true, Date.now() - startedAt);
      return result;
    });
  }

  /**
   * 解析本次 tools/call 的 tool 名（覆盖两个 pre-name 出口）
   *
   * params 缺失、`name` 非字符串——这两个出口连名字都没有，用哨兵 `'__invalid__'`
   * 而非空串：空串在后端口径里表示"非 MCP 流量"，两者语义不能相撞。
   *
   * @param params - JSON-RPC 请求的 params
   * @returns 可安全入头与入上报载荷的工具名（已归一化）
   */
  private resolveToolName(params: Record<string, unknown> | undefined): string {
    if (params === undefined) {
      return INVALID_TOOL_NAME;
    }

    const name = (params as unknown as ToolCallParams).name;
    if (typeof name !== 'string') {
      return INVALID_TOOL_NAME;
    }

    return normalizeToolName(name);
  }

  /**
   * 上报一次 invocation（fire-and-forget，绝不抛、绝不 await）
   *
   * 认证解析与工具执行完全同源：`clientAuth ?? fallbackAuth`——上报必须用"这次调用
   * 实际用的那把凭据"，否则 401 会让计数静默丢失。
   *
   * **无凭据（两者皆空）或 baseUrl 未配置时跳过上报**：未认证的 MCP 调用在 REST
   * （guard 短路不计）与上报（无凭据无法认证）两条通道均不可见，这是 D1 的既定口径代价。
   *
   * @param req - 原始 HTTP 请求（取 client 透传的认证头）
   * @param toolName - 已解析并归一化的工具名
   * @param ok - 本次调用是否成功
   * @param latencyMs - 工具执行耗时（ms）
   */
  private reportInvocation(req: Request, toolName: string, ok: boolean, latencyMs: number): void {
    const clientAuth = this.extractClientAuth(req);
    const auth = clientAuth ?? this.fallbackAuth;

    if (auth === undefined || this.baseUrl === '') {
      return;
    }

    reportToolInvocation({
      baseUrl: this.baseUrl,
      auth,
      toolName,
      surface: this.surface,
      ok,
      latencyMs,
      // 走服务端默认认证 = 身份不可信（共享 --api-key / 单 token），后端据此落
      // actor_type='system'，让 distinctActors 失真可被过滤
      viaFallbackAuth: clientAuth === undefined,
    });
  }

  /**
   * 执行 tool 调用（不经过 structuredContent 归一化，由 handleToolsCall 统一收口）
   *
   * 查找顺序：自动映射 tools 优先 → custom tools 兜底。
   * custom tool handler 抛异常 → 返回 isError:true 文本结果（不冒泡为 JSON-RPC -32603，
   * 与 HttpProxy 错误体验一致）。
   */
  private async executeToolCall(
    req: Request,
    params: Record<string, unknown> | undefined,
  ): Promise<ToolCallResult> {
    if (params === undefined) {
      return {
        content: [{ type: 'text', text: 'Missing params for tools/call' }],
        isError: true,
      };
    }

    const toolParams = params as unknown as ToolCallParams;
    const toolName = toolParams.name;

    if (typeof toolName !== 'string') {
      return {
        content: [{ type: 'text', text: 'Missing or invalid tool name' }],
        isError: true,
      };
    }

    // 从 HTTP request header 中提取 MCP client 传入的认证信息
    const clientAuth = this.extractClientAuth(req);

    // ── 1. 先查自动映射 tool ──
    const mapping = this.toolMappings.find((m) => m.tool.name === toolName);
    if (mapping !== undefined) {
      // 未知键 fail-closed：不发 REST（此前的静默丢弃链路见 validateToolArguments 注释）
      const checked = this.resolveToolArguments(
        toolParams.arguments,
        toolName,
        mapping.tool.inputSchema,
        'upstream-request',
      );
      if ('errorResult' in checked) {
        return checked.errorResult;
      }
      return this.proxy.execute(mapping, checked.args, clientAuth);
    }

    // ── 2. 再查 custom tool ──
    const customTool = this.customTools.find((ct) => ct.tool.name === toolName);
    if (customTool !== undefined) {
      // 与自动映射工具同一口径：handler 只接收 schema 声明过的键
      const checked = this.resolveToolArguments(
        toolParams.arguments,
        toolName,
        customTool.tool.inputSchema,
        'tool-handler',
      );
      if ('errorResult' in checked) {
        return checked.errorResult;
      }

      // 构造上下文：client auth 优先，否则 fallback 到 server 默认 auth
      const ctx: CustomToolContext = {
        baseUrl: this.baseUrl,
        auth: clientAuth ?? this.fallbackAuth,
      };

      try {
        return await customTool.handler(checked.args, ctx);
      } catch (handlerError) {
        // handler 抛异常 → 返回 isError:true 文本结果，不冒泡为 JSON-RPC -32603
        const message = handlerError instanceof Error ? handlerError.message : String(handlerError);
        return {
          content: [{ type: 'text', text: message }],
          isError: true,
        };
      }
    }

    // ── 3. 都未命中：已知但本面降级 → 结构化替代通道；否则保持旧文案 ──
    const unavailableRoute = findUnavailableToolRoute(this.unavailableToolRoutes, toolName);
    if (unavailableRoute !== undefined) {
      return buildUnavailableToolResult(unavailableRoute, this.surface);
    }

    return {
      content: [{ type: 'text', text: `Tool not found: ${toolName}` }],
      isError: true,
    };
  }

  /**
   * 归一化并校验 tools/call 的 arguments（键集合 fail-closed 白名单）
   *
   * 自动映射工具与 custom tool 共用同一口径：只有 `inputSchema.properties` 声明过的键
   * 才被接受。未知键**不落任何上游请求**——映射工具由 `paramLocations` 按名装配请求，
   * 未声明的键会被静默丢弃，历史上造成过"记忆建成但正文为空"的事故（MCP-ARG-1；
   * REST 侧 ValidationPipe 的 forbidNonWhitelisted 是同一语义）。
   *
   * 只校验"键是否存在"：required 缺失与类型错误仍由下游（proxy / handler / 后端 DTO）
   * 负责，本方法不重复那一层，避免两处口径漂移。
   *
   * @param rawArguments - JSON-RPC `params.arguments` 原值（可能缺失 / 非对象）
   * @param toolName - 已命中的工具名（错误文案定位用）
   * @param inputSchema - 该工具的 inputSchema（缺失 → 视为无参工具）
   * @param consumer - 未声明键的去向，决定错误文案的"此前会怎样"分支：
   *                   `'upstream-request'` = 不进 REST 请求体/路径（映射工具）；
   *                   `'tool-handler'` = 原样进了 handler，但 handler 只读声明过的键（custom tool）
   * @returns `{ args }` 为可透传给 proxy / handler 的对象；
   *          `{ errorResult }` 为可直接返回的 isError 信封（不发任何上游请求）
   */
  private resolveToolArguments(
    rawArguments: unknown,
    toolName: string,
    inputSchema: JSONSchema | undefined,
    consumer: ToolArgumentConsumer,
  ): { args: Record<string, unknown> } | { errorResult: ToolCallResult } {
    const isPlainObject =
      rawArguments !== undefined &&
      rawArguments !== null &&
      typeof rawArguments === 'object' &&
      !Array.isArray(rawArguments);

    // 非对象（数组 / 字符串 / 数字…）：先于键校验拦下，否则 Object.keys 会造出 "0"、"1"
    // 这类假未知键，错误文案反而更难懂
    if (rawArguments !== undefined && rawArguments !== null && !isPlainObject) {
      return {
        errorResult: {
          content: [
            {
              type: 'text',
              text: `Invalid arguments for tool "${toolName}": "arguments" must be a JSON object`,
            },
          ],
          isError: true,
        },
      };
    }

    // arguments 缺失 / null → 空对象（等价于"不传参"）
    const args = (isPlainObject ? rawArguments : {}) as Record<string, unknown>;

    const unknownKeysError = this.validateToolArguments(toolName, args, inputSchema, consumer);
    if (unknownKeysError !== null) {
      return {
        errorResult: {
          content: [{ type: 'text', text: unknownKeysError }],
          isError: true,
        },
      };
    }

    return { args };
  }

  /**
   * 校验 arguments 的键是否全部在 `inputSchema.properties` 中声明过
   *
   * properties 缺失 / 为空 → 视为 `{}`，即任何键都是未知键（无参工具传参同样报错）。
   * 判定口径是"键存在与否"，与值无关：显式写 `key: undefined` 也算传了该键。
   *
   * **`additionalProperties === true` → 直接放行**（整条校验跳过）：该值是作者显式
   * opt-in 的自由参数，advertised schema 承诺了"任意键可传"，运行时必须说同一件事；
   * fail-closed 只适用于"未声明 additionalProperties"的默认情形。
   *
   * 错误文案必须可行动：工具名 + 未知键清单（JSON.stringify 转义，超 10 个截断）+
   * 合法键清单 + 该工具的未声明键此前去向（映射工具 = 不进 REST；custom = handler 只读
   * 声明键，两者都不许描述成对方的形态）。
   *
   * @param toolName - 工具名（错误文案定位用）
   * @param args - 已归一化的 arguments 对象
   * @param inputSchema - 该工具的 inputSchema（缺失 → 无任何声明键）
   * @param consumer - 未声明键的实际去向（决定"此前会怎样"的文案分支）
   * @returns 键集合合法（或作者 opt-in）时 null；否则返回 isError 文本的英文错误消息
   */
  private validateToolArguments(
    toolName: string,
    args: Record<string, unknown>,
    inputSchema: JSONSchema | undefined,
    consumer: ToolArgumentConsumer,
  ): string | null {
    // 作者显式声明 additionalProperties: true = 允许任意键（自定义工具的自由表单场景）
    if (inputSchema?.additionalProperties === true) {
      return null;
    }

    const declaredKeys = Object.keys(inputSchema?.properties ?? {});
    const declaredKeySet = new Set(declaredKeys);

    const unknownKeys = Object.keys(args).filter((key) => !declaredKeySet.has(key));
    if (unknownKeys.length === 0) {
      return null;
    }

    // JSON.stringify 而非手拼引号：键名可能含引号/换行/反斜杠，手拼会打散错误文案本身
    const listedUnknown = unknownKeys
      .slice(0, MAX_LISTED_UNKNOWN_ARGS)
      .map((key) => JSON.stringify(key))
      .join(', ');
    const overflowCount = unknownKeys.length - MAX_LISTED_UNKNOWN_ARGS;
    const unknownClause =
      overflowCount > 0 ? `${listedUnknown} … and ${overflowCount} more` : listedUnknown;

    const allowedClause =
      declaredKeys.length > 0
        ? `Allowed arguments: ${declaredKeys.map((key) => JSON.stringify(key)).join(', ')}.`
        : 'This tool takes no arguments.';

    // 未知键此前去向按工具类型分支：两套文案各自为真，禁止用同一句概括（会误导排查方向）
    const previousBehaviorClause =
      consumer === 'upstream-request'
        ? 'Unknown arguments were previously dropped silently before the upstream REST request ' +
          'was assembled (only declared argument names are sent), so the call could succeed while ' +
          'your input was ignored.'
        : 'Unknown arguments were previously passed through to the tool handler untouched; the ' +
          'handler only reads its declared argument names, so the call could succeed while your ' +
          'input was ignored.';

    return (
      `Invalid arguments for tool "${toolName}": unknown argument(s) ${unknownClause}. ` +
      `${allowedClause} ${previousBehaviorClause} ` +
      'Retry with only the allowed argument names above.'
    );
  }

  /**
   * 从 HTTP request header 中提取 MCP client 的认证信息
   *
   * 支持：
   * - X-API-Key: <key> → { type: 'apiKey', apiKey }
   * - Authorization: Bearer <token> → { type: 'bearer', bearerToken }
   * - Authorization: Basic <base64> → { type: 'basic', username, password }
   *
   * 如果 client 未提供认证头，返回 undefined（由 HttpProxy fallback 到 server 默认 auth）
   */
  private extractClientAuth(req: Request): AuthConfig | undefined {
    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey === 'string' && apiKey !== '') {
      return { type: 'apiKey', apiKey };
    }

    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader !== '') {
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      if (bearerMatch && bearerMatch[1]) {
        return { type: 'bearer', bearerToken: bearerMatch[1] };
      }

      const basicMatch = authHeader.match(/^Basic\s+(.+)$/i);
      if (basicMatch && basicMatch[1]) {
        try {
          const decoded = Buffer.from(basicMatch[1], 'base64').toString('utf-8');
          const [username, password] = decoded.split(':', 2);
          if (username !== undefined && password !== undefined) {
            return { type: 'basic', username, password };
          }
        } catch {
          // 忽略 base64 解码失败
        }
      }
    }

    return undefined;
  }

  /**
   * 发送 JSON-RPC 成功响应
   */
  private sendResult(res: Response, id: number | string | null, result: unknown): void {
    if (!canSendJson(res)) {
      abortResponse(res);
      return;
    }
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      result,
    };
    try {
      res.json(response);
    } catch (error) {
      // Express 在提交前序列化。仅此时仍可返回 -32603，其余交给路由中断传输。
      if (!canSendJson(res)) throw error;
      this.sendError(res, id, -32603, 'Internal error: failed to send result');
    }
  }

  /**
   * 发送 JSON-RPC 错误响应
   */
  private sendError(
    res: Response,
    id: number | string | null,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    if (!canSendJson(res)) {
      abortResponse(res);
      return;
    }
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        data,
      },
    };
    res.json(response);
  }
}
