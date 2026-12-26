/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 文本描述类乐观锁 token 的**唯一计算点**（task.description / board.description）。
 *
 * [代码职责]
 *   - `computeDescriptionHash`：sha256(description ?? '') 的 hex；派生值，不落库。
 *   - task `PATCH /tasks/:id/description` 与 board `PATCH /boards/:id/description`
 *     的 hash 必须逐字同源，否则同一描述在两条写通道会得到不同 token。
 *
 * [权威文档]
 *   - 线上 docs/api-definition.md §7.11d（task description hash 契约）
 *   - 线上 docs/api-definition.md §7（Board description 窄写）
 *
 * [关键不变量]
 *   - **空描述与 null 同 hash**（`''`）：读侧 `description: null` 与 `description: ''`
 *     对调用方等价，token 也必须等价，否则"刚清空的 board 无法用读到的 hash 写回"。
 *   - 禁止在调用方自行 `createHash` 复制一份——两处漂移 = 乐观锁永远不命中。
 *
 * [关联代码]
 *   - modules/task/task.service.ts — task descriptionHash
 *   - modules/board/board.service.ts — board descriptionHash / digest / patch
 *
 * [铁律关联] #11(注释强制) #20(契约即设计)
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认 hash 语义未被改变
 *   □ 任何新增 description 乐观锁通道都复用本函数
 * =============================================================================
 */
import { createHash } from 'crypto';

/**
 * 计算 description 乐观锁 token。
 *
 * @param description 当前描述（null/undefined 与空串等价）
 * @returns sha256 hex（64 字符）
 */
export function computeDescriptionHash(description: string | null | undefined): string {
  return createHash('sha256')
    .update(description ?? '')
    .digest('hex');
}
