/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 唯一的原生 HTTP 边界（fetch 所有者）。
 * [代码职责] 拼 API_ROOT、解析站内资源短链、注入 Bearer、处理 JSON / 附件上传下载、统一超时与取消，并把失败归一成结构化 HttpError。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与空间接入；
 *           Web Next Topics：频道目录与聊天室 → 聊天室与消息。
 *           plans/remote-harness-sessions-prototype.md §12.4 — 私有刷新提示，RH-05a、RH-18 — 分平台安装清单。
 * [关键不变量] API JSON 仅在 HTTP 成功且信封 code=200 且含 data 时返回，附件字节要求 HTTP 成功；token 只进请求头，不进 URL/DOM/日志；
 *            上游 401/403/4xx/5xx 原样保留 status/code，机器动作码与退避秒数经白名单字段投影。
 * [关联代码] src/lib/auth-api.ts — 认证读写；src/lib/platform-api.ts — 平台仪表盘读取；
 *            scripts/style-guard.cjs — 只允许本文件出现 fetch/XMLHttpRequest/EventSource。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 新增传输能力时同步 scripts/style-guard.cjs 的所有者规则与 tests/guard.test.ts 正反例
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { API_PREFIX } from '@agent-chamber/shared';

/**
 * 浏览器侧 API 根。dev 经 `NEXT_PUBLIC_API_URL` 指向本机后端绝对源，
 * 生产留空则回落同源 `API_PREFIX`（由 nginx 反代到后端），路径口径与后端 setGlobalPrefix 单源一致。
 */
export const API_ROOT = (process.env.NEXT_PUBLIC_API_URL || API_PREFIX).replace(/\/+$/, '');

/**
 * 把后端返回的站内资源短链（例如头像 `${API_PREFIX}/avatars/:actorId.svg`）解析成能直接放进 `<img src>` 的地址。
 *
 * 为什么需要：dev 的页面源（41742）与 API（8743）不同端口，`<img>` 不走 fetch 的 API_ROOT 前缀，
 * 直接用相对短链会打到 Next 自己而 404；生产前后端同源时 API_ROOT 是相对前缀，原样返回即可。
 * 非 API 前缀的地址（外链、`data:`、web-next 自己的 `/specimens/...`）一律不动——
 * 公共 `Avatar` 只接收最终 URL，不做请求层推断。
 *
 * @param src 后端 avatarUrl 或调用方自备的资源路径；空值返回 null，交给确定性回退头像
 * @returns 可直接用于 `<img src>` 的地址
 */
export function resolveApiAssetUrl(src: string | null | undefined): string | null {
  if (!src) return null;
  if (!src.startsWith(`${API_PREFIX}/`)) return src;
  if (!/^https?:\/\//.test(API_ROOT)) return src;
  return `${new URL(API_ROOT).origin}${src}`;
}

/** 单次请求的硬超时：让调用方拿到确定的 timeout，而不是永久挂起的 submitting/loading 态。 */
export const HTTP_TIMEOUT_MS = 12_000;

/**
 * 失败种类。`http` = 服务端返回了非 2xx（携带 status/code）；`network` = 请求未到达服务端；
 * `timeout` = 本地超时主动中止；`aborted` = 调用方取消；`invalid-response` = 2xx 但载荷不可信。
 */
export type HttpErrorKind = 'http' | 'network' | 'timeout' | 'invalid-response' | 'aborted';

interface HttpErrorMetadata {
  readonly reason?: string;
  readonly hintCode?: string;
  readonly retryAfterSeconds?: number;
}

/** 结构化传输失败；凭据与响应正文一律不进 message，避免 token/敏感数据落日志或 DOM。 */
export class HttpError extends Error {
  constructor(
    public readonly kind: HttpErrorKind,
    message: string,
    public readonly status?: number,
    public readonly code?: number,
    public readonly metadata?: HttpErrorMetadata,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** 判断一个未知值是否为普通对象（排除数组与 null），供各层运行时校验复用。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 公开静态清单与页面同源，无 API 信封。配对窗口负责超时与取消，绝不转发登录态或配对链接。 */
export async function readConnectorRelease(
  channel: 'windows-x64' | 'linux-x64' | 'macos-arm64',
  signal: AbortSignal,
): Promise<unknown> {
  const url = window.location.origin + '/connector/' + channel + '/rust-release.json';
  try {
    const response = await fetch(url, {
      signal,
      mode: 'same-origin',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok)
      throw new HttpError('http', uiText('api.manifestReadFailed'), response.status);
    if (response.redirected || !response.body)
      throw new HttpError('invalid-response', uiText('api.invalidManifest'));
    // 对解压后的字节计数，缺少 Content-Length 的响应同样受限。
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let json = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16 * 1024)
          throw new HttpError('invalid-response', uiText('api.manifestTooLarge'));
        json += decoder.decode(value, { stream: true });
      }
      return JSON.parse(json + decoder.decode());
    } catch {
      void reader.cancel().catch(() => undefined);
      throw new HttpError('invalid-response', uiText('api.invalidManifest'));
    }
  } catch (error) {
    if (signal.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
    if (error instanceof HttpError) throw error;
    throw new HttpError('network', uiText('api.manifestReadFailed'));
  }
}

/** 只保留服务端机器动作码与退避秒数，调用方无需持有出错响应的正文。 */
function errorMetadata(data: unknown): HttpErrorMetadata | undefined {
  if (!isRecord(data)) return undefined;
  const code = (value: unknown) =>
    typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined;
  const seconds = data.retryAfterSeconds;
  const reason = code(data.reason);
  const hintCode = code(data.hintCode);
  const retryAfterSeconds =
    typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0
      ? seconds
      : undefined;
  return reason || hintCode || retryAfterSeconds
    ? { reason, hintCode, retryAfterSeconds }
    : undefined;
}

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface HttpRequestOptions {
  method: HttpMethod;
  /** 以 `/` 开头的 API 相对路径，例如 `/dashboard/stats`；版本前缀只从共享 API_PREFIX 取得，不得在此写死。 */
  path: string;
  /** JSON 或 FormData；浏览器为 FormData 自动添加含 boundary 的 Content-Type。 */
  body?: unknown;
  /** 已认证会话的 Bearer；只进请求头。 */
  accessToken?: string;
  /** 调用方取消信号；会传播到内部 AbortController。 */
  signal?: AbortSignal;
  /** 覆盖默认超时（测试与长任务用，业务默认走 HTTP_TIMEOUT_MS）。 */
  timeoutMs?: number;
  /** 同源功能协商仅允许显式的 Chamber 能力位，不改动认证与内容类型。 */
  featureHeaders?: Readonly<Partial<Record<`X-Chamber-${string}`, '1'>>>;
}

/**
 * 执行一次信封请求并返回解包后的 `data`。
 *
 * 失败语义（保持后端契约不变，不做任何状态码改写）：
 * 非 2xx → `http` + 原 status/code；2xx 但信封不合法 → `invalid-response`；
 * 调用方取消 → `aborted`；本地超时 → `timeout`；其余传输异常 → `network`。
 */
async function request<T>(
  {
    method,
    path,
    body,
    accessToken,
    signal,
    featureHeaders,
    timeoutMs = HTTP_TIMEOUT_MS,
  }: HttpRequestOptions,
  accept: string,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  if (!path.startsWith('/')) throw new Error(`httpRequest path must start with "/": ${path}`);
  if (signal?.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  // 0 = 调用方显式要求不设本地截止时间（大文件连续上传）。
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  const multipart = typeof FormData !== 'undefined' && body instanceof FormData;
  const rawBytes = typeof Blob !== 'undefined' && body instanceof Blob;
  try {
    const response = await fetch(`${API_ROOT}${path}`, {
      method,
      headers: {
        ...featureHeaders,
        Accept: accept,
        ...(body !== undefined && !multipart
          ? { 'Content-Type': rawBytes ? 'application/octet-stream' : 'application/json' }
          : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      ...(body !== undefined ? { body: multipart || rawBytes ? body : JSON.stringify(body) } : {}),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      const envelope = isRecord(payload) ? payload : {};
      throw new HttpError(
        'http',
        typeof envelope.message === 'string'
          ? envelope.message
          : uiText('api.requestFailed', { value: response.status }),
        response.status,
        typeof envelope.code === 'number' ? envelope.code : undefined,
        errorMetadata(envelope.data),
      );
    }
    return await read(response);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal?.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
    if (timedOut) throw new HttpError('timeout', uiText('api.requestTimeout'));
    throw new HttpError('network', uiText('api.unreachable'));
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function readEnvelope(response: Response) {
  const payload: unknown = await response.json().catch(() => null);
  if (!isRecord(payload) || payload.code !== 200 || !('data' in payload)) {
    throw new HttpError('invalid-response', uiText('api.invalidEnvelope'));
  }
  return payload.data;
}

export function httpRequest(options: HttpRequestOptions): Promise<unknown> {
  return request(options, 'application/json', readEnvelope);
}

/** 私有 SSE 按帧通知，忽略注释心跳。连接生命周期由调用方管理，禁止把 Bearer 写进 URL。 */
export async function httpReadEvents(
  options: Required<Pick<HttpRequestOptions, 'path' | 'accessToken' | 'signal'>>,
  onData: (data: string) => void,
): Promise<void> {
  // 服务端每 15 秒发送心跳。手机切网或反代半开时，连续三次未收到字节就交给上层重连。
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
  options.signal.addEventListener('abort', abort, { once: true });
  let timer = setTimeout(abort, 45000);
  try {
    await request(
      { ...options, signal: controller.signal, method: 'GET', timeoutMs: 0 },
      'text/event-stream',
      async (response) => {
        if (
          !response.body ||
          !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')
        ) {
          throw new HttpError('invalid-response', uiText('api.subscribeFailed'));
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let partial = '';
        try {
          while (!controller.signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done || controller.signal.aborted) break;
            clearTimeout(timer);
            timer = setTimeout(abort, 45000);
            partial += decoder.decode(chunk.value, { stream: true });
            const frames = partial.split(/\r?\n\r?\n/);
            partial = frames.pop() ?? '';
            if (partial.length > 65536)
              throw new HttpError('invalid-response', uiText('api.eventTooLarge'));
            for (const frame of frames) {
              const lines = frame.split(/\r?\n/).filter((line) => /^data(?::|$)/.test(line));
              if (lines.length)
                onData(lines.map((line) => line.replace(/^data:? ?/, '')).join('\n'));
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      },
    );
  } finally {
    options.signal.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

/**
 * 原始字节上传：正文以 `application/octet-stream` 发送，响应仍按 JSON 信封解包。
 * 只用于后端显式声明原始流的端点（当前 = DocSpace 传输作业分片）。
 */
export function httpUploadBlob(
  options: Omit<HttpRequestOptions, 'method' | 'body'> & { body: Blob },
): Promise<unknown> {
  return request({ ...options, method: 'PUT' }, 'application/json', readEnvelope);
}

/** 附件内容通过平台 API 鉴权，调用方仅传由已验证 ID 拼成的相对端点。 */
export function httpReadBlob(options: Omit<HttpRequestOptions, 'body' | 'method'>): Promise<Blob> {
  return request({ ...options, method: 'GET' }, '*/*', (response) => response.blob());
}

/**
 * 裸 JSON 读取：用于 `@SkipTransform` 端点（当前唯一 = `/health`），不做 `{code,data}` 信封解包。
 *
 * 与 `httpRequest` 共用同一 fetch 边界、超时、取消与失败归一；返回未知形状，
 * 调用方必须自己做字段校验——把"裸响应"当成免检通行证会让契约漂移静默进页面。
 */
export function httpReadRaw(
  options: Omit<HttpRequestOptions, 'body' | 'method'>,
): Promise<unknown> {
  return request({ ...options, method: 'GET' }, 'application/json', (response) =>
    response.json().catch(() => {
      throw new HttpError('invalid-response', uiText('api.parseResponseFailed'));
    }),
  );
}

/** 区分「会话无效」与「权限不足」的唯一判据来源，避免各消费方各写一套状态码判断。 */
export function isHttpStatus(error: unknown, status: number): boolean {
  return error instanceof HttpError && error.status === status;
}
