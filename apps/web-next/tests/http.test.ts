import { API_PREFIX } from '@agent-chamber/shared';
import {
  API_ROOT,
  HttpError,
  HTTP_TIMEOUT_MS,
  httpReadBlob,
  httpRequest,
  isHttpStatus,
} from '../src/lib/http';

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

function response(data: unknown, status = 200, code = 200, message = 'success') {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn(async () => ({ code, message, data })),
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

it('unwraps the standard envelope and joins API_ROOT with the relative path', async () => {
  mockFetch.mockResolvedValue(response({ hello: 'world' }));
  await expect(httpRequest({ method: 'GET', path: '/dashboard/stats' })).resolves.toEqual({
    hello: 'world',
  });
  const [url, init] = mockFetch.mock.calls[0];
  expect(url).toBe(`${API_PREFIX}/dashboard/stats`);
  expect(init.method).toBe('GET');
  expect(init.cache).toBe('no-store');
  expect(init.headers.Authorization).toBeUndefined();
  expect(init.body).toBeUndefined();
  expect(init.headers['Content-Type']).toBeUndefined();
});

it('sends Bearer and JSON body only for authenticated bodies', async () => {
  mockFetch.mockResolvedValue(response(true));
  await httpRequest({
    method: 'POST',
    path: '/auth/logout',
    accessToken: 'token-1',
    body: { refreshToken: 'r1' },
  });
  const [url, init] = mockFetch.mock.calls[0];
  expect(url).toBe(`${API_PREFIX}/auth/logout`);
  expect(init.headers.Authorization).toBe('Bearer token-1');
  expect(init.headers['Content-Type']).toBe('application/json');
  expect(JSON.parse(init.body)).toEqual({ refreshToken: 'r1' });
});

it.each([
  [401, 40901, '会话已失效'],
  [403, 40300, '需要管理员权限'],
  [500, 50000, 'internal'],
])('keeps HTTP %i / code %i verbatim instead of rewrapping it', async (status, code, message) => {
  mockFetch.mockResolvedValue(response(null, status, code, message));
  const error = await httpRequest({ method: 'GET', path: '/dashboard/stats' }).catch(
    (cause) => cause,
  );
  expect(error).toBeInstanceOf(HttpError);
  expect(error).toMatchObject({ kind: 'http', status, code, message });
  expect(isHttpStatus(error, status)).toBe(true);
});

it('treats a 2xx with a broken envelope or non-JSON body as invalid-response', async () => {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: 1 }) });
  await expect(httpRequest({ method: 'GET', path: '/x' })).rejects.toMatchObject({
    kind: 'invalid-response',
  });
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ code: 500, data: 1 }),
  });
  await expect(httpRequest({ method: 'GET', path: '/x' })).rejects.toMatchObject({
    kind: 'invalid-response',
  });
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => {
      throw new Error('not json');
    },
  });
  await expect(httpRequest({ method: 'GET', path: '/x' })).rejects.toMatchObject({
    kind: 'invalid-response',
  });
});

it('uploads multipart without overriding the browser boundary and downloads authenticated blobs', async () => {
  const body = new FormData();
  const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
  body.append('file', file);
  mockFetch.mockResolvedValueOnce(response({ id: 'attachment-id' }, 201));
  await expect(
    httpRequest({ method: 'POST', path: '/attachments?topicId=room', accessToken: 'token', body }),
  ).resolves.toEqual({ id: 'attachment-id' });
  const [url, upload] = mockFetch.mock.calls[0];
  expect(url).toBe(API_PREFIX + '/attachments?topicId=room');
  expect(upload.body).toBe(body);
  expect(upload.headers.Authorization).toBe('Bearer token');
  expect(upload.headers['Content-Type']).toBeUndefined();

  const blob = new Blob(['hello']);
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, blob: async () => blob });
  const options = { path: '/attachments/example/content', accessToken: 'token' };
  await expect(httpReadBlob(options)).resolves.toBe(blob);
  expect(mockFetch.mock.calls[1][1]).toMatchObject({
    method: 'GET',
    headers: { Authorization: 'Bearer token' },
  });
  mockFetch.mockResolvedValueOnce(response(null, 410, 12009, 'Attachment expired'));
  await expect(httpReadBlob(options)).rejects.toMatchObject({
    kind: 'http',
    status: 410,
    code: 12009,
  });
});

it('rejects a non-relative path before touching the network', async () => {
  await expect(httpRequest({ method: 'GET', path: 'dashboard/stats' })).rejects.toThrow(
    'must start with "/"',
  );
  expect(mockFetch).not.toHaveBeenCalled();
});

it('distinguishes network failure, caller cancellation and local timeout', async () => {
  mockFetch.mockRejectedValueOnce(new TypeError('offline'));
  await expect(httpRequest({ method: 'GET', path: '/x' })).rejects.toMatchObject({
    kind: 'network',
  });

  const preAborted = new AbortController();
  preAborted.abort();
  await expect(
    httpRequest({ method: 'GET', path: '/x', signal: preAborted.signal }),
  ).rejects.toMatchObject({ kind: 'aborted' });
  expect(mockFetch).toHaveBeenCalledTimes(1);

  const controller = new AbortController();
  mockFetch.mockImplementationOnce(
    (_url, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      }),
  );
  const pending = httpRequest({ method: 'GET', path: '/x', signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ kind: 'aborted' });

  jest.useFakeTimers();
  mockFetch.mockImplementationOnce(
    (_url, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      }),
  );
  const timed = httpRequest({ method: 'GET', path: '/x' });
  jest.advanceTimersByTime(HTTP_TIMEOUT_MS);
  await expect(timed).rejects.toMatchObject({ kind: 'timeout' });
  jest.useRealTimers();
});

it('defaults API_ROOT to the shared prefix and honors an overridable absolute origin', async () => {
  jest.resetModules();
  delete process.env.NEXT_PUBLIC_API_URL;
  const local = await import('../src/lib/http');
  expect(local.API_ROOT).toBe(API_PREFIX);
  process.env.NEXT_PUBLIC_API_URL = 'http://127.0.0.1:8743/api/v1/';
  jest.resetModules();
  const remote = await import('../src/lib/http');
  expect(remote.API_ROOT).toBe('http://127.0.0.1:8743/api/v1');
  delete process.env.NEXT_PUBLIC_API_URL;
  jest.resetModules();
  expect(API_ROOT).toBe(API_PREFIX);
});

it('resolves station-relative asset short links against the API origin only', async () => {
  jest.resetModules();
  delete process.env.NEXT_PUBLIC_API_URL;
  const sameOrigin = await import('../src/lib/http');
  expect(sameOrigin.resolveApiAssetUrl(`${API_PREFIX}/avatars/a.svg`)).toBe(
    `${API_PREFIX}/avatars/a.svg`,
  );
  // web-next 自己的静态资源与外链一律不动：解析器只认 API 前缀。
  expect(sameOrigin.resolveApiAssetUrl('/specimens/avatar-human.svg')).toBe(
    '/specimens/avatar-human.svg',
  );
  expect(sameOrigin.resolveApiAssetUrl('data:image/svg+xml;base64,AA')).toBe(
    'data:image/svg+xml;base64,AA',
  );
  expect(sameOrigin.resolveApiAssetUrl(null)).toBeNull();

  process.env.NEXT_PUBLIC_API_URL = 'http://127.0.0.1:8743/api/v1';
  jest.resetModules();
  const crossOrigin = await import('../src/lib/http');
  expect(crossOrigin.resolveApiAssetUrl(`${API_PREFIX}/avatars/a.svg`)).toBe(
    `http://127.0.0.1:8743${API_PREFIX}/avatars/a.svg`,
  );
  delete process.env.NEXT_PUBLIC_API_URL;
  jest.resetModules();
});
