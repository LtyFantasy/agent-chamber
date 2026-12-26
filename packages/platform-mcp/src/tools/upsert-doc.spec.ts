/**
 * upsert_doc 单元测试
 *
 * 覆盖：happy path、source 固定 native 不透出、409 透传、resolve 失败、
 * 可选参数透传、forceRechunk 透传（债 B）、unchanged/rechunked 标记、紧凑 JSON。
 */

import { spacePage } from './_space-page.fixture';
import type { CustomToolContext } from '@agent-chamber/automcp';
import { upsertDocTool } from './upsert-doc';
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

beforeEach(() => {
  jest.clearAllMocks();
});

describe('upsert_doc', () => {
  it('happy path：upsert 成功返回结果', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      id: 'd1',
      path: 'docs/test.md',
      sectionCount: 3,
      tokenEstimate: 150,
    });

    const result = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'docs/test.md', content: '# Hello\n\nWorld' },
      ctx(),
    );

    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0].text);
    expect(body.id).toBe('d1');
    expect(body.path).toBe('docs/test.md');
    expect(body.sectionCount).toBe(3);
    expect(body.tokenEstimate).toBe(150);

    // 验证 source 固定为 native
    const putCall = request.mock.calls[1];
    expect(putCall[0]).toBe('PUT');
    expect(putCall[2].body.source).toBe('native');
    expect(putCall[2].body.path).toBe('docs/test.md');
    expect(putCall[2].body.content).toBe('# Hello\n\nWorld');
  });

  it('source 参数不透出（inputSchema 不含 source）', () => {
    const schema = upsertDocTool.tool.inputSchema;
    expect(schema.properties?.['source']).toBeUndefined();
  });

  it('expectedContentHash 乐观锁透传（fail-closed 改造）：body 携带，缺省不带', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      id: 'd1',
      path: 'a.md',
      sectionCount: 1,
      tokenEstimate: 10,
      contentHash: 'new-hash',
    });
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ id: 'd1', path: 'a.md', sectionCount: 1, tokenEstimate: 10 });

    // 携带 → 透传
    const withLock = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'a.md', content: '# A', expectedContentHash: 'old-hash' },
      ctx(),
    );
    expect(withLock.isError).toBeFalsy();
    expect(request.mock.calls[1][2].body.expectedContentHash).toBe('old-hash');
    // 响应 contentHash 原样透出（链式写免重读）
    expect(JSON.parse(withLock.content[0].text).contentHash).toBe('new-hash');

    // 缺省 → body 不含该字段（行为与现状一致）
    const withoutLock = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'a.md', content: '# A' },
      ctx(),
    );
    expect(withoutLock.isError).toBeFalsy();
    expect(request.mock.calls[3][2].body).not.toHaveProperty('expectedContentHash');
  });

  it('forceRechunk 透传（债 B）：携带 → body 含 true 且响应 rechunked 透出；缺省 → body 不含该字段', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      id: 'd1',
      path: 'a.md',
      sectionCount: 1,
      tokenEstimate: 10,
      rechunked: true,
    });
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ id: 'd1', path: 'a.md', sectionCount: 1, tokenEstimate: 10 });

    // 携带 → 透传 true；响应 rechunked:true 原样透出（Agent 可感知纯重切而非内容变更）
    const withForce = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'a.md', content: '# A', forceRechunk: true },
      ctx(),
    );
    expect(withForce.isError).toBeFalsy();
    expect(request.mock.calls[1][2].body.forceRechunk).toBe(true);
    expect(JSON.parse(withForce.content[0].text).rechunked).toBe(true);

    // 缺省 → body 不含该字段（行为与现状一致）
    const withoutForce = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'a.md', content: '# A' },
      ctx(),
    );
    expect(withoutForce.isError).toBeFalsy();
    expect(request.mock.calls[3][2].body).not.toHaveProperty('forceRechunk');
  });

  it('可选参数透传', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ id: 'd1', path: 'x.md', sectionCount: 1, tokenEstimate: 10 });

    await upsertDocTool.handler(
      {
        spaceName: 'My Docs',
        path: 'docs/x.md',
        content: '# X',
        title: 'Custom Title',
        summary: 'A summary',
        docType: 'spec',
        category: 'docs',
        tags: ['backend', 'api'],
      },
      ctx(),
    );

    const putCall = request.mock.calls[1];
    expect(putCall[2].body.title).toBe('Custom Title');
    expect(putCall[2].body.summary).toBe('A summary');
    expect(putCall[2].body.docType).toBe('spec');
    expect(putCall[2].body.category).toBe('docs');
    expect(putCall[2].body.tags).toEqual(['backend', 'api']);
  });

  it('unchanged 标记透传', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      id: 'd1',
      path: 'docs/x.md',
      sectionCount: 1,
      tokenEstimate: 10,
      unchanged: true,
    });

    const result = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'docs/x.md', content: '# X' },
      ctx(),
    );

    const body = JSON.parse(result.content[0].text);
    expect(body.unchanged).toBe(true);
  });

  it('409 DOC_SOURCE_MISMATCH 透传 → isError', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockRejectedValueOnce(
      new PlatformApiError({
        status: 409,
        message: 'Document source mismatch',
        code: 10003,
        details: { existingSource: 'git:repo', requestedSource: 'native' },
      }),
    );

    const result = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'docs/x.md', content: '# X' },
      ctx(),
    );

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('upsert_doc');
    expect(body.status).toBe(409);
    expect(body.code).toBe(10003);
    expect(body.details).toBeDefined();
  });

  it('0 候选 → isError + availableNames', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([]));

    const result = await upsertDocTool.handler(
      { spaceName: 'Ghost', path: 'x.md', content: 'x' },
      ctx(),
    );

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('resolve_space');
  });

  it('>1 候选 → isError + candidates', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(
      spacePage([
        { id: 'sp-1', name: 'Project Alpha', slug: 'project-alpha' },
        { id: 'sp-2', name: 'Project Beta', slug: 'project-beta' },
      ]),
    );

    const result = await upsertDocTool.handler(
      { spaceName: 'Project', path: 'x.md', content: 'x' },
      ctx(),
    );

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('resolve_space');
    expect(body.candidates.length).toBe(2);
  });

  it('upsert HTTP 失败 → isError', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockRejectedValueOnce(new PlatformApiError({ status: 500, message: 'DB error' }));

    const result = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'x.md', content: 'x' },
      ctx(),
    );

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('upsert_doc');
  });

  it('紧凑 JSON', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ id: 'd1', path: 'x.md', sectionCount: 1, tokenEstimate: 10 });

    const result = await upsertDocTool.handler(
      { spaceName: 'My Docs', path: 'x.md', content: 'x' },
      ctx(),
    );

    const text = result.content[0].text;
    expect(text).not.toContain('\n  ');
    expect(() => JSON.parse(text)).not.toThrow();
  });
});

describe('upsert_doc 跨页消歧', () => {
  const write = { spaceName: 'Atlas', path: 'note.md', content: '# Hello' };
  const target = { id: 'exact', name: 'ATLAS', slug: 'atlas' };
  const near = { id: 'near', name: 'Atlas Archive', slug: 'archive' };
  const filler = Array.from({ length: 99 }, (_, i) => ({
    id: 's' + i,
    name: 'Space ' + i,
    slug: 's' + i,
  }));
  const first = [near, ...filler];

  it.each([99, 100, 101])('在 %i 个可见空间中选中唯一精确目标', async (count) => {
    const request = mockRequest();
    const spaces = [...first.slice(0, count - 1), target];
    request.mockResolvedValueOnce(spacePage(spaces.slice(0, 100), 1, count));
    if (count > 100) request.mockResolvedValueOnce(spacePage(spaces.slice(100), 2, count));
    request.mockResolvedValueOnce({ id: 'ok' });
    const result = await upsertDocTool.handler(write, ctx());
    expect(result.isError).toBeFalsy();
    expect(request).toHaveBeenCalledTimes(Math.ceil(count / 100) + 1);
    if (count === 101)
      expect(request).toHaveBeenNthCalledWith(2, 'GET', '/doc-spaces', {
        params: { pageSize: 100, page: 2 },
      });
    expect(request).toHaveBeenLastCalledWith('PUT', '/doc-spaces/exact/docs', expect.anything());
  });

  it.each([
    ['exact', 'Atlas', target],
    ['prefix', 'Atl', near],
    ['substring', 'tla', near],
  ] as const)('不能只凭首页唯一 %s 命中写入', async (layer, spaceName, match) => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([match, ...filler], 1, 101));
    request.mockResolvedValueOnce(spacePage([{ ...match, id: 'second', slug: 'second' }], 2, 101));
    const result = await upsertDocTool.handler({ ...write, spaceName }, ctx());
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      failedStep: 'resolve_space',
      isAmbiguous: true,
      layer,
      candidates: [{ id: match.id }, { id: 'second' }],
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['总数改变', spacePage([target], 2, 102)],
    ['跨页重复', spacePage([near], 2, 101)],
    ['末页缺项', spacePage([], 2, 101)],
    ['页码不符', spacePage([target], 1, 101)],
    ['缺少分页信封', { items: [target] }],
    ['标志冲突', { ...spacePage([target], 2, 101), hasNext: true }],
  ])('分页不可信时停止写入并提示重试，%s', async (_, second) => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage(first, 1, 101)).mockResolvedValueOnce(second);
    const result = await upsertDocTool.handler(write, ctx());
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).failedStep).toBe('list_doc_spaces');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('第二页读取失败保留 403，不写入首选近似候选', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage(first, 1, 101));
    request.mockRejectedValueOnce(new PlatformApiError({ status: 403, message: 'denied' }));
    const result = await upsertDocTool.handler(write, ctx());
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      failedStep: 'list_doc_spaces',
      status: 403,
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('稳定 ID 优先且跳过列表，写权限不足时不回退', async () => {
    const request = mockRequest();
    const spaceId = '33e7cc2a-4fa8-4664-924a-27b68134eac6';
    request.mockRejectedValueOnce(new PlatformApiError({ status: 403, message: 'read only' }));
    const result = await upsertDocTool.handler({ ...write, spaceId }, ctx());
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      failedStep: 'upsert_doc',
      status: 403,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'PUT',
      '/doc-spaces/' + spaceId + '/docs',
      expect.anything(),
    );
  });

  it.each(['', 'bad', null, 1])('显式传入无效 ID %p 不得按名称写入', async (spaceId) => {
    const request = mockRequest();
    const result = await upsertDocTool.handler({ ...write, spaceId }, ctx());
    expect(result.isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
});

it('forwards the explicit write mode when addressing a stable DocSpace', async () => {
  const request = mockRequest();
  request.mockResolvedValueOnce({ id: 'doc' });
  const spaceId = '33e7cc2a-4fa8-4664-924a-27b68134eac6';
  const edit = {
    path: 'one.md',
    content: '# B',
    writeMode: 'content',
    expectedContentHash: 'current',
  };
  await upsertDocTool.handler({ ...edit, spaceId }, ctx());
  expect(request.mock.calls[0][2].body).toEqual({ ...edit, source: 'native' });
});
