/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: docs/api-definition.md §16 (GET /doc-spaces/:id/routes)
 *   - 补充: 任务 T2（工具面管理/盘点视角补齐——doc_routes 的 MCP 读通道）
 *
 * [踩坑索引] -
 *
 * [铁律关联] #9(代理层透传) #11(注释强制)
 *
 * [详细踩坑]（最多 5 条最近/最严重的，LRU 淘汰）
 *   -
 *
 * [修改检查]（固定模板，不逐文件定制）
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #11）
 *   □ 如需修复 bug，先执行完整的根因分析流程（影响面评估 → 测试覆盖 → 验证）
 * =============================================================================
 */

import type { CustomTool, CustomToolContext, ToolCallResult } from '@agent-chamber/automcp';
import { DOC_ROUTES_MAX_PAGE_SIZE } from '@agent-chamber/shared';
import { PlatformApiClient } from '../platform-client';
import { handlePlatformError } from './get-my-briefing';
import { resolveSpaceId } from './_resolve-space';

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * list_doc_routes — DocSpace 意图路由清单（盘点视角，v1.55 任务 T2）
 *
 * 双通道定位：spaceId（UUID，优先）或 spaceName 三层匹配 → 包装 GET /doc-spaces/:id/routes。
 * 两者至少给一个；spaceName 0 或 >1 候选均 isError + candidates，绝不静默挑选。
 *
 * 响应形状随后端分页模式切换：不传 page/pageSize → 全量数组（上限 1000 条兜底）；
 * 传 page 或 pageSize → 标准分页信封 {items,total,page,pageSize,totalPages,hasNext,hasPrev}。
 * 大空间（>100 条路由）盘点请显式分页。
 */
export const listDocRoutesTool: CustomTool = {
  tool: {
    name: 'list_doc_routes',
    description:
      'List the intent routes (doc_routes) of a DocSpace — the curated intent→doc navigation table ' +
      '(wrapper of GET /doc-spaces/:id/routes). ' +
      'Location: pass spaceId (UUID, takes priority) or spaceName (three-layer match: exact → prefix → ' +
      'substring, case-insensitive); at least one is required. spaceName ambiguity (0 or >1 matches) ' +
      'returns isError:true + structured candidate info — never silently picks one. ' +
      'Filters: q (ILIKE fuzzy match on intent), category (exact match). ' +
      'Pagination: omitting page/pageSize returns the full array (capped at 1000); ' +
      `passing page (default 1) or pageSize (default 20, max ${DOC_ROUTES_MAX_PAGE_SIZE}) switches to ` +
      'the paginated envelope ' +
      '{items,total,page,pageSize,totalPages,hasNext,hasPrev}. ' +
      'For large spaces (>100 routes) always paginate. ' +
      'Routes are sorted by curation order (sortOrder ASC, createdAt ASC).',
    inputSchema: {
      type: 'object',
      properties: {
        spaceId: {
          type: 'string',
          description: 'DocSpace ID (UUID). Takes priority over spaceName when both are provided.',
        },
        spaceName: {
          type: 'string',
          description:
            'DocSpace name (resolved via three-layer match). Optional when spaceId is provided; ' +
            'either spaceId or spaceName is required.',
        },
        q: {
          type: 'string',
          description: 'Optional: fuzzy match on intent (ILIKE, case-insensitive).',
        },
        category: {
          type: 'string',
          description: 'Optional: filter by route category (exact match).',
        },
        page: {
          type: 'number',
          description:
            'Optional: page number (default 1). Passing page or pageSize switches the response to the paginated envelope.',
        },
        pageSize: {
          type: 'number',
          maximum: DOC_ROUTES_MAX_PAGE_SIZE,
          description: `Optional: items per page (default 20, max ${DOC_ROUTES_MAX_PAGE_SIZE}).`,
        },
      },
    },
  },

  async handler(args: Record<string, unknown>, ctx: CustomToolContext): Promise<ToolCallResult> {
    const spaceIdArg = args.spaceId as string | undefined;
    const spaceName = args.spaceName as string | undefined;
    const client = new PlatformApiClient(ctx.baseUrl, ctx.auth);

    // 结构化前置校验：双通道至少给一个（spaceId 优先；两者都给时不查列表，直接走后端权限路径）
    if (!spaceIdArg && !spaceName) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: true,
              failedStep: 'resolve_space',
              message: 'Either "spaceId" or "spaceName" must be provided',
            }),
          },
        ],
        isError: true,
      };
    }

    const resolution = await resolveSpaceId(client, spaceName, spaceIdArg);
    if (!resolution.ok) return resolution.result;
    const { spaceId } = resolution;

    // 步骤 3：拉取路由清单（过滤/分页参数透传；空值不携带，保持请求干净）
    const filterKeys = ['q', 'category', 'page', 'pageSize'] as const;
    const params: Record<string, unknown> = {};
    for (const key of filterKeys) {
      const value = args[key];
      if (value !== undefined && value !== null && value !== '') params[key] = value;
    }

    try {
      const resp = await client.request<unknown>('GET', `/doc-spaces/${spaceId}/routes`, {
        params,
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(resp) }],
      };
    } catch (err: unknown) {
      return handlePlatformError(err, 'list_routes');
    }
  },
};
