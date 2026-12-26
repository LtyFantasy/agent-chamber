/**
 * Api.docs 懒加载目录树端点单测（v1.70.0-dev）
 *
 * 覆盖：getTree 双游标分页参数透传、getFacets 端点、getDocByPath ?path= 精确契约
 * （命中取首项 / 未命中 null）。此处 mock axios.create 控制 axiosInstance.request，
 * 验证请求形状（method/url/params）。
 */

/** 受控的 request mock（jest.mock 工厂仅允许引用 mock 前缀的外部变量） */
const mockRequest = jest.fn();
/**
 * 拦截器 use 留存（review-0831 任务 04e8d744：mock 前缀变量，用例从 mock.calls 拿 handler 手动调用）。
 * 必须 var 声明 + factory 内初始化：jest.mock 被 hoist 到 import 之前执行，而 api.ts 模块顶层
 * （import 期）即调用 axios.create + interceptors.use——若在文件正文 const 初始化，create 求值
 * interceptors 对象字面量时命中 TDZ（Cannot access before initialization）。
 */
// eslint-disable-next-line no-var -- TDZ 规避：jest.mock factory 早于模块体执行，let/const 必炸（见上方注释）
var mockRequestUse: jest.Mock;
// eslint-disable-next-line no-var -- 同上
var mockResponseUse: jest.Mock;

/**
 * mock axios：api.ts 模块顶层两次 axios.create 生成 axiosInstance / publicAxiosInstance，
 * 并经 instance.interceptors.*.use 注册拦截器——create 返回受控实例、拦截器注册用 stub 吞掉，
 * 请求行为完全由测试注入（apiRequest 解包 response.data.data）。
 */
jest.mock('axios', () => {
  // factory 在 hoist 后立即执行（早于 api.ts 模块体求值），此处初始化拦截器 mock
  mockRequestUse = jest.fn();
  mockResponseUse = jest.fn();
  return {
    __esModule: true,
    default: {
      create: () => ({
        // 惰性绑定：create 在 api.ts 模块导入期即被调用（早于下方 const 初始化），
        // 直接引用 mockRequest 会命中 TDZ——包一层函数，真正调用发生在测试运行期
        request: (...args: unknown[]) => mockRequest(...args),
        interceptors: {
          request: { use: mockRequestUse },
          response: { use: mockResponseUse },
        },
      }),
    },
  };
});

/**
 * 拦截器的回跳地址构造改由受控 spy 观测——jsdom 的 location 赋值不可断言（见下方 401 用例注），
 * 而「是否构造回跳」正是 P1-1「401 发生在 /login 上会冲掉 ?next=」的判据。
 * 只替换函数引用、保留真实实现（jest.requireActual），行为零偏移。
 */
jest.mock('./login-redirect', () => {
  const actual = jest.requireActual<typeof import('./login-redirect')>('./login-redirect');
  return { ...actual, buildLoginRedirect: jest.fn(actual.buildLoginRedirect) };
});

import { Api, setAuthHooks } from './api';
import { buildLoginRedirect } from './login-redirect';

/** 受控 spy（jest.mock 已替换为 jest.fn，保留真实实现） */
const redirectSpy = buildLoginRedirect as unknown as jest.Mock;

/** 从 listDocs 返回类型推导，fixture 与真实 DocSummary 保持同步，不硬编码形状 */
type PaginatedDocs = Awaited<ReturnType<typeof Api.docs.listDocs>>;
type DocSummary = PaginatedDocs['items'][number];

/** 构造最小 DocSummary（shared 契约仅 id/spaceId/path/title 必填） */
const mkDoc = (i: number): DocSummary => ({
  id: `doc-${i}`,
  spaceId: 'space-1',
  path: `docs/d${String(i).padStart(3, '0')}.md`,
  title: `Doc ${i}`,
});

describe('Api.docs.getTree / getFacets / getDocByPath（懒加载目录树 v1.70.0-dev）', () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  it('getTree 透传 prefix/双游标分页参数到 tree 端点', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        data: {
          prefix: 'docs/',
          folders: { items: [], total: 0, hasMore: false },
          docs: { items: [], total: 0, hasMore: false },
        },
      },
    });

    await Api.docs.getTree('space-1', { prefix: 'docs/', docsOffset: 50, foldersOffset: 200 });

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: '/doc-spaces/space-1/docs/tree',
        params: { prefix: 'docs/', docsOffset: 50, foldersOffset: 200 },
      }),
    );
  });

  it('getFacets 请求 facets 端点', async () => {
    mockRequest.mockResolvedValueOnce({
      data: { data: { types: [], tags: [], categories: [] } },
    });

    await Api.docs.getFacets('space-1');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', url: '/doc-spaces/space-1/docs/facets' }),
    );
  });

  it('getDocByPath 走 ?path= 精确契约：命中取首项，未命中返回 null', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        data: {
          items: [mkDoc(1)],
          total: 1,
          page: 1,
          pageSize: 20,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      },
    });
    const hit = await Api.docs.getDocByPath('space-1', 'docs/d001.md');
    expect(hit?.id).toBe('doc-1');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/doc-spaces/space-1/docs',
        params: { path: 'docs/d001.md' },
      }),
    );

    mockRequest.mockResolvedValueOnce({
      data: {
        data: {
          items: [],
          total: 0,
          page: 1,
          pageSize: 20,
          totalPages: 0,
          hasNext: false,
          hasPrev: false,
        },
      },
    });
    const miss = await Api.docs.getDocByPath('space-1', 'nope.md');
    expect(miss).toBeNull();
  });
});

describe('Api.docs 空间级导出 / 回导 bundle', () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  it('exportSpaceBundle：GET /doc-spaces/:id/export + 显式 120s 超时（大空间远超声明的 30s 默认）', async () => {
    const bundle = {
      formatVersion: 2,
      exportedAt: '2026-09-15T00:00:00Z',
      space: { name: 'S' },
    };
    mockRequest.mockResolvedValueOnce({ data: { data: bundle } });

    // apiRequest 解包 response.data.data → 返回的就是 bundle 本体（不是 { data: bundle }）
    await expect(Api.docs.exportSpaceBundle('space-1')).resolves.toEqual(bundle);

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: '/doc-spaces/space-1/export',
        timeout: 120000,
      }),
    );
  });

  it('importSpaceBundle：POST 端点 + bundle 原样作请求体 + 显式 120s 超时', async () => {
    const bundle = { formatVersion: 2, space: { name: 'S' }, docs: [{ path: 'a.md' }] };
    mockRequest.mockResolvedValueOnce({
      data: { data: { formatVersion: 2, importedAt: '2026-09-15T00:00:00Z' } },
    });

    await Api.docs.importSpaceBundle('space-1', bundle);

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: '/doc-spaces/space-1/import-bundle',
        data: bundle,
        timeout: 120000,
      }),
    );
  });

  it('importSpaceBundle：overwriteSpaceMeta 仅 true 时传 params（false/缺省不带，由后端缺省处理）', async () => {
    mockRequest.mockResolvedValue({ data: { data: {} } });
    const bundle = { formatVersion: 2, space: { name: 'S' } };

    await Api.docs.importSpaceBundle('space-1', bundle, true);
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { overwriteSpaceMeta: true } }),
    );

    await Api.docs.importSpaceBundle('space-1', bundle, false);
    expect(mockRequest).toHaveBeenLastCalledWith(expect.objectContaining({ params: undefined }));

    await Api.docs.importSpaceBundle('space-1', bundle);
    expect(mockRequest).toHaveBeenLastCalledWith(expect.objectContaining({ params: undefined }));
  });
});

describe('Api 拦截器（authHooks 注入，review-0831 任务 04e8d744 拆环）', () => {
  afterEach(() => {
    // setAuthHooks 是模块级变量，注入后跨用例残留——重置回默认空钩子（铁律 #17）
    setAuthHooks({ getToken: () => null, onUnauthorized: () => {} });
    // 地址栏是全局态：还原到根，避免跨用例污染 401 分支的 pathname 判据
    window.history.pushState({}, '', '/');
    redirectSpy.mockClear();
  });

  it('请求拦截器经 authHooks.getToken 注入 Authorization', () => {
    const requestHandler = mockRequestUse.mock.calls[0][0] as (config: {
      headers?: Record<string, string>;
    }) => typeof config;
    setAuthHooks({ getToken: () => 'test-token', onUnauthorized: () => {} });

    const config = requestHandler({ headers: {} });

    expect(config.headers?.Authorization).toBe('Bearer test-token');
  });

  it('401 响应拦截器触发 onUnauthorized', async () => {
    const onUnauthorized = jest.fn();
    setAuthHooks({ getToken: () => null, onUnauthorized });
    const responseErrorHandler = mockResponseUse.mock.calls[0][1] as (
      error: unknown,
    ) => Promise<never>;
    const error = {
      response: { status: 401, data: { message: 'unauthorized', code: 'AUTH_EXPIRED' } },
    };

    await expect(responseErrorHandler(error)).rejects.toBe(error);

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    // 注：handler 内 `window.location.href = ...` 的**导航**断言不可测——jsdom 的 location
    // 不可 redefine（defineProperty 抛 TypeError），赋值仅触发虚拟控制台 jsdomError 不抛错、
    // URL 不实际变化；此用例只钉死 onUnauthorized 契约。
    // 回跳地址构造由下方专用 spy 用例覆盖（P2-4），白名单矩阵由 lib/login-redirect.test.ts
    // 覆盖，AuthGuard 接线由 components/auth/auth-guard.test.tsx 覆盖。
  });

  it('401 非登录页：以当前 pathname + search + hash 构造回跳地址', async () => {
    window.history.pushState({}, '', '/tasks/abc?tab=desc#comment-2');
    setAuthHooks({ getToken: () => null, onUnauthorized: jest.fn() });
    const responseErrorHandler = mockResponseUse.mock.calls[0][1] as (
      error: unknown,
    ) => Promise<never>;
    const error = {
      response: { status: 401, data: { message: 'unauthorized', code: 'AUTH_EXPIRED' } },
    };

    await expect(responseErrorHandler(error)).rejects.toBe(error);

    // 三段地址原样传入：query 与 fragment 都不得丢（fragment 丢了深链锚点就漂回页首）
    expect(redirectSpy).toHaveBeenCalledWith('/tasks/abc', '?tab=desc', '#comment-2');
  });

  /**
   * P1-1 回归：登录失败本身就是 401（POST /auth/login）——若在 /login 上照常整页导航，
   * 会同时冲掉 URL 上的 `?next=`（深链丢失）与用户已输入的邮箱/错误文案。
   * 判据 = 不以当前地址构造回跳（jsdom 无法断言 location 赋值，故观测构造动作）。
   */
  it('401 发生在登录页：不构造回跳（保住 ?next= 与已输入内容/错误文案）', async () => {
    window.history.pushState({}, '', '/login?next=%2Ftasks%2Fabc');
    setAuthHooks({ getToken: () => null, onUnauthorized: jest.fn() });
    const responseErrorHandler = mockResponseUse.mock.calls[0][1] as (
      error: unknown,
    ) => Promise<never>;
    const error = {
      response: { status: 401, data: { message: 'invalid credentials', code: 'AUTH_FAILED' } },
    };

    await expect(responseErrorHandler(error)).rejects.toBe(error);

    expect(redirectSpy).not.toHaveBeenCalled();
  });
});

describe('Api.attachments（MinIO 媒体附件 P0，plan §5.1）', () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  it('upload：FormData + 覆盖默认 Content-Type + 绑定参数透传', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        data: {
          id: 'att-1',
          contentUrl: '/api/v1/attachments/att-1/content',
          originalName: 'a.png',
          mimeType: 'image/png',
          sizeBytes: 1,
          sha256: 'a'.repeat(64),
          topicId: 't1',
          docId: null,
          createdAt: '2026-09-09T00:00:00.000Z',
        },
      },
    });
    const file = new File(['x'], 'a.png', { type: 'image/png' });

    await Api.attachments.upload(file, { topicId: 't1' });

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: '/attachments',
        params: { topicId: 't1' },
        // 覆盖实例默认 application/json——axios 自动追加 multipart boundary
        headers: { 'Content-Type': 'multipart/form-data' },
      }),
    );
    const call = mockRequest.mock.calls[0][0];
    expect(call.data).toBeInstanceOf(FormData);
    expect(call.data.get('file')).toBe(file);
  });

  it('remove：DELETE 到附件 id', async () => {
    mockRequest.mockResolvedValueOnce({ data: { data: { deleted: true } } });

    await Api.attachments.remove('att-1');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'DELETE', url: '/attachments/att-1' }),
    );
  });

  it('getMine：分页参数透传', async () => {
    mockRequest.mockResolvedValueOnce({
      data: {
        data: { items: [], total: 0, page: 2, pageSize: 50, hasNext: false, hasPrev: false },
      },
    });

    await Api.attachments.getMine(2, 50);

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: '/attachments/mine',
        params: { page: 2, pageSize: 50 },
      }),
    );
  });
});

describe('Api.docs.transfers binary and metadata contracts', () => {
  beforeEach(() => mockRequest.mockReset());

  it('uses separate export/import creation routes and unwraps a 202 metadata envelope', async () => {
    mockRequest.mockResolvedValue({ status: 202, data: { code: 200, data: { id: 'job' } } });
    const signal = new AbortController().signal;
    expect(await Api.docs.transfers.createExport('space', 'stable-key', signal)).toEqual({
      id: 'job',
    });
    expect(mockRequest).toHaveBeenLastCalledWith({
      method: 'POST',
      url: '/doc-spaces/space/transfers/exports',
      data: { clientRequestId: 'stable-key' },
      signal,
    });
    await Api.docs.transfers.createImport(
      'space',
      { clientRequestId: 'stable-import', fileName: 'old.json', sizeBytes: 8 },
      signal,
    );
    expect(mockRequest).toHaveBeenLastCalledWith({
      method: 'POST',
      url: '/doc-spaces/space/transfers/imports',
      data: { clientRequestId: 'stable-import', fileName: 'old.json', sizeBytes: 8 },
      signal,
    });
  });

  it('sends raw Blob parts without a total-time deadline, retaining octet-stream and AbortSignal', async () => {
    mockRequest.mockResolvedValue({ data: { data: { nextPart: 3 } } });
    const part = new Blob(['raw\u0000bytes']);
    const signal = new AbortController().signal;
    await Api.docs.transfers.uploadPart('space', 'job', 2, part, signal);
    expect(mockRequest).toHaveBeenCalledWith({
      method: 'PUT',
      url: '/doc-spaces/space/transfers/job/parts/2',
      data: part,
      signal,
      timeout: 0,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(mockRequest.mock.calls[0][0].data).toBe(part);
  });

  it('downloads raw Blob without a total-time deadline through the authenticated instance', async () => {
    const blob = new Blob(['zip']);
    mockRequest.mockResolvedValue({ data: blob });
    const signal = new AbortController().signal;
    expect(await Api.docs.transfers.content('space', 'job', signal)).toBe(blob);
    expect(mockRequest).toHaveBeenCalledWith({
      method: 'GET',
      url: '/doc-spaces/space/transfers/job/content',
      responseType: 'blob',
      timeout: 0,
      signal,
    });
    const interceptor = mockRequestUse.mock.calls[0][0];
    setAuthHooks({ getToken: () => 'jwt-transfer', onUnauthorized: jest.fn() });
    expect(interceptor({ headers: {} }).headers.Authorization).toBe('Bearer jwt-transfer');
    setAuthHooks({ getToken: () => null, onUnauthorized: jest.fn() });
  });

  it('keeps default overwrite false and kind-specific retries on the same job', async () => {
    mockRequest.mockResolvedValue({ data: { data: {} } });
    await Api.docs.transfers.confirm('space', 'job', false);
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: '/doc-spaces/space/transfers/job/confirm',
        data: { overwriteSpaceMeta: false },
      }),
    );
    await Api.docs.transfers.retry('space', 'job', 'export');
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: '/doc-spaces/space/transfers/exports/job/retry',
      }),
    );
    await Api.docs.transfers.retry('space', 'job', 'import');
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: '/doc-spaces/space/transfers/imports/job/retry',
      }),
    );
  });

  it('queries bounded results and failed-only pagination rather than fetching the whole job', async () => {
    mockRequest.mockResolvedValue({ data: { data: {} } });
    await Api.docs.transfers.items('space', 'job', 2, true);
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: '/doc-spaces/space/transfers/job/items',
        params: { page: 2, pageSize: 50, status: 'failed' },
      }),
    );
    await Api.docs.transfers.items('space', 'job', 1, false);
    expect(mockRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { page: 1, pageSize: 50 } }),
    );
  });
});
