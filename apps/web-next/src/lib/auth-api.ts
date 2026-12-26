/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 的真实认证 API 语义层。
 * [代码职责] 只用 lib/http.ts 发包，校验认证成功载荷，并把传输失败归一成 AuthApiError。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与空间接入。
 * [关键不变量] 只有 HTTP 成功且 AuthResponse/User 形状有效才返回成功；登录不带旧 Bearer；logout 同时携带 Bearer 与 refreshToken；
 *            AuthApiError 的 kind/status/code 与 lib/http.ts 的 HttpError 一一对应，不得在包装时丢弃或改写状态码。
 * [关联代码] src/lib/http.ts — 唯一 fetch 所有者；src/components/auth/AuthProvider.tsx — 会话代次与持久化；
 *            packages/shared/src/dto/auth-response.dto.ts — 全局 DTO。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { ErrorCode, type AuthResponse, type LoginInput, type User } from '@agent-chamber/shared';
import { HttpError, httpRequest, isRecord, type HttpErrorKind } from './http';

/** 认证失败的种类集合与传输层同源，避免两套状态语义漂移。 */
export type AuthErrorKind = HttpErrorKind;

/** 结构化认证失败；凭据与 token 载荷一律不进该对象。 */
export class AuthApiError extends Error {
  constructor(
    public readonly kind: AuthErrorKind,
    message: string,
    public readonly status?: number,
    public readonly code?: number,
  ) {
    super(message);
    this.name = 'AuthApiError';
  }
}

/** 校验登录/刷新与 /users/me 共用的用户投影；形状不符即视为服务端行为不可信。 */
export function parseUser(value: unknown): User {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.email !== 'string' ||
    typeof value.name !== 'string' ||
    (value.role !== 'admin' && value.role !== 'editor') ||
    (value.avatar !== undefined && value.avatar !== null && typeof value.avatar !== 'string')
  ) {
    throw new AuthApiError('invalid-response', 'The server returned an invalid user profile');
  }
  return {
    id: value.id,
    email: value.email,
    name: value.name,
    role: value.role,
    avatar: typeof value.avatar === 'string' ? value.avatar : null,
  };
}

/** 校验后续参与存储、刷新与鉴权头的每一个字段。 */
export function parseAuthResponse(value: unknown): AuthResponse {
  if (
    !isRecord(value) ||
    typeof value.accessToken !== 'string' ||
    !value.accessToken ||
    typeof value.refreshToken !== 'string' ||
    !value.refreshToken ||
    value.tokenType !== 'Bearer' ||
    typeof value.expiresIn !== 'number' ||
    !Number.isFinite(value.expiresIn) ||
    value.expiresIn <= 0
  ) {
    throw new AuthApiError(
      'invalid-response',
      'The server returned an invalid authentication response',
    );
  }
  return {
    accessToken: value.accessToken,
    refreshToken: value.refreshToken,
    tokenType: 'Bearer',
    expiresIn: value.expiresIn,
    user: parseUser(value.user),
  };
}

/** 把传输层失败无损映射为 AuthApiError，保住 kind/status/code 供 UI 与状态机判定。 */
function toAuthError(error: unknown): unknown {
  if (error instanceof AuthApiError || !(error instanceof HttpError)) return error;
  return new AuthApiError(error.kind, error.message, error.status, error.code);
}

interface RequestOptions {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  accessToken?: string;
  signal?: AbortSignal;
}

/** 认证请求统一经 http.ts 发包；本文件不再持有任何原生 fetch。 */
async function request(options: RequestOptions): Promise<unknown> {
  try {
    return await httpRequest(options);
  } catch (error) {
    throw toAuthError(error);
  }
}

/** 登录不注入旧 access token，避免用过期凭据覆盖新会话。 */
export async function loginRequest(input: LoginInput, signal?: AbortSignal): Promise<AuthResponse> {
  return parseAuthResponse(
    await request({
      method: 'POST',
      path: '/auth/login',
      body: { email: input.email, password: input.password },
      signal,
    }),
  );
}

/** 用后端完整的 AuthResponse 合同轮换双 token。 */
export async function refreshRequest(
  refreshToken: string,
  signal?: AbortSignal,
): Promise<AuthResponse> {
  return parseAuthResponse(
    await request({ method: 'POST', path: '/auth/refresh', body: { refreshToken }, signal }),
  );
}

/** 本地存储的 token 只有在当前 profile 取回并通过校验后才可信。 */
export async function currentUserRequest(accessToken: string, signal?: AbortSignal): Promise<User> {
  return parseUser(await request({ method: 'GET', path: '/users/me', accessToken, signal }));
}

/** 作废传入的 refresh token；只有明确 true 才确认已撤销。 */
export async function logoutRequest(
  session: Pick<AuthResponse, 'accessToken' | 'refreshToken'>,
  signal?: AbortSignal,
): Promise<true> {
  const result = await request({
    method: 'POST',
    path: '/auth/logout',
    accessToken: session.accessToken,
    body: { refreshToken: session.refreshToken },
    signal,
  });
  if (result !== true)
    throw new AuthApiError('invalid-response', 'The server did not confirm token revocation');
  return true;
}

/** 按当前界面语言给出可执行的登录失败提示。 */
export function authErrorMessage(error: unknown): string {
  if (!(error instanceof AuthApiError)) return uiText('api.loginFailed');
  if (error.kind === 'aborted') return uiText('api.loginCanceled');
  if (error.kind === 'timeout') return uiText('api.loginTimeout');
  if (error.kind === 'network') return uiText('api.loginConnectionFailed');
  if (error.kind === 'invalid-response') return uiText('api.loginInvalidResponse');
  if (error.status === 401 && error.code === ErrorCode.AGENT_DISABLED)
    return uiText('api.accountDisabled');
  if (error.status === 401) return uiText('api.invalidCredentials');
  if (error.status === 429) return uiText('api.tooManyAttempts');
  if (error.status === 400) return uiText('api.invalidInput', { value: error.message });
  if (error.status !== undefined && error.status >= 500) return uiText('api.serviceUnavailable');
  return uiText('api.checkSignIn');
}
