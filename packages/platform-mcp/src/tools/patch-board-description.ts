/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: docs/api-definition.md §7（Board description 窄写）
 *   - 补充: docs/api-definition.md §7.11d（task description match 范式）
 *   - 补充: docs/integrations/platform-mcp.md（board digest 读回契约）
 *
 * [功能概念]
 *   - 项目 Agent 维护 Board description（项目图例）的**窄语义工具**：只写 description，
 *     不暴露完整 Board update（topicId/visibility/members 等一律不可达）。
 *   - 闭环契约：`get_board_digest`/`GET /boards/:id` 读 description + descriptionHash →
 *     `patch_board_description` 写 → 再`get_board_digest`回读核对。
 *
 * [踩坑索引]
 *   - 输入 schema 用 `oneOf` 表达 full/match 互斥；full 分支把 expectedDescriptionHash
 *     列为 required——不能让模型误以为 full 模式 hash 可选。
 *   - 权限与幂等在**后端行锁内**重跑；工具层只做薄透传，不自行判断权限/冲突。
 *
 * [铁律关联] #9(代理层透传) #11(注释强制) #20(契约即设计)
 *
 * [修改检查]
 *   □ 已读 [设计文档] 确认没有把结构字段带进本工具
 *   □ 后端 DTO / 共享类型 / schema oneOf 三处同步
 * =============================================================================
 */

import type { CustomTool, CustomToolContext, ToolCallResult } from '@agent-chamber/automcp';
import { BOARD_DESCRIPTION_MAX_LENGTH } from '@agent-chamber/shared';
import { PlatformApiClient } from '../platform-client';
import { handlePlatformError } from './get-my-briefing';

/**
 * patch_board_description — Board description 窄写（薄透传
 * `PATCH /boards/:id/description`）。
 *
 * - full：`description` + 必填 `expectedDescriptionHash`；
 * - match：`oldString` + `newString`，hash 可选；
 * - 两模式互斥（schema oneOf + 后端 400 双保险）；
 * - 可选 `clientRequestId`：同 key 重放返回首次快照；撤权后同 key 也会被锁内权限拒绝。
 */
export const patchBoardDescriptionTool: CustomTool = {
  tool: {
    name: 'patch_board_description',
    description:
      'Narrow WRITE channel for a Board description (project legend) — only description is ' +
      'writable; structural board fields are not exposed. Contract: first read the current ' +
      'description + descriptionHash via get_board_digest (includeDescription=true) or ' +
      'GET /boards/:id, then patch, then re-read digest to verify. ' +
      'Two mutually exclusive modes: ' +
      '(1) full replace: description + REQUIRED expectedDescriptionHash; ' +
      '(2) match: oldString (non-empty, byte-exact) + newString, optional ' +
      'expectedDescriptionHash; 0 matches → 404, >1 matches → 409 with matchCount. ' +
      'Mismatched expectedDescriptionHash → 409 with currentDescriptionHash (re-read and retry). ' +
      'Write permission is re-checked under a row lock (creator/editor/admin/owner-proxy; ' +
      'member never) before idempotency/hash/match, so a revoked writer cannot replay an ' +
      'old clientRequestId. Optional clientRequestId (1–64): same actor + same key replay ' +
      'returns the first snapshot with idempotentReplay:true.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: {
          type: 'string',
          description: 'Board ID (UUID, required)',
        },
        description: {
          type: 'string',
          maxLength: BOARD_DESCRIPTION_MAX_LENGTH,
          description:
            'Full mode: replacement description (empty string clears it). ' +
            'Requires expectedDescriptionHash. Mutually exclusive with oldString/newString.',
        },
        oldString: {
          type: 'string',
          minLength: 1,
          maxLength: BOARD_DESCRIPTION_MAX_LENGTH,
          description:
            'Match mode: exact substring to replace (required, non-empty). Byte-exact ' +
            'including leading whitespace/indentation. 0 matches → 404; >1 → 409 matchCount. ' +
            'Mutually exclusive with description.',
        },
        newString: {
          type: 'string',
          maxLength: BOARD_DESCRIPTION_MAX_LENGTH,
          description:
            'Match mode: replacement text (required; empty string deletes the fragment). ' +
            '$ patterns are treated literally. Mutually exclusive with description.',
        },
        expectedDescriptionHash: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description:
            'Optimistic-lock token from get_board_digest / GET /boards/:id descriptionHash. ' +
            'REQUIRED in full mode; optional in match mode. Mismatch → 409 currentDescriptionHash.',
        },
        clientRequestId: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description:
            'Idempotency key (optional). Same actor + same key replay returns the first ' +
            'snapshot with idempotentReplay:true; same key with a different payload → 409.',
        },
      },
      required: ['boardId'],
      // oneOf 精确表达 XOR：两个分支同时满足 = 同时传 full+match 字段 = 不合法
      oneOf: [
        {
          type: 'object',
          required: ['description', 'expectedDescriptionHash'],
          // full 分支禁止 match 字段（oneOf 单独无法排除「full+oldString」这类半交叉）
          not: {
            type: 'object',
            anyOf: [
              { type: 'object', required: ['oldString'] },
              { type: 'object', required: ['newString'] },
            ],
          },
          description: 'Full replace mode',
        },
        {
          type: 'object',
          required: ['oldString', 'newString'],
          // match 分支禁止 full 的 description（expectedDescriptionHash 在 match 可选）
          not: { type: 'object', required: ['description'] },
          description: 'Match mode',
        },
      ],
    },
  },

  async handler(args: Record<string, unknown>, ctx: CustomToolContext): Promise<ToolCallResult> {
    const client = new PlatformApiClient(ctx.baseUrl, ctx.auth);

    // 薄透传：只转发非 undefined 字段；XOR/hash/match/幂等语义全部由后端承担
    const body: Record<string, unknown> = {};
    for (const key of [
      'description',
      'oldString',
      'newString',
      'expectedDescriptionHash',
      'clientRequestId',
    ] as const) {
      if (args[key] !== undefined) body[key] = args[key];
    }

    try {
      const result = await client.request<Record<string, unknown>>(
        'PATCH',
        `/boards/${args.boardId}/description`,
        { body },
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    } catch (err: unknown) {
      // 上游错误透传（status/code/data 保留：409 currentDescriptionHash / matchCount）
      return handlePlatformError(err, 'patch_board_description');
    }
  },
};
