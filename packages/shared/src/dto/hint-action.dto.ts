/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 平台 hint 的**可执行动作契约**（跨域：docspace / board / task / memory）：
 *     `data.suggestedTool` / `data.suggestedParams` 的语义与工具名单源。
 *
 * [代码职责]
 *   - `PLATFORM_HINT_ACTION_TOOLS`：所有可能出现在 hint 动作里的工具名（语义工具 +
 *     原子工具），生产构造器与两侧守卫测试共用，禁止另写工具名副本。
 *   - `HintActionData`：动作键的形状；不约束各域自己的声明键。
 *
 * [权威文档]
 *   - 线上 docs/modules/hint-system.md — hint 动作契约与消费语义
 *   - 线上 docs/api-definition.md §2.7 — hints 信封消费契约
 *
 * [关键不变量]
 *   - **无动作不造字段**：没有可执行下一步就不写 `suggestedTool` / `suggestedParams`，
 *     也不写 `action: 'none'` 之类的占位。
 *   - **tool-only ≠ 可直接调用**：只有 `suggestedTool` 表示需要 Agent 补内容/判断；
 *     一旦出现 `suggestedParams`，必须是目标工具完整且正确的参数对象。
 *   - **词表必须被发行投影后的真实工具面认领**：custom 侧由 platform-mcp 的
 *     `customTools` + 真实 `inputSchema` 校验；atomic 侧由真实后端 OpenAPI + worker
 *     profile 校验；并集必须精确等于当前发行投影保留的词表（OSS 可排除 memory
 *     原子工具，见两个 spec）。
 *
 * [关联代码]
 *   - packages/platform-mcp/src/hint-actions.spec.ts — custom 认领 + schema 守卫
 *   - apps/backend/src/modules/hints/hint-action-tools.openapi.spec.ts — atomic 认领
 *   - packages/shared/src/dto/docspace-response.dto.ts — DocHint.data 消费面
 *
 * [铁律关联] #11(注释强制) #17(测试契约) #20(契约即设计)
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认动作语义未被稀释
 *   □ 新增/改名工具 ⇒ 本词表 + 生产构造器 + 两侧守卫测试齐步
 *   □ 参数型动作 ⇒ 必须能按 suggestedTool + suggestedParams 直接调用
 * =============================================================================
 */

/**
 * 平台 hint 的**可执行动作**契约（跨域共用：docspace / board / task / memory）。
 *
 * hint 的 `data` 承担两类信息：
 * 1. **领域声明键**（各域自定，如 `section` / `taskId` / `matches`）——描述“发现了什么”；
 * 2. **可选动作键**（本文件）——描述“下一步可以调用什么”。
 *
 * ## 何时出现、出现到什么程度
 *
 * - **无动作 = 不造字段**：不要为了形状统一而写 `action: 'none'` 或空
 *   `suggestedTool`；没有可执行下一步就不落这两个键。
 * - **只有 `suggestedTool`（tool-only）**：表示“这是一个候选工具，但需要 Agent 自己
 *   补内容或做判断”，**不是**可直接调用的完整动作。典型场景是补写元数据/结果
 *   （`patch_doc_metadata` / `report_task_result`）：平台无法替调用方编造
 *   `expectedContentHash`、`status`、评论正文这类必须由人/Agent 提供的值。
 * - **一旦出现 `suggestedParams`**：它必须是该工具的**完整且正确**参数对象，按
 *   `suggestedTool` + `suggestedParams` 直接调用即可成功（受正常权限/校验约束）。
 *   禁止给半成品参数（缺必填键、占位符、未解析的 ID）。
 *
 * ## 校验面（不是本文件的职责，但决定词表为何存在）
 *
 * - 语义工具（platform-mcp `customTools`）：参数键必须在真实 `inputSchema.properties`
 *   中，`inputSchema.required` 的键必须齐备；
 * - 原子工具（OpenAPI 自动映射）：工具必须在真实后端 OpenAPI 中存在，且在 worker
 *   profile（`apps/backend/config/mcp-profiles/agent.json`）的 include 面内；
 * - 两侧测试用 {@link PLATFORM_HINT_ACTION_TOOLS} 做 union 覆盖断言——当前发行投影
 *   保留的每个名字都必须被 custom 或 atomic 验证路径认领，不允许“两边都不报”。
 *
 * 生产构造器与守卫测试共用本词表，禁止在构造器或测试里另写工具名字面量副本。
 */

/**
 * hint 动作可能指向的**全部**工具名（单源词表）。
 *
 * 分两类（分类本身不进入响应，仅用于测试认领）：
 * - 语义工具（`packages/platform-mcp/src/index.ts` 的 `customTools`）；
 * - 原子工具（后端 OpenAPI operationId 转 snake_case，由 worker profile include）。
 *
 * ⚠️ 增删工具必须同步本词表与两组守卫测试；词表出现真实工具面不存在的名字 = 测试红
 * （防止 hint 给出一个调用必然 404/未知工具的“动作”）。
 */
export const PLATFORM_HINT_ACTION_TOOLS = [
  // ── 语义工具（platform-mcp customTools）──
  'get_docs_overview',
  'list_doc_routes',
  'get_board_digest',
  'search_experiences',
  'read_doc',
  'batch_get_tasks',
  'report_task_result',
  'patch_doc_metadata',
  'update_doc_route',
  // ── 原子工具（后端 OpenAPI + worker profile）──
  'memory_controller_list_nominations',
  'task_controller_find_dependents',
] as const;

/** {@link PLATFORM_HINT_ACTION_TOOLS} 的元素联合 */
export type PlatformHintActionTool = (typeof PLATFORM_HINT_ACTION_TOOLS)[number];

/**
 * hint `data` 中可选的**动作键**（与领域声明键并集使用）。
 *
 * 语义与完整度要求见文件头；本接口只约束名字与可选性，不约束领域键。
 */
export interface HintActionData {
  /**
   * 候选动作工具名（词表单源 = {@link PLATFORM_HINT_ACTION_TOOLS}）。
   *
   * 单独出现 = tool-only：需要 Agent 补内容/判断，**不是**可直接调用；与
   * `suggestedParams` 同时出现 = 可直接调用。
   */
  suggestedTool?: PlatformHintActionTool;
  /**
   * 动作参数（**一旦出现必须完整且正确**，见文件头）。
   *
   * 省略 = tool-only；禁止空对象占位（空对象同样会误导消费方以为可直接调用）。
   */
  suggestedParams?: Record<string, unknown>;
}
