/**
 * search_docs 单元测试
 *
 * 覆盖：happy path + 投影白名单、resolve 失败（0/>1）、search 失败、
 * 可选过滤参数透传、紧凑 JSON。
 */

import { spacePage } from './_space-page.fixture';
import type { CustomToolContext } from '@agent-chamber/automcp';
import { searchDocsTool } from './search-docs';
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

describe('search_docs', () => {
  it('happy path：搜索返回投影 hits', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      // v1.86 起上游为信封 `{ hits, hint? }`（主脑裁决 #1）：mock 必须镜像真实响应形态，
      // 喂裸数组会让投影恒空（终审 BLOCKER-2：3 例因裸数组 mock 恒红却无人见）
      hits: [
        {
          docId: 'd1',
          docPath: 'docs/arch.md',
          docTitle: 'Architecture',
          headingPath: '2 Design',
          position: 1,
          snippet: 'The system uses...',
          contentTruncated: false,
          score: 0.95,
          internalField: 'should-be-stripped',
        },
      ],
    });

    const result = await searchDocsTool.handler({ spaceName: 'My Docs', q: 'architecture' }, ctx());

    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0].text);
    expect(body.hits).toBeDefined();
    expect(body.hits.length).toBe(1);

    const hit = body.hits[0];
    // 投影白名单断言
    expect(hit.docId).toBe('d1');
    expect(hit.docPath).toBe('docs/arch.md');
    expect(hit.docTitle).toBe('Architecture');
    expect(hit.headingPath).toBe('2 Design');
    expect(hit.position).toBe(1);
    expect(hit.snippet).toBe('The system uses...');
    expect(hit.score).toBe(0.95);
    // 非白名单字段不应存在
    expect(hit.internalField).toBeUndefined();
  });

  it('boosts 白名单透传（有则原样透传，无则不产出键）', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      hits: [
        {
          docId: 'd1',
          docPath: 'docs/a.md',
          docTitle: 'A',
          headingPath: null,
          position: 0,
          snippet: 's',
          score: 0.3,
          boosts: { route: 'primary', taskLinks: 4 },
        },
        {
          docId: 'd2',
          docPath: 'docs/b.md',
          docTitle: 'B',
          headingPath: null,
          position: 0,
          snippet: 's',
          score: 0.2,
        },
      ],
    });

    const result = await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx());

    const body = JSON.parse(result.content[0].text);
    expect(body.hits[0].boosts).toEqual({ route: 'primary', taskLinks: 4 });
    // 无 boost 的命中不产出 boosts 键
    expect(body.hits[1].boosts).toBeUndefined();
  });

  it('contentTruncated 透传', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      hits: [
        {
          docId: 'd1',
          docPath: 'docs/x.md',
          docTitle: 'X',
          headingPath: null,
          position: 0,
          snippet: 'long...',
          contentTruncated: true,
          score: 0.5,
        },
      ],
    });

    const result = await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx());

    const body = JSON.parse(result.content[0].text);
    expect(body.hits[0].contentTruncated).toBe(true);
  });

  it('可选过滤参数透传', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ hits: [] });

    await searchDocsTool.handler(
      {
        spaceName: 'My Docs',
        q: 'test',
        type: 'spec',
        tag: 'backend',
        category: 'docs',
        limit: 10,
      },
      ctx(),
    );

    // 验证 search 调用包含全部过滤参数
    const searchCall = request.mock.calls[1];
    expect(searchCall[0]).toBe('GET');
    expect(searchCall[2].params.q).toBe('test');
    expect(searchCall[2].params.type).toBe('spec');
    expect(searchCall[2].params.tag).toBe('backend');
    expect(searchCall[2].params.category).toBe('docs');
    expect(searchCall[2].params.limit).toBe(10);
  });

  it('默认 limit=5', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ hits: [] });

    await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx());

    const searchCall = request.mock.calls[1];
    expect(searchCall[2].params.limit).toBe(5);
  });

  it('v1.55 翻页/时间序参数显式传入时透传（offset/sort/createdAfter/createdBefore）', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ hits: [] });

    await searchDocsTool.handler(
      {
        spaceName: 'My Docs',
        q: '日记',
        offset: 20,
        sort: 'createdAt_desc',
        createdAfter: '2026-08-08T00:00:00.000Z',
        createdBefore: '2026-08-15T23:59:59.999Z',
      },
      ctx(),
    );

    const searchCall = request.mock.calls[1];
    expect(searchCall[2].params.offset).toBe(20);
    expect(searchCall[2].params.sort).toBe('createdAt_desc');
    expect(searchCall[2].params.createdAfter).toBe('2026-08-08T00:00:00.000Z');
    expect(searchCall[2].params.createdBefore).toBe('2026-08-15T23:59:59.999Z');
  });

  it('v1.55 新参数缺省时不注入（保持既有调用形态，不污染 query）', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ hits: [] });

    await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx());

    const searchCall = request.mock.calls[1];
    expect(searchCall[2].params).not.toHaveProperty('offset');
    expect(searchCall[2].params).not.toHaveProperty('sort');
    expect(searchCall[2].params).not.toHaveProperty('createdAfter');
    expect(searchCall[2].params).not.toHaveProperty('createdBefore');
  });

  it('0 候选 → isError + availableNames', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([]));

    const result = await searchDocsTool.handler({ spaceName: 'Ghost', q: 'test' }, ctx());

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('resolve_space');
    expect(body.availableNames).toEqual([]);
  });

  it('>1 候选 → isError + candidates', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(
      spacePage([
        { id: 'sp-1', name: 'A Space', slug: 'a-space' },
        { id: 'sp-2', name: 'A Zone', slug: 'a-zone' },
      ]),
    );

    const result = await searchDocsTool.handler({ spaceName: 'A', q: 'test' }, ctx());

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('resolve_space');
    expect(body.candidates.length).toBe(2);
  });

  it('search HTTP 失败 → isError', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockRejectedValueOnce(new PlatformApiError({ status: 500, message: 'Search failed' }));

    const result = await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx());

    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.failedStep).toBe('search_docs');
  });

  it('紧凑 JSON', async () => {
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({ hits: [] });

    const result = await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx());

    const text = result.content[0].text;
    expect(text).not.toContain('\n  ');
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it('hint / hintCode 透传：信封带两键时原样产出（缺省两键都不产出）', async () => {
    // 1-d2 终审补：`search-docs.ts` 的 hint 条件分支此前零覆盖——它是零命中/弱命中/
    // 降级位置序三类引导的**唯一出口**（消费方 Agent 的行为指令），必须钉住两种形态。
    // v1.89.0-dev 批次 A：hintCode 是同出口的机器判别面（同形白名单展开），同步钉住。
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      hits: [],
      hint: 'No sections strongly matched. Try shorter 2-4 character domain terms.',
      hintCode: 'zero_hit',
    });

    const withHint = JSON.parse(
      (await searchDocsTool.handler({ spaceName: 'My Docs', q: '不存在的词' }, ctx())).content[0]
        .text,
    );
    expect(withHint.hits).toEqual([]);
    expect(withHint.hint).toContain('No sections strongly matched');
    expect(withHint.hintCode).toBe('zero_hit');

    // 缺省（信封无 hint / hintCode 键）⇒ 响应里也不产出两键（additive 契约，老客户端无感）
    const plain = mockRequest();
    plain.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    plain.mockResolvedValueOnce({ hits: [] });

    const withoutHint = JSON.parse(
      (await searchDocsTool.handler({ spaceName: 'My Docs', q: 'test' }, ctx())).content[0].text,
    );
    expect(withoutHint).not.toHaveProperty('hint');
    expect(withoutHint).not.toHaveProperty('hintCode');
  });

  it('hints 信封透传（2 期，v1.92.0-dev）：带 hints 时原样产出；缺省/空数组不产出该键', async () => {
    // 统一 hints 信封是 2 期新面（四态/≤3）；MCP 侧只做**原样透传**——不解析 message、
    // 不裁剪、不重排（消费方按 code 分支）。两种形态都必须钉住：
    // ① 上游带非空 hints → 逐字段透传（code/status/message/data 全保留）；
    // ② 上游缺键或空数组 → 本工具也不产出该键（禁空数组契约，与后端一致）。
    const request = mockRequest();
    request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    request.mockResolvedValueOnce({
      hits: [],
      hint: 'No sections strongly matched.',
      hintCode: 'zero_hit',
      hints: [
        {
          code: 'suggest_relaxing',
          status: 'suggestion',
          message: '零命中且本次带了筛选条件；可尝试去掉部分筛选参数扩大范围。',
          data: { appliedFilters: { type: 'memory' }, removableParams: ['type'] },
        },
        {
          code: 'zero_hit',
          status: 'suggestion',
          message: 'No sections strongly matched.',
          data: { q: 'x' },
        },
      ],
    });

    const withHints = JSON.parse(
      (await searchDocsTool.handler({ spaceName: 'My Docs', q: 'x' }, ctx())).content[0].text,
    );
    expect(withHints.hints).toHaveLength(2);
    expect(withHints.hints[0]).toEqual({
      code: 'suggest_relaxing',
      status: 'suggestion',
      message: '零命中且本次带了筛选条件；可尝试去掉部分筛选参数扩大范围。',
      data: { appliedFilters: { type: 'memory' }, removableParams: ['type'] },
    });
    // 旧两键保留（一个迁移周期）
    expect(withHints.hintCode).toBe('zero_hit');

    // 缺键 → 不产出
    const plain = mockRequest();
    plain.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    plain.mockResolvedValueOnce({ hits: [] });
    const noKey = JSON.parse(
      (await searchDocsTool.handler({ spaceName: 'My Docs', q: 'x' }, ctx())).content[0].text,
    );
    expect(noKey).not.toHaveProperty('hints');

    // 空数组（防御：上游异常形态）→ 也不产出该键
    const empty = mockRequest();
    empty.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
    empty.mockResolvedValueOnce({ hits: [], hints: [] });
    const emptyHints = JSON.parse(
      (await searchDocsTool.handler({ spaceName: 'My Docs', q: 'x' }, ctx())).content[0].text,
    );
    expect(emptyHints).not.toHaveProperty('hints');
  });

  describe('hintFormat（v1.102.0-dev，legacy hint 本地投影）', () => {
    /** 解析一次 search_docs 调用的响应；返回 { body, searchParams } 供「不上送」断言 */
    async function call(
      args: Record<string, unknown>,
      upstream: Record<string, unknown>,
    ): Promise<{ body: Record<string, unknown>; searchParams: Record<string, unknown> }> {
      const request = mockRequest();
      request.mockResolvedValueOnce(spacePage([{ id: 'sp-1', name: 'My Docs', slug: 'my-docs' }]));
      request.mockResolvedValueOnce({ hits: [], ...upstream });
      const result = await searchDocsTool.handler(
        { spaceName: 'My Docs', q: '找不到的词', ...args },
        ctx(),
      );
      return {
        body: JSON.parse(result.content[0].text),
        searchParams: request.mock.calls[1][2].params,
      };
    }

    it('缺省 / 显式 v1：双写原样透传；hintFormat 绝不上送 REST', async () => {
      const upstream = {
        hint: 'zero hit hint',
        hintCode: 'zero_hit',
        hints: [
          { code: 'zero_hit', status: 'suggestion', message: 'zero hit hint', data: { q: 'x' } },
        ],
      };

      const plain = await call({}, upstream);
      expect(plain.body.hint).toBe('zero hit hint');
      expect(plain.body.hintCode).toBe('zero_hit');
      expect(plain.body.hints).toHaveLength(1);
      expect(plain.searchParams).not.toHaveProperty('hintFormat');

      const v1 = await call({ hintFormat: 'v1' }, upstream);
      expect(v1.body).toEqual(plain.body);
      expect(v1.searchParams).not.toHaveProperty('hintFormat');
    });

    it('v2：同码已在 hints[] → 删 hint/hintCode；hints[] 原样', async () => {
      const hints = [
        { code: 'suggest_relaxing', status: 'suggestion', message: 'relax', data: {} },
        { code: 'zero_hit', status: 'suggestion', message: 'zero hit hint', data: { q: 'x' } },
      ];
      const { body, searchParams } = await call(
        { hintFormat: 'v2' },
        { hint: 'zero hit hint', hintCode: 'zero_hit', hints },
      );

      expect(body).not.toHaveProperty('hint');
      expect(body).not.toHaveProperty('hintCode');
      expect(body.hints).toEqual(hints);
      expect(searchParams).not.toHaveProperty('hintFormat');
    });

    it.each(['zero_hit', 'weak_hit', 'positional_order'])(
      'v2：%s 同码已镜像 → 无 legacy，hints[] 精确不变',
      async (code) => {
        const hints = [
          { code, status: 'suggestion', message: `${code} message`, data: { probe: code } },
        ];
        const { body } = await call(
          { hintFormat: 'v2' },
          { hint: `${code} message`, hintCode: code, hints },
        );

        expect(body).not.toHaveProperty('hint');
        expect(body).not.toHaveProperty('hintCode');
        expect(body.hints).toEqual(hints);
      },
    );

    it('v2：上游已是 v2（只有 hints 无 legacy）→ 不重复合成，check_failed/check_skipped 原样保留', async () => {
      const hints = [
        { code: 'zero_hit', status: 'suggestion', message: 'z', data: { q: 'x' } },
        {
          code: 'route_anchor_broken',
          status: 'check_failed',
          message: 'broken',
          data: { routeIds: ['r1'] },
        },
        {
          code: 'route_anchor_recheck',
          status: 'check_skipped',
          message: 'skipped',
          data: { count: 99, reason: 'too_many_affected' },
        },
      ];

      const { body } = await call({ hintFormat: 'v2' }, { hints });

      expect(body).toEqual({ hits: [], hints });
    });

    it('v2：纯无 hint → 不造任何键', async () => {
      const { body } = await call({ hintFormat: 'v2' }, {});

      expect(body).toEqual({ hits: [] });
    });

    it('非法 hintFormat → 结构化 validate_args 400，且零 HTTP 调用（不静默当 v1）', async () => {
      const request = mockRequest();

      const result = await searchDocsTool.handler(
        { spaceName: 'My Docs', q: 'x', hintFormat: 'v3' },
        ctx(),
      );

      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0].text);
      expect(body).toMatchObject({ error: true, status: 400, failedStep: 'validate_args' });
      expect(body.message).toContain('hintFormat');
      expect(request).not.toHaveBeenCalled();
    });

    it('v2：旧服务无同码 + zero_hit → 无损合成 suggestion（data={q}）并删 legacy', async () => {
      const { body } = await call(
        { hintFormat: 'v2' },
        { hint: 'zero hit hint', hintCode: 'zero_hit' },
      );

      expect(body).not.toHaveProperty('hint');
      expect(body).not.toHaveProperty('hintCode');
      expect(body.hints).toEqual([
        {
          code: 'zero_hit',
          status: 'suggestion',
          message: 'zero hit hint',
          data: { q: '找不到的词' },
        },
      ]);
    });

    it('v2：已有 hints[] 但缺 zero_hit 且可合成（仍 ≤3）→ 补 1 条后删 legacy', async () => {
      const existing = [
        { code: 'suggest_relaxing', status: 'suggestion', message: 'relax', data: {} },
        { code: 'query_looks_like_path', status: 'suggestion', message: 'path', data: {} },
      ];
      const { body } = await call(
        { hintFormat: 'v2' },
        { hint: 'zero hit hint', hintCode: 'zero_hit', hints: existing },
      );

      expect(body).not.toHaveProperty('hint');
      expect(body).not.toHaveProperty('hintCode');
      expect(body.hints).toEqual([
        ...existing,
        {
          code: 'zero_hit',
          status: 'suggestion',
          message: 'zero hit hint',
          data: { q: '找不到的词' },
        },
      ]);
    });

    it.each([
      ['weak_hit', 'weak hit hint'],
      ['positional_order', 'positional hint'],
    ])('v2：%s 无法无损合成 → fail-open 保留 legacy（不编造 data）', async (code, message) => {
      const { body } = await call({ hintFormat: 'v2' }, { hint: message, hintCode: code });

      expect(body.hint).toBe(message);
      expect(body.hintCode).toBe(code);
      expect(body).not.toHaveProperty('hints');
    });

    it('v2：合成会超过 3 条 → fail-open 保留 legacy，不截断上游 hints[]', async () => {
      const hints = [
        { code: 'suggest_relaxing', status: 'suggestion', message: 'a', data: {} },
        { code: 'query_looks_like_path', status: 'suggestion', message: 'b', data: {} },
        { code: 'search_experiences_suggested', status: 'suggestion', message: 'c', data: {} },
      ];
      const { body } = await call(
        { hintFormat: 'v2' },
        { hint: 'zero hit hint', hintCode: 'zero_hit', hints },
      );

      expect(body.hint).toBe('zero hit hint');
      expect(body.hintCode).toBe('zero_hit');
      expect(body.hints).toEqual(hints);
    });

    it('v2：缺 hintCode 或 hint → fail-open（不猜测 code、不合成）', async () => {
      const noCode = await call({ hintFormat: 'v2' }, { hint: 'only hint' });
      expect(noCode.body.hint).toBe('only hint');
      expect(noCode.body).not.toHaveProperty('hintCode');
      expect(noCode.body).not.toHaveProperty('hints');

      const noMessage = await call({ hintFormat: 'v2' }, { hintCode: 'zero_hit' });
      expect(noMessage.body.hintCode).toBe('zero_hit');
      expect(noMessage.body).not.toHaveProperty('hint');
      expect(noMessage.body).not.toHaveProperty('hints');

      // 空 message 同样视为「缺 message」——不合成空文案，fail-open 保留 legacy
      const emptyMessage = await call({ hintFormat: 'v2' }, { hint: '', hintCode: 'zero_hit' });
      expect(emptyMessage.body.hint).toBe('');
      expect(emptyMessage.body.hintCode).toBe('zero_hit');
      expect(emptyMessage.body).not.toHaveProperty('hints');
    });
  });
});
