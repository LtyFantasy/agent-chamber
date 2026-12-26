/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - automcp HTTP 入口的严格 UTF-8 JSON 请求体契约（RFC 8259 §8.1）
 *   - 拒绝时直接输出 JSON-RPC 错误信封（本包没有 Nest 全局异常过滤器）
 *
 * [代码职责]
 *   - `createJsonBodyParser`：Express `json()` + `verify`，在 JSON.parse 前拿原始
 *     Buffer 判定 charset 与字节合法性（body-parser 传 verify 时强制不预解码）
 *   - `jsonBodyErrorHandler`：arity-4 中间件，把编码类错误写成 HTTP 400/415 +
 *     `{jsonrpc,id:null,error:{code:-32700,...}}`；其余错误原样 `next(err)`
 *
 * [权威文档]
 *   - 主文档: 线上 docs/integrations/automcp.md 通用规范「请求体 UTF-8」
 *   - 补充: 线上 docs/architecture.md §automcp（双实例 8745 / 8746）
 *   - 双入口: apps/backend/src/common/bootstrap/json-body.ts（REST 侧同契约，
 *     判定顺序与文案必须同步；两侧都不许单独放宽）
 *
 * [关键不变量]
 *   - **先判 charset、再判字节**：显式 `charset=gbk` 即使内容是合法 UTF-8 也 415
 *     （声明与实际编码不一致本身是错误）；只接受精确 `utf-8`（大小写不敏感）
 *   - **非法字节必须报 invalid_utf8，不能退化成普通 Parse error**：verify 在 parse
 *     之前抛出，"非法 UTF-8 且语法也坏" 仍归编码错误
 *   - **verify 抛普通 Error**：status/type 靠 http-errors 的 createError 保留
 *     （SyntaxError 会被上层改写语义，且本包没有 Nest 兜底）
 *   - **415 只按 `type === 'charset.unsupported'` 接管**：HTTP 415 不是 charset 专属——
 *     body-parser 对不支持的 `Content-Encoding`（如 `br`）同样发 415
 *     （`type='encoding.unsupported'`）。按 status 判定会把压缩编码错误包装成
 *     charset JSON-RPC 错误；这类错误必须原样 `next(err)`（沿用 Express 既有形态）
 *   - **只接管编码类错误**：非法 JSON 语法、payload 过大等继续 `next(err)`，不顺手
 *     改造成 HTML/JSON 的全面错误治理（保持既有行为）
 *   - **机器可读 data 与 REST 同名同值**：`error.data = {reason, expectedEncoding:'utf-8'}`
 *     （`reason` ∈ `invalid_utf8 | unsupported_charset`）；只描述期望编码，不描述无法可靠
 *     判定的"实际编码"，因此字段名是 `expectedEncoding` 而不是 `encoding`
 *   - **禁止记录/回传 parser 的原始 body**：verify 失败时 body-parser 会把原始 Buffer
 *     挂在错误对象的 `body` 槽位；本处理器只写固定文案 + data，不记录也不回显该错误
 *     对象、其 `body` 或原始字节（安全约束）
 *   - **文案固定且可行动**：charset 文案必须包含双分支——字节已是 UTF-8 时只改声明
 *     （例如 `utf8 -> utf-8`），否则重编码；并点名不要依赖 Windows GBK code page。
 *     不回显原始字节、请求头或 stack
 *   - **不新增 @agent-chamber/shared 依赖**：automcp 是独立可发布包，错误码在此本地
 *     定义（JSON-RPC -32700 为协议标准码）
 *
 * [关联代码]
 *   - packages/automcp/src/serve-runner.ts — 生产接线点（app.use 顺序）
 *   - packages/automcp/src/server/mcp-server.ts — /mcp 路由（只消费解析后的 body）
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 改动判定顺序 / 状态码 / 文案 → 同步 serve-runner.spec.ts 与后端对应文件
 *   □ 保持「合法 UTF-8 中文/Emoji 完全不变」
 * =============================================================================
 */
import { isUtf8 } from 'node:buffer';
import { json } from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';

/**
 * JSON 请求体上限（与后端及历史 `{ limit: '10mb' }` 逐字一致）
 *
 * MCP-BODY-1 实锤：express.json 默认 100kb 会拒绝大文档 upsert；两侧必须对齐。
 */
export const JSON_BODY_LIMIT = '10mb';

/** 非法 UTF-8 字节的固定文案（不回显原始字节 / 请求头 / stack） */
export const INVALID_UTF8_MESSAGE =
  'Request body is not valid UTF-8. Re-encode the actual bytes as UTF-8 before sending: ' +
  'changing the Content-Type header alone does not convert the payload, and bytes produced ' +
  'under the Windows GBK code page are not UTF-8.';

/** 显式非 UTF-8 charset 的固定文案（同上，不回显任何请求内容） */
export const UNSUPPORTED_CHARSET_MESSAGE =
  'Unsupported request charset. Send JSON as UTF-8 bytes with Content-Type application/json ' +
  'or charset=utf-8. If the actual bytes are already UTF-8, correct only the declared charset ' +
  '(for example utf8 -> utf-8); otherwise re-encode the actual bytes. Do not rely on the ' +
  'Windows GBK code page.';

/**
 * 机器可读的期望编码（JSON-RPC `error.data.expectedEncoding`，与 REST `data` 同名同值）
 *
 * 只描述"服务端要求的编码"，不描述调用方"实际用的编码"——隐式编码无法可靠判定。
 */
const EXPECTED_ENCODING = 'utf-8';

/** 对外 HTTP 状态：非法 UTF-8 字节 */
const INVALID_UTF8_STATUS = 400;

/** 对外 HTTP 状态：显式非 UTF-8 charset（与 HTTP 语义一致） */
const UNSUPPORTED_MEDIA_TYPE_STATUS = 415;

/** JSON-RPC Parse error 标准码 */
const JSON_RPC_PARSE_ERROR = -32700;

/** body-parser 自有 charset 415 的 type 标记 */
const CHARSET_UNSUPPORTED_TYPE = 'charset.unsupported';

/** verify 抛出的自定义错误 type（http-errors 会透到包装后的错误上） */
const INVALID_UTF8_TYPE = 'encoding.invalid_utf8';

/** 拒绝原因（写进 JSON-RPC error.data.reason，供客户端机器判断） */
type JsonBodyRejectionReason = 'invalid_utf8' | 'unsupported_charset';

/** verify / parser 抛出的编码类错误（普通 Error + http-errors 约定的 status 槽位） */
interface BodyEncodingError extends Error {
  /** HTTP 状态码（createError 用它决定最终状态） */
  status: number;
  /** 拒绝原因标记 */
  type: string;
}

/**
 * 构造编码类错误
 *
 * @param status - 对外 HTTP 状态码（400 / 415）
 * @param type - 拒绝原因标记
 * @returns 带 status/type 的普通 Error
 */
function createBodyEncodingError(status: number, type: string): BodyEncodingError {
  const error = new Error(
    type === INVALID_UTF8_TYPE ? INVALID_UTF8_MESSAGE : UNSUPPORTED_CHARSET_MESSAGE,
  ) as BodyEncodingError;
  error.status = status;
  error.type = type;
  return error;
}

/**
 * 创建严格 UTF-8 的 JSON body parser（automcp 入口）
 *
 * @returns 保持 10mb 上限、带 UTF-8 校验的 Express `json()` 中间件
 */
export function createJsonBodyParser(): RequestHandler {
  return json({
    limit: JSON_BODY_LIMIT,
    verify: (_req, _res, buf, encoding) => {
      if (encoding.trim().toLowerCase() !== 'utf-8') {
        throw createBodyEncodingError(UNSUPPORTED_MEDIA_TYPE_STATUS, CHARSET_UNSUPPORTED_TYPE);
      }

      if (!isUtf8(buf)) {
        throw createBodyEncodingError(INVALID_UTF8_STATUS, INVALID_UTF8_TYPE);
      }
    },
  });
}

/**
 * 读取错误对象上的错误类别（不按类型/原型判定，parser 错误是 http-errors 产物）
 *
 * 刻意不读 `status`：HTTP 415 不是 charset 专属（不支持的 Content-Encoding 也是 415），
 * 按状态码判定会误吞压缩编码错误。只有 `type`（错误类别）参与决策。
 *
 * @param error - Express 错误处理器收到的任意值
 * @returns 归一化后的 type（缺失时为 undefined）
 */
function readEncodingErrorType(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') {
    return undefined;
  }

  const type = (error as Record<string, unknown>).type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * 编码错误 → JSON-RPC 错误信封（arity-4）
 *
 * 只有两类错误会被接管，其余（JSON 语法错误、payload 过大、不支持的 Content-Encoding
 * 等）继续 `next(err)`，沿用 Express 既有错误形态：
 * - `type === 'encoding.invalid_utf8'` → HTTP 400，reason `invalid_utf8`
 * - `type === 'charset.unsupported'`（verify 的自定义非 UTF-8 charset，或 body-parser
 *   对显式 GBK 等 charset 的拒绝）→ HTTP 415，reason `unsupported_charset`
 *
 * 响应固定为 `error.data = {reason, expectedEncoding:'utf-8'}`（与 REST `data` 同名同值）。
 * `id` 恒为 null：请求体不可信时无法安全解析出请求 id（JSON-RPC 2.0 允许 null）。
 *
 * @returns Express error handler
 */
export function jsonBodyErrorHandler(): ErrorRequestHandler {
  return (error, _req, res, next) => {
    const type = readEncodingErrorType(error);

    let responseStatus: number;
    let reason: JsonBodyRejectionReason;
    let message: string;

    if (type === INVALID_UTF8_TYPE) {
      responseStatus = INVALID_UTF8_STATUS;
      reason = 'invalid_utf8';
      message = INVALID_UTF8_MESSAGE;
    } else if (type === CHARSET_UNSUPPORTED_TYPE) {
      responseStatus = UNSUPPORTED_MEDIA_TYPE_STATUS;
      reason = 'unsupported_charset';
      message = UNSUPPORTED_CHARSET_MESSAGE;
    } else {
      next(error);
      return;
    }

    res.status(responseStatus).json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_PARSE_ERROR,
        message,
        data: { reason, expectedEncoding: EXPECTED_ENCODING },
      },
    });
  };
}
