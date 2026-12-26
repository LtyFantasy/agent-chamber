import React, { type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { LoginInput } from '@agent-chamber/shared';
import {
  AuthProvider,
  useAuth,
  type LoginResult,
  type LogoutResult,
} from '../src/components/auth/AuthProvider';
import {
  AuthApiError,
  currentUserRequest,
  loginRequest,
  logoutRequest,
  refreshRequest,
} from '../src/lib/auth-api';
import { AUTH_STORAGE_KEY, createStoredSession } from '../src/lib/auth-session';
import { authResponse, deferred, testUser } from './auth-fixtures';

jest.mock('../src/lib/auth-api', () => ({
  ...jest.requireActual('../src/lib/auth-api'),
  currentUserRequest: jest.fn(),
  loginRequest: jest.fn(),
  logoutRequest: jest.fn(),
  refreshRequest: jest.fn(),
}));

const me = currentUserRequest as jest.MockedFunction<typeof currentUserRequest>;
const login = loginRequest as jest.MockedFunction<typeof loginRequest>;
const refresh = refreshRequest as jest.MockedFunction<typeof refreshRequest>;
const logoutRequestMock = logoutRequest as jest.MockedFunction<typeof logoutRequest>;
const input: LoginInput = { email: testUser.email, password: 'secret' };
const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider>{children}</AuthProvider>;

function seed(options: { expired?: boolean; accessToken?: string; refreshToken?: string } = {}) {
  const response = authResponse();
  if (options.accessToken) response.accessToken = options.accessToken;
  if (options.refreshToken) response.refreshToken = options.refreshToken;
  const session = createStoredSession(response);
  if (options.expired) session.expiresAt = Date.now() - 1;
  window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
  return session;
}

beforeEach(() => {
  window.localStorage.clear();
  me.mockReset().mockResolvedValue(testUser);
  login.mockReset();
  refresh.mockReset();
  logoutRequestMock.mockReset().mockResolvedValue(true);
});

it('stays anonymous without a token and removes corrupt storage without calling /users/me', async () => {
  const empty = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(empty.result.current.status).toBe('anonymous'));
  expect(me).not.toHaveBeenCalled();
  empty.unmount();
  window.localStorage.setItem(AUTH_STORAGE_KEY, '{broken');
  const corrupt = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(corrupt.result.current.status).toBe('anonymous'));
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  expect(me).not.toHaveBeenCalled();
});

it('does not trust a structurally valid local token until real /users/me resolves', async () => {
  seed({ accessToken: 'locally-fabricated' });
  const pending = deferred<typeof testUser>();
  me.mockReturnValue(pending.promise);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() =>
    expect(me).toHaveBeenCalledWith('locally-fabricated', expect.any(AbortSignal)),
  );
  expect(result.current.status).toBe('restoring');
  await act(async () => {
    pending.resolve({ ...testUser, name: '服务端投影' });
    await pending.promise;
  });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  expect(result.current.user?.name).toBe('服务端投影');
});

it('clears only on 401 and preserves a session with a real retry on network errors', async () => {
  seed();
  me.mockRejectedValueOnce(new AuthApiError('network', 'offline'));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('recovery-error'));
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).not.toBeNull();
  await act(async () => {
    result.current.retryRestore();
  });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));

  me.mockRejectedValueOnce(new AuthApiError('http', 'invalid', 401));
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: window.localStorage.getItem(AUTH_STORAGE_KEY),
      }),
    );
  });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
});

it('refreshes an expiring token, de-duplicates restoration and persists the rotated pair', async () => {
  seed({ expired: true, refreshToken: 'old-refresh' });
  const pending = deferred<ReturnType<typeof authResponse>>();
  refresh.mockReturnValue(pending.promise);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(refresh).toHaveBeenCalledWith('old-refresh', expect.any(AbortSignal)));
  act(() => {
    result.current.retryRestore();
    result.current.retryRestore();
  });
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => {
    pending.resolve(
      authResponse({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh' }),
    );
  });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  expect(me).toHaveBeenCalledWith('rotated-access', expect.any(AbortSignal));
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toContain('rotated-refresh');
});

it('refresh 401 clears the session; refresh 5xx retains it for recovery', async () => {
  seed({ expired: true });
  refresh.mockRejectedValueOnce(new AuthApiError('http', 'expired', 401));
  const first = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(first.result.current.status).toBe('anonymous'));
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  first.unmount();

  seed({ expired: true });
  refresh.mockRejectedValueOnce(new AuthApiError('http', 'down', 500));
  const second = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(second.result.current.status).toBe('recovery-error'));
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).not.toBeNull();
});

it('cross-tab replacement revalidates and removal invalidates an in-flight /users/me', async () => {
  seed();
  const firstMe = deferred<typeof testUser>();
  me.mockReturnValueOnce(firstMe.promise);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue: null }));
  });
  expect(result.current.status).toBe('anonymous');
  await act(async () => {
    firstMe.resolve(testUser);
  });
  expect(result.current.status).toBe('anonymous');

  const replacement = createStoredSession(authResponse({ accessToken: 'other-access' }));
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue: JSON.stringify(replacement) }),
    );
  });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  expect(me).toHaveBeenLastCalledWith('other-access', expect.any(AbortSignal));
});

it('logout invalidates an in-flight refresh before remote revocation and finally clears locally', async () => {
  seed({ expired: true });
  const rotating = deferred<ReturnType<typeof authResponse>>();
  refresh.mockReturnValue(rotating.promise);
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  let logoutResult!: LogoutResult;
  await act(async () => {
    logoutResult = await result.current.logout();
  });
  expect(logoutResult).toEqual({ remoteRevoked: true });
  expect(logoutRequestMock).toHaveBeenCalledWith(
    expect.objectContaining({ refreshToken: 'refresh-test' }),
    expect.any(AbortSignal),
  );
  expect(result.current.status).toBe('anonymous');
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  await act(async () => {
    rotating.resolve(authResponse({ accessToken: 'late-access', refreshToken: 'late-refresh' }));
  });
  expect(result.current.status).toBe('anonymous');
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  expect(me).not.toHaveBeenCalled();
});

it('reports unconfirmed remote revocation honestly but still exits locally', async () => {
  seed();
  logoutRequestMock.mockRejectedValue(new AuthApiError('network', 'offline'));
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  let logoutResult!: LogoutResult;
  await act(async () => {
    logoutResult = await result.current.logout();
  });
  expect(logoutResult.remoteRevoked).toBe(false);
  expect(logoutResult.message).toContain('远端撤销未确认');
  expect(result.current.status).toBe('anonymous');
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
});

it('a deferred login resolved after unmount returns null and never persists a session', async () => {
  const { result, unmount } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  const pending = deferred<ReturnType<typeof authResponse>>();
  login.mockReturnValue(pending.promise);
  let loginPromise!: Promise<LoginResult | null>;
  act(() => {
    loginPromise = result.current.login(input);
  });
  unmount();
  await act(async () => {
    pending.resolve(authResponse());
  });
  await expect(loginPromise).resolves.toBeNull();
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
});

it('persists a valid login and reports storage denial without turning success into failure', async () => {
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('anonymous'));
  login.mockResolvedValue(authResponse());
  let value!: LoginResult | null;
  await act(async () => {
    value = await result.current.login(input);
  });
  expect(value).toMatchObject({ persisted: true, response: authResponse() });
  expect(result.current.status).toBe('authenticated');
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toContain('access-test');
});

function publishSession(response: ReturnType<typeof authResponse>) {
  const newValue = JSON.stringify(createStoredSession(response));
  window.localStorage.setItem(AUTH_STORAGE_KEY, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue }));
}

it('keeps the verified subject mounted through a same-user replacement without exposing the candidate', async () => {
  seed();
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  const prior = result.current;
  const check = deferred<typeof testUser>();
  me.mockReturnValueOnce(check.promise);
  act(() =>
    publishSession(
      authResponse({
        accessToken: 'rotated',
        refreshToken: 'new-pair',
        user: { ...testUser, name: '未验证', role: 'editor' },
      }),
    ),
  );
  expect(result.current.status).toBe('authenticated');
  expect(result.current.user).toEqual(testUser);
  expect(result.current.getAccessToken()).toBe('access-test');
  expect(me).toHaveBeenLastCalledWith('rotated', expect.any(AbortSignal));
  const retry = result.current.refreshAccessToken();
  expect(refresh).not.toHaveBeenCalled();
  await act(async () => {
    check.resolve({ ...testUser, name: '已修改' });
    await check.promise;
  });
  expect(await retry).toBe('rotated');
  expect(result.current.user?.name).toBe('已修改');
  expect(result.current.user?.role).toBe('admin');
  expect(result.current.getAccessToken).toBe(prior.getAccessToken);
  expect(result.current.refreshAccessToken).toBe(prior.refreshAccessToken);
  expect(result.current.getAccessToken()).toBe('rotated');
  expect(refresh).not.toHaveBeenCalled();
});

it('keeps only the prior verified session on a transient same-account failure and retries the pending version', async () => {
  seed();
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  me.mockRejectedValueOnce(new AuthApiError('network', 'offline'));
  act(() => publishSession(authResponse({ accessToken: 'candidate' })));
  await waitFor(() => expect(result.current.recoveryError).toBeTruthy());
  expect(result.current.status).toBe('authenticated');
  expect(result.current.getAccessToken()).toBe('access-test');
  expect(await result.current.refreshAccessToken()).toBeNull();
  act(() => {
    result.current.retryRestore();
  });
  await waitFor(() => expect(result.current.recoveryError).toBeNull());
  expect(me).toHaveBeenLastCalledWith('candidate', expect.any(AbortSignal));
  expect(result.current.getAccessToken()).toBe('candidate');
});

it('isolates a different principal immediately and ignores stale lookups and profile writes', async () => {
  seed();
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  const previous = result.current;
  const stale = deferred<typeof testUser>();
  const latest = deferred<typeof testUser>();
  me.mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
  const other = { ...testUser, id: 'user-2', role: 'editor' as const };
  act(() => publishSession(authResponse({ accessToken: 'stale' })));
  act(() => publishSession(authResponse({ accessToken: 'another-user', user: other })));
  expect(result.current.status).toBe('restoring');
  expect(previous.getAccessToken()).toBeNull();
  expect(await previous.refreshAccessToken()).toBeNull();
  await act(async () => {
    latest.resolve(other);
    await latest.promise;
  });
  await act(async () => {
    stale.resolve(testUser);
    await stale.promise;
  });
  act(() => previous.updateUser({ ...testUser, name: '旧标签' }));
  expect(result.current.user).toEqual(other);
  expect(result.current.getAccessToken()).toBe('another-user');
  expect(previous.getAccessToken()).toBeNull();
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).not.toContain('旧标签');
});

it('uses authoritative permissions after renewal and never retries a write under new privileges', async () => {
  seed();
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  const previous = result.current;
  refresh.mockResolvedValueOnce(
    authResponse({
      accessToken: 'changed-role',
      refreshToken: 'second',
      user: { ...testUser, role: 'editor' },
    }),
  );
  await act(async () => {
    expect(await previous.refreshAccessToken()).toBeNull();
  });
  expect(previous.getAccessToken()).toBeNull();
  expect(result.current.getAccessToken()).toBe('changed-role');
  expect(result.current.user?.role).toBe('editor');
});

it('a storage removal wins over a pending same-user verification and a late client retry', async () => {
  seed();
  const { result } = renderHook(() => useAuth(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  const check = deferred<typeof testUser>();
  me.mockReturnValueOnce(check.promise);
  act(() => publishSession(authResponse({ accessToken: 'never-adopted' })));
  const retry = result.current.refreshAccessToken();
  act(() => {
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY, newValue: null }));
  });
  await act(async () => {
    check.resolve(testUser);
    await check.promise;
  });
  expect(await retry).toBeNull();
  expect(result.current.status).toBe('anonymous');
  expect(result.current.getAccessToken()).toBeNull();
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
});
