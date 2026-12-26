/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - MCP 启动期 OpenAPI 装配与 HTTP 行为
 *
 * [代码职责]
 *   - 使用真实 parser/mapper/HTTP 验证新实例读取当前 spec，不要求运行时热刷新
 *
 * [权威文档]
 *   - 主文档: docs/integrations/automcp.md §5.2 — 内容格式与协议协商
 *
 * [关键不变量]
 *   - 协议版本不代表应用消费能力；缺省完整 text、显式 structured、错误可读且不丢数据
 *   - JSON 请求体只接受 UTF-8：非法字节 → 400 invalid_utf8；显式其它 charset →
 *     415 unsupported_charset（真实 raw bytes 用例，见 server/json-body.ts）
 *
 * [关联代码]
 *   - serve-runner.ts / parser/openapi-parser.ts / server/mcp-server.ts
 *   - server/json-body.ts — 请求体上限与 UTF-8 校验的唯一实现
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import path from 'path';
import fs from 'fs';
import os from 'os';
import http from 'http';
import { gzipSync } from 'zlib';
import axios from 'axios';
import { resolveFullProfilePath, resolveSurface, runServe } from './serve-runner';
import { loadProfile } from './profile/profile-loader';
import type { ServeOptions } from './types';

const fixturesDir = path.join(__dirname, 'parser', '__fixtures__');

/**
 * 辅助函数：创建默认 ServeOptions
 */
function makeOptions(
  spec: string,
  overrides: Partial<ServeOptions> = {},
): ServeOptions {
  return {
    spec,
    baseUrl: 'http://localhost:8743/api/v1',
    port: 0,
    ...overrides,
  };
}

describe('runServe', () => {
  it('同一真实 HTTP spec URL 重启后读取新 description，profile 元数据不覆盖工具文案', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automcp-description-restart-'));
    const profilePath = path.join(tmpDir, 'description.json');
    const profileDescription = 'PROFILE_METADATA_MUST_NOT_REPLACE_OPERATION';
    fs.writeFileSync(
      profilePath,
      JSON.stringify({ name: 'description', description: profileDescription }),
    );

    /** 同一 owned URL 的内容随阶段变化，真正 dereference 必须每次重新 GET。 */
    let description = 'DESCRIPTION_A';
    const gets: string[] = [];
    const specServer = http.createServer((req, res) => {
      if (req.method !== 'GET' || req.url !== '/openapi.json') {
        res.writeHead(404).end();
        return;
      }
      gets.push(description);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          openapi: '3.0.0',
          info: { title: 'description-restart', version: '1.0.0' },
          paths: {
            '/descriptions': {
              get: {
                operationId: 'DescriptionController_read',
                summary: 'Read current description',
                description,
                responses: { '200': { description: 'ok' } },
              },
            },
          },
        }),
      );
    });
    let active: Awaited<ReturnType<typeof runServe>> | undefined;
    try {
      await new Promise<void>((resolve) => specServer.listen(0, '127.0.0.1', resolve));
      const address = specServer.address();
      if (address === null || typeof address === 'string') throw new Error('No owned spec port');
      const spec = `http://127.0.0.1:${address.port}/openapi.json`;

      for (const current of ['DESCRIPTION_A', 'DESCRIPTION_B']) {
        description = current;
        active = await runServe(
          makeOptions(spec, { profilePath, baseUrl: 'http://127.0.0.1:1', port: 0 }),
        );
        const response = await axios.post(
          `${active.url}/mcp`,
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
          },
          { timeout: 5_000 },
        );
        const tools = response.data.result.tools as Array<{ name: string; description: string }>;
        expect(tools).toHaveLength(1);
        expect(tools[0].name).toBe('description_controller_read');
        expect(tools[0].description).toContain(current);
        expect(tools[0].description).not.toContain(profileDescription);
        expect(tools[0].description).not.toContain(
          current === 'DESCRIPTION_A' ? 'DESCRIPTION_B' : 'DESCRIPTION_A',
        );
        await active.stop();
        active = undefined;
      }
      expect(gets).toEqual(['DESCRIPTION_A', 'DESCRIPTION_B']);
    } finally {
      await active?.stop();
      await new Promise<void>((resolve, reject) =>
        specServer.close((error) => (error ? reject(error) : resolve())),
      );
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('本地 fixture spec 正常启动', () => {
    it('should start server and return toolCount > 0', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      expect(result.toolCount).toBe(2);
      expect(result.url).toMatch(/^http:\/\/localhost:\d+$/u);
      expect(result.stop).toBeInstanceOf(Function);

      await result.stop();
    });

    it('should handle JSON-RPC requests end-to-end', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      const res = await axios.post(
        `${result.url}/mcp`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 5_000,
        },
      );

      expect(res.status).toBe(200);
      expect(res.data.jsonrpc).toBe('2.0');
      expect(res.data.id).toBe(1);
      expect(res.data.result.tools).toHaveLength(2);
      expect(res.data.result.tools[0].name).toBe('get_current_user');
      expect(res.data.result.tools[1].name).toBe('create_user');

      await result.stop();
    });
  });

  describe('空 spec（0 operations）', () => {
    it('should return toolCount = 0', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'empty-paths.json')),
      );

      expect(result.toolCount).toBe(0);

      await result.stop();
    });
  });

  describe('无效 spec 路径', () => {
    it('should throw error for non-existent spec file', async () => {
      await expect(
        runServe(makeOptions('/non/existent/path.json')),
      ).rejects.toThrow();
    });
  });

  describe('认证配置传递', () => {
    it('should inject API Key header via proxy', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
          apiKey: 'test-api-key-123',
        }),
      );

      // 通过健康检查端点验证服务器正常运行
      const healthRes = await axios.get(`${result.url}/health`, {
        timeout: 5_000,
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.data).toEqual({ status: 'ok' });

      await result.stop();
    });
  });

  describe('profile 过滤', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automcp-serve-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should apply profile include filter and reduce tool count', async () => {
      const profilePath = path.join(tmpDir, 'profile.json');
      fs.writeFileSync(
        profilePath,
        JSON.stringify({ include: ['get_current_user'] }),
        'utf-8',
      );

      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
          profilePath,
        }),
      );

      expect(result.toolCount).toBe(1);

      const res = await axios.post(
        `${result.url}/mcp`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 5_000,
        },
      );

      expect(res.data.result.tools).toHaveLength(1);
      expect(res.data.result.tools[0].name).toBe('get_current_user');

      await result.stop();
    });

    it('should merge CLI exclude with profile exclude', async () => {
      const profilePath = path.join(tmpDir, 'profile.json');
      fs.writeFileSync(
        profilePath,
        JSON.stringify({ include: ['get_current_user', 'create_user'] }),
        'utf-8',
      );

      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
          profilePath,
          exclude: ['create_user'],
        }),
      );

      expect(result.toolCount).toBe(1);

      const res = await axios.post(
        `${result.url}/mcp`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 5_000,
        },
      );

      expect(res.data.result.tools[0].name).toBe('get_current_user');

      await result.stop();
    });
  });

  describe('agent profile milestone tools 回归测试', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automcp-milestones-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('should expose all 5 milestone tools when agent profile is applied', async () => {
      const profilePath = path.join(tmpDir, 'profile.json');
      fs.writeFileSync(
        profilePath,
        JSON.stringify({
          include: [
            '^task_controller_find_milestones$',
            '^task_controller_create_milestone$',
            '^task_controller_find_milestone$',
            '^task_controller_update_milestone$',
            '^task_controller_remove_milestone$',
          ],
        }),
        'utf-8',
      );

      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-milestones.json'), {
          profilePath,
        }),
      );

      expect(result.toolCount).toBe(5);

      const res = await axios.post(
        `${result.url}/mcp`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 5_000,
        },
      );

      const names = res.data.result.tools.map((t: { name: string }) => t.name).sort();
      expect(names).toEqual([
        'task_controller_create_milestone',
        'task_controller_find_milestone',
        'task_controller_find_milestones',
        'task_controller_remove_milestone',
        'task_controller_update_milestone',
      ]);

      await result.stop();
    });
  });

  describe('--custom-tools 扩展', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automcp-custom-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('⑧ 指向合法模块 → 注册成功且 toolCount 正确', async () => {
      // 写入合法的 custom tools 模块（导出 customTools 数组）
      const modulePath = path.join(tmpDir, 'valid-custom-tools.cjs');
      fs.writeFileSync(
        modulePath,
        [
          `module.exports = {`,
          `  customTools: [{`,
          `    tool: {`,
          `      name: 'my_custom_tool',`,
          `      description: 'A custom tool',`,
          `      inputSchema: { type: 'object', properties: {}, additionalProperties: false },`,
          `    },`,
          `    handler: async () => ({ content: [{ type: 'text', text: 'hello' }] }),`,
          `  }],`,
          `};`,
        ].join('\n'),
        'utf-8',
      );

      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
          customTools: modulePath,
        }),
      );

      // 2 个自动映射 tool + 1 个 custom tool = 3
      expect(result.toolCount).toBe(3);

      // 验证 tools/list 包含 custom tool
      const res = await axios.post(
        `${result.url}/mcp`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 5_000,
        },
      );

      const names = res.data.result.tools.map((t: { name: string }) => t.name);
      expect(names).toEqual(['get_current_user', 'create_user', 'my_custom_tool']);

      await result.stop();
    });

    it('⑨ 模块不存在 → runServe reject 明确错误', async () => {
      const badPath = path.join(tmpDir, 'does-not-exist.cjs');

      await expect(
        runServe(
          makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
            customTools: badPath,
          }),
        ),
      ).rejects.toThrow(/Failed to load custom tools module/);
    });

    it('⑩ 导出形状非法（缺少 handler）→ 明确报错', async () => {
      const modulePath = path.join(tmpDir, 'bad-shape.cjs');
      fs.writeFileSync(
        modulePath,
        [
          `module.exports = {`,
          `  customTools: [{`,
          `    tool: {`,
          `      name: 'bad_tool',`,
          `      description: 'Missing handler',`,
          `      inputSchema: { type: 'object', properties: {}, additionalProperties: false },`,
          `    },`,
          `    // 故意不提供 handler`,
          `  }],`,
          `};`,
        ].join('\n'),
        'utf-8',
      );

      await expect(
        runServe(
          makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
            customTools: modulePath,
          }),
        ),
      ).rejects.toThrow(/must have a "handler" function/);
    });

    it('⑪ profile.excludeCustomTools 排除语义工具 → tools/list 不再包含且计数正确', async () => {
      const modulePath = path.join(tmpDir, 'custom-tools.cjs');
      fs.writeFileSync(
        modulePath,
        [
          `module.exports = {`,
          `  customTools: [{`,
          `    tool: { name: 'my_custom_tool', description: 'A', inputSchema: { type: 'object' } },`,
          `    handler: async () => ({ content: [{ type: 'text', text: 'a' }] }),`,
          `  }, {`,
          `    tool: { name: 'kept_tool', description: 'B', inputSchema: { type: 'object' } },`,
          `    handler: async () => ({ content: [{ type: 'text', text: 'b' }] }),`,
          `  }],`,
          `};`,
        ].join('\n'),
        'utf-8',
      );
      const profilePath = path.join(tmpDir, 'agent-like.json');
      fs.writeFileSync(
        profilePath,
        JSON.stringify({ include: ['.*'], excludeCustomTools: ['my_custom_tool'] }),
        'utf-8',
      );

      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
          profilePath,
          customTools: modulePath,
        }),
      );

      // 2 个自动映射 + 1 个保留的 custom tool；排除 1 个
      expect(result.toolCount).toBe(3);
      expect(result.customToolsExcluded).toBe(1);

      const res = await axios.post(
        `${result.url}/mcp`,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { headers: { 'Content-Type': 'application/json' }, timeout: 5_000 },
      );
      const names = res.data.result.tools.map((t: { name: string }) => t.name);
      expect(names).toEqual(['get_current_user', 'create_user', 'kept_tool']);

      await result.stop();
    });

    it('⑫ profile.excludeCustomTools 拼错工具名 → 启动失败并列出可用名', async () => {
      const modulePath = path.join(tmpDir, 'custom-tools.cjs');
      fs.writeFileSync(
        modulePath,
        [
          `module.exports = {`,
          `  customTools: [{`,
          `    tool: { name: 'my_custom_tool', description: 'A', inputSchema: { type: 'object' } },`,
          `    handler: async () => ({ content: [{ type: 'text', text: 'a' }] }),`,
          `  }],`,
          `};`,
        ].join('\n'),
        'utf-8',
      );
      const profilePath = path.join(tmpDir, 'typo-profile.json');
      fs.writeFileSync(
        profilePath,
        JSON.stringify({ excludeCustomTools: ['my_custom_tol'] }),
        'utf-8',
      );

      await expect(
        runServe(
          makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
            profilePath,
            customTools: modulePath,
          }),
        ),
      ).rejects.toThrow(/unknown custom tool\(s\): my_custom_tol/);
    });

    it('⑬ profile 有 excludeCustomTools 但未挂 --custom-tools → WARN 且排除数为 0', async () => {
      // 该分支的语义：排除表在没有 custom tools 模块时完全惰性。静默 = 配置事故温床，
      // 因此要求恰好一条 WARN（不 throw——只暴露原子工具的定制实例是合法用法）。
      const profilePath = path.join(tmpDir, 'warn-profile.json');
      fs.writeFileSync(
        profilePath,
        JSON.stringify({ include: ['.*'], excludeCustomTools: ['my_custom_tool'] }),
        'utf-8',
      );

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const result = await runServe(
          makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), { profilePath }),
        );

        expect(result.customToolsExcluded).toBe(0);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0][0])).toContain('the exclusion is inert');

        await result.stop();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('⑭ tools/call 带未知键 → 真实 HTTP 链路上 fail-closed（映射工具与 custom tool 同口径）', async () => {
      // 事故形状（MCP-ARG-1）：memory_controller_nominate 误传 content（正确键 contentOverride），
      // 键被静默丢弃 → 记忆建成但正文为空。本用例走真实 serve + HTTP JSON-RPC 端点，
      // 不用私有方法单测替代：静默丢弃的链路横跨 mcp-server 与 http-proxy 的 paramLocations。
      const modulePath = path.join(tmpDir, 'strict-custom-tools.cjs');
      fs.writeFileSync(
        modulePath,
        [
          `module.exports = {`,
          `  customTools: [{`,
          `    tool: {`,
          `      name: 'my_custom_tool',`,
          `      description: 'A custom tool',`,
          // 刻意不写 additionalProperties：运行时校验与注册期归一化都不该依赖手写 schema
          `      inputSchema: { type: 'object', properties: { contentOverride: { type: 'string' } } },`,
          `    },`,
          `    handler: async () => ({ content: [{ type: 'text', text: 'hello' }] }),`,
          `  }],`,
          `};`,
        ].join('\n'),
        'utf-8',
      );

      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
          customTools: modulePath,
        }),
      );

      const post = (body: Record<string, unknown>) =>
        axios.post(`${result.url}/mcp`, body, {
          headers: { 'Content-Type': 'application/json' },
          timeout: 5_000,
        });

      try {
        // ⓪ 注册路径唯一性：手写 schema 没写 additionalProperties，advertised 必须是 false
        //    （若归一化只在单测里成立、真实 serve 路径漏挂，这里立刻红）
        const listRes = await post({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
        const advertised = (listRes.data.result.tools as Array<{
          name: string;
          inputSchema: { additionalProperties?: boolean };
        }>).find((tool) => tool.name === 'my_custom_tool');
        expect(advertised?.inputSchema.additionalProperties).toBe(false);

        // ① custom tool：未知键 content → isError，文本点名未知键与合法键
        const customRes = await post({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'my_custom_tool', arguments: { content: '正文' } },
        });
        expect(customRes.data.result.isError).toBe(true);
        const customText = customRes.data.result.content[0].text as string;
        expect(customText).toContain('"content"');
        expect(customText).toContain('"contentOverride"');

        // ② 自动映射工具：键集合来自 OpenAPI 展开的 inputSchema.properties（拼错的 nmae）
        const mappedRes = await post({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'create_user',
            arguments: { name: 'a', email: 'b', nmae: 'c' },
          },
        });
        expect(mappedRes.data.result.isError).toBe(true);
        expect(mappedRes.data.result.content[0].text).toMatch(
          /^Invalid arguments for tool "create_user"/,
        );
        expect(mappedRes.data.result.content[0].text).toContain('"nmae"');

        // ③ 反向对照：只传声明过的键 → 正常执行（拦截范围仅是未知键）
        const okRes = await post({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'my_custom_tool', arguments: { contentOverride: '正文' } },
        });
        expect(okRes.data.result.isError).toBeUndefined();
        expect(okRes.data.result.content[0].text).toBe('hello');
      } finally {
        await result.stop();
      }
    });
  });

  describe('body 大小上限（MCP-BODY-1 回归）', () => {
    it('应接受超过 express 默认 100kb 的 JSON body（不被 413 拒绝）', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      // 构造约 200KB 的 JSON-RPC 请求体——超过 express.json() 默认 100kb，
      // 低于显式放宽的 10mb；大字段挂在 params 上保持 JSON-RPC 结构合法
      const padding = 'x'.repeat(200 * 1024);
      const res = await axios.post(
        `${result.url}/mcp`,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { padding },
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 10_000,
          // 本测试只关心 body-parser 是否放行（非 413），MCP 层对 padding 的处理不在范围
          validateStatus: () => true,
        },
      );

      expect(res.status).not.toBe(413);

      await result.stop();
    });
  });

  describe('JSON 请求体 UTF-8 严格校验（真实 HTTP raw bytes）', () => {
    /** 原始 HTTP 响应快照 */
    interface RawResponse {
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }

    /**
     * 直接发送原始字节到 /mcp（不经 axios 的字符串编码，才能构造非法 UTF-8）
     *
     * @param url - server URL
     * @param payload - 原始请求体字节
     * @param contentType - Content-Type 头（含 charset 时验证 415）
     * @param extraHeaders - 其它头（如 Content-Encoding）
     * @returns 状态码 / 头 / 文本响应体
     */
    function postRawBuffer(
      url: string,
      payload: Buffer,
      contentType: string,
      extraHeaders: Record<string, string> = {},
    ): Promise<RawResponse> {
      const target = new URL(`${url}/mcp`);
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method: 'POST',
            headers: {
              'Content-Type': contentType,
              'Content-Length': payload.length,
              ...extraHeaders,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
    }

    /**
     * GBK 编码的 JSON-RPC 请求体（含 `你好` 的 GBK 字节 C4 E3 BA C3）
     *
     * @returns 原始请求体
     */
    function gbkJsonRpcBytes(): Buffer {
      return Buffer.concat([
        Buffer.from(
          '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"text":"',
          'ascii',
        ),
        Buffer.from([0xc4, 0xe3, 0xba, 0xc3]),
        Buffer.from('"}}', 'ascii'),
      ]);
    }

    it('无 charset 的 GBK 字节 → 400 JSON-RPC invalid_utf8 / id null（无 HTML、无 stack）', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        const res = await postRawBuffer(result.url, gbkJsonRpcBytes(), 'application/json');

        expect(res.status).toBe(400);
        expect(String(res.headers['content-type'])).toContain('application/json');
        const payload = JSON.parse(res.body) as {
          jsonrpc: string;
          id: null;
          error: {
            code: number;
            message: string;
            data: { reason: string; expectedEncoding: string };
          };
        };
        expect(payload.jsonrpc).toBe('2.0');
        expect(payload.id).toBeNull();
        expect(payload.error.code).toBe(-32700);
        expect(payload.error.data).toEqual({
          reason: 'invalid_utf8',
          expectedEncoding: 'utf-8',
        });
        expect(payload.error.message).toContain('Re-encode the actual bytes as UTF-8');
        // 拒绝必须是 JSON-RPC 信封：不得退回 Express HTML 错误页或带 stack
        expect(res.body).not.toContain('<html');
        expect(res.body).not.toContain('stack');
        expect(res.body).not.toContain('at ');
      } finally {
        await result.stop();
      }
    });

    it('显式 charset=gbk → 415 unsupported_charset（即使字节是合法 UTF-8）', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        const res = await postRawBuffer(
          result.url,
          Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 'utf8'),
          'application/json; charset=gbk',
        );

        expect(res.status).toBe(415);
        const payload = JSON.parse(res.body) as {
          id: null;
          error: { code: number; data: { reason: string; expectedEncoding: string } };
        };
        expect(payload.id).toBeNull();
        expect(payload.error.code).toBe(-32700);
        expect(payload.error.data).toEqual({
          reason: 'unsupported_charset',
          expectedEncoding: 'utf-8',
        });
        expect(res.body).not.toContain('<html');
      } finally {
        await result.stop();
      }
    });

    it('显式 charset=utf8（非精确 utf-8）→ 415，且文案给出「只改声明」的双分支指引', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        // 合法 UTF-8 字节 + 错误声明（utf8 在 body-parser 前置门即 415）：
        // 此时不应引导"重新编码"，而应先纠正声明（utf8 -> utf-8）
        const res = await postRawBuffer(
          result.url,
          Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { note: '中文' } }),
            'utf8',
          ),
          'application/json; charset=utf8',
        );

        expect(res.status).toBe(415);
        const payload = JSON.parse(res.body) as {
          id: null;
          error: {
            code: number;
            message: string;
            data: { reason: string; expectedEncoding: string };
          };
        };
        expect(payload.id).toBeNull();
        expect(payload.error.code).toBe(-32700);
        expect(payload.error.data).toEqual({
          reason: 'unsupported_charset',
          expectedEncoding: 'utf-8',
        });
        expect(payload.error.message).toContain('utf8 -> utf-8');
        expect(payload.error.message).toContain('correct only the declared charset');
        expect(payload.error.message).toContain('otherwise re-encode the actual bytes');
      } finally {
        await result.stop();
      }
    });

    it('显式 charset=utf-16le → 415 unsupported_charset', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        const res = await postRawBuffer(
          result.url,
          Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            'utf16le',
          ),
          'application/json; charset=utf-16le',
        );

        expect(res.status).toBe(415);
        expect(
          (JSON.parse(res.body) as { error: { data: { reason: string } } }).error.data.reason,
        ).toBe('unsupported_charset');
      } finally {
        await result.stop();
      }
    });

    it('合法 UTF-8（含中文 params）仍 200 并正常返回 tools/list', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        const res = await postRawBuffer(
          result.url,
          Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 7,
              method: 'tools/list',
              params: { note: '中文 Emoji 😀' },
            }),
            'utf8',
          ),
          'application/json',
        );

        expect(res.status).toBe(200);
        const payload = JSON.parse(res.body) as {
          id: number;
          result: { tools: Array<{ name: string }> };
        };
        expect(payload.id).toBe(7);
        expect(payload.result.tools).toHaveLength(2);
      } finally {
        await result.stop();
      }
    });

    it('gzip 压缩的合法 UTF-8（中文 tools/list）→ 200 且 id 正确', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        // 与 gzip 负例配对：证明校验发生在解压之后，且不会误伤压缩的正常请求
        const res = await postRawBuffer(
          result.url,
          gzipSync(
            Buffer.from(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 42,
                method: 'tools/list',
                params: { note: '中文 Emoji 😀 gzip' },
              }),
              'utf8',
            ),
          ),
          'application/json',
          { 'Content-Encoding': 'gzip' },
        );

        expect(res.status).toBe(200);
        const payload = JSON.parse(res.body) as {
          id: number;
          result: { tools: Array<{ name: string }> };
        };
        expect(payload.id).toBe(42);
        expect(payload.result.tools).toHaveLength(2);
      } finally {
        await result.stop();
      }
    });

    it('gzip 压缩的 GBK JSON-RPC → 400 invalid_utf8（解压后判定）', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        const res = await postRawBuffer(
          result.url,
          gzipSync(gbkJsonRpcBytes()),
          'application/json',
          { 'Content-Encoding': 'gzip' },
        );

        expect(res.status).toBe(400);
        const payload = JSON.parse(res.body) as {
          id: null;
          error: {
            code: number;
            data: { reason: string; expectedEncoding: string };
          };
        };
        expect(payload.id).toBeNull();
        expect(payload.error.code).toBe(-32700);
        expect(payload.error.data).toEqual({
          reason: 'invalid_utf8',
          expectedEncoding: 'utf-8',
        });
      } finally {
        await result.stop();
      }
    });

    it('不支持的 Content-Encoding: br → 保持原有错误形态，不转成 charset JSON-RPC 错误', async () => {
      const result = await runServe(
        makeOptions(path.join(fixturesDir, 'openapi3-minimal.json')),
      );

      try {
        // body-parser 对未知压缩编码抛 415 type=encoding.unsupported（与 charset 无关）。
        // 归一中间件只能按 type 接管，这里必须走 Express 既有错误形态：既不是 JSON-RPC
        // 信封，也不得出现 charset/invalid_utf8 的固定文案。
        const res = await postRawBuffer(
          result.url,
          Buffer.from(
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            'utf8',
          ),
          'application/json',
          { 'Content-Encoding': 'br' },
        );

        expect(String(res.headers['content-type'])).not.toContain('application/json');
        expect(() => JSON.parse(res.body)).toThrow();
        expect(res.body).not.toContain('unsupported_charset');
        expect(res.body).not.toContain('invalid_utf8');
        expect(res.body).not.toContain('Unsupported request charset');
        expect(res.body).not.toContain('Request body is not valid UTF-8');
        // 状态由 parse 层的原始 415 保持（finalhandler 会按 err.status 输出）；
        // 不断言响应正文含原始 message——production 环境 finalhandler 不回显错误原文
        expect(res.status).toBe(415);
      } finally {
        await result.stop();
      }
    });
  });
});

/**
 * 仓库内**真实** profile 文件（生产部署实际使用的那两份）
 *
 * surface 解析单测刻意用真实文件而非临时 fixture：`name` 字段的实值是自然语言标签
 * （"Platform Agent (Worker)"），只有真实文件才能钉住"解析不看 name"这一事实。
 */
const realProfilesDir = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  'apps',
  'backend',
  'config',
  'mcp-profiles',
);
const agentProfilePath = path.join(realProfilesDir, 'agent.json');
const fullProfilePath = path.join(realProfilesDir, 'full.json');

/** 轮询等待条件成立（invocation 上报是 fire-and-forget，测试必须自己等它到达） */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor: condition not met within timeout');
}

describe('resolveSurface（usage stats D4c：surface 取名源与优先级）', () => {
  it('真实 profile 文件存在（前提断言——路径漂移后本组会立刻红，而不是假绿）', () => {
    expect(fs.existsSync(agentProfilePath)).toBe(true);
    expect(fs.existsSync(fullProfilePath)).toBe(true);
  });

  it('--profile-path：basename 剥 .json → agent.json=mcp / full.json=mcp-full', () => {
    expect(resolveSurface({ profilePath: agentProfilePath }, {})).toBe('mcp');
    expect(resolveSurface({ profilePath: fullProfilePath }, {})).toBe('mcp-full');
  });

  it('禁用 profile JSON 的 name 字段（实值是人类标签，用它必落 unknown）', async () => {
    const agentProfile = await loadProfile(agentProfilePath);
    const fullProfile = await loadProfile(fullProfilePath);

    // 实值证据：name 是自然语言标签，不是实例标识
    expect(agentProfile.name).toBe('Platform Agent (Worker)');
    expect(fullProfile.name).toBe('Platform Full');

    // 解析结果只由文件名决定——若实现改成读 name，这两条立刻红
    expect(resolveSurface({ profilePath: agentProfilePath }, {})).toBe('mcp');
    expect(resolveSurface({ profilePath: fullProfilePath }, {})).toBe('mcp-full');
  });

  it('--profile 字面值：agent → mcp，full → mcp-full', () => {
    expect(resolveSurface({ profile: 'agent' }, {})).toBe('mcp');
    expect(resolveSurface({ profile: 'full' }, {})).toBe('mcp-full');
  });

  it('profilePath 优先于 profile（与 loadProfileForServe 的优先级一致）', () => {
    expect(resolveSurface({ profile: 'full', profilePath: agentProfilePath }, {})).toBe('mcp');
  });

  it('MCP_SURFACE env 优先于 --surface 与 profile 推断', () => {
    expect(
      resolveSurface(
        { profilePath: agentProfilePath, surface: 'mcp' },
        { MCP_SURFACE: 'mcp-full' },
      ),
    ).toBe('mcp-full');
  });

  it('--surface 优先于 profile 推断', () => {
    expect(resolveSurface({ profilePath: agentProfilePath, surface: 'mcp-full' }, {})).toBe(
      'mcp-full',
    );
  });

  it('显式值大小写/空白容错（词表是小写）', () => {
    expect(resolveSurface({}, { MCP_SURFACE: ' MCP-FULL ' })).toBe('mcp-full');
    expect(resolveSurface({ surface: 'MCP' }, {})).toBe('mcp');
  });

  it('显式值非法 → 终局 unknown（不回落 profile 推断）', () => {
    expect(resolveSurface({ profile: 'agent', surface: 'worker' }, {})).toBe('unknown');
    expect(resolveSurface({ profile: 'agent' }, { MCP_SURFACE: 'platform' })).toBe('unknown');
  });

  it('空/空白的显式值视为未提供（回落下一个源）', () => {
    expect(resolveSurface({ profile: 'agent', surface: '' }, { MCP_SURFACE: '   ' })).toBe('mcp');
  });

  it('无任何来源 / 未知 profile 名 → unknown', () => {
    expect(resolveSurface({}, {})).toBe('unknown');
    expect(resolveSurface({ profile: 'unknown-profile' }, {})).toBe('unknown');
    expect(resolveSurface({ profilePath: path.join(realProfilesDir, 'other.json') }, {})).toBe(
      'unknown',
    );
  });
});

describe('usage stats 端到端（两头注入 + invocation 上报，V4/D4b）', () => {
  let fakeBackend: http.Server;
  let backendPort: number;
  const received: Array<{ url: string; headers: http.IncomingHttpHeaders; body: unknown }> = [];

  beforeEach(async () => {
    received.length = 0;
    fakeBackend = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const isUsageReport = req.url === '/api/v1/system/usage-events';
        received.push({
          url: req.url ?? '',
          headers: req.headers,
          body: raw === '' ? undefined : (JSON.parse(raw) as unknown),
        });
        res.writeHead(isUsageReport ? 202 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(isUsageReport ? { accepted: true } : { id: 'u1', name: 'me' }));
      });
    });

    await new Promise<void>((resolve) => {
      fakeBackend.listen(0, '127.0.0.1', resolve);
    });

    const address = fakeBackend.address();
    backendPort = typeof address === 'object' && address !== null ? address.port : 0;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      fakeBackend.close(() => resolve());
    });
  });

  it('tools/call → REST 扇出带两头，且后端收到一条 invocation 上报', async () => {
    const result = await runServe(
      makeOptions(path.join(fixturesDir, 'openapi3-minimal.json'), {
        baseUrl: `http://127.0.0.1:${backendPort}/api/v1`,
        apiKey: 'shared-api-key',
        // full.json 的 include 是 `.*`（不会过滤掉 fixture 的工具），其 surface = mcp-full
        profilePath: fullProfilePath,
      }),
    );

    const callRes = await axios.post(
      `${result.url}/mcp`,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_current_user', arguments: {} },
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 5_000 },
    );

    expect(callRes.status).toBe(200);
    expect(callRes.data.result.isError).toBeUndefined();

    // 上报是 fire-and-forget：响应不等它，所以必须轮询等待
    await waitFor(() => received.some((item) => item.url === '/api/v1/system/usage-events'));

    // ① 代理路径扇出的 REST 请求带两头（注入点 ①）
    const fanOut = received.find((item) => item.url === '/api/v1/users/me');
    expect(fanOut).toBeDefined();
    expect(fanOut?.headers['x-mcp-tool']).toBe('get_current_user');
    expect(fanOut?.headers['x-mcp-surface']).toBe('mcp-full');
    // 无 client 认证头 → 用服务端默认认证（--api-key）
    expect(fanOut?.headers['x-api-key']).toBe('shared-api-key');

    // ② invocation 上报（D4b 通道）——精确计数来源
    const report = received.find((item) => item.url === '/api/v1/system/usage-events');
    expect(report?.headers['x-api-key']).toBe('shared-api-key');
    expect(report?.body).toMatchObject({
      toolName: 'get_current_user',
      surface: 'mcp-full',
      ok: true,
      viaFallbackAuth: true,
    });
    expect(Number.isInteger((report?.body as { latencyMs: number }).latencyMs)).toBe(true);

    await result.stop();
  });
});

describe('runServe 能力缺口路由（worker 面专用）', () => {
  /**
   * 真实 profile 目录（apps/backend/config/mcp-profiles）
   *
   * 断言用**文件内容**推导预期，而不是把工具名写进测试：profile 改了测试跟着改语义，
   * 硬编码名单则相反（改 profile 测试仍绿 = 假绿）。
   */
  const realProfilesDir = path.resolve(__dirname, '../../../apps/backend/config/mcp-profiles');

  /** 临时目录（spec / profile 副本 / custom tools 模块） */
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automcp-degraded-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * 写一份本项目的真实形态 spec（path 已含 /api/v1）
   *
   * 覆盖三类端点：
   * - `TaskController_move`：full 有、worker include 未收 → 应降级路由
   * - `TaskController_findAll`：两面都有 → 不得进入缺口索引
   * - `AdminUserController_findAll`：full 也排除（admin）→ 必须保持旧文案
   *
   * @returns spec 文件路径
   */
  function writeSpec(): string {
    const specPath = path.join(tmpDir, 'openapi.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'degraded-routing', version: '1.0.0' },
        paths: {
          '/api/v1/tasks/{id}/move': {
            post: {
              operationId: 'TaskController_move',
              parameters: [
                { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              ],
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { targetListId: { type: 'string' } },
                    },
                  },
                },
              },
              responses: { '200': { description: 'ok' } },
            },
          },
          '/api/v1/tasks': {
            get: {
              operationId: 'TaskController_findAll',
              responses: { '200': { description: 'ok' } },
            },
          },
          '/api/v1/admin/users': {
            get: {
              operationId: 'AdminUserController_findAll',
              tags: ['admin'],
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      }),
    );
    return specPath;
  }

  /**
   * 把真实 profile 复制进临时目录（--profile-path 的兄弟 full.json 解析路径）
   *
   * @param name - agent / full
   * @returns 临时目录里的 profile 路径
   */
  function copyProfile(name: 'agent' | 'full'): string {
    const target = path.join(tmpDir, `${name}.json`);
    fs.copyFileSync(path.join(realProfilesDir, `${name}.json`), target);
    return target;
  }

  /**
   * 复制真实 profile 并覆盖指定字段（构造"配置错误"场景）
   *
   * 与 `copyProfile` 的差异：保留真实 profile 的 include/exclude 形态，只替换本次要
   * 验证的字段（通常是 `excludeCustomTools`），避免手写整份 profile 造成事实漂移。
   *
   * @param name - agent / full
   * @param overrides - 要覆盖的顶层字段
   * @returns 覆盖后的 profile 路径（同 tmpDir，与另一份 profile 互为兄弟）
   */
  function copyProfileWith(
    name: 'agent' | 'full',
    overrides: Record<string, unknown>,
  ): string {
    const target = path.join(tmpDir, `${name}.json`);
    const source = JSON.parse(
      fs.readFileSync(path.join(realProfilesDir, `${name}.json`), 'utf8'),
    ) as Record<string, unknown>;
    fs.writeFileSync(target, JSON.stringify({ ...source, ...overrides }));
    return target;
  }

  /**
   * 写一个 custom tools 模块（导出给定名字的语义工具）
   *
   * @param names - 工具名数组
   * @returns 模块路径
   */
  function writeCustomTools(names: string[]): string {
    const tools = names
      .map(
        (name) =>
          `{ tool: { name: ${JSON.stringify(name)}, description: 'custom', ` +
          `inputSchema: { type: 'object', properties: {} } }, ` +
          `handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }`,
      )
      .join(', ');
    const modulePath = path.join(tmpDir, 'custom-tools.cjs');
    fs.writeFileSync(modulePath, `module.exports = { customTools: [${tools}] };\n`);
    return modulePath;
  }

  /**
   * 复制真实 agent profile，并把 `excludeCustomTools` 收窄到本次模块真实导出的名字
   *
   * 为什么必须收窄：`filterCustomTools` 对**未知排除名** fail-fast（拼错即启动失败），
   * 而真实 profile 的 17 项是给完整 platform-mcp 模块用的。收窄不改变"名字来自文件"
   * 这一事实——断言前提仍由 `realExcludes` 的运行时读取给出。
   *
   * @param excludedName - 从真实 profile 读出的、本次要复现的降级语义工具名
   * @returns 收窄后的 profile 路径（与复制来的 full.json 同目录）
   */
  function copyAgentProfileWithSingleExclude(excludedName: string): string {
    const realExcludes =
      (JSON.parse(fs.readFileSync(path.join(realProfilesDir, 'agent.json'), 'utf8')) as {
        excludeCustomTools?: string[];
      }).excludeCustomTools ?? [];
    // 前提守卫：该名字必须真的在真实 profile 的排除表里（否则"跟随 profile"无从谈起）
    expect(realExcludes).toContain(excludedName);

    const source = JSON.parse(
      fs.readFileSync(path.join(realProfilesDir, 'agent.json'), 'utf8'),
    ) as Record<string, unknown>;
    source.excludeCustomTools = [excludedName];

    const target = path.join(tmpDir, 'agent.json');
    fs.writeFileSync(target, JSON.stringify(source));
    return target;
  }

  /**
   * 发一次 tools/call
   *
   * @param url - server URL
   * @param name - 工具名
   * @returns MCP result
   */
  async function callTool(
    url: string,
    name: string,
  ): Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }> {
    const res = await axios.post(`${url}/mcp`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} },
    });
    return res.data.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
  }

  it('降级原子工具：tools/list 缺席 + tools/call 给出完整 REST path 与 mcp-full', async () => {
    const agentProfile = copyProfile('agent');
    copyProfile('full');

    const result = await runServe({
      spec: writeSpec(),
      baseUrl: 'http://127.0.0.1:1/api/v1',
      port: 0,
      profilePath: agentProfile,
    });

    try {
      // 索引非空，且 worker 面确实只有 include 收窄后的工具
      expect(result.unavailableToolRoutes).toBeGreaterThan(0);

      const list = await axios.post(`${result.url}/mcp`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      const names = (list.data.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toContain('task_controller_find_all');
      expect(names).not.toContain('task_controller_move');

      const routed = await callTool(result.url, 'task_controller_move');
      expect(routed.isError).toBe(true);
      const payload = JSON.parse(routed.content[0].text) as {
        code: string;
        tool: string;
        alternatives: Array<Record<string, unknown>>;
      };
      expect(payload.code).toBe('TOOL_NOT_AVAILABLE_ON_SURFACE');
      expect(payload.tool).toBe('task_controller_move');
      expect(payload.alternatives).toEqual([
        {
          surface: 'rest',
          method: 'POST',
          path: '/api/v1/tasks/{id}/move',
          pathParams: [{ arg: 'id', name: 'id' }],
          requiredParams: ['id'],
          parameters: [
            { arg: 'id', name: 'id', in: 'path', required: true },
            { arg: 'targetListId', name: 'targetListId', in: 'body', required: false },
          ],
        },
        { surface: 'mcp-full', tool: 'task_controller_move', requiresReconnect: true },
      ]);

      // full 也排除的管理端点：不进索引、不回路由（不泄露管理面）
      const admin = await callTool(result.url, 'admin_user_controller_find_all');
      expect(admin.content[0].text).toBe('Tool not found: admin_user_controller_find_all');
    } finally {
      await result.stop();
    }
  });

  it('降级语义工具跟随真实 agent.json 的 excludeCustomTools（运行时推导）', async () => {
    const agent = await loadProfile(path.join(realProfilesDir, 'agent.json'));
    const excludedName = agent.excludeCustomTools?.[0];
    // 契约前提：真实 agent profile 一定有语义工具降级表；缺失说明 profile 语义变了
    expect(typeof excludedName).toBe('string');

    const availableName = 'zz_available_semantic_tool';
    const agentProfile = copyAgentProfileWithSingleExclude(excludedName!);
    copyProfile('full');

    const result = await runServe({
      spec: writeSpec(),
      baseUrl: 'http://127.0.0.1:1/api/v1',
      port: 0,
      profilePath: agentProfile,
      customTools: writeCustomTools([excludedName!, availableName]),
    });

    try {
      // 被真实 profile 排除的语义工具 → 只有 mcp-full（无 REST 等价）
      const routed = await callTool(result.url, excludedName!);
      const payload = JSON.parse(routed.content[0].text) as {
        code: string;
        alternatives: Array<Record<string, unknown>>;
      };
      expect(payload.code).toBe('TOOL_NOT_AVAILABLE_ON_SURFACE');
      expect(payload.alternatives).toEqual([
        { surface: 'mcp-full', tool: excludedName, requiresReconnect: true },
      ]);

      // 未被排除的语义工具仍真实注册、直接执行 handler（不经缺口路由）
      const available = await callTool(result.url, availableName);
      expect(available.isError).toBeUndefined();
      expect(available.content[0].text).toBe('ok');
    } finally {
      await result.stop();
    }
  });

  it('full 面语义过滤失败只丢语义路由：原子路由照常注册 + WARN', async () => {
    // worker 侧正常：排除表命中了模块里真实存在的语义工具
    const workerProfile = copyProfileWith('agent', {
      excludeCustomTools: ['zz_worker_hidden'],
    });
    // full 侧配置错误：排除表引用模块里不存在的名字 → filterCustomTools 抛错
    copyProfileWith('full', { excludeCustomTools: ['zz_missing_tool'] });

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runServe({
      spec: writeSpec(),
      baseUrl: 'http://127.0.0.1:1/api/v1',
      port: 0,
      profilePath: workerProfile,
      customTools: writeCustomTools(['zz_worker_hidden', 'zz_available']),
    });

    try {
      // 原子缺口仍在：可选模块的配置错误不得拖垮同一索引里确定可证的 REST 替代
      expect(result.unavailableToolRoutes).toBeGreaterThan(0);
      const routed = await callTool(result.url, 'task_controller_move');
      const payload = JSON.parse(routed.content[0].text) as { code?: string };
      expect(payload.code).toBe('TOOL_NOT_AVAILABLE_ON_SURFACE');

      // 语义路由缺席：worker 隐藏的语义工具回旧文案（不是 mcp-full 路由）
      const semantic = await callTool(result.url, 'zz_worker_hidden');
      expect(semantic.content[0].text).toBe('Tool not found: zz_worker_hidden');

      // 已注册的语义工具照常执行（证明模块本身没问题，失败只在 full 侧过滤）
      const available = await callTool(result.url, 'zz_available');
      expect(available.isError).toBeUndefined();
      expect(available.content[0].text).toBe('ok');

      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('degraded-tool routing semantic routes unavailable'),
        ),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
      await result.stop();
    }
  });

  it('full 面不装配缺口索引：已注册工具照常执行，管理端点仍回旧文案', async () => {
    const fullProfile = copyProfile('full');
    copyProfile('agent');

    const result = await runServe({
      spec: writeSpec(),
      baseUrl: 'http://127.0.0.1:1/api/v1',
      port: 0,
      profilePath: fullProfile,
      customTools: writeCustomTools(['create_topic_with_board']),
    });

    try {
      expect(result.unavailableToolRoutes).toBe(0);

      // full 面自身注册的工具 → 走正常调用链（上游不可达是网络错误，不是缺口路由）
      const registered = await callTool(result.url, 'task_controller_move');
      expect(registered.content[0].text).not.toContain('TOOL_NOT_AVAILABLE_ON_SURFACE');

      // full 也排除的管理端点 → 旧文案
      const admin = await callTool(result.url, 'admin_user_controller_find_all');
      expect(admin.content[0].text).toBe('Tool not found: admin_user_controller_find_all');
    } finally {
      await result.stop();
    }
  });

  it('unknown 面不装配缺口索引（无法承诺"这是降级"）', async () => {
    const agentProfile = copyProfile('agent');
    copyProfile('full');

    const result = await runServe({
      spec: writeSpec(),
      baseUrl: 'http://127.0.0.1:1/api/v1',
      port: 0,
      profilePath: agentProfile,
      surface: 'unknown',
    });

    try {
      expect(result.unavailableToolRoutes).toBe(0);
      const routed = await callTool(result.url, 'task_controller_move');
      expect(routed.content[0].text).toBe('Tool not found: task_controller_move');
    } finally {
      await result.stop();
    }
  });

  it('索引装配失败 fail-open：只 WARN，不阻断启动，tools/call 回旧文案', async () => {
    // 自定义 profile 目录要求兄弟 full.json：这里故意只放 agent.json。
    // 严格性由 resolveFullProfilePath 保证，用例不再依赖 jest 的 cwd 是否有默认 full。
    const lonelyDir = path.join(tmpDir, 'lonely');
    fs.mkdirSync(lonelyDir);
    const agentProfile = path.join(lonelyDir, 'agent.json');
    fs.copyFileSync(path.join(realProfilesDir, 'agent.json'), agentProfile);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runServe({
      spec: writeSpec(),
      baseUrl: 'http://127.0.0.1:1/api/v1',
      port: 0,
      profilePath: agentProfile,
    });

    try {
      expect(result.unavailableToolRoutes).toBe(0);
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes('degraded-tool routing index unavailable'),
        ),
      ).toBe(true);

      const routed = await callTool(result.url, 'task_controller_move');
      expect(routed.content[0].text).toBe('Tool not found: task_controller_move');
    } finally {
      warnSpy.mockRestore();
      await result.stop();
    }
  });

  it('resolveFullProfilePath：自定义目录只认兄弟 full.json', () => {
    const sibling = path.join(tmpDir, 'full.json');
    fs.writeFileSync(sibling, '{}');

    expect(
      resolveFullProfilePath({ profilePath: path.join(tmpDir, 'agent.json') }, tmpDir),
    ).toBe(sibling);
  });

  it('resolveFullProfilePath：自定义目录缺兄弟 full.json 时抛错，不回退 cwd 搜索', () => {
    // 在"cwd"里放一个可被默认搜索命中的 full.json 作为诱饵：
    // 实现一旦回退搜索就会读到它，这条断言即是回归闸门。
    const decoyCwd = path.join(tmpDir, 'decoy-cwd');
    const decoyProfiles = path.join(decoyCwd, 'apps', 'backend', 'config', 'mcp-profiles');
    fs.mkdirSync(decoyProfiles, { recursive: true });
    fs.writeFileSync(path.join(decoyProfiles, 'full.json'), '{}');

    const customDir = path.join(tmpDir, 'custom');
    fs.mkdirSync(customDir);
    const customAgent = path.join(customDir, 'agent.json');
    fs.writeFileSync(customAgent, '{}');

    expect(() => resolveFullProfilePath({ profilePath: customAgent }, decoyCwd)).toThrow(
      /must contain full\.json/,
    );
  });

  it('resolveFullProfilePath：内置 --profile agent 仍走既有搜索目录', () => {
    // 注入 cwd = monorepo 根，不 chdir
    const repoRoot = path.resolve(__dirname, '../../..');
    expect(resolveFullProfilePath({ profile: 'agent' }, repoRoot)).toBe(
      path.join(realProfilesDir, 'full.json'),
    );
  });
});
