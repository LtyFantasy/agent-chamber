import { ErrorCode } from '@agent-chamber/shared';
import {
  AuthApiError,
  authErrorMessage,
  currentUserRequest,
  loginRequest,
  logoutRequest,
  parseAuthResponse,
  refreshRequest,
} from '../src/lib/auth-api';
import { authResponse, testUser } from './auth-fixtures';

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

function response(data: unknown, status = 200, code = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn(async () => ({ code, message: status === 200 ? 'success' : 'failed', data })),
  };
}
function envelope(data: unknown) {
  return response(data);
}

beforeEach(() => {
  mockFetch.mockReset();
});

it('logs in with native fetch, no old Bearer and a fully validated AuthResponse', async () => {
  mockFetch.mockResolvedValue(envelope(authResponse()));
  const result = await loginRequest({ email: testUser.email, password: 'secret' });
  expect(result).toEqual(authResponse());
  const [url, init] = mockFetch.mock.calls[0];
  expect(url).toBe('/api/v1/auth/login');
  expect(init.method).toBe('POST');
  expect(init.headers.Authorization).toBeUndefined();
  expect(JSON.parse(init.body)).toEqual({ email: testUser.email, password: 'secret' });
});

it('rotates with the complete response and validates /users/me with Bearer', async () => {
  mockFetch
    .mockResolvedValueOnce(
      envelope(authResponse({ accessToken: 'next-access', refreshToken: 'next-refresh' })),
    )
    .mockResolvedValueOnce(envelope(testUser));
  await expect(refreshRequest('old-refresh')).resolves.toMatchObject({
    accessToken: 'next-access',
    refreshToken: 'next-refresh',
  });
  await expect(currentUserRequest('access-test')).resolves.toEqual(testUser);
  expect(mockFetch.mock.calls[0][0]).toBe('/api/v1/auth/refresh');
  expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ refreshToken: 'old-refresh' });
  expect(mockFetch.mock.calls[1][0]).toBe('/api/v1/users/me');
  expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer access-test');
});

it('logout sends both actual DTO body and Bearer and requires explicit true', async () => {
  mockFetch.mockResolvedValue(envelope(true));
  await expect(logoutRequest(authResponse())).resolves.toBe(true);
  const [, init] = mockFetch.mock.calls[0];
  expect(init.headers.Authorization).toBe('Bearer access-test');
  expect(JSON.parse(init.body)).toEqual({ refreshToken: 'refresh-test' });
  mockFetch.mockResolvedValue(envelope(false));
  await expect(logoutRequest(authResponse())).rejects.toMatchObject({ kind: 'invalid-response' });
});

it.each([
  [401, ErrorCode.TOKEN_INVALID, '邮箱或密码不正确'],
  [401, ErrorCode.AGENT_DISABLED, '账号已停用'],
  [429, ErrorCode.RATE_LIMITED, '一分钟后重试'],
  [500, ErrorCode.INTERNAL_ERROR, '暂时不可用'],
])('preserves HTTP %i / %i and maps actionable guidance', async (status, code, text) => {
  mockFetch.mockResolvedValue(response(null, status, code));
  const promise = loginRequest({ email: testUser.email, password: 'bad' });
  await expect(promise).rejects.toMatchObject({ kind: 'http', status, code });
  const error = await promise.catch((cause) => cause);
  expect(authErrorMessage(error)).toContain(text);
});

it.each([
  [{ ...authResponse(), accessToken: '' }],
  [{ ...authResponse(), tokenType: 'Other' }],
  [{ ...authResponse(), expiresIn: -1 }],
  [{ ...authResponse(), user: { id: 'missing-fields' } }],
])('rejects malformed success data instead of playing success', (value) => {
  expect(() => parseAuthResponse(value)).toThrow(AuthApiError);
});

it('rejects a 200 with a malformed envelope or non-JSON body', async () => {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ data: authResponse() }),
  });
  await expect(loginRequest({ email: testUser.email, password: 'x' })).rejects.toMatchObject({
    kind: 'invalid-response',
  });
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => {
      throw new Error('not json');
    },
  });
  await expect(loginRequest({ email: testUser.email, password: 'x' })).rejects.toMatchObject({
    kind: 'invalid-response',
  });
});

it('distinguishes network, caller cancellation and timeout', async () => {
  mockFetch.mockRejectedValueOnce(new TypeError('offline'));
  await expect(loginRequest({ email: testUser.email, password: 'x' })).rejects.toMatchObject({
    kind: 'network',
  });
  const controller = new AbortController();
  controller.abort();
  await expect(
    loginRequest({ email: testUser.email, password: 'x' }, controller.signal),
  ).rejects.toMatchObject({ kind: 'aborted' });
  expect(mockFetch).toHaveBeenCalledTimes(1);

  jest.useFakeTimers();
  mockFetch.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      }),
  );
  const pending = loginRequest({ email: testUser.email, password: 'x' });
  jest.advanceTimersByTime(12_000);
  await expect(pending).rejects.toMatchObject({ kind: 'timeout' });
  jest.useRealTimers();
});
