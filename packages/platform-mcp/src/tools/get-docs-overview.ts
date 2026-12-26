/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: plan §5 W5 (get_docs_overview 契约)
 *   - 补充: plan §1.1-13 (sectionId 不稳定), plan §4.3 (overview 端点)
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
import { PlatformApiClient } from '../platform-client';
import { handlePlatformError } from './get-my-briefing';
import { resolveSpaceId } from './_resolve-space';

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * get_docs_overview — DocSpace 紧凑地图
 *
 * 双通道定位：spaceId（UUID，优先）或 spaceName 三层匹配 → 返回 overview 紧凑地图。
 * 两者至少给一个；spaceName 0 或 >1 候选均 isError + candidates，绝不静默挑选。
 */
export const getDocsOverviewTool: CustomTool = {
  tool: {
    name: 'get_docs_overview',
    description:
      'Get a compact overview map of a DocSpace. ' +
      'Location: pass spaceId (UUID, takes priority) or spaceName (three-layer match: exact → prefix → ' +
      'substring, case-insensitive); at least one is required. spaceName ambiguity (0 or >1 matches) ' +
      'returns isError:true + structured candidate info — never silently picks one. ' +
      'Returns categories → docs[{path,title,summary,docType,tags,tokenEstimate}] + uncategorized docs. ' +
      'Truncated flag is passed through when token cap is exceeded. ' +
      'Always returns descriptionHash for patch_doc_space_description, even when the legend is omitted. ' +
      'Response includes spaceDescription (space legend) in full by default; legend tokens are reported ' +
      'separately as legendTokenEstimate and do not consume the maxTokens budget (pass includeDescription=false to omit). ' +
      'Intent routes (doc_routes) are embedded by default but capped at the first 50 in curation order — ' +
      'routesTruncated/routesTotal mark the overflow; pass includeRoutes=false to omit the section entirely, ' +
      'or use list_doc_routes for paginated full access. ' +
      'Default is the full map; filtering (v1.38): excludeType=memory filters diary-type noise out, ' +
      'type=guide,reference shows only curated docs, applySpaceDefaults=false ignores space-level default filters. ' +
      'The response echoes effective filters as appliedFilters. ' +
      'LARGE SPACES (v1.56): if the response is truncated or oversized, start with maxTokens=5000–8000, ' +
      'verify filters took effect via the appliedFilters echo (e.g. excludeType=memory), and pass slim=true ' +
      'to shrink each doc entry to {path,title,summary,docType,tokenEstimate} — combined they keep the ' +
      'response well under typical MCP limits; embedded routes are always navigation-projected ' +
      '(full route fields via list_doc_routes). ' +
      'LEAN CATALOG (v1.66): for cold-start directory awareness pass catalog=true — each doc entry shrinks to ' +
      '{path,title,tokenEstimate} and maxTokens never truncates doc entries (directory completeness is the ' +
      'contract; docsReturned === docsTotal), so the full map always fits; it wins over slim when both are passed.',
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
        type: {
          type: 'string',
          description:
            'Optional: comma-separated docType whitelist (e.g. "guide,reference"). ' +
            'Combined with excludeType = include-then-exclude (intersection).',
        },
        excludeType: {
          type: 'string',
          description:
            'Optional: comma-separated docType blacklist (e.g. "memory" to filter diary noise).',
        },
        category: {
          type: 'string',
          description:
            'Optional: comma-separated category slug whitelist; when set, the uncategorized section is omitted.',
        },
        excludeCategory: {
          type: 'string',
          description: 'Optional: comma-separated category slug blacklist.',
        },
        tag: {
          type: 'string',
          description: 'Optional: keep docs whose tags array contains this tag.',
        },
        pathPrefix: {
          type: 'string',
          description: 'Optional: keep docs whose path starts with this prefix (e.g. "docs/").',
        },
        maxTokens: {
          type: 'number',
          description:
            'Optional: override the ~20000 default token cap (range 500–50000). ' +
            'Applies to doc entries only; the space legend (spaceDescription) is always returned in full.',
        },
        includeDescription: {
          type: 'boolean',
          description:
            'Optional: include the space description (legend) in the response. Default true; ' +
            'pass false to omit spaceDescription/legendTokenEstimate.',
        },
        includeRoutes: {
          type: 'boolean',
          description:
            'Optional: include the intent routes (doc_routes) in the response. Default true ' +
            '(embedded routes are capped at the first 50 in curation order; routesTruncated/routesTotal ' +
            'mark the overflow — use list_doc_routes for the full set); pass false to omit the routes section.',
        },
        applySpaceDefaults: {
          type: 'boolean',
          description:
            'Optional: apply space-level default filters (settings.overviewFilter). Default true; ' +
            'pass false to ignore space defaults (escape hatch for "I want everything this time").',
        },
        slim: {
          type: 'boolean',
          description:
            'Optional: slim projection for large spaces (v1.56). Default false (full doc fields, ' +
            'backward compatible); pass true to project each doc entry to {path,title,summary,docType,' +
            'tokenEstimate} — category grouping is preserved. Embedded routes are always navigation-projected.',
        },
        catalog: {
          type: 'boolean',
          description:
            'Optional: lean catalog mode (v1.66). Default false; pass true to project each doc entry to ' +
            '{path,title,tokenEstimate} and exempt doc entries from maxTokens truncation (directory ' +
            'completeness is the contract — docsReturned === docsTotal; ideal for cold-start directory ' +
            'awareness of large spaces). Composes with the filters above; wins over slim when both are passed.',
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

    // 步骤 3：获取 overview（可选过滤参数透传；空值不携带，保持请求干净）
    const filterKeys = [
      'type',
      'excludeType',
      'category',
      'excludeCategory',
      'tag',
      'pathPrefix',
      'maxTokens',
      'applySpaceDefaults',
      'includeDescription',
      'includeRoutes',
      'slim',
      'catalog',
    ] as const;
    const params: Record<string, unknown> = {};
    for (const key of filterKeys) {
      const value = args[key];
      if (value !== undefined && value !== null && value !== '') params[key] = value;
    }
    try {
      const overview = await client.request<Record<string, unknown>>(
        'GET',
        `/doc-spaces/${spaceId}/overview`,
        { params },
      );

      return {
        content: [{ type: 'text', text: JSON.stringify(overview) }],
      };
    } catch (err: unknown) {
      return handlePlatformError(err, 'get_overview');
    }
  },
};
