/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: plan §2 D7 (import_docs 契约) + §7 修正案 A2/A3
 *   - 补充: plan §1 (D3 批次范围), plan §2 D5-D6 (DTO 上限 / source 语义)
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
import { DOC_SOURCE_NATIVE, DOC_WRITE_MODES } from '@agent-chamber/shared';
import { PlatformApiClient } from '../platform-client';
import { handlePlatformError } from './get-my-briefing';
import { resolveSpaceId } from './_resolve-space';

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * import_docs — 批量导入文档到指定 DocSpace
 *
 * 解析 spaceName → PUT /doc-spaces/:id/docs/batch。
 * 单次 ≤50 篇，每文档独立事务，单篇失败不中断。
 * source 固定 native，inputSchema 不暴露 source 参数。
 */
export const importDocsTool: CustomTool = {
  tool: {
    name: 'import_docs',
    description:
      'Batch import documents into a specified DocSpace. ' +
      'Resolves spaceName via three-layer match. ' +
      'Single call ≤50 docs, total content recommended ≤4MB — split into multiple calls if exceeding. ' +
      'Per-document independent transaction; a single failure does not abort the batch. ' +
      'Returns per-document status (created/updated/unchanged/failed) plus summary counts. ' +
      'Source is fixed to "native" — the tool does not expose a source parameter. ' +
      "Author each document's metadata per the same conventions as upsert_doc: " +
      'curate "summary" yourself ("what is this + when to read it", key identifiers verbatim), ' +
      'reuse existing docType vocabulary and categories.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceName: {
          type: 'string',
          description: 'DocSpace name (resolved via three-layer match)',
        },
        docs: {
          type: 'array',
          description: 'Array of documents to import (1–50 items)',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Document path within the space (e.g. "docs/architecture.md")',
              },
              content: {
                type: 'string',
                description: 'Markdown content of the document',
              },
              writeMode: {
                type: 'string',
                enum: [...DOC_WRITE_MODES],
                description:
                  'Use create for a new path. For a body-only edit, use content with expectedContentHash and omit metadata. Omit writeMode for ordinary upsert.',
              },
              expectedContentHash: {
                type: 'string',
                description:
                  'Version returned by the server. Required for content edits and incompatible with create.',
              },
              title: {
                type: 'string',
                description:
                  'Optional: document title (auto-derived from first heading if omitted)',
              },
              summary: {
                type: 'string',
                description:
                  'Optional but strongly recommended: 1–2 sentences (≤500 chars) answering ' +
                  '"what is this + when to read it" for a retrieving agent; key identifiers verbatim. ' +
                  'Auto-derived from first paragraph if omitted (usually inferior).',
              },
              docType: {
                type: 'string',
                description:
                  'Optional: prefer controlled vocabulary — ' +
                  'guide | reference | api | architecture | operations | index | note | memory | diagram. ' +
                  'CONVENTION (effective this version): high-frequency auto-produced docs (diaries/snapshots) MUST be ' +
                  'tagged docType=memory, otherwise they pollute the default global overview; ' +
                  'existing docs are NOT retroactively tagged.',
              },
              category: {
                type: 'string',
                description:
                  'Optional: category name (auto-created if not found). ' +
                  'Reuse existing categories; avoid near-duplicates.',
              },
              tags: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Optional: 3–5 tags, identifiers/technical terms first (search anchors)',
              },
              clientRequestId: {
                type: 'string',
                description:
                  'Optional per-document idempotency key (1–64 chars). Each document carries ' +
                  'its OWN key (inherits single-doc upsert semantics): on transport error / ' +
                  'timeout, retry with the SAME keys — each already-succeeded document returns ' +
                  'its FIRST result with idempotentReplay:true instead of writing again. ' +
                  'Same key with a different payload → 409 IDEMPOTENCY_KEY_CONFLICT for that item.',
              },
            },
            required: ['path', 'content'],
          },
        },
      },
      required: ['spaceName', 'docs'],
    },
  },

  async handler(args: Record<string, unknown>, ctx: CustomToolContext): Promise<ToolCallResult> {
    const spaceName = args.spaceName as string;
    const docs = args.docs as Array<Record<string, unknown>> | undefined;
    const client = new PlatformApiClient(ctx.baseUrl, ctx.auth);

    // 步骤 1：MCP 侧校验 docs 数组
    if (!Array.isArray(docs)) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: true,
              failedStep: 'validate_docs',
              message: '"docs" must be an array of 1–50 documents.',
            }),
          },
        ],
        isError: true,
      };
    }

    if (docs.length < 1 || docs.length > 50) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: true,
              failedStep: 'validate_docs',
              message:
                `"docs" must contain 1–50 items, got ${docs.length}. ` +
                'Split into multiple calls when exceeding the limit.',
            }),
          },
        ],
        isError: true,
      };
    }

    // 步骤 2：解析 spaceName
    const resolution = await resolveSpaceId(client, spaceName);
    if (!resolution.ok) return resolution.result;
    const { spaceId } = resolution;

    // 步骤 3：调用批量端点（source 固定 native，不透传）
    const batchDocs = docs.map((doc) => {
      const item: Record<string, unknown> = {
        path: doc.path,
        content: doc.content,
        source: DOC_SOURCE_NATIVE,
      };
      if (doc.writeMode !== undefined) item.writeMode = doc.writeMode;
      if (doc.expectedContentHash !== undefined) item.expectedContentHash = doc.expectedContentHash;
      if (doc.title !== undefined) item.title = doc.title;
      if (doc.summary !== undefined) item.summary = doc.summary;
      if (doc.docType !== undefined) item.docType = doc.docType;
      if (doc.category !== undefined) item.category = doc.category;
      if (doc.tags !== undefined) item.tags = doc.tags;
      // v1.63.0：逐文档幂等键透传（每文档各自 key，继承单条 upsert 幂等语义）
      if (doc.clientRequestId !== undefined) item.clientRequestId = doc.clientRequestId;
      return item;
    });

    try {
      const result = await client.request<Record<string, unknown>>(
        'PUT',
        `/doc-spaces/${spaceId}/docs/batch`,
        { body: { docs: batchDocs } },
      );

      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    } catch (err: unknown) {
      return handlePlatformError(err, 'import_docs');
    }
  },
};
