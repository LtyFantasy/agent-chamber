/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Memory 冻结来源到 Chamber 现行事实源的安全站内深链。
 * [代码职责] 只用来源自带父链与 readWith 构造 doc/message 链接；task/comment 必须先读真实任务归属。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Chamber 核心工作台与详情」；plans/web-next-memory-20261124.md。
 * [关键不变量] 父链或归属不足就返回 null，不从 locator 猜路由；readWith 始终保留；目标任务响应必须同时匹配 taskId/boardId。
 * [关联代码] src/scenes/memory/MemorySourceLinks.tsx；src/lib/docs-routes.ts、topic-routes.ts、search-routes.ts。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import type { MemorySource } from './memory-api';
import { docSectionHash, docSpaceHref } from './docs-routes';
import { topicMessageHref } from './topic-routes';
import { boardTaskHref } from './search-routes';

export function memorySourceTaskId(source: MemorySource): string | null {
  if (source.type === 'task') return source.id;
  if (source.type === 'comment' && source.parent?.type === 'task') return source.parent.id;
  return null;
}

/** Direct links require authoritative parent context. No string parsing of chamber:// locators. */
export function memoryDirectSourceHref(source: MemorySource): string | null {
  if (source.type === 'doc' && source.parent?.type === 'docSpace') {
    const rawPosition = source.readWith.params.position;
    const position = typeof rawPosition === 'number' && Number.isSafeInteger(rawPosition) && rawPosition >= 0
      ? rawPosition : undefined;
    const readWithDocId = source.readWith.params.docId;
    if (readWithDocId !== undefined && readWithDocId !== source.id) return null;
    return docSpaceHref(source.parent.id, undefined, source.id, docSectionHash(position));
  }
  if (source.type === 'message' && source.parent?.type === 'topic') {
    return topicMessageHref(source.parent.id, source.id);
  }
  return null;
}

export function memoryResolvedTaskHref(taskId: string, boardId: string): string {
  return boardTaskHref(boardId, taskId);
}
