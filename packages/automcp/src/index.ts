export { OpenApiParser } from './parser/openapi-parser';
export { ToolMapper, matchesAnyPattern } from './mapper/tool-mapper';
export { McpServer } from './server/mcp-server';
export { HttpProxy } from './proxy/http-proxy';
export { AuthProvider } from './auth/auth-provider';
export { loadProfile, resolveProfilePath } from './profile/profile-loader';
// MCP 工具上下文（ALS）：平台侧（platform-mcp）经包名运行时 import 同一实例——
// 少一行 re-export，语义工具的两头会静默消失（详见 server/tool-context.ts 的 hook）
export {
  INVALID_TOOL_NAME,
  MCP_SURFACE_HEADER,
  MCP_TOOL_HEADER,
  TOOL_NAME_MAX_LENGTH,
  getToolContext,
  normalizeToolName,
  runWithToolContext,
} from './server/tool-context';
export type { ToolContext } from './server/tool-context';
export type {
  ParsedOperation,
  Parameter,
  RequestBody,
  Response,
  JSONSchema,
  SecurityRequirement,
  ToolDefinition,
  AuthConfig,
  ServeOptions,
  GenerateOptions,
  OpenApiSpec,
  ParamLocation,
  ToolMapping,
  ToolFilterOptions,
  ToolProfile,
  JsonRpcRequest,
  JsonRpcResponse,
  JsonRpcError,
  InitializeParams,
  InitializeResult,
  ToolListResult,
  ToolCallParams,
  ToolCallResult,
  CustomToolContext,
  CustomTool,
  CustomToolsModule,
} from './types';
// 「已知但当前面不可用」的能力缺口路由（worker 面工具降级 → full / REST）。
// 与 tool-context 同属 MCP 协议面：外部（测试、诊断脚本）可复用同一装配与匹配实现，
// 避免第二份名单/匹配逻辑漂移。
export {
  MCP_FULL_SURFACE,
  TOOL_NOT_AVAILABLE_ON_SURFACE,
  buildUnavailableToolIndex,
  buildUnavailableToolResult,
  findUnavailableToolRoute,
} from './server/surface-routing';
export type {
  McpFullAlternative,
  RestAlternative,
  RestParameterLocation,
  SurfaceAlternative,
  UnavailableToolIndex,
  UnavailableToolIndexInput,
  UnavailableToolRoute,
} from './server/surface-routing';
