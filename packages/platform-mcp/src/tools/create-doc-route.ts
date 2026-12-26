/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: docs/api-definition.md §16 (POST /doc-spaces/:id/routes)
 *   - 补充: 任务 T3（routes 写三件套入 MCP——高频策展动作免走裸 REST）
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
import { DOC_ROUTE_CODE_ENTRY_TYPES } from '@agent-chamber/shared';

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * create_doc_route — 创建意图路由（v1.55 任务 T3）
 *
 * 薄包装 POST /doc-spaces/:id/routes：spaceName 三层匹配解析空间 → 原样透传
 * CreateDocRouteDto 字段。写时校验（doc 归属/headingPath 命中/codeEntry 格式）
 * 由服务端完成，400 结构化错误透传（铁律 #9 不包装）。
 */
export const createDocRouteTool: CustomTool = {
  tool: {
    name: 'create_doc_route',
    description:
      'Create an intent route (doc_route) in a DocSpace — the curated intent→doc navigation entry ' +
      '(wrapper of POST /doc-spaces/:id/routes). ' +
      'Resolves spaceName via three-layer match (exact → prefix → substring, case-insensitive). ' +
      '0 or >1 candidates returns isError:true + structured candidate info — never silently picks one. ' +
      'Write-time validation runs server-side: primary/secondary docs must exist in the space ' +
      '(400 DOC_ROUTE_DOC_NOT_FOUND), non-empty headingPath must resolve exactly in the doc sections ' +
      '(400 DOC_ROUTE_HEADING_UNRESOLVED), codeEntry must be a repo-relative path ' +
      '(400 DOC_ROUTE_INVALID_CODE_ENTRY). ' +
      'Use read_doc (outline mode) or list_docs to obtain docIds; headingPath must be the FULL ' +
      'heading path string as shown in outline sections[].headingPath (nested segments use ` § `). ' +
      'Returns the created route row.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceName: {
          type: 'string',
          description: 'DocSpace name (resolved via three-layer match)',
        },
        intent: {
          type: 'string',
          description: 'User intent description ("我要…"), e.g. "我要了解系统架构" (≤200 chars)',
        },
        category: {
          type: 'string',
          description: 'Optional: route group, e.g. "architecture", "troubleshooting" (≤100 chars)',
        },
        primaryDocId: {
          type: 'string',
          description: 'Primary doc ID (UUID) — first jump target; must exist in the space',
        },
        primaryHeadingPath: {
          type: 'string',
          description:
            'Optional: anchor in the primary doc (exact match on doc_sections heading_path; ' +
            'omit for doc-level jump)',
        },
        secondaryDocId: {
          type: 'string',
          description: 'Optional: secondary doc ID (UUID) for follow-up reading',
        },
        secondaryHeadingPath: {
          type: 'string',
          description: 'Optional: anchor in the secondary doc',
        },
        codeEntry: {
          type: 'string',
          description:
            'Optional: code entry point — repository-relative path (no absolute path or `..` segments)',
        },
        codeEntryType: {
          type: 'string',
          // 枚举值从 shared DOC_ROUTE_CODE_ENTRY_TYPES 单源取值（防 backend DTO 加值后此处漂移）
          enum: [...DOC_ROUTE_CODE_ENTRY_TYPES],
          description:
            'Optional: codeEntry kind (default "exact"). "exact" = precise file/dir path, health ' +
            'recheck validates it against the repo manifest. "pattern" = glob-style pattern ' +
            '(e.g. `apps/web/app/**` + `/page.tsx`), existence check is EXEMPTED during recheck ' +
            '(health marked exempt, never reported broken). Only meaningful when codeEntry is set.',
        },
        sortOrder: {
          type: 'integer',
          description: 'Optional: curation weight (ASC within space, default 0, range 0..10000)',
        },
      },
      required: ['spaceName', 'intent', 'primaryDocId'],
    },
  },

  async handler(args: Record<string, unknown>, ctx: CustomToolContext): Promise<ToolCallResult> {
    const spaceName = args.spaceName as string;
    const client = new PlatformApiClient(ctx.baseUrl, ctx.auth);

    // 通过完整可见列表消歧，绝不使用不完整的候选集。
    const resolution = await resolveSpaceId(client, spaceName);
    if (!resolution.ok) return resolution.result;
    const { spaceId } = resolution;

    // 步骤 3：透传 CreateDocRouteDto 字段（空值不携带，保持请求干净；字段名与 DTO 一一对应）
    const bodyKeys = [
      'intent',
      'category',
      'primaryDocId',
      'primaryHeadingPath',
      'secondaryDocId',
      'secondaryHeadingPath',
      'codeEntry',
      'codeEntryType',
      'sortOrder',
    ] as const;
    const body: Record<string, unknown> = {};
    for (const key of bodyKeys) {
      const value = args[key];
      if (value !== undefined && value !== null) body[key] = value;
    }

    try {
      const resp = await client.request<Record<string, unknown>>(
        'POST',
        `/doc-spaces/${spaceId}/routes`,
        { body },
      );

      return {
        content: [{ type: 'text', text: JSON.stringify(resp) }],
      };
    } catch (err: unknown) {
      return handlePlatformError(err, 'create_doc_route');
    }
  },
};
