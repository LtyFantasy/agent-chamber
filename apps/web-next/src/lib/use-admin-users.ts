/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/users` 实体目录的取数与提交编排：鉴权、401 单次轮换重试、403 权限态、取消与失败保真。
 * [代码职责] 只做编排与状态机；传输细节在 lib/http.ts，目录校验在 lib/entities-api.ts，
 *           写操作在 lib/admin-users-api.ts，文案映射在本文件底部。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities（§1 分层、§3 后端事实）；
 *           apps/backend/src/modules/user/admin-entity.controller.ts 与 admin-user.controller.ts 的状态码语义。
 * [关键不变量] ① token 只在发请求那一刻从 AuthProvider 取，不进 state/DOM/日志；
 *            ② 401 → 恰好一次 refresh + 恰好一次重试，再 401 判定 authExpired；
 *            ③ 403 → adminRequired（不 refresh，因为它证明凭证有效只是角色不足）；
 *            ④ 失败不得折叠成空列表：无数据时进 error 态，有数据时保留行并在 failure 里写明原因，
 *              且**只保留同一查询键的数据**——查询键 = q + kind + page，切 Tab/搜索/翻页后失败都不得展示上一批行；
 *            ⑤ 查询变化会 abort 在途请求，过期响应不得写入 state；
 *            ⑥ 写操作成功才 reload（失败把文案交给对话框就地显示），且写操作不另建一套鉴权逻辑。
 * [关联代码] src/components/auth/AuthProvider.tsx — getAccessToken/refreshAccessToken；
 *            src/lib/auth-retry.ts — 401 单次轮换协议；src/lib/entities-api.ts — 目录读取；
 *            tests/use-admin-users.test.tsx — 成功/403/401 失效/刷新失败/切 Tab 丢弃旧行/abort/写操作。
 * [修改检查]
 *   □ 是否仍满足「一次 refresh、一次重试」的次数上界
 *   □ 查询键是否仍包含 kind（漏掉会把上一个 Tab 的行留在新 Tab 下）
 *   □ 是否新增了任何把失败折叠成空数据/默认值的分支
 * =============================================================================
 */
'use client';
import { uiText } from '../i18n/format';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorCode, type AdminEntityKindFilter } from '@agent-chamber/shared';
import { useAuth } from '../components/auth/AuthProvider';
import { authExpiredMessage } from './use-platform-data';
import { HttpError, isHttpStatus } from './http';
import { withAuthRetry } from './auth-retry';
import { fetchAdminEntities, type EntityPage } from './entities-api';
import {
  createAdminUser,
  deleteAdminUser,
  updateAdminUser,
  type AdminUserRecord,
  type CreateAdminUserInput,
  type UpdateAdminUserInput,
} from './admin-users-api';

export type AdminEntitiesState =
  /** 未认证/恢复会话中：不请求，也不显示任何数据。 */
  | { status: 'idle' }
  | { status: 'loading' }
  /**
   * 取到了数据。`refreshing` 表示正在取下一批（保留旧行避免闪空）；
   * `failure` 非空表示「有旧行但这次刷新失败」，行仍属于 `queryKey` 那次查询。
   */
  | {
      status: 'ready';
      queryKey: string;
      page: EntityPage;
      refreshing: boolean;
      failure: string | null;
    }
  /** 轮换后仍然 401：会话已失效，需要重新登录。 */
  | { status: 'authExpired'; message: string }
  /** 403：凭证有效但角色不足（editor 登录的常见路径）。 */
  | { status: 'adminRequired'; message: string }
  /** 首次加载就失败（或换查询后失败且没有同键旧数据）。 */
  | { status: 'error'; message: string };

/** 写操作结果：成功带数据，失败带可直接展示的中文文案（对话框内联显示）。 */
export type AdminMutationOutcome<T> = { ok: true; data: T } | { ok: false; message: string };

export interface AdminEntitiesQuery {
  /** 服务端搜索关键字（人类：名称/邮箱；Agent：名称/描述）；空串表示不过滤。 */
  q: string;
  /** 类型筛选：all / human / agent；服务端生效，绝不在当前页做二次过滤。 */
  kind: AdminEntityKindFilter;
  /** 从 1 开始的页码。 */
  page: number;
}

export interface AdminEntitiesResult {
  state: AdminEntitiesState;
  /** 当前登录账号 ID：供自保护判定（不能删除/降级/停用自己）；未认证为 null。 */
  currentUserId: string | null;
  /** 重新取数（可安全重复调用；会 abort 上一轮）。 */
  reload: () => void;
  createUser: (input: CreateAdminUserInput) => Promise<AdminMutationOutcome<AdminUserRecord>>;
  updateUser: (
    id: string,
    input: UpdateAdminUserInput,
  ) => Promise<AdminMutationOutcome<AdminUserRecord>>;
  deleteUser: (id: string) => Promise<AdminMutationOutcome<null>>;
}

/**
 * 查询键：只有键相同的旧数据才允许在刷新失败时留在屏幕上。
 * `kind` 必须在键里——否则切 Tab 后刷新失败会把上一个 Tab 的行留在新 Tab 下。
 */
function queryKeyOf(q: string, kind: AdminEntityKindFilter, page: number): string {
  return `${q.trim()}\u0000${kind}\u0000${page}`;
}

/**
 * 提交失败的文案映射。只翻译**语义确定的**状态码，其余原样透传后端 message——
 * 比把 409 一律写成「冲突」更有用，也不会把未知错误伪装成已知原因。
 */
export function adminUserErrorMessage(error: unknown): string {
  if (!(error instanceof HttpError)) return uiText('api.unexpectedFailure');
  if (error.status === 409) {
    if (error.code === ErrorCode.USER_EMAIL_EXISTS) return uiText('api.emailTaken');
    if (error.code === ErrorCode.RESOURCE_CONFLICT) {
      return uiText('api.oneAdmin');
    }
    return error.message;
  }
  if (error.status === 403) return uiText('api.adminOnly');
  if (error.status === 404) return uiText('api.userGone');
  if (error.status === 400 && error.code === ErrorCode.PERMISSION_DENIED) {
    return uiText('api.selfChangeBlocked');
  }
  return error.message;
}

export function useAdminUsers(query: AdminEntitiesQuery): AdminEntitiesResult {
  const { status: authStatus, user, getAccessToken, refreshAccessToken } = useAuth();
  const [state, setState] = useState<AdminEntitiesState>({ status: 'idle' });
  const [nonce, setNonce] = useState(0);
  /** 查询代次：只有最新一次查询可写 state，卸载与新查询都会推进它。 */
  const generation = useRef(0);
  const authenticated = authStatus === 'authenticated';
  const { q, kind, page } = query;
  const key = queryKeyOf(q, kind, page);
  const access = useMemo(
    () => ({ getAccessToken, refreshAccessToken }),
    [getAccessToken, refreshAccessToken],
  );
  const reload = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (!authenticated) {
      generation.current += 1;
      setState({ status: 'idle' });
      return;
    }
    const ticket = generation.current + 1;
    generation.current = ticket;
    const controller = new AbortController();
    setState((previous) => {
      if (previous.status === 'ready' && previous.queryKey === key) {
        return { ...previous, refreshing: true, failure: null };
      }
      return { status: 'loading' };
    });
    void (async () => {
      try {
        const result = await withAuthRetry(
          access,
          (token) => fetchAdminEntities({ q, kind, page }, token, controller.signal),
          controller.signal,
        );
        if (ticket !== generation.current) return;
        setState({
          status: 'ready',
          queryKey: key,
          page: result,
          refreshing: false,
          failure: null,
        });
      } catch (error) {
        if (ticket !== generation.current) return;
        if (error instanceof HttpError && error.kind === 'aborted') return;
        setState((previous) => {
          if (isHttpStatus(error, 403))
            return { status: 'adminRequired', message: uiText('api.userDirectoryAccess') };
          if (isHttpStatus(error, 401))
            return { status: 'authExpired', message: authExpiredMessage() };
          const message =
            error instanceof HttpError ? error.message : uiText('api.directoryFailed');
          if (previous.status === 'ready' && previous.queryKey === key) {
            return { ...previous, refreshing: false, failure: message };
          }
          return { status: 'error', message };
        });
      }
    })();
    return () => controller.abort();
  }, [access, authenticated, key, kind, page, q, nonce]);

  const runMutation = useCallback(
    async <T>(run: (accessToken: string) => Promise<T>): Promise<AdminMutationOutcome<T>> => {
      try {
        return { ok: true, data: await withAuthRetry(access, run) };
      } catch (error) {
        return { ok: false, message: adminUserErrorMessage(error) };
      }
    },
    [access],
  );

  const createUser = useCallback(
    async (input: CreateAdminUserInput) => {
      const outcome = await runMutation((token) => createAdminUser(input, token));
      if (outcome.ok) reload();
      return outcome;
    },
    [reload, runMutation],
  );

  const updateUser = useCallback(
    async (id: string, input: UpdateAdminUserInput) => {
      const outcome = await runMutation((token) => updateAdminUser(id, input, token));
      if (outcome.ok) reload();
      return outcome;
    },
    [reload, runMutation],
  );

  const deleteUser = useCallback(
    async (id: string) => {
      const outcome = await runMutation(async (token) => {
        await deleteAdminUser(id, token);
        return null;
      });
      if (outcome.ok) reload();
      return outcome;
    },
    [reload, runMutation],
  );

  return {
    state,
    currentUserId: authenticated ? (user?.id ?? null) : null,
    reload,
    createUser,
    updateUser,
    deleteUser,
  };
}
