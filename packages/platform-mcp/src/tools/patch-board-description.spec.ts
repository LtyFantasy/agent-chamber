/**
 * patch_board_description 单元测试（薄透传 PATCH /boards/:id/description）
 *
 * 验证：单次 PATCH、非 undefined 字段原样透传、schema oneOf 精确表达 full/match
 * 互斥（full 分支 hash 必填）、响应/错误透传。行锁权限/幂等/hash/match 在后端，
 * 由 backend + 真 PG E2E 覆盖，不在本层重测。
 */
import type { CustomToolContext } from '@agent-chamber/automcp';
import { BOARD_DESCRIPTION_MAX_LENGTH } from '@agent-chamber/shared';
import { patchBoardDescriptionTool } from './patch-board-description';
import { PlatformApiClient, PlatformApiError } from '../platform-client';

jest.mock('../platform-client', () => {
  const actual = jest.requireActual('../platform-client');
  return { ...actual, PlatformApiClient: jest.fn() };
});
const MockClient = PlatformApiClient as jest.MockedClass<typeof PlatformApiClient>;

function ctx(): CustomToolContext {
  return { baseUrl: 'http://localhost:8743/api/v1' };
}
function mockRequest() {
  const mockFn = jest.fn();
  MockClient.prototype.request = mockFn;
  return mockFn;
}

beforeEach(() => jest.clearAllMocks());

describe('patch_board_description', () => {
  it('full 模式：description + hash 原样透传，单次 PATCH', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce({
      boardId: 'b1',
      description: 'new',
      descriptionHash: 'h2',
      updatedAt: '2026-11-04T00:00:00.000Z',
    });

    await patchBoardDescriptionTool.handler(
      { boardId: 'b1', description: 'new', expectedDescriptionHash: 'h1' },
      ctx(),
    );

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('PATCH');
    expect(request.mock.calls[0][1]).toBe('/boards/b1/description');
    expect(request.mock.calls[0][2].body).toEqual({
      description: 'new',
      expectedDescriptionHash: 'h1',
    });
  });

  it('match 模式：oldString/newString/hash/clientRequestId 原样透传', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce({ boardId: 'b1' });

    await patchBoardDescriptionTool.handler(
      {
        boardId: 'b1',
        oldString: 'old',
        newString: '',
        expectedDescriptionHash: 'h1',
        clientRequestId: 'key-1',
      },
      ctx(),
    );

    expect(request.mock.calls[0][2].body).toEqual({
      oldString: 'old',
      newString: '',
      expectedDescriptionHash: 'h1',
      clientRequestId: 'key-1',
    });
  });

  it('不携带未提供字段（不补 undefined）', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce({ boardId: 'b1' });

    await patchBoardDescriptionTool.handler(
      { boardId: 'b1', description: '', expectedDescriptionHash: 'h1' },
      ctx(),
    );

    expect(request.mock.calls[0][2].body).toEqual({
      description: '',
      expectedDescriptionHash: 'h1',
    });
  });

  it('schema：oneOf 两分支 = full（hash 必填）/ match；boardId 必填', () => {
    const schema = patchBoardDescriptionTool.tool.inputSchema;
    expect(schema.required).toEqual(['boardId']);
    expect(schema.properties?.description?.maxLength).toBe(BOARD_DESCRIPTION_MAX_LENGTH);
    expect(schema.properties?.oldString?.minLength).toBe(1);
    expect(schema.properties?.expectedDescriptionHash?.maxLength).toBe(64);

    expect(schema.oneOf).toEqual([
      expect.objectContaining({
        required: ['description', 'expectedDescriptionHash'],
        // full 分支禁止 match 字段
        not: expect.objectContaining({
          anyOf: [
            expect.objectContaining({ required: ['oldString'] }),
            expect.objectContaining({ required: ['newString'] }),
          ],
        }),
      }),
      expect.objectContaining({
        required: ['oldString', 'newString'],
        // match 分支禁止 full 字段
        not: expect.objectContaining({ required: ['description'] }),
      }),
    ]);
  });

  it('响应透传（含 idempotentReplay）', async () => {
    const request = mockRequest();
    const backendResult = {
      boardId: 'b1',
      description: 'x',
      descriptionHash: 'h2',
      updatedAt: '2026-11-04T00:00:00.000Z',
      idempotentReplay: true,
    };
    request.mockResolvedValueOnce(backendResult);

    const result = await patchBoardDescriptionTool.handler(
      { boardId: 'b1', description: 'x', expectedDescriptionHash: 'h1', clientRequestId: 'k' },
      ctx(),
    );

    expect(JSON.parse(result.content[0].text)).toEqual(backendResult);
  });

  it('409 冲突透传（failedStep + status/code/data）', async () => {
    const request = mockRequest();
    request.mockRejectedValueOnce(
      new PlatformApiError({
        message: 'description changed',
        status: 409,
        code: 10009,
        details: { currentDescriptionHash: 'h1' },
      }),
    );

    const result = await patchBoardDescriptionTool.handler(
      { boardId: 'b1', description: 'x', expectedDescriptionHash: 'stale' },
      ctx(),
    );

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('patch_board_description');
    expect(body.status).toBe(409);
    expect(body.code).toBe(10009);
    // 恢复字段在 MCP 错误的 details（不是 REST 信封的 data）
    expect(body.details).toEqual({ currentDescriptionHash: 'h1' });
  });

  it('match 多命中错误透传 details.matchCount（MCP 错误恢复字段位置）', async () => {
    const request = mockRequest();
    request.mockRejectedValueOnce(
      new PlatformApiError({
        message: 'oldString matches 2 locations',
        status: 409,
        code: 9001,
        details: { matchCount: 2 },
      }),
    );

    const result = await patchBoardDescriptionTool.handler(
      { boardId: 'b1', oldString: 'x', newString: 'y' },
      ctx(),
    );

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).details).toEqual({ matchCount: 2 });
  });
});
