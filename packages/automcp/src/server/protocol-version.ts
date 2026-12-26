/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - MCP 协议协商与应用内容格式的独立选择
 *
 * [代码职责]
 *   - initialize 选择受支持版本；协议头只解析协议日期
 *   - resolveToolResultMode 只解析 Mcp-Content-Format，缺省完整 text
 *
 * [权威文档]
 *   - 主文档: docs/integrations/automcp.md §5.2 — ToolCallResult 内容格式与协议协商
 *
 * [关键不变量]
 *   - 协议版本不能证明应用会消费 structuredContent；仅完整 structured token 显式启用
 *   - 缺失、畸形、多值内容头一律 text；完整 JSON 只在选定载荷中发送一次
 *   - initialize 协商保持独立，不因内容格式改变受支持版本集合
 *
 * [关联代码]
 *   - server/mcp-server.ts — tools/call 统一出口与错误保真
 *   - server/protocol-version.spec.ts / server/mcp-server.spec.ts — 格式与协议独立矩阵
 *
 * [持久踩坑]
 *   - MCP-COMPAT-1(消费能力误判): dsh 可协商新协议却仅渲染 text；按协议日期收敛会零数据。
 *     安全方向：默认完整 text，应用显式声明 structured 后才收敛。详情: 主文档 §5.2
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

/**
 * 本服务端支持的 MCP 协议版本（升序）
 *
 * 新增版本时同步更新：本数组 → §5.2 文档兼容矩阵 → `mcp-server.spec.ts` 的协商用例。
 * 支持的语义是"按该版本的传输/载荷约定能正确服务"，不是逐字实现对每个修订的差异。
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'] as const;

/** 受支持的协议版本字面量类型 */
export type SupportedProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

/**
 * 服务端最高支持版本
 *
 * initialize 协商不到（客户端没给 / 给的版本不认识 / 给了本端不支持的新版本）时回此版本，
 * 符合规范的「服务端不能支持请求版本时回自身最高版本」。
 */
export const LATEST_PROTOCOL_VERSION: SupportedProtocolVersion = '2025-06-18';

/**
 * `structuredContent` 字段首次出现的协议版本
 *
 * 2024-11-05 与 2025-03-26 的工具结果只有 `content`；2025-06-18 起才有结构化结果的
 * 独立载荷字段。此常量仅记录协议历史，不用于推断应用消费能力。
 */
export const STRUCTURED_CONTENT_MIN_VERSION = '2025-06-18';

/**
 * 携带客户端声明协议版本的 HTTP 头
 *
 * 规范（2025-06-18 起的 streamable HTTP 传输）要求客户端在 initialize 之后的所有请求
 * 都带上它；它描述传输协议，不决定工具结果的内容格式。老客户端不发此头。
 */
export const PROTOCOL_VERSION_HEADER = 'MCP-Protocol-Version';

/**
 * 缺失 `MCP-Protocol-Version` 头时按规范 SHOULD 假设的版本
 *
 * 这是传输协议的默认版本，不参与 Mcp-Content-Format 内容格式选择。
 */
export const ASSUMED_DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/**
 * JSON 成功响应的载荷形态
 *
 * - `structured`：显式 opt-in；JSON 完整数据在对象根 structuredContent
 * - `text`：默认；完整 JSON 留在 content，无结构化字段
 * 错误始终可读 text；非 JSON 和无结构字段的多块内容保持原样。
 */
export type ToolResultMode = 'structured' | 'text';

/** MCP 协议版本号的形态（日期串，等长零填充，可直接字典序比较） */
const VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 判断字符串是否形如协议版本号
 *
 * @param value - 待判断的字符串
 * @returns 形如 `YYYY-MM-DD` 时为 true
 */
function isProtocolVersionShaped(value: string): boolean {
  return VERSION_PATTERN.test(value);
}

/**
 * 为 initialize 选择回包协议版本
 *
 * 规范语义：
 * - 客户端请求的版本在本端支持列表内 → **原样回该版本**（客户端据此启用该版本语义）；
 * - 否则（缺失 / 非字符串 / 不认识 / 本端不支持的新版本）→ 回本端最高版本。
 *
 * 注意：这里只决定"回哪个版本"，不推断应用是否会消费 structuredContent；
 * 内容格式独立由 `resolveToolResultMode` 解析显式内容头。
 *
 * @param requested - initialize params.protocolVersion 原值（未知类型一律按不协商处理）
 * @returns 要写进 initialize result 的协议版本
 */
export function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested !== 'string') {
    return LATEST_PROTOCOL_VERSION;
  }

  const candidate = requested.trim();
  if (!isProtocolVersionShaped(candidate)) {
    return LATEST_PROTOCOL_VERSION;
  }

  // 受支持版本集合是只读元组，转 readonly string[] 后做包含判断（避免 as any）
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(candidate)
    ? candidate
    : LATEST_PROTOCOL_VERSION;
}

/**
 * 解析 `MCP-Protocol-Version` 请求头
 *
 * 只认规范的日期串形态；缺失、空值、多值数组、畸形字符串一律返回 undefined
 * （调用方按"未声明"处理 → 走 `ASSUMED_DEFAULT_PROTOCOL_VERSION`）。
 *
 * @param value - `req.header('MCP-Protocol-Version')` 的原始值
 * @returns 合法的协议版本字符串，或 undefined
 */
export function parseProtocolVersionHeader(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const candidate = value.trim();
  return isProtocolVersionShaped(candidate) ? candidate : undefined;
}

/**
 * 解析应用显式声明的内容格式，与 initialize / MCP-Protocol-Version 相互独立。
 *
 * 仅完整 structured token（去首尾空白、不区分大小写）启用结构化结果。HTTP 重复头
 * 会合并成逗号串，数组和其他未知类型也一律 text，避免模糊输入意外切换到占位文本。
 *
 * @param contentFormat - Mcp-Content-Format 原始值
 * @returns 显式 structured 时为 structured，其他输入均为完整 text
 */
export function resolveToolResultMode(contentFormat: unknown): ToolResultMode {
  return typeof contentFormat === 'string' && contentFormat.trim().toLowerCase() === 'structured'
    ? 'structured'
    : 'text';
}
