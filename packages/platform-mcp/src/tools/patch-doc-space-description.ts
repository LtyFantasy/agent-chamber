/**
 * 线上 docs/api-definition.md §16.4、§16.8。普通版与完整版共用的空间图例入口。
 * 只将明确的图例字段传给专用端点，禁止通用空间 PATCH 降级。
 */
import type { CustomTool, CustomToolContext, ToolCallResult } from '@agent-chamber/automcp';
import {
  DOC_SPACE_DESCRIPTION_MAX_LENGTH,
  type DocSpaceDescriptionPatchResult,
} from '@agent-chamber/shared';
import { PlatformApiClient } from '../platform-client';
import { resolveSpaceId } from './_resolve-space';
import { handlePlatformError } from './get-my-briefing';

const fields = {
  spaceId: {
    type: 'string',
    format: 'uuid',
    description: 'DocSpace ID. Takes priority over spaceName.',
  },
  spaceName: {
    type: 'string',
    minLength: 1,
    description: 'Resolve by exact, prefix or substring match. Use spaceId for ambiguous names.',
  },
  description: {
    type: ['string', 'null'],
    minLength: 1,
    maxLength: DOC_SPACE_DESCRIPTION_MAX_LENGTH,
    description: 'Full Markdown legend. Explicit null clears it. Requires expectedDescriptionHash.',
  },
  oldString: {
    type: 'string',
    minLength: 1,
    maxLength: DOC_SPACE_DESCRIPTION_MAX_LENGTH,
    description: 'Unique literal fragment, including whitespace.',
  },
  newString: {
    type: 'string',
    maxLength: DOC_SPACE_DESCRIPTION_MAX_LENGTH,
    description: 'Literal replacement. An empty string deletes this fragment.',
  },
  expectedDescriptionHash: {
    type: 'string',
    pattern: '^[0-9a-f]{64}$',
    description:
      'descriptionHash from get_docs_overview. Required for full replace, optional for a fragment.',
  },
  clientRequestId: {
    type: 'string',
    minLength: 1,
    maxLength: 64,
    description:
      'Retry key for identical requests by this actor. A replay returns the first snapshot.',
  },
};

function invalid(message: string): ToolCallResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: true, message }) }],
  };
}

export const patchDocSpaceDescriptionTool: CustomTool = {
  tool: {
    name: 'patch_doc_space_description',
    description:
      'Edit only the DocSpace legend. Read get_docs_overview with includeDescription=true for spaceDescription and descriptionHash, then write and re-read to verify. Requires space write access. Supply description (null clears) + expectedDescriptionHash OR oldString + newString for a single exact match. Stale hash or ambiguous text returns 409, missing text returns 404. Reuse clientRequestId for retries.',
    inputSchema: {
      type: 'object',
      properties: fields,
      additionalProperties: false,
      anyOf: [
        { type: 'object', required: ['spaceId'] },
        { type: 'object', required: ['spaceName'] },
      ],
      oneOf: [
        {
          type: 'object',
          required: ['description', 'expectedDescriptionHash'],
          not: {
            type: 'object',
            anyOf: [
              { type: 'object', required: ['oldString'] },
              { type: 'object', required: ['newString'] },
            ],
          },
        },
        {
          type: 'object',
          required: ['oldString', 'newString'],
          not: { type: 'object', required: ['description'] },
        },
      ],
    },
  },
  async handler(args: Record<string, unknown>, ctx: CustomToolContext): Promise<ToolCallResult> {
    // 部分 MCP 客户端不会预校验 schema，拒绝额外字段，禁止把无效 ID 降级为名称定位。
    if (Object.keys(args).some((key) => !Object.prototype.hasOwnProperty.call(fields, key))) {
      return invalid('Only the space description can be patched. Remove unrecognized fields.');
    }
    const { spaceId, spaceName, ...body } = args;
    if (
      spaceId !== undefined &&
      (typeof spaceId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(spaceId))
    ) {
      return invalid('spaceId must be a UUID.');
    }
    const client = new PlatformApiClient(ctx.baseUrl, ctx.auth);
    const resolution = await resolveSpaceId(client, spaceName, spaceId);
    if (!resolution.ok) return resolution.result;
    try {
      const result = await client.request<DocSpaceDescriptionPatchResult>(
        'PATCH',
        `/doc-spaces/${resolution.spaceId}/description`,
        { body },
      );
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err: unknown) {
      return handlePlatformError(err, 'patch_doc_space_description');
    }
  },
};
