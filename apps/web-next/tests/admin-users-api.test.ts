import { UserRole } from '@agent-chamber/shared';
import {
  ADMIN_USERS_PATH,
  createAdminUser,
  deleteAdminUser,
  parseAdminUser,
  updateAdminUser,
} from '../src/lib/admin-users-api';
import { HttpError } from '../src/lib/http';

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

function envelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: jest.fn(async () => ({ code: 200, message: 'success', data })),
  };
}

/** 后端 toProfile 的完整形状：多出的 avatar/preferences 必须被忽略而不是报错。 */
function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'admin@dev.local',
    name: '管理员',
    role: 'admin',
    status: 'active',
    avatar: null,
    createdAt: '2026-11-01T02:00:00.000Z',
    lastLoginAt: '2026-11-15T02:00:00.000Z',
    preferences: {},
    ...overrides,
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('parseAdminUser', () => {
  it('projects the consumed subset and ignores avatar/preferences', () => {
    expect(parseAdminUser(profile())).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'admin@dev.local',
      name: '管理员',
      role: UserRole.ADMIN,
      status: 'active',
      createdAt: '2026-11-01T02:00:00.000Z',
      lastLoginAt: '2026-11-15T02:00:00.000Z',
    });
  });

  it('keeps null lastLoginAt and tolerates an absent createdAt getter', () => {
    const parsed = parseAdminUser(profile({ lastLoginAt: null, createdAt: undefined }));
    expect(parsed.lastLoginAt).toBeNull();
    expect(parsed.createdAt).toBeNull();
  });

  it.each([
    ['缺少 name', profile({ name: undefined })],
    ['空 email', profile({ email: '' })],
    ['role 越界', profile({ role: 'observer' })],
    ['status 非字符串', profile({ status: 1 })],
    ['lastLoginAt 不可解析', profile({ lastLoginAt: 'yesterday' })],
  ])('rejects %s as invalid-response instead of filling defaults', (_label, value) => {
    const error = (() => {
      try {
        parseAdminUser(value);
      } catch (cause) {
        return cause;
      }
    })();
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ kind: 'invalid-response' });
  });

  it('labels the failing field for write results', () => {
    expect(() => parseAdminUser(profile({ name: null }), '创建结果')).toThrow(/创建结果\.name/);
  });
});

describe('request shapes', () => {
  it('creates with POST body and returns the parsed profile', async () => {
    mockFetch.mockResolvedValueOnce(
      envelope(profile({ role: 'editor', email: 'new@dev.local', name: '新人' })),
    );
    // 创建输入不带 role：角色由后端 DTO 缺省值决定，前端不复制这份默认。
    const created = await createAdminUser(
      { email: 'new@dev.local', name: '新人', password: 'password123' },
      'token',
    );
    expect(created.role).toBe(UserRole.EDITOR);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`/api/v1${ADMIN_USERS_PATH}`);
    expect(init).toMatchObject({ method: 'POST' });
    expect(JSON.parse(init.body)).toEqual({
      email: 'new@dev.local',
      name: '新人',
      password: 'password123',
    });
  });

  it('updates by encoded id and deletes without consuming a body', async () => {
    mockFetch.mockResolvedValueOnce(envelope(profile({ status: 'disabled' })));
    await updateAdminUser('id with space', { status: 'disabled' }, 'token');
    mockFetch.mockResolvedValueOnce(envelope(true));
    await expect(deleteAdminUser('id with space', 'token')).resolves.toBeUndefined();
    const [[patchUrl, patchInit], [deleteUrl, deleteInit]] = mockFetch.mock.calls;
    expect(patchUrl).toBe(`/api/v1${ADMIN_USERS_PATH}/id%20with%20space`);
    expect(patchInit).toMatchObject({ method: 'PATCH' });
    expect(JSON.parse(patchInit.body)).toEqual({ status: 'disabled' });
    expect(deleteUrl).toBe(`/api/v1${ADMIN_USERS_PATH}/id%20with%20space`);
    expect(deleteInit).toMatchObject({ method: 'DELETE' });
    expect(deleteInit.headers.Authorization).toBe('Bearer token');
  });

  it('keeps the 403 verbatim so the caller can tell permission from session loss', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ code: 1009, message: 'Forbidden resource' }),
    });
    const error = await createAdminUser(
      { email: 'a@b.co', name: 'n', password: 'password1' },
      'editor-token',
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ kind: 'http', status: 403, code: 1009 });
  });
});
