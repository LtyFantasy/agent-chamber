/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - REST 解析层的严格 UTF-8 JSON 契约（RFC 8259 §8.1）
 *
 * [代码职责]
 *   - 用**真实 Nest app + 真实 HTTP raw bytes** 验证 json-body.ts 的两道拒绝，
 *     而不是只测字符串/函数：字节层判定只有走完整管线才能证明
 *     （parser → 归一中间件 → Nest error layer → AllExceptionsFilter）
 *
 * [权威文档]
 *   - 主文档: 线上 docs/api-definition.md 通用规范「请求体 UTF-8」
 *   - 实现: apps/backend/src/common/bootstrap/json-body.ts
 *
 * [关键不变量]
 *   - 业务路由调用计数是核心断言：被拒请求必须 handled=0（证明没进业务）
 *   - 「非法 UTF-8 且语法也坏」→ 9003（编码层先于语法层）
 *   - gzip 用例证明判定发生在解压之后
 *   - 合法 UTF-8 中文/Emoji 必须逐字往返（严格化不得改变正常请求）
 *
 * [修改检查]
 *   □ 已读实现头注；新增用例沿用真实 HTTP + raw Buffer 口径
 *   □ 断言固定文案时不复制实现常量以外的"近似文案"，防漂移
 * =============================================================================
 */
import type { INestApplication } from '@nestjs/common';
import { Body, Controller, Post } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { gzipSync } from 'zlib';
import { ErrorCode } from '@agent-chamber/shared';
import { AllExceptionsFilter } from '../filters/all-exceptions.filter';
import {
  createJsonBodyParser,
  INVALID_UTF8_MESSAGE,
  jsonBodyEncodingErrorHandler,
  UNSUPPORTED_CHARSET_MESSAGE,
} from './json-body';

/** 业务路由被调用次数（0 = 请求在解析层就被拒，未进入业务） */
let handledCount = 0;

/** 回显请求体的最小控制器：只用来证明"路由是否被触达"与"内容是否原样" */
@Controller('echo')
class EchoController {
  /**
   * 回显 JSON 请求体并累计调用次数
   *
   * @param body - 解析后的请求体
   * @returns 调用计数与原始 body
   */
  @Post()
  echo(@Body() body: unknown): { handled: number; body: unknown } {
    handledCount += 1;
    return { handled: handledCount, body };
  }
}

/** 原始 HTTP 响应快照 */
interface RawResponse {
  /** HTTP 状态码 */
  status: number;
  /** 响应头 */
  headers: http.IncomingHttpHeaders;
  /** 响应体（按 UTF-8 解码后的文本） */
  body: string;
}

describe('REST JSON 请求体 UTF-8 严格校验（真实 HTTP raw bytes）', () => {
  let app: INestApplication;
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EchoController],
      providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(createJsonBodyParser());
    app.use(jsonBodyEncodingErrorHandler());
    await app.init();

    server = app.getHttpServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Echo test server did not expose a TCP port');
    }
    port = address.port;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    handledCount = 0;
  });

  /**
   * 发送原始字节请求（不经任何客户端序列化/编码转换）
   *
   * @param payload - 原始请求体字节
   * @param contentType - Content-Type 头（含 charset 时用于验证 415）
   * @param extraHeaders - 其它头（如 Content-Encoding: gzip）
   * @returns 状态码 / 头 / 文本响应体
   */
  function postRaw(
    payload: Buffer,
    contentType: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/echo',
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
   * GBK 编码的 `{"text":"你好"}` 字节（无 BOM、无 charset 声明）
   *
   * `你好` 的 GBK 字节是 C4 E3 BA C3（与 UTF-8 的 E4 BD A0 E5 A5 BD 不同）。
   *
   * @returns 原始请求体
   */
  function gbkJsonBytes(): Buffer {
    return Buffer.concat([
      Buffer.from('{"text":"', 'ascii'),
      Buffer.from([0xc4, 0xe3, 0xba, 0xc3]),
      Buffer.from('"}', 'ascii'),
    ]);
  }

  it('合法 UTF-8 中文 + Emoji 逐字往返，且业务路由只执行一次', async () => {
    const text = '中文 Emoji 😀 与符号 "quoted"';
    const res = await postRaw(Buffer.from(JSON.stringify({ text }), 'utf8'), 'application/json');

    // Nest POST 默认 201（业务成功语义不变，只证明解析未被严格化破坏）
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ handled: 1, body: { text } });
    expect(handledCount).toBe(1);
  });

  it('显式 charset=UTF-8（大小写不敏感）仍正常解析', async () => {
    const res = await postRaw(
      Buffer.from(JSON.stringify({ text: '中文' }), 'utf8'),
      'application/json; charset=UTF-8',
    );

    expect(res.status).toBe(201);
    expect((JSON.parse(res.body) as { body: unknown }).body).toEqual({ text: '中文' });
    expect(handledCount).toBe(1);
  });

  it('无 charset 的 GBK 原始字节 → 400 / 9003，业务路由 0 次', async () => {
    const res = await postRaw(gbkJsonBytes(), 'application/json');

    expect(res.status).toBe(400);
    const payload = JSON.parse(res.body) as {
      code: number;
      message: string;
      data: { reason: string; expectedEncoding: string };
    };
    expect(payload.code).toBe(ErrorCode.INVALID_UTF8);
    expect(payload.message).toBe(INVALID_UTF8_MESSAGE);
    expect(payload.data).toEqual({ reason: 'invalid_utf8', expectedEncoding: 'utf-8' });
    // 固定文案：不回显字节/头部/stack；且明确要求重新编码字节
    expect(payload.message).toContain('Re-encode the actual bytes as UTF-8');
    expect(payload.message).toContain('GBK');
    expect(res.body).not.toContain('at ');
    expect(handledCount).toBe(0);
  });

  it('显式 charset=gbk → 415 / 415（即使字节本身是合法 UTF-8 也拒绝）', async () => {
    const res = await postRaw(
      Buffer.from(JSON.stringify({ text: '你好' }), 'utf8'),
      'application/json; charset=gbk',
    );

    expect(res.status).toBe(415);
    const payload = JSON.parse(res.body) as {
      code: number;
      message: string;
      data: { reason: string; expectedEncoding: string };
    };
    expect(payload.code).toBe(ErrorCode.UNSUPPORTED_MEDIA_TYPE);
    expect(payload.message).toBe(UNSUPPORTED_CHARSET_MESSAGE);
    expect(payload.data).toEqual({ reason: 'unsupported_charset', expectedEncoding: 'utf-8' });
    expect(res.body).not.toContain('at ');
    expect(handledCount).toBe(0);
  });

  it('显式 charset=utf8（非精确 utf-8）→ 415，且文案给出「只改声明」的双分支指引', async () => {
    // utf8 在 body-parser 前置门即被 415；此时字节可能本来就是合法 UTF-8，
    // 旧文案会引导「重新编码」这种无效重试，新文案必须同时给出两条路径
    const res = await postRaw(
      Buffer.from(JSON.stringify({ text: '中文' }), 'utf8'),
      'application/json; charset=utf8',
    );

    expect(res.status).toBe(415);
    const payload = JSON.parse(res.body) as {
      code: number;
      message: string;
      data: { reason: string; expectedEncoding: string };
    };
    expect(payload.code).toBe(ErrorCode.UNSUPPORTED_MEDIA_TYPE);
    expect(payload.data).toEqual({ reason: 'unsupported_charset', expectedEncoding: 'utf-8' });
    expect(payload.message).toContain('utf8 -> utf-8');
    expect(payload.message).toContain('correct only the declared charset');
    expect(payload.message).toContain('otherwise re-encode the actual bytes');
    expect(handledCount).toBe(0);
  });

  it('显式 charset=utf-16le → 415 / 415（UTF-16 不是 JSON 允许的编码）', async () => {
    const res = await postRaw(
      Buffer.from(JSON.stringify({ text: '你好' }), 'utf16le'),
      'application/json; charset=utf-16le',
    );

    expect(res.status).toBe(415);
    const payload = JSON.parse(res.body) as {
      code: number;
      data: { reason: string; expectedEncoding: string };
    };
    expect(payload.code).toBe(ErrorCode.UNSUPPORTED_MEDIA_TYPE);
    expect(payload.data).toEqual({ reason: 'unsupported_charset', expectedEncoding: 'utf-8' });
    expect(handledCount).toBe(0);
  });

  it('非法 UTF-8 且 JSON 语法也坏 → 仍报 9003（编码层先于语法层）', async () => {
    // 0xFF 既不是合法 UTF-8 起始字节，也让 JSON 解析失败；必须先报编码错误
    const res = await postRaw(Buffer.from([0x7b, 0xff, 0x7d]), 'application/json');

    expect(res.status).toBe(400);
    expect((JSON.parse(res.body) as { code: number }).code).toBe(ErrorCode.INVALID_UTF8);
    expect(handledCount).toBe(0);
  });

  it('gzip 压缩的 GBK 字节 → 400 / 9003（判定发生在解压之后）', async () => {
    const res = await postRaw(gzipSync(gbkJsonBytes()), 'application/json', {
      'Content-Encoding': 'gzip',
    });

    expect(res.status).toBe(400);
    expect((JSON.parse(res.body) as { code: number }).code).toBe(ErrorCode.INVALID_UTF8);
    expect(handledCount).toBe(0);
  });

  it('gzip 压缩的合法 UTF-8（中文 + Emoji）→ 201 逐字往返（解压后判定不误伤正常请求）', async () => {
    // 与上一条负例配对：只测"gzip 的 GBK 被拒"无法证明判定发生在解压之后且不误伤——
    // 正例同时钉住"解压 → isUtf8 通过 → JSON.parse 成功 → 业务执行一次"
    const text = '中文 Emoji 😀 gzip';
    const res = await postRaw(
      gzipSync(Buffer.from(JSON.stringify({ text }), 'utf8')),
      'application/json',
      { 'Content-Encoding': 'gzip' },
    );

    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ handled: 1, body: { text } });
    expect(handledCount).toBe(1);
  });

  it('普通 JSON 语法错误保持既有 400 行为（编码错误之外原样透传）', async () => {
    const res = await postRaw(Buffer.from('{"text":}', 'utf8'), 'application/json');

    expect(res.status).toBe(400);
    expect((JSON.parse(res.body) as { code: number }).code).toBe(ErrorCode.BAD_REQUEST);
    expect(handledCount).toBe(0);
  });

  it('不支持的 Content-Encoding（parser 415 encoding.unsupported）原样 next，不伪装成 charset 错误', () => {
    // 直接驱动归一中间件：HTTP 415 不是 charset 专属，body-parser 对 `br` 等未知压缩
    // 编码也发 415（type=encoding.unsupported）。证明「原 error 被原样透传」比断言它
    // 落到既有 500 更贴近合同（不在测试里把旧 500 当理想结果固化）。
    const handler = jsonBodyEncodingErrorHandler();
    const next = jest.fn();
    const original = Object.assign(new Error('unsupported content encoding "br"'), {
      status: ErrorCode.UNSUPPORTED_MEDIA_TYPE,
      type: 'encoding.unsupported',
    });

    handler(original as never, {} as never, {} as never, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBe(original);
  });
});
