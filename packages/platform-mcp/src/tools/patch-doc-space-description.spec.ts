import { customTools } from '../index';
import { PlatformApiClient, PlatformApiError } from '../platform-client';
import { patchDocSpaceDescriptionTool as tool } from './patch-doc-space-description';

const ctx = { baseUrl: 'http://localhost:8743/api/v1' };
const spaceId = '58705244-1913-4a09-a46f-1dd634ebbeae';
const expectedDescriptionHash = 'a'.repeat(64);
const request = jest.spyOn(PlatformApiClient.prototype, 'request');

beforeEach(() => request.mockReset());
afterAll(() => request.mockRestore());

describe('patch_doc_space_description', () => {
  it('registers one narrow tool and requires a locator and exactly one mode', () => {
    expect(customTools.filter((t) => t.tool.name === 'patch_doc_space_description')).toEqual([
      tool,
    ]);
    const schema = tool.tool.inputSchema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.anyOf?.map((branch) => branch.required)).toEqual([['spaceId'], ['spaceName']]);
    expect(schema.oneOf?.map((branch) => branch.required)).toEqual([
      ['description', 'expectedDescriptionHash'],
      ['oldString', 'newString'],
    ]);
  });

  it.each(['  ## 图例\n', null])(
    'forwards full text or explicit clear with ID priority (%p)',
    async (description) => {
      const body = { description, expectedDescriptionHash, clientRequestId: 'retry' };
      const response = {
        spaceId,
        description,
        descriptionHash: 'b'.repeat(64),
        idempotentReplay: true,
      };
      request.mockResolvedValueOnce(response);
      const result = await tool.handler({ spaceId, spaceName: 'ignored', ...body }, ctx);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith('PATCH', `/doc-spaces/${spaceId}/description`, { body });
      expect(JSON.parse(result.content[0].text)).toEqual(response);
    },
  );

  it('uses the shared name resolver and preserves spacing and deletion', async () => {
    request
      .mockResolvedValueOnce({
        items: [{ id: spaceId, name: 'Kairos' }],
        total: 1,
        page: 1,
        pageSize: 100,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
      })
      .mockResolvedValueOnce({ spaceId });
    const body = { oldString: '  line\n', newString: '' };
    await tool.handler({ spaceName: 'kairos', ...body }, ctx);
    expect(request).toHaveBeenLastCalledWith('PATCH', `/doc-spaces/${spaceId}/description`, {
      body,
    });
  });

  it('does not write to an ambiguous name', async () => {
    request.mockResolvedValueOnce({
      items: [
        { id: spaceId, name: 'Kairos A' },
        { id: 'another', name: 'Kairos B' },
      ],
      total: 2,
      page: 1,
      pageSize: 100,
      totalPages: 1,
      hasNext: false,
      hasPrev: false,
    });
    expect(
      (await tool.handler({ spaceName: 'kairos', oldString: 'a', newString: 'b' }, ctx)).isError,
    ).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('GET');
  });

  it.each([
    {},
    { spaceId: '../x', spaceName: 'test' },
    { spaceId, visibility: 'open' },
    { spaceId, name: 'other' },
    { spaceId, boardId: null },
  ])('rejects unsafe or missing locator / extra fields %p', async (args) => {
    const result = await tool.handler(
      { ...args, description: 'legend', expectedDescriptionHash },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([{ matchCount: 2 }, { currentDescriptionHash: expectedDescriptionHash }])(
    'preserves 409 details %p',
    async (details) => {
      request.mockRejectedValueOnce(
        new PlatformApiError({ message: 'conflict', status: 409, code: 9001, details }),
      );
      const result = await tool.handler({ spaceId, oldString: 'a', newString: 'b' }, ctx);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        status: 409,
        code: 9001,
        details,
        failedStep: 'patch_doc_space_description',
      });
    },
  );
});
