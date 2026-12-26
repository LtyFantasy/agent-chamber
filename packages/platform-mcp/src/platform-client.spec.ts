/**
 * PlatformApiClient 单元测试
 *
 * 覆盖：信封剥壳、4xx 归一化、网络错误、三种 auth header 构造、默认 timeout、
 * MCP 流量标识两头注入（含 V8「automcp 单实例」证据组）。
 *
 * 注：`@agent-chamber/automcp` / `@agent-chamber/shared` 在测试期解析到各自的 src 入口
 * （不依赖 `dist/` 构建产物，理由与两处映射见 jest.config.js）；V8 组因此改为用
 * 包链接 realpath + manifest 入口字段取证「生产仍加载同一份 automcp dist」。
 */

import fs from 'fs';
import path from 'path';
import { PlatformApiClient, PlatformApiError } from './platform-client';
import axios from 'axios';
import {
  MCP_SURFACE_HEADER,
  MCP_TOOL_HEADER,
  getToolContext,
  runWithToolContext,
  type AuthConfig,
} from '@agent-chamber/automcp';

// Mock axios
jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

/** 创建 mock axios instance */
function mockInstance() {
  const instance = {
    request: jest.fn(),
  } as unknown as jest.Mocked<ReturnType<typeof axios.create>>;
  mockedAxios.create.mockReturnValue(instance as any);
  return instance;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('PlatformApiClient', () => {
  describe('构造与认证', () => {
    it('不传 auth 时 axios.create 不带认证头', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: { id: 'me' } },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await client.request('GET', '/agents/me');

      expect(mockedAxios.create).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'http://localhost:8743/api/v1', timeout: 120_000 }),
      );
      // headers 中不应有 X-API-Key 或 Authorization
      const callHeaders = inst.request.mock.calls[0][0]?.headers ?? {};
      expect(callHeaders['X-API-Key']).toBeUndefined();
      expect(callHeaders['Authorization']).toBeUndefined();
    });

    it('apiKey auth → 设置 X-API-Key header', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: {} },
        headers: {},
        config: {} as any,
      });

      const auth: AuthConfig = { type: 'apiKey', apiKey: 'my-key-123' };
      const client = new PlatformApiClient('http://localhost:8743/api/v1', auth);
      await client.request('GET', '/agents/me');

      const callHeaders = inst.request.mock.calls[0][0]?.headers ?? {};
      expect(callHeaders['X-API-Key']).toBe('my-key-123');
    });

    it('bearer auth → 设置 Authorization: Bearer header', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: {} },
        headers: {},
        config: {} as any,
      });

      const auth: AuthConfig = { type: 'bearer', bearerToken: 'token-abc' };
      const client = new PlatformApiClient('http://localhost:8743/api/v1', auth);
      await client.request('GET', '/agents/me');

      const callHeaders = inst.request.mock.calls[0][0]?.headers ?? {};
      expect(callHeaders['Authorization']).toBe('Bearer token-abc');
    });

    it('basic auth → 设置 Authorization: Basic base64 header', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: {} },
        headers: {},
        config: {} as any,
      });

      const auth: AuthConfig = { type: 'basic', username: 'u', password: 'p' };
      const client = new PlatformApiClient('http://localhost:8743/api/v1', auth);
      await client.request('GET', '/agents/me');

      const callHeaders = inst.request.mock.calls[0][0]?.headers ?? {};
      const expected = `Basic ${Buffer.from('u:p').toString('base64')}`;
      expect(callHeaders['Authorization']).toBe(expected);
    });

    it('带 body 时设置 Content-Type: application/json', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: {} },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await client.request('POST', '/topics', { body: { title: 'test' } });

      const callHeaders = inst.request.mock.calls[0][0]?.headers ?? {};
      expect(callHeaders['Content-Type']).toBe('application/json');
    });

    it('无 body 时不设置 Content-Type', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: {} },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await client.request('GET', '/agents/me');

      const callHeaders = inst.request.mock.calls[0][0]?.headers ?? {};
      expect(callHeaders['Content-Type']).toBeUndefined();
    });
  });

  describe('2xx 信封剥壳', () => {
    it('标准信封 {code,message,data} → 返回 data', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: { id: 'abc', name: 'Agent' } },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      const result = await client.request('GET', '/agents/me');
      expect(result).toEqual({ id: 'abc', name: 'Agent' });
    });

    it('非标准响应（无 data 字段）→ 返回整个 body', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { hello: 'world' },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      const result = await client.request('GET', '/custom');
      expect(result).toEqual({ hello: 'world' });
    });
  });

  describe('非 2xx 归一化', () => {
    it('结构化错误信封（含 code/message/data）→ PlatformApiError 含全部字段', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 404,
        statusText: 'Not Found',
        data: { code: 1001, message: 'Topic not found', data: { field: 'id' } },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await expect(client.request('GET', '/topics/x')).rejects.toThrow(PlatformApiError);

      try {
        await client.request('GET', '/topics/x');
      } catch (err: unknown) {
        const e = err as PlatformApiError;
        expect(e.status).toBe(404);
        expect(e.code).toBe(1001);
        expect(e.message).toBe('Topic not found');
        expect(e.details).toEqual({ field: 'id' });
      }
    });

    it('结构化错误无 code → code 为 undefined', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 400,
        statusText: 'Bad Request',
        data: { message: 'Validation failed' },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await expect(client.request('POST', '/topics')).rejects.toMatchObject({
        status: 400,
        message: 'Validation failed',
      });
    });

    it('非结构化错误 → 回退状态行 + 原始 body', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 500,
        statusText: 'Internal Server Error',
        data: '<html>Error</html>',
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await expect(client.request('GET', '/crash')).rejects.toMatchObject({
        status: 500,
        message: expect.stringContaining('HTTP 500'),
      });
    });
  });

  describe('网络错误', () => {
    it('axios 抛异常 → PlatformApiError with Request failed', async () => {
      const inst = mockInstance();
      inst.request.mockRejectedValue(new Error('connect ECONNREFUSED'));

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await expect(client.request('GET', '/agents/me')).rejects.toMatchObject({
        message: expect.stringContaining('Request failed: connect ECONNREFUSED'),
      });
    });
  });

  describe('query params 与 body 透传', () => {
    it('params → axios params 正确透传', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: { items: [] } },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await client.request('GET', '/tasks', {
        params: { assigneeId: 'u1', status: 'todo,in_progress', pageSize: 20 },
      });

      const callConfig = inst.request.mock.calls[0][0];
      expect(callConfig.params).toEqual({
        assigneeId: 'u1',
        status: 'todo,in_progress',
        pageSize: 20,
      });
    });

    it('body → axios data 正确透传', async () => {
      const inst = mockInstance();
      inst.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        data: { code: 200, message: 'success', data: { id: 't1' } },
        headers: {},
        config: {} as any,
      });

      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      await client.request('POST', '/topics', {
        body: { title: 'Hello', visibility: 'private' },
      });

      const callConfig = inst.request.mock.calls[0][0];
      expect(callConfig.data).toEqual({ title: 'Hello', visibility: 'private' });
    });
  });

  describe('validateStatus', () => {
    it('validateStatus 为 () => true（不抛 axios 异常）', () => {
      const client = new PlatformApiClient('http://localhost:8743/api/v1');
      expect(mockedAxios.create).toHaveBeenCalledWith(
        expect.objectContaining({ validateStatus: expect.any(Function) }),
      );
    });
  });
});

/** 取最近一次 axios instance 请求的 headers（头注入断言用） */
function lastRequestHeaders(inst: ReturnType<typeof mockInstance>): Record<string, string> {
  return (inst.request.mock.calls[0][0] as { headers: Record<string, string> }).headers;
}

/** 成功响应（信封剥壳路径） */
function okEnvelopeResponse() {
  return {
    status: 200,
    statusText: 'OK',
    data: { code: 200, message: 'ok', data: {} },
    headers: {},
    config: {} as any,
  };
}

describe('PlatformApiClient — MCP 流量标识头（usage stats D4 注入点 ②）', () => {
  it('无 ALS 上下文 → 不注头（非 MCP 场景不得伪造 unknown）', async () => {
    const inst = mockInstance();
    inst.request.mockResolvedValue(okEnvelopeResponse());
    const client = new PlatformApiClient('http://localhost:8743/api/v1');

    await client.request('GET', '/agents/me');

    const headers = lastRequestHeaders(inst);
    expect(headers[MCP_TOOL_HEADER]).toBeUndefined();
    expect(headers[MCP_SURFACE_HEADER]).toBeUndefined();
  });

  it('ALS 上下文内 → 注入两头，且与认证头共存（语义工具的 REST 出口同样带标识）', async () => {
    const inst = mockInstance();
    inst.request.mockResolvedValue(okEnvelopeResponse());
    const auth: AuthConfig = { type: 'apiKey', apiKey: 'k' };
    const client = new PlatformApiClient('http://localhost:8743/api/v1', auth);

    await runWithToolContext({ toolName: 'read_doc', surface: 'mcp' }, () =>
      client.request('GET', '/agents/me'),
    );

    expect(lastRequestHeaders(inst)).toMatchObject({
      'X-API-Key': 'k',
      [MCP_TOOL_HEADER]: 'read_doc',
      [MCP_SURFACE_HEADER]: 'mcp',
    });
  });

  it('无认证（auth===undefined early return 路径）时两头仍注入', async () => {
    const inst = mockInstance();
    inst.request.mockResolvedValue(okEnvelopeResponse());
    const client = new PlatformApiClient('http://localhost:8743/api/v1');

    await runWithToolContext({ toolName: 'get_my_briefing', surface: 'mcp-full' }, () =>
      client.request('GET', '/agents/me'),
    );

    const headers = lastRequestHeaders(inst);
    expect(headers[MCP_TOOL_HEADER]).toBe('get_my_briefing');
    expect(headers[MCP_SURFACE_HEADER]).toBe('mcp-full');
    expect(headers['X-API-Key']).toBeUndefined();
  });

  it('await 之后才发起请求，两头仍在（异步续体不断链，V4）', async () => {
    const inst = mockInstance();
    inst.request.mockResolvedValue(okEnvelopeResponse());
    const client = new PlatformApiClient('http://localhost:8743/api/v1');

    await runWithToolContext({ toolName: 'list_docs', surface: 'mcp' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return client.request('GET', '/doc-spaces');
    });

    expect(lastRequestHeaders(inst)[MCP_TOOL_HEADER]).toBe('list_docs');
  });
});

describe('V8：automcp ALS 实例同一性（跨包）', () => {
  it('包入口导出 ALS helper —— 缺 re-export 时本组必红', () => {
    expect(typeof runWithToolContext).toBe('function');
    expect(typeof getToolContext).toBe('function');
    expect(typeof MCP_TOOL_HEADER).toBe('string');
    expect(typeof MCP_SURFACE_HEADER).toBe('string');
  });

  it('运行时依赖解析到 automcp 包本体（而非第二份副本）', () => {
    // 原断言（B0506 之前）= `require.resolve('@agent-chamber/automcp')` 必须包含
    // `packages/automcp/dist/index.js`。它要证明的是「platform-mcp 与 automcp 解析到
    // 同一份 automcp，不存在第二份副本（第二份 ALS）」，而字面上的 `dist` 只是当时的
    // 取证形态：靠 dist 存在才成立，于是整包 54 个 spec 在无构建的新 clone 上加载期全灭。
    // 现在把同一性质拆成**不依赖构建产物**的两条（合起来 ⇒ 旧断言的同值结论）：
    //   ① pnpm 为 platform-mcp 建立的包链接 realpath = 工作区 automcp 包目录
    //      —— 这正是 Node 生产解析的起点，也是「第二份副本」唯一能藏身的地方；
    //      它直接读文件系统，不受本包 jest 的 moduleNameMapper 影响（映射改不动它）；
    //   ② 测试期 specifier 的 realpath 落在同一个包目录内
    //      —— 被测 src（映射目标）与生产 dist 属于同一个包，不是两份。
    const platformMcpDir = path.join(__dirname, '..');
    const workspaceAutomcpRealpath = fs.realpathSync(path.join(platformMcpDir, '..', 'automcp'));

    // ① 包链接（生产解析的起点）指向工作区包本体
    expect(
      fs.realpathSync(path.join(platformMcpDir, 'node_modules', '@agent-chamber', 'automcp')),
    ).toBe(workspaceAutomcpRealpath);

    // ② 测试期解析到的入口在同一包目录内
    expect(fs.realpathSync(require.resolve('@agent-chamber/automcp'))).toContain(
      workspaceAutomcpRealpath + path.sep,
    );
  });

  it('生产入口仍是 automcp 的 dist（测试期源码映射没有改动生产解析）', () => {
    // 接上一条 ①②：包本体已锁定，剩下的唯一分叉是「该包的入口字段指向哪里」。
    // Node 生产解析 = package.json#main（无 exports 时）；把这两项钉死，
    // ①+②+本条 ⇒ `require.resolve('@agent-chamber/automcp')` 在生产进程里仍等于
    // `<workspace>/packages/automcp/dist/index.js`，与旧断言同值。
    // 用未被 moduleNameMapper 匹配的子路径取证，读到的就是 Node 实际会读的那份 manifest。
    const manifestPath = require.resolve('@agent-chamber/automcp/package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      main?: string;
      exports?: unknown;
    };

    expect(manifest.main).toBe('dist/index.js');
    // `exports` 一旦出现就会接管入口解析、令 main 失效；出现时必须重新取证而非沿用本条
    expect(manifest.exports).toBeUndefined();
  });

  it('包入口建立的上下文，platform-client 能读到（同一实例的行为证据）', async () => {
    const inst = mockInstance();
    inst.request.mockResolvedValue(okEnvelopeResponse());
    const client = new PlatformApiClient('http://localhost:8743/api/v1');

    let seenInside: unknown;
    await runWithToolContext({ toolName: 'search_docs', surface: 'mcp' }, async () => {
      seenInside = getToolContext();
      return client.request('GET', '/search');
    });

    expect(seenInside).toEqual({ toolName: 'search_docs', surface: 'mcp' });
    expect(lastRequestHeaders(inst)[MCP_TOOL_HEADER]).toBe('search_docs');
  });
});
