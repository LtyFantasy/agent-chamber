/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Hument MemoryBrowser 的 Chamber 数据适配器。
 * [代码职责] 把组件的读取契约映射到 Chamber REST：图页交给 vendor 的 projectGraph 投影，
 *            图、群目录、详情、正文和历史均经 memory-graph-api 的严格解析。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Hument 星图嵌入」。
 * [关键不变量] 每次读取都走 withAuthRetry（401 恰好轮换一次）；取消信号原样下传；
 *            群归属只挂到目录已确认可见的群，群目录故障时普通图保持可用；
 *            projectGraph 只在客户端适配器里调用，服务端不加载 vendor 运行时。
 * [关联代码] src/lib/memory-graph-api.ts；src/scenes/memory/MemoryStarMap.tsx。
 * [修改检查]
 *   □ 群目录、成员或详情合同变化时同步前端架构文档和验证入口
 *   □ 新增读取方法时同步 withAuthRetry 与 signal 下传
 * =============================================================================
 */
'use client';

import { uiText } from '../../i18n/format';
import { projectGraph, type MemoryBrowserDataSource } from '@hument/memory-browser';
import type { AuthRetryAccess } from '../../lib/auth-retry';
import { withAuthRetry } from '../../lib/auth-retry';
import {
  readBrowserGroupDetail, readBrowserGroupDirectory, readBrowserHistory, readBrowserMemoryDetail,
  readBrowserRepresentation, readMemoryGraphPage,
} from '../../lib/memory-graph-api';
import { HttpError } from '../../lib/http';

/**
 * 构建一个项目会话内的 MemoryBrowser 数据源。
 *
 * @param access 认证读取/轮换口（来自 AuthProvider 的 context）
 * @returns 组件可直接消费的 source；同一 source 可按项目复用
 */
export function createHumentSource(access: AuthRetryAccess): MemoryBrowserDataSource {
  const run = <T>(fn: (token: string) => Promise<T>, signal?: AbortSignal) => withAuthRetry(access, fn, signal);
  return {
    async readGraph(projectId, signal) {
      const { spaceKey, page } = await run((token) => readMemoryGraphPage(token, projectId, signal), signal);
      // InfoNode/边/聚类的映射归 vendor；Chamber 只保证 GraphPage 的字段与身份正确。
      if (page.memberships === undefined) return projectGraph(spaceKey, [page]);
      try {
        const groups = await run((token) => readBrowserGroupDirectory(token, projectId, signal), signal);
        const groupIds = new Set(groups.map((group) => group.group_id));
        return projectGraph(spaceKey, [{ ...page, memberships: page.memberships.filter((item) => groupIds.has(item.group_id)) }], groups);
      } catch (error) {
        if (signal.aborted || (error instanceof HttpError && error.status === 401)) throw error;
        const graph = projectGraph(spaceKey, [{ ...page, memberships: undefined }]);
        return { ...graph, partial: true, reasons: [...graph.reasons, uiText('memory.groupsUnavailable')] };
      }
    },
    readMemory: (projectId, memoryId, signal) => run(
      (token) => readBrowserMemoryDetail(token, projectId, memoryId, signal), signal,
    ),
    readGroup: (projectId, groupId, cursor, signal) => run(
      (token) => readBrowserGroupDetail(token, projectId, groupId, cursor, signal), signal,
    ),
    readRepresentation: (projectId, memoryId, representationId, signal) => run(
      (token) => readBrowserRepresentation(token, projectId, memoryId, representationId, signal), signal,
    ),
    readHistory: (projectId, memoryId, resolution, cursor, signal) => run(
      (token) => readBrowserHistory(token, projectId, memoryId, resolution, cursor, signal), signal,
    ),
  };
}
