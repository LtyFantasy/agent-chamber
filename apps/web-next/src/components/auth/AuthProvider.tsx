/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 会话恢复、轮换、跨标签同步、资料投影回写与退出。
 * [代码职责] 用会话代次和请求序号串起真实 API、原子持久化及可取消的 React 状态提交。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与粒子接入。
 * [关键不变量] 本地 token 必须经 /users/me 验证；只有最新代次可写状态；logout 先作废旧代次；401 清会话而网络错误保留；
 *            同主体跨标签重验只保留已验证的树与凭据，候选不进入业务请求；换人或角色变化隔离工作区。
 *            updateUser 只回写已认证会话的 user 投影（token 与 user 同属 session.current，必须一起写盘）。
 * [关联代码] src/lib/auth-api.ts — 唯一网络边界；src/lib/auth-session.ts — 原子存储；AuthFrame.tsx — 路由门；
 *           src/scenes/settings/* — updateUser 的唯一消费方。
 * [持久踩坑] LATE-AUTH-RESPONSE：旧 refresh/me/login 在 logout 或卸载后返回会复活会话；每次提交前必须重新核对代次。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';
import { useUiText } from '../../i18n/client';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AuthResponse, LoginInput, User } from '@agent-chamber/shared';
import {
  AuthApiError,
  authErrorMessage,
  currentUserRequest,
  loginRequest,
  logoutRequest,
  refreshRequest,
} from '../../lib/auth-api';
import {
  ACCESS_REFRESH_SKEW_MS,
  AUTH_STORAGE_KEY,
  clearSession,
  createStoredSession,
  parseStoredSession,
  readSession,
  withSessionUser,
  writeSession,
  type StoredAuthSession,
} from '../../lib/auth-session';

export type AuthStatus = 'restoring' | 'anonymous' | 'authenticated' | 'recovery-error';
export type AnonymousReason = 'initial' | 'invalid' | 'logout' | 'external';

export interface LoginResult {
  response: AuthResponse;
  /** False means the real login succeeded but this browser could not persist it. */
  persisted: boolean;
}

export interface LogoutResult {
  /** True only when the backend explicitly confirmed revocation. */
  remoteRevoked: boolean;
  message?: string;
}

interface AuthContextValue {
  status: AuthStatus;
  user: User | null;
  recoveryError: string | null;
  anonymousReason: AnonymousReason;
  login: (input: LoginInput, signal?: AbortSignal) => Promise<LoginResult | null>;
  retryRestore: () => void;
  logout: () => Promise<LogoutResult>;
  /**
   * 资料更新后把服务端权威投影写回会话与内存态（header、设置页看到同一个 User）。
   * 只在已认证且存在会话时生效；写盘失败不影响内存态，下一次恢复会以服务端为准。
   */
  updateUser: (user: User) => void;
  /**
   * 只读取值口：token 从不进入 React state、DOM 或日志，消费方（如平台数据 hook）在发请求那一刻才调用。
   * 未认证时恒返回 null——`restoring` 阶段的候选 token 尚未经 /users/me 验证，不得据此发业务请求。
   */
  getAccessToken: () => string | null;
  /**
   * 用既有单飞 `rotate` 轮换双 token，成功返回新 accessToken、会话被服务端拒绝（401）返回 null。
   * 不改登录状态机、新增持久面或改变代次；传输类失败原样抛出，交由调用方判定。
   */
  refreshAccessToken: (signal?: AbortSignal) => Promise<string | null>;
}

interface Operation {
  generation: number;
  sequence: number;
  controller: AbortController;
  verification?: Promise<void>;
}

interface AuthState {
  status: AuthStatus;
  user: User | null;
  recoveryError: string | null;
  anonymousReason: AnonymousReason;
}

const INITIAL_STATE: AuthState = {
  status: 'restoring',
  user: null,
  recoveryError: null,
  anonymousReason: 'initial',
};
const AuthContext = createContext<AuthContextValue | null>(null);

/** Own every authentication side effect; no late promise may write into a newer generation. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const tr = useUiText();
  const [state, setState] = useState<AuthState>(INITIAL_STATE);
  const mounted = useRef(false);
  const generation = useRef(0);
  const sequence = useRef(0);
  const operation = useRef<Operation | null>(null);
  // session 只存已经通过认证的主体。待验证或失败待重试的候选绝不能被业务层读到。
  const session = useRef<StoredAuthSession | null>(null);
  const pending = useRef<StoredAuthSession | null>(null);
  const refresh = useRef<{
    generation: number;
    sourceToken: string;
    promise: Promise<AuthResponse>;
  } | null>(null);

  const beginOperation = useCallback((): Operation => {
    operation.current?.controller.abort();
    generation.current += 1;
    sequence.current += 1;
    const next = {
      generation: generation.current,
      sequence: sequence.current,
      controller: new AbortController(),
    };
    operation.current = next;
    return next;
  }, []);

  const isCurrent = useCallback(
    (ticket: Operation): boolean =>
      mounted.current &&
      generation.current === ticket.generation &&
      sequence.current === ticket.sequence &&
      !ticket.controller.signal.aborted,
    [],
  );

  const finishOperation = useCallback((ticket: Operation) => {
    if (operation.current?.sequence === ticket.sequence) operation.current = null;
  }, []);

  const rotate = useCallback(
    (current: StoredAuthSession, ticket: Operation): Promise<AuthResponse> => {
      const existing = refresh.current;
      if (
        existing &&
        existing.generation === ticket.generation &&
        existing.sourceToken === current.refreshToken
      )
        return existing.promise;
      const promise = refreshRequest(current.refreshToken, ticket.controller.signal).finally(() => {
        if (refresh.current?.promise === promise) refresh.current = null;
      });
      refresh.current = {
        generation: ticket.generation,
        sourceToken: current.refreshToken,
        promise,
      };
      return promise;
    },
    [],
  );

  const restore = useCallback(
    async (candidate: StoredAuthSession, ticket: Operation) => {
      if (!isCurrent(ticket)) return;
      const retained = session.current?.user.id === candidate.user.id;
      pending.current = candidate;
      // 候选的本地 ID 只用于决定是否保留旧树。资料、角色和新令牌仍须等待 /users/me。
      if (!retained) {
        session.current = null;
        setState({
          status: 'restoring',
          user: null,
          recoveryError: null,
          anonymousReason: 'initial',
        });
      }
      try {
        let current = candidate;
        if (candidate.expiresAt <= Date.now() + ACCESS_REFRESH_SKEW_MS) {
          const response = await rotate(candidate, ticket);
          if (!isCurrent(ticket)) return;
          current = createStoredSession(response);
          pending.current = current;
          writeSession(window.localStorage, current);
        }
        const user = await currentUserRequest(current.accessToken, ticket.controller.signal);
        if (!isCurrent(ticket)) return;
        const verified = withSessionUser(current, user);
        pending.current = null;
        session.current = verified;
        writeSession(window.localStorage, verified);
        setState({
          status: 'authenticated',
          user,
          recoveryError: null,
          anonymousReason: 'initial',
        });
      } catch (error) {
        if (!isCurrent(ticket) || (error instanceof AuthApiError && error.kind === 'aborted'))
          return;
        if (error instanceof AuthApiError && error.status === 401) {
          session.current = null;
          pending.current = null;
          clearSession(window.localStorage);
          setState({
            status: 'anonymous',
            user: null,
            recoveryError: null,
            anonymousReason: 'invalid',
          });
        } else {
          // A transient outage is not proof of invalid credentials; retain the candidate for a real retry.
          const recoveryError = authErrorMessage(error);
          if (retained) setState((previous) => ({ ...previous, recoveryError }));
          else
            setState({
              status: 'recovery-error',
              user: null,
              recoveryError,
              anonymousReason: 'initial',
            });
        }
      } finally {
        finishOperation(ticket);
      }
    },
    [finishOperation, isCurrent, rotate],
  );

  const retryRestore = useCallback(() => {
    if (operation.current) return;
    const candidate = pending.current ?? session.current ?? readSession(window.localStorage);
    if (!candidate) {
      clearSession(window.localStorage);
      setState({
        status: 'anonymous',
        user: null,
        recoveryError: null,
        anonymousReason: 'initial',
      });
      return;
    }
    const ticket = beginOperation();
    ticket.verification = restore(candidate, ticket);
  }, [beginOperation, restore]);

  const login = useCallback(
    async (input: LoginInput, signal?: AbortSignal): Promise<LoginResult | null> => {
      const ticket = beginOperation();
      const abort = () => ticket.controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) ticket.controller.abort();
      try {
        const response = await loginRequest(input, ticket.controller.signal);
        if (!isCurrent(ticket)) return null;
        const stored = createStoredSession(response);
        pending.current = null;
        session.current = stored;
        const persisted = writeSession(window.localStorage, stored);
        setState({
          status: 'authenticated',
          user: response.user,
          recoveryError: null,
          anonymousReason: 'initial',
        });
        return { response, persisted };
      } catch (error) {
        if (!isCurrent(ticket) || (error instanceof AuthApiError && error.kind === 'aborted'))
          return null;
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
        finishOperation(ticket);
      }
    },
    [beginOperation, finishOperation, isCurrent],
  );

  const logout = useCallback(async (): Promise<LogoutResult> => {
    // Invalidate first: a refresh/login/me response already in flight must not authenticate again.
    const ticket = beginOperation();
    refresh.current = null;
    const snapshot = pending.current ?? session.current;
    pending.current = null;
    session.current = null;
    if (mounted.current)
      setState((current) => ({ ...current, status: 'restoring', recoveryError: null }));
    let result: LogoutResult = {
      remoteRevoked: false,
      message: tr('components.noSessionToRevoke'),
    };
    try {
      if (snapshot) {
        await logoutRequest(snapshot, ticket.controller.signal);
        result = { remoteRevoked: true };
      }
    } catch (error) {
      result = {
        remoteRevoked: false,
        message: tr('components.revokeUnconfirmed', { value: authErrorMessage(error) }),
      };
    } finally {
      if (isCurrent(ticket)) {
        session.current = null;
        clearSession(window.localStorage);
        setState({
          status: 'anonymous',
          user: null,
          recoveryError: null,
          anonymousReason: 'logout',
        });
      }
      finishOperation(ticket);
    }
    return result;
  }, [tr, beginOperation, finishOperation, isCurrent]);

  /** 只读取值口：只有已认证会话才交出 token，避免 `restoring` 阶段的未验证候选被业务层提前使用。 */
  const userId = state.status === 'authenticated' ? state.user?.id : null;
  const role = state.user?.role;
  const getAccessToken = useCallback((): string | null => {
    const verified = session.current;
    return verified && verified.user.id === userId && verified.user.role === role
      ? verified.accessToken
      : null;
  }, [userId, role]);

  /**
   * 数据层 401 后的单次轮换入口。复用一个代次内的单飞 `rotate`，因此同一 token 的并发调用只发一次请求；
   * 成功写回原子存储并返回新 accessToken；服务端 401 说明会话已死 → 清会话并按 invalid 转匿名（返回 null）；
   * 传输类失败（超时/网络/信封异常）原样抛出，由调用方决定是重试还是报错。
   */
  const refreshAccessToken = useCallback(
    async (signal?: AbortSignal): Promise<string | null> => {
      const current = session.current;
      if (!current || !getAccessToken() || signal?.aborted) return null;
      // 另一标签页已轮换时，等待那一对凭据验证完毕。旧 refreshToken 可能已失效，
      // 再发起一次轮换并因 401 清会话会误删另一个标签页刚写入的新凭据。
      const verification = operation.current?.verification;
      if (verification) {
        const started = generation.current;
        await verification;
        if (
          !mounted.current ||
          signal?.aborted ||
          generation.current !== started ||
          pending.current
        )
          return null;
        return getAccessToken();
      }
      if (operation.current || pending.current) return null;
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const ticket: Operation = {
        generation: generation.current,
        sequence: sequence.current,
        controller,
      };
      try {
        const response = await rotate(current, ticket);
        if (
          !mounted.current ||
          generation.current !== ticket.generation ||
          controller.signal.aborted
        )
          return null;
        // 另一个标签页可能已写入更新的 token 对：不得用旧代次的响应覆盖它，直接交出当前值。
        if (session.current?.refreshToken !== current.refreshToken) return getAccessToken();
        const next = createStoredSession(response);
        if (next.user.id !== current.user.id) {
          session.current = null;
          clearSession(window.localStorage);
          setState({
            status: 'anonymous',
            user: null,
            recoveryError: null,
            anonymousReason: 'invalid',
          });
          return null;
        }
        session.current = next;
        writeSession(window.localStorage, next);
        setState((previous) => ({ ...previous, user: next.user }));
        return getAccessToken();
      } catch (error) {
        if (error instanceof AuthApiError && error.status === 401) {
          if (mounted.current && generation.current === ticket.generation) {
            session.current = null;
            clearSession(window.localStorage);
            setState({
              status: 'anonymous',
              user: null,
              recoveryError: null,
              anonymousReason: 'invalid',
            });
          }
          return null;
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    },
    [getAccessToken, rotate],
  );

  useEffect(() => {
    mounted.current = true;
    const candidate = readSession(window.localStorage);
    if (candidate) {
      const ticket = beginOperation();
      ticket.verification = restore(candidate, ticket);
    } else {
      // Remove a corrupt record rather than retrying it forever; absence itself is not authentication.
      try {
        if (window.localStorage.getItem(AUTH_STORAGE_KEY)) clearSession(window.localStorage);
      } catch {
        /* Storage may be blocked. */
      }
      setState({
        status: 'anonymous',
        user: null,
        recoveryError: null,
        anonymousReason: 'initial',
      });
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_STORAGE_KEY && event.key !== null) return;
      const ticket = beginOperation();
      refresh.current = null;
      pending.current = null;
      if (!event.newValue) {
        session.current = null;
        setState({
          status: 'anonymous',
          user: null,
          recoveryError: null,
          anonymousReason: 'external',
        });
        finishOperation(ticket);
        return;
      }
      const replacement = parseStoredSession(event.newValue);
      if (!replacement) {
        session.current = null;
        clearSession(window.localStorage);
        setState({
          status: 'anonymous',
          user: null,
          recoveryError: null,
          anonymousReason: 'external',
        });
        finishOperation(ticket);
        return;
      }
      ticket.verification = restore(replacement, ticket);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      mounted.current = false;
      generation.current += 1;
      sequence.current += 1;
      operation.current?.controller.abort();
      operation.current = null;
      refresh.current = null;
      window.removeEventListener('storage', onStorage);
    };
  }, [beginOperation, finishOperation, restore]);

  /**
   * 资料更新后写回：`session.current` 是 token 与 user 的唯一持久面，两处必须同时更新；
   * 未认证或会话缺失时静默忽略（此时没有可写的权威投影）。
   */
  const updateUser = useCallback((user: User) => {
    const current = session.current;
    if (!mounted.current || !current || pending.current || current.user.id !== user.id) return;
    const next = withSessionUser(current, user);
    session.current = next;
    writeSession(window.localStorage, next);
    setState((state) => (state.status === 'authenticated' ? { ...state, user } : state));
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      ...state,
      login,
      retryRestore,
      logout,
      getAccessToken,
      refreshAccessToken,
      updateUser,
    }),
    [state, login, retryRestore, logout, getAccessToken, refreshAccessToken, updateUser],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Authentication context is required by the root frame; absence is a wiring error. */
export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('AuthProvider is required');
  return value;
}
