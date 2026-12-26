/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - REST 入口的严格 UTF-8 JSON 请求体契约（RFC 8259 §8.1：JSON 文本必须是 UTF-8）
 *   - 两类拒绝：显式非 UTF-8 charset → 415；无 charset 但原始字节不是 UTF-8 → 400/9003
 *
 * [代码职责]
 *   - `createJsonBodyParser`：Express `json()` + `verify` 钩子。verify 在 JSON.parse
 *     **之前**拿到原始 Buffer（传了 verify 时 body-parser 会强制不预解码，见
 *     body-parser/lib/read.js `opts.encoding = verify ? null : encoding`），因此
 *     gzip 解压后的字节、UTF-16 未解码字节都在这里可见
 *   - `jsonBodyEncodingErrorHandler`：紧跟 parser 的 arity-4 归一中间件，把 parse 层
 *     错误转成 Nest `BadRequestException` / `UnsupportedMediaTypeException`，其余
 *     错误原样 `next(err)`（非法 JSON 语法等既有行为不变）
 *
 * [权威文档]
 *   - 主文档: 线上 docs/api-definition.md 通用规范「请求体 UTF-8」
 *   - 补充: 线上 docs/architecture.md（请求管线与全局异常过滤器章节）
 *   - 双入口: packages/automcp/src/server/json-body.ts（automcp 无 Nest filter，
 *     直接回 JSON-RPC 信封；两处判定逻辑必须同步，不得单侧漂移）
 *
 * [关键不变量]
 *   - **先判 charset、再判字节**：显式 `charset=gbk` 即使内容是合法 UTF-8 也拒绝
 *     （调用方声明与实际编码不一致本身就是错误）；charset 名按 RFC 2046 大小写不敏感，
 *     只接受精确 `utf-8`，`utf-16le` / `utf-16be` / `utf8` 一律 415
 *   - **非法字节必须报 9003，不能退化成 JSON 语法错误**：verify 在 parse 之前抛出，
 *     所以「非法 UTF-8 且语法也坏」仍归 9003——这是 RFC 8259 的编码层判定，不是语法层
 *   - **verify 抛普通 Error，禁止 SyntaxError / URIError**：Nest 的
 *     `routes-resolver.mapExternalException` 会把这两类统一改写为
 *     `BadRequestException(err.message)`，code 丢失、文案泄漏解析器原文。普通 Error 携带
 *     `status`/`code` 时 http-errors 会保留它们（createError 只补 status/statusCode）
 *   - **415 只按 `type === 'charset.unsupported'` 接管**：HTTP 415 不是 charset 的专属
 *     状态——body-parser 对不支持的 `Content-Encoding`（如 `br`）同样发 415
 *     （`type='encoding.unsupported'`）。按 status/code 判定会把压缩编码错误伪装成
 *     charset 错误并给出错误文案；归一中间件必须让这类错误原样 `next(err)`
 *   - **拒绝语义带机器可读 data，且与 MCP 同构**：REST 响应
 *     `data:{reason:'invalid_utf8'|'unsupported_charset', expectedEncoding:'utf-8'}`，
 *     与 automcp 的 `error.data` 同名同值；只描述期望编码，不描述无法可靠判定的
 *     "实际编码"
 *   - **禁止记录/回传 parser 的原始 body**：verify 失败时 body-parser 会把原始 Buffer
 *     挂在错误对象的 `body` 槽位；归一中间件只传固定文案 + data，禁止把该错误对象、
 *     其 `body` 或原始字节写入日志/响应（安全约束）
 *   - **文案固定且可行动**：明确要求「把字节重新编码为 UTF-8」，点名"只改 Content-Type"
 *     与 Windows GBK code page 这两个常见误修；charset 文案必须包含双分支（字节已是
 *     UTF-8 → 只改声明，例如 `utf8 -> utf-8`；否则重编码），否则会引导无效重试；
 *     不回显原始字节、请求头或 stack
 *   - **不改 urlencoded / multipart / query / WS**：本文件只接管 JSON 请求体；其它
 *     通道维持既有行为（含既有错误形态）
 *
 * [关联代码]
 *   - apps/backend/src/main.ts — 唯一生产接线点（bodyParser:false + 手动注册顺序）
 *   - apps/backend/src/common/filters/all-exceptions.filter.ts — 415 兜底映射
 *   - packages/automcp/src/server/json-body.ts — MCP 通道的同契约实现
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 改动判定顺序 / 错误码 / 文案 → 同步 json-body.spec.ts 与 automcp 对应文件
 *   □ 新增拒绝分支时确认「合法 UTF-8 中文/Emoji 完全不变」仍成立
 * =============================================================================
 */
import { isUtf8 } from 'node:buffer';
import { json } from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { BadRequestException, UnsupportedMediaTypeException } from '@nestjs/common';
import { ErrorCode } from '@agent-chamber/shared';

/**
 * JSON / urlencoded 请求体上限（与历史手动注册的 `{ limit: '10mb' }` 逐字一致）
 *
 * 保持 10mb 的理由见 main.ts：DocSpace ingest 大文档与 import-bundle 回导会超过
 * body-parser 默认 100kb；nginx 侧 `client_max_body_size` 已同步放宽。
 */
export const REQUEST_BODY_LIMIT = '10mb';

/** 非法 UTF-8 字节的固定文案（不回显原始字节 / 请求头 / stack） */
export const INVALID_UTF8_MESSAGE =
  'Request body is not valid UTF-8. Re-encode the actual bytes as UTF-8 before sending: ' +
  'changing the Content-Type header alone does not convert the payload, and bytes produced ' +
  'under the Windows GBK code page are not UTF-8.';

/** 显式非 UTF-8 charset 的固定文案（不回显任何请求内容） */
export const UNSUPPORTED_CHARSET_MESSAGE =
  'Unsupported request charset. Send JSON as UTF-8 bytes with Content-Type application/json ' +
  'or charset=utf-8. If the actual bytes are already UTF-8, correct only the declared charset ' +
  '(for example utf8 -> utf-8); otherwise re-encode the actual bytes. Do not rely on the ' +
  'Windows GBK code page.';

/**
 * 机器可读的期望编码（REST `data.expectedEncoding` 与 MCP `error.data.expectedEncoding` 同值）
 *
 * 只描述"服务端要求的编码"，不描述调用方"实际用的编码"——隐式编码无法可靠判定，
 * 猜一个值会误导客户端。
 */
const EXPECTED_ENCODING = 'utf-8';

/** body-parser 自有 415 的 type 标记（charset 不在 `utf-` 前缀白名单内时发出） */
const CHARSET_UNSUPPORTED_TYPE = 'charset.unsupported';

/** verify 抛出的自定义错误 type（http-errors 会把 err.type 透到包装后的错误上） */
const INVALID_UTF8_TYPE = 'encoding.invalid_utf8';

/**
 * verify / parser 抛出的编码类错误（普通 Error + http-errors 约定的 status 槽位）
 *
 * 必须是普通 Error：SyntaxError / URIError 会被 Nest 改写成 BadRequestException，
 * 自定义 code 与固定文案都会丢。
 */
interface BodyEncodingError extends Error {
  /** HTTP 状态码（http-errors 用它决定最终响应状态） */
  status: number;
  /** 统一信封业务码（9003 / 415） */
  code: number;
  /** 错误类别标记，归一中间件用于区分解析器错误与编码错误 */
  type: string;
}

/**
 * 构造编码类错误
 *
 * @param status - 对外 HTTP 状态码（400 / 415）
 * @param code - 统一信封业务码
 * @param type - 错误类别标记
 * @returns 带 status/code/type 的普通 Error
 */
function createBodyEncodingError(status: number, code: number, type: string): BodyEncodingError {
  const error = new Error(
    code === ErrorCode.INVALID_UTF8 ? INVALID_UTF8_MESSAGE : UNSUPPORTED_CHARSET_MESSAGE,
  ) as BodyEncodingError;
  error.status = status;
  error.code = code;
  error.type = type;
  return error;
}

/**
 * 创建严格 UTF-8 的 JSON body parser
 *
 * 在 verify 阶段（JSON.parse 之前）做两道判定：
 * 1. `encoding` 必须精确为 `utf-8`（大小写不敏感）→ 否则 415
 * 2. 原始字节必须是合法 UTF-8 → 否则 400 / 9003
 *
 * @returns 保持 10mb 上限、带 UTF-8 校验的 Express `json()` 中间件
 */
export function createJsonBodyParser(): RequestHandler {
  return json({
    limit: REQUEST_BODY_LIMIT,
    verify: (_req, _res, buf, encoding) => {
      if (encoding.trim().toLowerCase() !== 'utf-8') {
        throw createBodyEncodingError(
          ErrorCode.UNSUPPORTED_MEDIA_TYPE,
          ErrorCode.UNSUPPORTED_MEDIA_TYPE,
          CHARSET_UNSUPPORTED_TYPE,
        );
      }

      if (!isUtf8(buf)) {
        throw createBodyEncodingError(
          ErrorCode.BAD_REQUEST,
          ErrorCode.INVALID_UTF8,
          INVALID_UTF8_TYPE,
        );
      }
    },
  });
}

/**
 * 读取错误对象上的编码错误槽位（不按类型/原型判定，parser 错误是 http-errors 产物）
 *
 * 刻意不读 `status`：HTTP 415 不是 charset 专属（不支持的 Content-Encoding 也是 415），
 * 按状态码判定会误吞压缩编码错误。只有 `type`（类别）与 `code`（我们自己的业务码）参与决策。
 *
 * @param error - Express 错误处理器收到的任意值
 * @returns 已归一化的 code / type（缺失字段为 undefined）
 */
function readEncodingErrorSlots(error: unknown): {
  code?: number;
  type?: string;
} {
  if (error === null || typeof error !== 'object') {
    return {};
  }

  const slots = error as Record<string, unknown>;
  return {
    code: typeof slots.code === 'number' ? slots.code : undefined,
    type: typeof slots.type === 'string' ? slots.type : undefined,
  };
}

/**
 * 紧跟 JSON parser 的编码错误归一中间件（arity-4）
 *
 * 只有两类错误会被转换，其余（非法 JSON 语法、payload 过大、不支持的 Content-Encoding
 * 等）原样透传：
 * - `code === 9003`（verify 判定非法字节）→ `BadRequestException`
 * - `type === 'charset.unsupported'`（verify 的自定义非 UTF-8 charset，或 body-parser
 *   对显式 GBK 等 charset 的拒绝）→ `UnsupportedMediaTypeException`
 *
 * 转换后交给 Nest 的最终 error handler → 全局 AllExceptionsFilter 输出统一信封
 * （`data:{reason, expectedEncoding:'utf-8'}` 会被 filter 原样透传，字段与 MCP
 * `error.data` 同名同值）；不在这里直接写响应，避免与 filter 的双份文案/双份日志漂移。
 *
 * @returns Express error handler
 */
export function jsonBodyEncodingErrorHandler(): ErrorRequestHandler {
  return (error, _req, _res, next) => {
    const { code, type } = readEncodingErrorSlots(error);

    if (code === ErrorCode.INVALID_UTF8) {
      next(
        new BadRequestException({
          message: INVALID_UTF8_MESSAGE,
          code: ErrorCode.INVALID_UTF8,
          data: { reason: 'invalid_utf8', expectedEncoding: EXPECTED_ENCODING },
        }),
      );
      return;
    }

    if (type === CHARSET_UNSUPPORTED_TYPE) {
      next(
        new UnsupportedMediaTypeException({
          message: UNSUPPORTED_CHARSET_MESSAGE,
          code: ErrorCode.UNSUPPORTED_MEDIA_TYPE,
          data: { reason: 'unsupported_charset', expectedEncoding: EXPECTED_ENCODING },
        }),
      );
      return;
    }

    next(error);
  };
}
