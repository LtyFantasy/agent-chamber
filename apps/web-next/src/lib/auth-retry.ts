/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 401 的唯一重试协议：恰好一次 refresh + 恰好一次重试，绝不做第二次。
 * [代码职责] 只封装这一条次数上界；不解析载荷、不判定 403、不持有状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md（§0 开工必读）；
 *           src/lib/use-platform-data.ts 的 401 处理是同一条不变量在「四端点并行」形状下的实现
 *           （它需要整批只刷新一次，因此不能直接复用本函数）。
 * [关键不变量] ① 没有 token 时不发请求，直接以 401 失败；
 *            ② 只有 401 触发轮换；403/网络/超时/非法载荷原样抛出；
 *            ③ 轮换返回 null（服务端拒绝）时抛原始 401，不伪造第二种失败；
 *            ④ 重试仍 401 时直接抛出，不做第三次。
 *            ⑤ 已取消的调用不能轮换凭据或再次发出请求。
 * [关联代码] src/components/auth/AuthProvider.tsx — getAccessToken/refreshAccessToken 的所有者；
 *            src/lib/use-admin-users.ts — 目前唯一消费方。
 * [修改检查]
 *   □ 是否仍只轮换一次、只重试一次
 *   □ 是否仍只对 401 生效
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { HttpError } from './http';

/** 轮换所需的最小能力面；由 AuthProvider 的 context 值直接满足。 */
export interface AuthRetryAccess {
  /** 未认证时返回 null——恢复阶段的候选 token 尚未验证，不得据此发业务请求。 */
  getAccessToken: () => string | null;
  /** 用既有单飞逻辑轮换双 token；服务端拒绝（401）时返回 null。 */
  refreshAccessToken: (signal?: AbortSignal) => Promise<string | null>;
}

/**
 * 携带最新 token 执行一次请求；遇到 401 时轮换一次再重试一次。
 *
 * @param access token 读取与轮换口
 * @param run 实际请求；入参是本次要用的 accessToken
 * @param signal 调用方取消信号，会传给轮换请求
 * @returns `run` 的返回值
 * @throws HttpError 原样抛出请求失败（401 在重试仍失败时抛出第二次的 401）
 */
export async function withAuthRetry<T>(
  access: AuthRetryAccess,
  run: (accessToken: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const assertActive = () => {
    if (signal?.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
  };
  assertActive();
  const token = access.getAccessToken();
  // message 只是占位：401 的对外文案由消费方按 status 统一映射，不从这里读。
  if (!token) throw new HttpError('http', uiText('common.sessionExpired'), 401);
  try {
    return await run(token);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401) throw error;
    assertActive();
    const rotated = await access.refreshAccessToken(signal);
    assertActive();
    if (!rotated) throw error;
    return await run(rotated);
  }
}
