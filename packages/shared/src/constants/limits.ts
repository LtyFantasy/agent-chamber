/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 跨面共用的**契约上限**：同一数字同时约束后端 DTO、MCP 工具 inputSchema 与
 *     hint 的 suggestedParams。手写副本漂移会产出「提示给出一个必然 400 的参数」。
 *
 * [代码职责]
 *   - `BOARD_DIGEST_MAX_SECTION_LIMIT`：board digest 单段 limit 上限（BoardDigestQueryDto
 *     的 @Max、get_board_digest schema 的 maximum、board hint 的 suggestedParams）。
 *   - `DOC_ROUTES_MAX_PAGE_SIZE`：list_doc_routes pageSize 上限（QueryDocRouteDto 的
 *     @Max、list_doc_routes schema 的 maximum、docs_overview_routes_truncated 的
 *     suggestedParams）。
 *   - `BOARD_STALE_SLA_DAYS`：board 任务「超期未处理」的按优先级分层 SLA（天）——
 *     stale 查询的 cutoff 与 `board_task_stale` hint 的文案同源。
 *   - `BOARD_DESCRIPTION_MAX_LENGTH`：项目图例长度上限（DTO / 工具 schema / service 守卫）。
 *
 * [权威文档]
 *   - 线上 docs/api-definition.md §7（board digest limit）、§16（doc routes 分页）
 *   - 线上 docs/modules/hint-system.md（hint 动作参数契约）
 *
 * [关键不变量]
 *   - **数字只在 shared 声明一次**：DTO / schema / hint 一律 import，禁止再写 `50` /
 *     `100` 字面量。改上限必须三处同时生效（编译期同一常量）。
 *   - 本文件零 IO、零依赖，供 backend / platform-mcp / web 共用。
 *
 * [关联代码]
 *   - apps/backend/src/modules/board/dto/query-board-digest.dto.ts
 *   - apps/backend/src/modules/board/board-hint.constants.ts
 *   - apps/backend/src/modules/board/board.service.ts（`countStaleTasks` 的 cutoff）
 *   - apps/backend/src/modules/docspace/dto/query-doc-route.dto.ts
 *   - apps/backend/src/modules/docspace/doc-hints.helper.ts
 *   - packages/platform-mcp/src/tools/get-board-digest.ts
 *   - packages/platform-mcp/src/tools/list-doc-routes.ts
 *
 * [铁律关联] #11(注释强制) #20(契约即设计)
 *
 * [修改检查]
 *   □ 改数值前确认后端 DTO 与工具 schema 都从本常量取值
 *   □ 行为、合同或归属变化时同步文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */

/** board digest 单段 limit 的接口上限（DTO @Max / 工具 schema maximum / hint 参数共用） */
export const BOARD_DIGEST_MAX_SECTION_LIMIT = 50;

/** doc routes 分页 pageSize 上限（DTO @Max / 工具 schema maximum / hint 参数共用） */
export const DOC_ROUTES_MAX_PAGE_SIZE = 100;

/**
 * Board 任务「超期未处理」的**按优先级分层 SLA（单位：天）**。
 *
 * 语义：一张卡**仍处于未完成状态**（backlog / todo / in_progress / review）且**创建至今**
 * 超过本表给出的天数 ⇒ 计入 digest 的 `board_task_stale` 提示。**p3 不在表内** = 不提醒——
 * p3 的语义就是「不急」，提醒它等于把「不急」当成违约。
 *
 * ⚠️ **度量口径 = `created_at`（创建至今），不是 `updated_at`（最近更新至今）**：
 * 两者语义不同，别把提示读成「这张卡最近没人动」。真实后果——p0 阈值 1 天，任何超过
 * 一天的长任务（in_progress）都会命中；它的正确处理是「确认是否还需要、是否该降级」，
 * **不是**「关掉一张正在推进的 P0」。为什么不用 `updated_at`：改标签、挪列这类轻动作
 * 会不断刷新它，反而把「久悬未决」的信号喂没了（本批有意保留此取舍）。
 * 文案与工具描述必须与这个口径一致（说成「没人碰 / 积压」会诱导错误处置）。
 *
 * 分层理由（产品裁决，不是实现细节）：
 * - p0 1 天：火烧眉毛的事，创建超过一天还停在未完成状态就是异常；
 * - p1 3 天：本周该推进的，三天不动说明排期或认领出了问题；
 * - p2 14 天：两周是可接受的「排队等待」窗口，超过才值得提一句。
 *
 * 为什么放 shared 而不是 backend 私有：同一组数字同时是「查询 cutoff」（backend）与
 * 「给 Agent 看的文案 / 工具描述」（board-hint.constants、platform-mcp）的事实源。
 * 两处各写一份 ⇒ 改阈值时文案会说一个数、查询按另一个数筛（提示与事实互相打脸）。
 *
 * ⚠️ 消费方一律 import 本常量，**禁止再写 `1` / `3` / `14` 字面量**。
 */
export const BOARD_STALE_SLA_DAYS = {
  p0: 1,
  p1: 3,
  p2: 14,
} as const;

/** 参与 stale 判定的优先级（`BOARD_STALE_SLA_DAYS` 的键联合；p3 刻意不在其中） */
export type BoardStalePriority = keyof typeof BOARD_STALE_SLA_DAYS;

/**
 * Board description（项目图例）长度上限。
 *
 * 同源约束：CreateBoardDto / UpdateBoardDto / PatchBoardDescriptionDto 的 @MaxLength、
 * patch_board_description 工具 schema maxLength、以及 match 模式下替换结果的 service 守卫。
 */
export const BOARD_DESCRIPTION_MAX_LENGTH = 20000;

/** DocSpace 图例上限，创建、通用更新、窄写和 MCP schema 同源。 */
export const DOC_SPACE_DESCRIPTION_MAX_LENGTH = 20000;
