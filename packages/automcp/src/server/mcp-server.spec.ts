/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - MCP HTTP 统一出口与内容保真
 *
 * [代码职责]
 *   - 验证映射/custom 同出口、格式头、JSON 根包装、错误与独立内容保留
 *
 * [权威文档]
 *   - 主文档: docs/integrations/automcp.md §5.2 — 内容格式与协议协商
 *   - 补充: docs/integrations/automcp.md §9.1 — JSON-RPC 错误码与写入边界
 *
 * [关键不变量]
 *   - 协议版本不代表应用消费能力；缺省完整 text、显式 structured、错误可读且不丢数据
 *
 * [关联代码]
 *   - server/mcp-server.ts / server/protocol-version.ts
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import express from 'express';
import http from 'http';
import request from 'supertest';
import { McpServer } from './mcp-server';
import { HttpProxy } from '../proxy/http-proxy';
import { getToolContext } from './tool-context';
import { buildUnavailableToolIndex } from './surface-routing';
import { reportToolInvocation } from './usage-reporter';
import type { ToolMapping, ToolCallResult, CustomTool, CustomToolContext } from '../types';

// Mock HttpProxy
jest.mock('../proxy/http-proxy');
const MockedHttpProxy = HttpProxy as jest.MockedClass<typeof HttpProxy>;

// 上报是 fire-and-forget 的副作用：mock 掉发送层才能在 tools/call 路径上断言载荷形状
jest.mock('./usage-reporter');
const mockedReport = reportToolInvocation as jest.MockedFunction<typeof reportToolInvocation>;

describe('McpServer', () => {
  let app: express.Application;
  let proxy: jest.Mocked<HttpProxy>;
  let server: McpServer;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    proxy = new HttpProxy('https://api.example.com') as jest.Mocked<HttpProxy>;
    MockedHttpProxy.mockClear();
    server = new McpServer(app, 0, proxy);
  });

  afterEach(async () => {
    await server.stop();
  });

  /**
   * 辅助函数：创建基础 ToolMapping
   */
  function makeMapping(name: string, overrides: Partial<ToolMapping> = {}): ToolMapping {
    return {
      tool: {
        name,
        description: `Tool ${name}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      operation: {
        operationId: name,
        method: 'get',
        path: '/test',
        summary: 'Test',
        parameters: [],
        responses: {},
      },
      paramLocations: {},
      ...overrides,
    };
  }

  describe('initialize 请求', () => {
    it('should return correct initialize result', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        });

      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(1);
      expect(res.body.result).toEqual({
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: 'automcp',
          version: '0.1.0',
        },
      });
    });

    /**
     * 辅助函数：以指定 protocolVersion 发起 initialize
     *
     * @param protocolVersion - undefined = params 里不带该字段（模拟不规范客户端）
     */
    function initializeWith(protocolVersion: string | undefined) {
      const params: Record<string, unknown> = {
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      };
      if (protocolVersion !== undefined) {
        params.protocolVersion = protocolVersion;
      }

      return request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', id: 9, method: 'initialize', params });
    }

    it('协商：2024-11-05 客户端 → 原样回 2024-11-05（不得硬编码成最新版）', async () => {
      await server.start();

      const res = await initializeWith('2024-11-05');

      expect(res.status).toBe(200);
      expect(res.body.result.protocolVersion).toBe('2024-11-05');
    });

    it('协商：2025-03-26 / 2025-06-18 原样回', async () => {
      await server.start();

      const resEarly = await initializeWith('2025-03-26');
      const resLatest = await initializeWith('2025-06-18');

      expect(resEarly.body.result.protocolVersion).toBe('2025-03-26');
      expect(resLatest.body.result.protocolVersion).toBe('2025-06-18');
    });

    it('协商：本端不认识的新版本 → 回服务端最高版本 2025-06-18', async () => {
      await server.start();

      const res = await initializeWith('2099-01-01');

      expect(res.body.result.protocolVersion).toBe('2025-06-18');
    });

    it('协商：缺失 protocolVersion → 回服务端最高版本（不报错，保持握手可用）', async () => {
      await server.start();

      const res = await initializeWith(undefined);

      expect(res.status).toBe(200);
      expect(res.body.result.protocolVersion).toBe('2025-06-18');
    });
  });

  describe('tools/list 请求', () => {
    it('should return all registered tool definitions', async () => {
      const mappings = [makeMapping('list_topics'), makeMapping('create_topic')];
      server.registerTools(mappings);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
        });

      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(2);
      expect(res.body.result.tools).toHaveLength(2);
      expect(res.body.result.tools[0].name).toBe('list_topics');
      expect(res.body.result.tools[1].name).toBe('create_topic');
    });

    it('should return empty tools array when no tools registered', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/list',
        });

      expect(res.status).toBe(200);
      expect(res.body.result.tools).toEqual([]);
    });
  });

  describe('tools/call 请求', () => {
    it('should successfully call proxy and return result', async () => {
      const mockResult: ToolCallResult = {
        content: [{ type: 'text', text: '{"id": "abc"}' }],
      };
      proxy.execute.mockResolvedValueOnce(mockResult);

      const mappings = [
        makeMapping('list_topics', {
          tool: {
            name: 'list_topics',
            description: 'Tool list_topics',
            inputSchema: {
              type: 'object',
              properties: { page: { type: 'number' } },
              additionalProperties: false,
            },
          },
        }),
      ];
      server.registerTools(mappings);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .set('MCP-Protocol-Version', '2025-06-18')
        .set('Mcp-Content-Format', 'structured')
        .send({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'list_topics',
            arguments: { page: 1 },
          },
        });

      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(4);
      // proxy 返回的 JSON text 经框架归一化收敛为单载荷：text 降为占位，数据在 structuredContent
      // 显式 Mcp-Content-Format 才选择 structured；协议日期不代表应用消费能力。
      expect(res.body.result).toEqual({
        content: [{ type: 'text', text: '[structured]' }],
        structuredContent: { id: 'abc' },
      });
      expect(proxy.execute).toHaveBeenCalledWith(
        expect.objectContaining({ tool: expect.objectContaining({ name: 'list_topics' }) }),
        { page: 1 },
        undefined,
      );
    });

    it('should return error when tool not found', async () => {
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'non_existent_tool',
            arguments: {},
          },
        });

      expect(res.status).toBe(200);
      expect(res.body.result).toEqual({
        content: [{ type: 'text', text: 'Tool not found: non_existent_tool' }],
        isError: true,
      });
    });

    it('should handle missing params gracefully', async () => {
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
        });

      expect(res.status).toBe(200);
      expect(res.body.result).toEqual({
        content: [{ type: 'text', text: 'Missing params for tools/call' }],
        isError: true,
      });
    });
  });

  describe('未知 method', () => {
    it('should return -32601 for unknown method', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 7,
          method: 'unknown/method',
        });

      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(7);
      expect(res.body.error).toEqual({
        code: -32601,
        message: 'Method not found: unknown/method',
      });
    });
  });

  describe('缺少 method', () => {
    it('should return -32600 when method is missing', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 8,
        });

      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(8);
      expect(res.body.error).toEqual({
        code: -32600,
        message: 'Invalid request: missing method or id',
      });
    });

    it('should return -32600 when method is empty string', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 9,
          method: '',
        });

      expect(res.status).toBe(200);
      expect(res.body.error).toEqual({
        code: -32600,
        message: 'Invalid request: missing method or id',
      });
    });

    it('should return -32600 when id is missing', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          method: 'initialize',
        });

      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBeNull();
      expect(res.body.error).toEqual({
        code: -32600,
        message: 'Invalid request: missing method or id',
      });
    });
  });

  describe('JSON parse error', () => {
    it('should return -32700 for invalid JSON body', async () => {
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .send('not valid json');

      // express.json() middleware returns 400 for invalid JSON
      // before the route handler is invoked
      expect(res.status).toBe(400);
    });
  });

  describe('start/stop 生命周期', () => {
    it('should start server and return URL', async () => {
      const url = await server.start();
      expect(url).toMatch(/^http:\/\/localhost:\d+$/u);
      expect(new URL(url).port).not.toBe('0');
    });

    it('should stop server without error', async () => {
      await server.start();
      await expect(server.stop()).resolves.toBeUndefined();
    });

    it('should stop gracefully when server was never started', async () => {
      await expect(server.stop()).resolves.toBeUndefined();
    });
  });

  describe('健康检查', () => {
    it('should return ok on GET /health', async () => {
      await server.start();

      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  describe('自定义 basePath', () => {
    afterEach(async () => {
      await server.stop();
    });

    it('should serve JSON-RPC on configured basePath', async () => {
      // 端口 9879（原 9877）：9877 被 Windows 宿主进程占用（WSL2 localhost 转发镜像
      // Windows 端口，WSL 内 ss/lsof 不可见、bind 必 EADDRINUSE——同族坑见 9876/Blender）
      server = new McpServer(app, 9879, proxy, '/mcp-full');
      server.registerTools([makeMapping('custom_path_tool')]);
      await server.start();

      const res = await request(app)
        .post('/mcp-full')
        .send({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/list',
        });

      expect(res.status).toBe(200);
      expect(res.body.result.tools).toHaveLength(1);
      expect(res.body.result.tools[0].name).toBe('custom_path_tool');
    });

    it('should not respond on default /mcp when custom basePath is set', async () => {
      server = new McpServer(app, 9878, proxy, '/mcp-full');
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/list',
        });

      expect(res.status).toBe(404);
    });
  });

  describe('custom tools', () => {
    /**
     * 辅助函数：创建 CustomTool
     */
    function makeCustomTool(
      name: string,
      handler?: CustomTool['handler'],
      overrides: Partial<CustomTool['tool']> = {},
    ): CustomTool {
      return {
        tool: {
          name,
          description: `Custom tool ${name}`,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          ...overrides,
        },
        handler:
          handler ??
          (async () => ({
            content: [{ type: 'text', text: 'ok' }],
          })),
      };
    }

    describe('tools/list 含 custom tools', () => {
      it('① custom tools 出现在 tools/list 尾部', async () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);
        const autoMappings = [makeMapping('auto_tool')];
        server.registerTools(autoMappings);

        const ctA = makeCustomTool('custom_a');
        const ctB = makeCustomTool('custom_b');
        server.registerCustomTools([ctA, ctB]);

        await server.start();

        const res = await request(app)
          .post('/mcp')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
          });

        expect(res.status).toBe(200);
        expect(res.body.result.tools).toHaveLength(3);
        expect(res.body.result.tools[0].name).toBe('auto_tool');
        expect(res.body.result.tools[1].name).toBe('custom_a');
        expect(res.body.result.tools[2].name).toBe('custom_b');
      });
    });

    describe('tools/call 路由到 custom tool', () => {
      it('② handler 收到正确 args 与 ctx（X-API-Key 透传进 ctx.auth）', async () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);

        const handler = jest.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'done' }],
        });
        // 该 tool 的 schema 必须声明 param1——本轮起未知键 fail-closed（MCP-ARG-1），
        // 本用例的意图是"声明过的键原样到达 handler"
        const ctFoo = makeCustomTool('foo_tool', handler, {
          inputSchema: {
            type: 'object',
            properties: { param1: { type: 'string' } },
            additionalProperties: false,
          },
        });
        server.registerCustomTools([ctFoo]);
        await server.start();

        await request(app)
          .post('/mcp')
          .set('X-API-Key', 'my-secret-key')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'foo_tool',
              arguments: { param1: 'val1' },
            },
          });

        expect(handler).toHaveBeenCalledTimes(1);
        // 第一个参数：args
        expect(handler).toHaveBeenCalledWith(
          { param1: 'val1' },
          expect.objectContaining({
            baseUrl: 'http://localhost:8743/api/v1',
            auth: { type: 'apiKey', apiKey: 'my-secret-key' },
          }),
        );
      });

      it('③ client 无 auth header 时 ctx.auth = fallbackAuth', async () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);

        const fallbackAuth = { type: 'apiKey' as const, apiKey: 'fallback-key' };
        const handler = jest.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'done' }],
        });
        const ctFoo = makeCustomTool('bar_tool', handler);
        server.registerCustomTools([ctFoo], fallbackAuth);
        await server.start();

        // 不传任何 auth header
        await request(app)
          .post('/mcp')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'bar_tool',
              arguments: {},
            },
          });

        expect(handler).toHaveBeenCalledTimes(1);
        expect(handler).toHaveBeenCalledWith(
          {},
          expect.objectContaining({
            baseUrl: 'http://localhost:8743/api/v1',
            auth: { type: 'apiKey', apiKey: 'fallback-key' },
          }),
        );
      });

      it('④ handler 抛异常 → isError:true 文本结果（非 JSON-RPC error）', async () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);

        const handler = jest.fn().mockRejectedValue(new Error('something went wrong'));
        const ctFail = makeCustomTool('fail_tool', handler);
        server.registerCustomTools([ctFail]);
        await server.start();

        const res = await request(app)
          .post('/mcp')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'fail_tool',
              arguments: {},
            },
          });

        expect(res.status).toBe(200);
        // 应该是 JSON-RPC 成功响应，包含 isError:true 的 result（非 error 字段）
        expect(res.body.result).toEqual({
          content: [{ type: 'text', text: 'something went wrong' }],
          isError: true,
        });
        expect(res.body.error).toBeUndefined();
      });

      it('⑦ 未知 tool 仍返回 Tool not found', async () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);

        const ctFoo = makeCustomTool('baz_tool');
        server.registerCustomTools([ctFoo]);
        await server.start();

        const res = await request(app)
          .post('/mcp')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'nonexistent',
              arguments: {},
            },
          });

        expect(res.body.result).toEqual({
          content: [{ type: 'text', text: 'Tool not found: nonexistent' }],
          isError: true,
        });
      });
    });

    describe('registerCustomTools 重名检测', () => {
      it('⑤ 与自动映射 tool 重名 → registerCustomTools throw', () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);
        server.registerTools([makeMapping('shared_name')]);

        const ctDup = makeCustomTool('shared_name');
        expect(() => {
          server.registerCustomTools([ctDup]);
        }).toThrow(/conflicts with an automatically-mapped tool/);
      });

      it('⑥ custom tools 内部重名 → throw', () => {
        const baseUrl = 'http://localhost:8743/api/v1';
        server = new McpServer(app, 0, proxy, '/mcp', baseUrl);

        const ctA = makeCustomTool('dup_name');
        const ctB = makeCustomTool('dup_name');
        expect(() => {
          server.registerCustomTools([ctA, ctB]);
        }).toThrow(/Duplicate custom tool name/);
      });
    });
  });

  /**
   * tools/call 入参校验（MCP-ARG-1：未知键曾静默丢弃）
   *
   * 事故：memory_controller_nominate 误传 `content`（正确键 `contentOverride`），键被
   * paramLocations 静默丢弃 → 记忆建成但正文为空。本轮起未知键 fail-closed：不发上游
   * 请求，错误文本必须点名未知键与合法键（可行动）。
   */
  describe('tools/call 入参校验（fail-closed 白名单）', () => {
    /** 造一个声明了 contentOverride 的映射工具（事故形状的最小复刻） */
    function makeNominateMapping(name = 'memory_controller_nominate'): ToolMapping {
      return makeMapping(name, {
        tool: {
          name,
          description: 'Nominate a claim',
          inputSchema: {
            type: 'object',
            properties: {
              contentOverride: { type: 'string' },
              category: { type: 'string' },
            },
            required: ['category'],
            additionalProperties: false,
          },
        },
      });
    }

    /** 发起 tools/call 并返回 supertest 响应 */
    function callTool(name: string, args: Record<string, unknown>) {
      return request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        });
    }

    it('① 映射工具带未知键 → isError + 文本含未知键与合法键，且不调用 proxy', async () => {
      server.registerTools([makeNominateMapping()]);
      await server.start();

      const res = await callTool('memory_controller_nominate', {
        category: 'ruling',
        content: '正文',
      });

      expect(res.status).toBe(200);
      expect(res.body.result.isError).toBe(true);
      const text = res.body.result.content[0].text as string;
      expect(text).toContain('memory_controller_nominate');
      expect(text).toContain('"content"');
      // 合法键清单：既提示正确键，也说明"未知参数此前会被静默忽略"
      expect(text).toContain('"contentOverride"');
      expect(text).toContain('"category"');
      expect(text).toMatch(/previously dropped silently before the upstream REST request/);
      // fail-closed 的核心：一个字节都不发上游
      expect(proxy.execute).not.toHaveBeenCalled();
    });

    it('② 全部键都是声明过的 → 原样透传给 proxy', async () => {
      proxy.execute.mockResolvedValueOnce({ content: [{ type: 'text', text: '{"ok":true}' }] });
      server.registerTools([makeNominateMapping()]);
      await server.start();

      const res = await callTool('memory_controller_nominate', {
        category: 'ruling',
        contentOverride: '正文',
      });

      expect(res.body.result.isError).toBeUndefined();
      expect(proxy.execute).toHaveBeenCalledTimes(1);
      expect(proxy.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: expect.objectContaining({ name: 'memory_controller_nominate' }),
        }),
        { category: 'ruling', contentOverride: '正文' },
        undefined,
      );
    });

    it('③ 无参工具（properties 为空）带任意键 → 报错且提示该工具不接受参数', async () => {
      server.registerTools([makeMapping('get_current_user')]);
      await server.start();

      const res = await callTool('get_current_user', { page: 1 });

      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).toContain('This tool takes no arguments');
      expect(proxy.execute).not.toHaveBeenCalled();
    });

    it('④ custom tool 带未知键 → 报错且 handler 不被调用', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
      server.registerCustomTools([
        {
          tool: {
            name: 'record_experience',
            description: 'Record an experience',
            inputSchema: {
              type: 'object',
              properties: { title: { type: 'string' }, content: { type: 'string' } },
              additionalProperties: false,
            },
          },
          handler,
        },
      ]);
      await server.start();

      const res = await callTool('record_experience', { title: 't', contentx: 'c' });

      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).toContain('"contentx"');
      // 文案分支锁定：custom tool 的未知键此前是「原样进 handler」，不能说成「不进 REST」
      expect(res.body.result.content[0].text).toContain(
        'previously passed through to the tool handler',
      );
      expect(handler).not.toHaveBeenCalled();
    });

    it('⑤ arguments 非对象（数组）→ 明确报错（不产生 "0"/"1" 这类假未知键）', async () => {
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      const res = await callTool('list_topics', ['a'] as unknown as Record<string, unknown>);

      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.content[0].text).toContain('must be a JSON object');
      expect(proxy.execute).not.toHaveBeenCalled();
    });

    it('⑥ tools/list 补 additionalProperties:false 且不改写调用方传入的 schema 对象', async () => {
      const originalSchema = { type: 'object', properties: { flag: { type: 'boolean' } } };
      server.registerCustomTools([
        {
          tool: {
            name: 'handwritten_schema_tool',
            description: 'schema 未写 additionalProperties',
            inputSchema: originalSchema,
          },
          handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        },
      ]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

      const advertised = res.body.result.tools[0].inputSchema;
      expect(advertised.additionalProperties).toBe(false);
      expect(advertised.properties).toEqual({ flag: { type: 'boolean' } });
      // 注册期归一化必须构造新对象：入参 schema 属于调用方（模块导出对象），
      // 原地改写会让同一模块被第二个 server 实例挂载时带上不属于它的策略
      expect(originalSchema).not.toHaveProperty('additionalProperties');
    });

    it('⑦ 显式 additionalProperties:true（作者 opt-in 自由参数）→ 任意键放行到 handler', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
      server.registerCustomTools([
        {
          tool: {
            name: 'free_form_tool',
            description: '作者显式允许任意键',
            inputSchema: {
              type: 'object',
              properties: { kind: { type: 'string' } },
              additionalProperties: true,
            },
          },
          handler,
        },
      ]);
      await server.start();

      const res = await callTool('free_form_tool', { kind: 'k', anything: 'v', nested: { a: 1 } });

      expect(res.body.result.isError).toBeUndefined();
      expect(handler).toHaveBeenCalledWith(
        { kind: 'k', anything: 'v', nested: { a: 1 } },
        expect.anything(),
      );
      // advertised 与运行时同口径：显式 true 不被注册期归一化覆盖
      const listRes = await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect(listRes.body.result.tools[0].inputSchema.additionalProperties).toBe(true);
    });

    it('⑧ 未知键超过 10 个 → 只列前 10 个并折叠为 "… and N more"', async () => {
      server.registerTools([makeNominateMapping()]);
      await server.start();

      // 12 个未知键（模拟整段 DSL 被当参数塞入）
      const args: Record<string, unknown> = { category: 'ruling' };
      for (let i = 1; i <= 12; i += 1) {
        args[`bogus_${String(i).padStart(2, '0')}`] = i;
      }

      const res = await callTool('memory_controller_nominate', args);

      expect(res.body.result.isError).toBe(true);
      const text = res.body.result.content[0].text as string;
      expect(text).toContain('"bogus_01"');
      expect(text).toContain('"bogus_10"');
      expect(text).not.toContain('"bogus_11"');
      expect(text).toContain('… and 2 more');
      expect(proxy.execute).not.toHaveBeenCalled();
    });

    it('⑨ tool 名未命中 + 任意 arguments → 仍返回 Tool not found（先查工具再校验）', async () => {
      server.registerTools([makeNominateMapping()]);
      await server.start();

      const res = await callTool('nonexistent', { foo: 1 });

      expect(res.body.result).toEqual({
        content: [{ type: 'text', text: 'Tool not found: nonexistent' }],
        isError: true,
      });
    });
  });

  describe('内容格式与无损归一化（MCP-COMPAT-1）', () => {
    /** 通过真正 tools/call 出口测试，保持 handler 的原始返回对象可供不变性检查。 */
    function registerResult(result: ToolCallResult): void {
      server.registerCustomTools([
        {
          tool: {
            name: 'format_tool',
            description: 'format fixture',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
          handler: async () => result,
        },
      ]);
    }

    /** 内容头与协议头分别设置，避免测试 helper 再次暗中绑定两种能力。 */
    function callWith(format?: string, protocol?: string, headerName = 'Mcp-Content-Format') {
      const req = request(app).post('/mcp');
      if (format !== undefined) req.set(headerName, format);
      if (protocol !== undefined) req.set('MCP-Protocol-Version', protocol);
      return req.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'format_tool', arguments: {} },
      });
    }

    /** 统一以完整值比较，禁止把包含 result 字段误当作可普遍解包的标记。 */
    const payload = { items: [{ id: 'a' }, { id: 'b' }], total: 2 };
    const payloadText = ' { "items": [{"id":"a"},{"id":"b"}], "total": 2 }\n';

    describe.each([undefined, '2024-11-05', '2025-06-18'])('协议 %j', (protocol) => {
      it.each([undefined, 'text', 'structured'])('内容头 %j 决定唯一完整载荷', async (format) => {
        registerResult({ content: [{ type: 'text', text: payloadText }] });
        await server.start();
        const res = await callWith(format, protocol);
        expect(res.status).toBe(200);
        expect(res.body.result).toEqual(
          format === 'structured'
            ? {
                content: [{ type: 'text', text: '[structured]' }],
                structuredContent: payload,
              }
            : { content: [{ type: 'text', text: payloadText }] },
        );
      });
    });

    it.each(['', ' ', 'unknown', 'structured,text', 'structured, structured', 'structured; q=1'])(
      '畸形内容头 %j 保守使用 text',
      async (format) => {
        registerResult({ content: [{ type: 'text', text: payloadText }] });
        await server.start();
        expect((await callWith(format, '2025-06-18')).body.result).toEqual({
          content: [{ type: 'text', text: payloadText }],
        });
      },
    );

    it('头名不区分大小写，完整 structured token 去空白且不区分大小写', async () => {
      registerResult({ content: [{ type: 'text', text: payloadText }] });
      await server.start();
      expect((await callWith(' StRuCtUrEd ', undefined, 'mCp-cOnTeNt-FoRmAt')).body.result).toEqual(
        { content: [{ type: 'text', text: '[structured]' }], structuredContent: payload },
      );
    });

    it('真实 HTTP 重复同名内容头保守使用 text', async () => {
      registerResult({ content: [{ type: 'text', text: payloadText }] });
      const url = await server.start();
      /** Node 的数组头会发送重复字段，覆盖 Express 合并后的真实 ingress。 */
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          new URL('/mcp', url),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Mcp-Content-Format': ['structured', 'structured'],
              'MCP-Protocol-Version': '2025-06-18',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'format_tool' },
          }),
        );
      });
      expect(JSON.parse(body).result).toEqual({ content: [{ type: 'text', text: payloadText }] });
    });

    it.each([
      { label: 'object', value: { nested: { ok: true } } },
      { label: 'native result object', value: { result: [{ id: 'a' }] } },
      { label: 'array', value: [{ id: 'a' }, { id: 'b' }] },
      { label: 'string', value: 'str' },
      { label: 'number', value: 123 },
      { label: 'boolean', value: false },
      { label: 'null', value: null },
    ])('$label JSON 在 text 保原值，structured 仅包装非对象', async ({ value }) => {
      const text = JSON.stringify(value);
      registerResult({ content: [{ type: 'text', text }] });
      await server.start();
      const plain = (await callWith()).body.result;
      const structured = (await callWith('structured')).body.result;
      expect(plain).toEqual({ content: [{ type: 'text', text }] });
      expect(JSON.parse(plain.content[0].text)).toEqual(value);
      const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
      expect(structured).toEqual({
        content: [{ type: 'text', text: '[structured]' }],
        structuredContent: isObject ? value : { result: value },
      });
      // 消费方按已知原始根类型解包；原生 result 对象不能再被解包。
      expect(isObject ? structured.structuredContent : structured.structuredContent.result).toEqual(
        value,
      );
    });

    it('映射 proxy 与 custom 同一出口，内容头不进入后端调用参数', async () => {
      proxy.execute.mockResolvedValue({ content: [{ type: 'text', text: '[1,2]' }] });
      server.registerTools([makeMapping('format_tool')]);
      await server.start();
      expect((await callWith('structured', '2024-11-05')).body.result).toEqual({
        content: [{ type: 'text', text: '[structured]' }],
        structuredContent: { result: [1, 2] },
      });
      expect((await callWith(undefined, '2025-06-18')).body.result).toEqual({
        content: [{ type: 'text', text: '[1,2]' }],
      });
      expect(proxy.execute).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ tool: expect.objectContaining({ name: 'format_tool' }) }),
        {},
        undefined,
      );
      expect(proxy.execute).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ tool: expect.objectContaining({ name: 'format_tool' }) }),
        {},
        undefined,
      );
    });

    it.each([payload, [1, 2], 'str', 42, true, null])(
      'handler structured-only %j 也归一化，没有逃生门',
      async (value) => {
        const original: ToolCallResult = { content: [], structuredContent: value };
        registerResult(original);
        await server.start();
        expect((await callWith()).body.result).toEqual({
          content: [{ type: 'text', text: JSON.stringify(value) }],
        });
        const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
        expect((await callWith('structured')).body.result).toEqual({
          content: [{ type: 'text', text: '[structured]' }],
          structuredContent: isObject ? value : { result: value },
        });
        expect(original).toEqual({ content: [], structuredContent: value });
      },
    );

    it('text 仅在精确占位原位恢复 SC，保留其他块字节与相对顺序', async () => {
      registerResult({
        content: [
          { type: 'text', text: 'before [structured] note' },
          { type: 'text', text: '[structured]' },
          { type: 'text', text: 'after' },
        ],
        structuredContent: [1, 2],
      });
      await server.start();
      expect((await callWith()).body.result).toEqual({
        content: [
          { type: 'text', text: 'before [structured] note' },
          { type: 'text', text: '[1,2]' },
          { type: 'text', text: 'after' },
        ],
      });
    });

    it('深层 JSON 等价忽略对象键序，text 保留原始字节，structured 只删等价块', async () => {
      const text = ' {"nested":{"b":2,"a":1},"list":[1,{"y":true,"x":null}]}\n';
      const sc = { list: [1, { x: null, y: true }], nested: { a: 1, b: 2 } };
      const independent = '{"diagnostic":"keep"}';
      const original: ToolCallResult = {
        content: [
          { type: 'text', text: 'before' },
          { type: 'text', text },
          { type: 'text', text: independent },
          { type: 'text', text: 'after' },
        ],
        structuredContent: sc,
      };
      registerResult(original);
      await server.start();
      expect((await callWith()).body.result).toEqual({ content: original.content });
      expect((await callWith('structured')).body.result).toEqual({
        content: [original.content[0], original.content[2], original.content[3]],
        structuredContent: sc,
      });
      expect(original.structuredContent).toEqual(sc);
      expect(original.content[1].text).toBe(text);
    });

    it.each([
      { sc: [1, 2], text: '[1,2]' },
      { sc: { result: [1, 2] }, text: '{"result":[1,2]}' },
      { sc: null, text: 'null' },
    ])('等价双发仅保留一份完整值 %j', async ({ sc, text }) => {
      registerResult({ content: [{ type: 'text', text }], structuredContent: sc });
      await server.start();
      expect((await callWith()).body.result).toEqual({ content: [{ type: 'text', text }] });
      expect((await callWith('structured')).body.result).toEqual({
        content: [{ type: 'text', text: '[structured]' }],
        structuredContent: sc !== null && !Array.isArray(sc) ? sc : { result: sc },
      });
    });

    it.each([
      { sc: { result: [1, 2] }, text: '[1,2]' },
      { sc: [1, 2], text: '{"result":[1,2]}' },
      { sc: [1, 2], text: '[2,1]' },
      { sc: { a: 1 }, text: '{"a":1,"b":2}' },
      { sc: 1, text: '"1"' },
    ])('包装前按完整原值比较，独立数据不当重复 %j', async ({ sc, text }) => {
      registerResult({ content: [{ type: 'text', text }], structuredContent: sc });
      await server.start();
      expect((await callWith()).body.result).toEqual({
        content: [
          { type: 'text', text },
          { type: 'text', text: JSON.stringify(sc) },
        ],
      });
      expect((await callWith('structured')).body.result).toEqual({
        content: [{ type: 'text', text }],
        structuredContent:
          sc !== null && typeof sc === 'object' && !Array.isArray(sc) ? sc : { result: sc },
      });
    });

    describe.each([
      { sc: { n: 1 }, text: '{"n":1.0000000000000001}' },
      { sc: { n: 9007199254740992 }, text: '{"n":9007199254740993}' },
      { sc: { n: 0 }, text: '{"n":1e-99999}' },
    ])('JSON.parse 舍入不能证明等价，原数字精度保留 %j', ({ sc, text }) => {
      it.each([undefined, 'structured'])('内容头 %j 保留两个独立值', async (format) => {
        registerResult({ content: [{ type: 'text', text }], structuredContent: sc });
        await server.start();
        expect((await callWith(format)).body.result).toEqual(format === 'structured' ? {
          content: [{ type: 'text', text }], structuredContent: sc,
        } : { content: [
          { type: 'text', text }, { type: 'text', text: JSON.stringify(sc) },
        ] });
      });
    });

    it.each([
      '{"n":1.0000000000000001}', '{"n":9007199254740993}',
      '{"n":1e-99999}', '{"n":1e99999}',
    ])('无 SC 的 JSON %s 无法精确转换时保留原 text', async (text) => {
      const original: ToolCallResult = { content: [{ type: 'text', text }] };
      registerResult(original);
      await server.start();
      expect((await callWith()).body.result).toEqual(original);
      expect((await callWith('structured')).body.result).toEqual(original);
    });

    it.each([
      { sc: { n: 0.1 }, text: '{"n":0.1000}' },
      { sc: { n: 123 }, text: '{"n":1.2300e+2}' },
      { sc: { n: 1e21 }, text: '{"n":1000000000000000000000}' },
      { sc: { n: 0 }, text: '{"n":-0e999999999999999999999999999999}' },
      { sc: { n: 0 }, text: '{"n":0e-999999999999999999999999999999}' },
      { sc: { n: 9007199254740992 }, text: '{"n":9007199254740992}' },
      { sc: { n: 0.125, literal: '9007199254740993 and "1.0000000000000001"' },
        text: '{"literal":"9007199254740993 and \\"1.0000000000000001\\"","n":1.25e-1}' },
    ])('精确十进制等价及字符串中的数字仍正常去重 %j', async ({ sc, text }) => {
      registerResult({ content: [{ type: 'text', text }], structuredContent: sc });
      await server.start();
      expect((await callWith()).body.result).toEqual({ content: [{ type: 'text', text }] });
      expect((await callWith('structured')).body.result).toEqual({
        content: [{ type: 'text', text: '[structured]' }], structuredContent: sc,
      });
    });

    it.each([undefined, 'structured'])('isError 在内容头 %j 始终无损 text 化', async (format) => {
      registerResult({
        isError: true,
        content: [
          { type: 'text', text: 'Conflict: retry with current version' },
          { type: 'text', text: '{"trace":"independent"}' },
        ],
        structuredContent: [1, { code: 409 }],
      });
      await server.start();
      expect((await callWith(format)).body.result).toEqual({
        isError: true,
        content: [
          { type: 'text', text: 'Conflict: retry with current version' },
          { type: 'text', text: '{"trace":"independent"}' },
          { type: 'text', text: '[1,{"code":409}]' },
        ],
      });
    });

    it.each([undefined, 'structured'])(
      '只有 JSON text 的错误在 %j 也保持可读原字节',
      async (format) => {
        const original: ToolCallResult = {
          isError: true,
          content: [{ type: 'text', text: ' {"code":409,"message":"conflict"}\n' }],
        };
        registerResult(original);
        await server.start();
        expect((await callWith(format)).body.result).toEqual(original);
      },
    );

    it.each([undefined, 'structured'])('structured-only 错误在 %j 不丢诊断', async (format) => {
      registerResult({ isError: true, content: [], structuredContent: null });
      await server.start();
      expect((await callWith(format)).body.result).toEqual({
        isError: true,
        content: [{ type: 'text', text: 'null' }],
      });
    });

    it.each([undefined, 'structured'])(
      '错误等价双发在 %j 保原 JSON 字节并删除 SC',
      async (format) => {
        const text = ' {"code":409,"error":true}\n';
        registerResult({
          isError: true,
          content: [{ type: 'text', text }],
          structuredContent: { error: true, code: 409 },
        });
        await server.start();
        expect((await callWith(format)).body.result).toEqual({
          isError: true,
          content: [{ type: 'text', text }],
        });
      },
    );

    it.each([undefined, 'structured'])('非 JSON / 无 SC 多块在 %j 原样保留', async (format) => {
      const content: ToolCallResult['content'] = [
        { type: 'text', text: '{"ok":true}' },
        { type: 'text', text: 'second block' },
      ];
      registerResult({ content });
      await server.start();
      expect((await callWith(format)).body.result).toEqual({ content });
    });

    it('单块 markdown 原文无损保留', async () => {
      const original: ToolCallResult = { content: [{ type: 'text', text: '# Title\n\n**body**' }] };
      registerResult(original);
      await server.start();
      expect((await callWith('structured')).body.result).toEqual(original);
    });

    it('超过 1MB 的 JSON 仍按显式格式，不引入大小阈值', async () => {
      const value = { data: 'x'.repeat(1024 * 1024) };
      const text = JSON.stringify(value);
      registerResult({ content: [{ type: 'text', text }] });
      await server.start();
      expect((await callWith()).body.result).toEqual({ content: [{ type: 'text', text }] });
      expect((await callWith('structured')).body.result).toEqual({
        content: [{ type: 'text', text: '[structured]' }],
        structuredContent: value,
      });
    });
  });

  describe('usage stats（D4b：ALS 上下文 + invocation 上报）', () => {
    const usageBaseUrl = 'http://localhost:8743/api/v1';
    const fallbackAuth = { type: 'apiKey' as const, apiKey: 'shared-key' };

    // 外层的 beforeEach 只清 HttpProxy 构造 mock，上报 mock 需在本组内清（否则计数累积）
    beforeEach(() => {
      mockedReport.mockClear();
    });

    /** 构造带 surface 与服务端默认认证的 server（上报的两个前提） */
    function makeReportingServer(surface = 'mcp'): McpServer {
      const instance = new McpServer(app, 0, proxy, '/mcp', usageBaseUrl, surface);
      instance.setFallbackAuth(fallbackAuth);
      return instance;
    }

    /** 取出最近一次上报载荷 */
    function lastReport(): Parameters<typeof reportToolInvocation>[0] {
      const calls = mockedReport.mock.calls;
      return calls[calls.length - 1][0];
    }

    /** 发起一次 tools/call（可带 client 认证头） */
    function callToolRequest(
      params: Record<string, unknown> | undefined,
      apiKeyHeader?: string,
    ): request.Test {
      const httpRequest = request(app).post('/mcp');
      if (apiKeyHeader !== undefined) {
        httpRequest.set('X-API-Key', apiKeyHeader);
      }
      return httpRequest.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        ...(params === undefined ? {} : { params }),
      });
    }

    it('自动映射工具成功调用 → 恰好上报一次，载荷含 baseUrl/toolName/surface/ok/latencyMs', async () => {
      proxy.execute.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
      server = makeReportingServer('mcp');
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      await callToolRequest({ name: 'list_topics', arguments: {} });

      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport()).toMatchObject({
        baseUrl: usageBaseUrl,
        toolName: 'list_topics',
        surface: 'mcp',
        ok: true,
        // 无 client 认证头 → 走服务端默认认证（后端据此落 actor_type='system'）
        viaFallbackAuth: true,
      });
      expect(lastReport().latencyMs as number).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(lastReport().latencyMs)).toBe(true);
    });

    it('proxy 返回 isError:true → ok:false', async () => {
      proxy.execute.mockResolvedValue({
        content: [{ type: 'text', text: 'HTTP 404: Not Found' }],
        isError: true,
      });
      server = makeReportingServer('mcp');
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      await callToolRequest({ name: 'list_topics', arguments: {} });

      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport()).toMatchObject({ toolName: 'list_topics', ok: false });
    });

    it('工具执行拒绝时保留 JSON-RPC id、-32603 和单次失败上报', async () => {
      proxy.execute.mockRejectedValue(new Error('proxy failed'));
      server = makeReportingServer();
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      const res = await callToolRequest({ name: 'list_topics' }, 'client-key');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32603, message: 'Internal error: proxy failed' },
      });
      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport()).toMatchObject({ ok: false, viaFallbackAuth: false });
    });

    it('成功结果在提交前序列化失败时仍可返回 -32603，不重复执行或上报', async () => {
      app.set('json replacer', (key: string, value: unknown) => {
        if (key === 'result') throw new Error('serialization failed');
        return value;
      });
      proxy.execute.mockResolvedValue({ content: [] });
      server = makeReportingServer();
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      const res = await callToolRequest({ name: 'list_topics' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ jsonrpc: '2.0', id: 1, error: { code: -32603 } });
      expect(proxy.execute).toHaveBeenCalledTimes(1);
      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport().ok).toBe(true);
    });

    it.each(['tools/call', 'initialize', 'unknown'])(
      '%s 发完响应后抛错，保留原信封且没有第二次写入或未处理拒绝',
      async (method) => {
        const writes = jest.fn();
        app.use((_req, res, next) => {
          const send = res.json.bind(res);
          res.json = (body: unknown) => {
            writes(body);
            send(body);
            throw new Error('after end');
          };
          next();
        });
        proxy.execute.mockResolvedValue({ content: [] });
        server = makeReportingServer();
        server.registerTools([makeMapping('list_topics')]);
        await server.start();

        const res = await request(app)
          .post('/mcp')
          .send({ jsonrpc: '2.0', id: 1, method, params: { name: 'list_topics' } });

        expect(res.status).toBe(200);
        expect(writes).toHaveBeenCalledTimes(1);
        expect(res.body).toEqual(writes.mock.calls[0][0]);
        expect(mockedReport).toHaveBeenCalledTimes(method === 'tools/call' ? 1 : 0);
      },
    );

    it('写出部分响应后失败时中断连接，不再写错误信封', async () => {
      const writes = jest.fn();
      app.use('/mcp', (_req, res, next) => {
        res.json = () => {
          writes();
          res.write('{"jsonrpc":');
          throw new Error('after headers');
        };
        next();
      });
      server = makeReportingServer();
      await server.start();

      await expect(callToolRequest({ name: 'missing' })).rejects.toThrow();

      expect(writes).toHaveBeenCalledTimes(1);
      expect(mockedReport).toHaveBeenCalledTimes(1);
      await request(app).get('/health').expect(200, { status: 'ok' });
    });

    it.each(['destroy', 'error'])(
      '工具执行期间响应发生 %s，后续不写入且调用仍只上报一次',
      async (event) => {
        let response: express.Response;
        const writes = jest.fn();
        app.use((_req, res, next) => {
          response = res;
          res.json = writes;
          next();
        });
        proxy.execute.mockImplementation(async () => {
          if (event === 'destroy') {
            response.destroy();
            return { content: [] };
          }
          response.emit('error', new Error('connection failed'));
          throw new Error('proxy failed');
        });
        server = makeReportingServer();
        server.registerTools([makeMapping('list_topics')]);
        await server.start();

        await expect(callToolRequest({ name: 'list_topics' })).rejects.toThrow();

        expect(writes).not.toHaveBeenCalled();
        expect(mockedReport).toHaveBeenCalledTimes(1);
        expect(lastReport().ok).toBe(event === 'destroy');
      },
    );

    it('出口 ④ tool-not-found → 用真名 + ok:false（"想用但入口没有"的晋升信号）', async () => {
      server = makeReportingServer('mcp');
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      await callToolRequest({ name: 'non_existent_tool', arguments: {} });

      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport()).toMatchObject({ toolName: 'non_existent_tool', ok: false });
    });

    it('pre-name 出口（params 缺失）→ toolName=__invalid__ + ok:false', async () => {
      server = makeReportingServer('mcp');
      await server.start();

      await callToolRequest(undefined);

      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport()).toMatchObject({ toolName: '__invalid__', ok: false });
    });

    it('pre-name 出口（name 非字符串）→ toolName=__invalid__ + ok:false', async () => {
      server = makeReportingServer('mcp');
      await server.start();

      await callToolRequest({ name: 123, arguments: {} });

      expect(mockedReport).toHaveBeenCalledTimes(1);
      expect(lastReport()).toMatchObject({ toolName: '__invalid__', ok: false });
    });

    it('client 自带认证头 → viaFallbackAuth:false（身份可信）', async () => {
      proxy.execute.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
      server = makeReportingServer('mcp');
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      await callToolRequest({ name: 'list_topics', arguments: {} }, 'client-own-key');

      expect(lastReport()).toMatchObject({ viaFallbackAuth: false });
    });

    it('无任何凭据（无 client 头 + 无 fallbackAuth）→ 不上报（两通道均不可见，D1 口径代价）', async () => {
      proxy.execute.mockResolvedValue({ content: [{ type: 'text', text: '{"ok":true}' }] });
      server = new McpServer(app, 0, proxy, '/mcp', usageBaseUrl, 'mcp');
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      await callToolRequest({ name: 'list_topics', arguments: {} });

      expect(mockedReport).not.toHaveBeenCalled();
    });

    it('代理调用点可见 ALS 上下文（两头注入的前提，V4）', async () => {
      let seen: unknown;
      proxy.execute.mockImplementation(async () => {
        seen = getToolContext();
        return { content: [{ type: 'text', text: '{"ok":true}' }] };
      });
      server = makeReportingServer('mcp-full');
      server.registerTools([makeMapping('list_topics')]);
      await server.start();

      await callToolRequest({ name: 'list_topics', arguments: {} });

      expect(seen).toEqual({ toolName: 'list_topics', surface: 'mcp-full' });
    });

    it('custom tool handler 内可见 ALS 上下文（platform-mcp 语义工具路径）', async () => {
      let seen: unknown;
      server = makeReportingServer('mcp');
      server.registerCustomTools([
        {
          tool: {
            name: 'read_doc',
            description: 'Read a doc',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
          handler: async () => {
            seen = getToolContext();
            return { content: [{ type: 'text', text: 'ok' }] };
          },
        },
      ]);
      await server.start();

      await callToolRequest({ name: 'read_doc', arguments: {} });

      expect(seen).toEqual({ toolName: 'read_doc', surface: 'mcp' });
      expect(mockedReport).toHaveBeenCalledTimes(1);
    });
  });

  describe('能力缺口路由（已知但本面不可用）', () => {
    // 缺口路由只在 worker 面成立：用真实 surface 值构造实例（默认 'unknown' 不代表 worker）
    beforeEach(() => {
      server = new McpServer(app, 0, proxy, '/mcp', 'http://localhost:8743/api/v1', 'mcp');
    });

    /**
     * 构造一个"full 面有、本面没有"的原子工具映射
     *
     * @param name - 工具名
     * @param path - spec 原始 path（本项目含 /api/v1）
     * @returns ToolMapping
     */
    function makeDegradedMapping(name: string, path = '/api/v1/tasks/{id}'): ToolMapping {
      return makeMapping(name, {
        tool: {
          name,
          description: `Tool ${name}`,
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
        operation: {
          operationId: name,
          method: 'patch',
          path,
          summary: 'Degraded',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {},
        },
        paramLocations: { id: { in: 'path', name: 'id' } },
      });
    }

    /**
     * 用给定的 full 面工具装配缺口索引并挂到 server 上
     *
     * @param fullMappings - full 面原子映射
     * @param fullCustomTools - full 面语义工具
     */
    function registerDegraded(
      fullMappings: ToolMapping[],
      fullCustomTools: CustomTool[] = [],
    ): void {
      server.registerUnavailableToolRoutes(
        buildUnavailableToolIndex({
          fullMappings,
          fullCustomTools,
          availableToolNames: [],
        }),
      );
    }

    it('降级原子工具 → isError + code + REST 完整 path + mcp-full 替代', async () => {
      registerDegraded([makeDegradedMapping('task_controller_update')]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'task_controller_update', arguments: { id: 't-1', title: 'x' } },
        });

      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.error).toBeUndefined();
      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.structuredContent).toBeUndefined();

      const payload = JSON.parse(res.body.result.content[0].text) as {
        code: string;
        tool: string;
        surface: string;
        alternatives: Array<Record<string, unknown>>;
      };

      expect(payload.code).toBe('TOOL_NOT_AVAILABLE_ON_SURFACE');
      expect(payload.tool).toBe('task_controller_update');
      expect(payload.surface).toBe('mcp');
      expect(payload.alternatives).toEqual([
        {
          surface: 'rest',
          method: 'PATCH',
          path: '/api/v1/tasks/{id}',
          pathParams: [{ arg: 'id', name: 'id' }],
          requiredParams: ['id'],
          parameters: [{ arg: 'id', name: 'id', in: 'path', required: true }],
        },
        { surface: 'mcp-full', tool: 'task_controller_update', requiresReconnect: true },
      ]);
      // 缺口工具不代发：proxy 一次都不该被调用
      expect(proxy.execute).not.toHaveBeenCalled();
    });

    it('降级语义工具 → 只给 mcp-full（无 REST）', async () => {
      const custom: CustomTool = {
        tool: {
          name: 'import_docs',
          description: 'Custom import_docs',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
        handler: () => Promise.resolve({ content: [{ type: 'text', text: '{}' }] }),
      };
      registerDegraded([], [custom]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'import_docs', arguments: {} },
        });

      const payload = JSON.parse(res.body.result.content[0].text) as {
        alternatives: unknown[];
      };
      expect(payload.alternatives).toEqual([
        { surface: 'mcp-full', tool: 'import_docs', requiresReconnect: true },
      ]);
      expect(custom.handler).toBeDefined();
    });

    it('缺口工具不出现在 tools/list（不把缺席工具塞进工具面）', async () => {
      server.registerTools([makeMapping('task_controller_find_one')]);
      registerDegraded([makeDegradedMapping('task_controller_update')]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({ jsonrpc: '2.0', id: 13, method: 'tools/list' });

      const names = (res.body.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toEqual(['task_controller_find_one']);
      expect(names).not.toContain('task_controller_update');
    });

    it('未知工具仍回旧文案（索引存在也不改变未知语义）', async () => {
      registerDegraded([makeDegradedMapping('task_controller_update')]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: { name: 'totally_unknown', arguments: {} },
        });

      expect(res.body.result).toEqual({
        content: [{ type: 'text', text: 'Tool not found: totally_unknown' }],
        isError: true,
      });
    });

    it('归一化后的精确名命中（含控制字符的调用名）', async () => {
      registerDegraded([makeDegradedMapping('task_controller_update')]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: { name: '\u0000task_controller_update', arguments: {} },
        });

      const payload = JSON.parse(res.body.result.content[0].text) as { tool: string };
      expect(payload.tool).toBe('task_controller_update');
    });

    it('原始名超长时，响应展示完整原名而非截断后的索引 key', async () => {
      const rawName = `zz_${'y'.repeat(140)}`;
      const custom: CustomTool = {
        tool: {
          name: rawName,
          description: 'long custom',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
        handler: () => Promise.resolve({ content: [{ type: 'text', text: '{}' }] }),
      };
      registerDegraded([], [custom]);
      await server.start();

      const res = await request(app)
        .post('/mcp')
        .send({
          jsonrpc: '2.0',
          id: 16,
          method: 'tools/call',
          params: { name: rawName, arguments: {} },
        });

      const payload = JSON.parse(res.body.result.content[0].text) as {
        tool: string;
        alternatives: Array<{ tool?: string }>;
      };
      expect(payload.tool).toBe(rawName);
      expect(payload.alternatives).toEqual([
        { surface: 'mcp-full', tool: rawName, requiresReconnect: true },
      ]);
    });
  });
});
