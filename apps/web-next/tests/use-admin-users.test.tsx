import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UserRole } from '@agent-chamber/shared';
import { useAdminUsers, type AdminEntitiesQuery } from '../src/lib/use-admin-users';
import { HttpError } from '../src/lib/http';
import type { EntityPage } from '../src/lib/entities-api';

/**
 * 只替换鉴权与传输两层：hook 的状态机（加载/403/401 轮换/失败保真/切 Tab 丢弃/取消）是这里的主角。
 * 载荷校验在 entities-api.test.ts，写操作请求形状在 admin-users-api.test.ts，场景交互在 entities.test.tsx。
 */
jest.mock('../src/components/auth/AuthProvider', () => {
  const auth = {
    status: 'authenticated' as string,
    user: { id: 'u1', name: '管理员', email: 'admin@dev.local', role: 'admin' } as {
      id: string;
    } | null,
    getAccessToken: jest.fn(() => 'token-1' as string | null),
    refreshAccessToken: jest.fn(async () => 'token-2' as string | null),
  };
  return { __auth: auth, useAuth: () => auth };
});

jest.mock('../src/lib/entities-api', () => ({
  ...jest.requireActual('../src/lib/entities-api'),
  fetchAdminEntities: jest.fn(),
}));

jest.mock('../src/lib/admin-users-api', () => ({
  ...jest.requireActual('../src/lib/admin-users-api'),
  createAdminUser: jest.fn(),
  updateAdminUser: jest.fn(),
  deleteAdminUser: jest.fn(),
}));

const auth = (
  jest.requireMock('../src/components/auth/AuthProvider') as {
    __auth: {
      status: string;
      user: { id: string } | null;
      getAccessToken: jest.Mock;
      refreshAccessToken: jest.Mock;
    };
  }
).__auth;

const api = jest.requireMock('../src/lib/entities-api') as { fetchAdminEntities: jest.Mock };
const usersApi = jest.requireMock('../src/lib/admin-users-api') as {
  createAdminUser: jest.Mock;
  updateAdminUser: jest.Mock;
  deleteAdminUser: jest.Mock;
};

const page: EntityPage = {
  items: [
    {
      kind: 'human',
      id: 'u2',
      email: 'editor@dev.local',
      name: '编辑甲',
      role: UserRole.EDITOR,
      status: 'active',
      avatarUrl: null,
      createdAt: '2026-11-01T02:00:00.000Z',
      lastLoginAt: null,
      agentCount: 0,
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
  totalPages: 1,
  hasNext: false,
  hasPrev: false,
  kindCounts: { all: 4, human: 3, agent: 1 },
};

/** 探针：把 hook 的内部状态摊平成可断言的文本，并提供四个动作按钮。 */
function Probe({ query }: { query: AdminEntitiesQuery }) {
  const result = useAdminUsers(query);
  const state = result.state;
  return (
    <div>
      <span data-testid="status">{state.status}</span>
      <span data-testid="message">{'message' in state ? state.message : ''}</span>
      <span data-testid="failure">{state.status === 'ready' ? (state.failure ?? '') : ''}</span>
      <span data-testid="count">
        {state.status === 'ready' ? String(state.page.items.length) : ''}
      </span>
      <span data-testid="counts">
        {state.status === 'ready' ? JSON.stringify(state.page.kindCounts) : ''}
      </span>
      <span data-testid="user">{result.currentUserId ?? ''}</span>
      <button onClick={result.reload}>reload</button>
      <button
        onClick={() =>
          void result.createUser({ email: 'a@b.co', name: 'n', password: 'password1' })
        }
      >
        create
      </button>
      <button onClick={() => void result.updateUser('u2', { name: '新名' })}>update</button>
      <button onClick={() => void result.deleteUser('u2')}>delete</button>
    </div>
  );
}

const status = () => screen.getByTestId('status').textContent;
const text = (id: string) => screen.getByTestId(id).textContent;

beforeEach(() => {
  auth.status = 'authenticated';
  auth.user = { id: 'u1' };
  auth.getAccessToken.mockReset().mockImplementation(() => 'token-1');
  auth.refreshAccessToken.mockReset().mockImplementation(async () => 'token-2');
  api.fetchAdminEntities.mockReset();
  usersApi.createAdminUser.mockReset();
  usersApi.updateAdminUser.mockReset();
  usersApi.deleteAdminUser.mockReset();
});

describe('读取', () => {
  it('loads the entity directory with kind + page and exposes the signed-in id', async () => {
    api.fetchAdminEntities.mockResolvedValue(page);
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    expect(text('count')).toBe('1');
    expect(text('counts')).toBe(JSON.stringify({ all: 4, human: 3, agent: 1 }));
    expect(text('user')).toBe('u1');
    expect(api.fetchAdminEntities).toHaveBeenCalledWith(
      { q: '', kind: 'all', page: 1 },
      'token-1',
      expect.any(AbortSignal),
    );
    expect(auth.refreshAccessToken).not.toHaveBeenCalled();
  });

  it('asks the server for the selected kind instead of filtering the loaded page', async () => {
    api.fetchAdminEntities.mockResolvedValue(page);
    const { rerender } = render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    rerender(<Probe query={{ q: '', kind: 'agent', page: 1 }} />);
    await waitFor(() => expect(api.fetchAdminEntities).toHaveBeenCalledTimes(2));
    expect(api.fetchAdminEntities.mock.calls[1][0]).toEqual({ q: '', kind: 'agent', page: 1 });
  });

  it('maps 403 to adminRequired without attempting a token rotation', async () => {
    api.fetchAdminEntities.mockRejectedValue(
      new HttpError('http', 'Forbidden resource', 403, 1009),
    );
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('adminRequired'));
    expect(text('message')).toContain('仅管理员可以查看用户列表');
    expect(auth.refreshAccessToken).not.toHaveBeenCalled();
  });

  it('rotates exactly once and retries exactly once on 401', async () => {
    api.fetchAdminEntities
      .mockRejectedValueOnce(new HttpError('http', 'Unauthorized', 401))
      .mockResolvedValueOnce(page);
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    expect(api.fetchAdminEntities).toHaveBeenCalledTimes(2);
    expect(api.fetchAdminEntities.mock.calls[1][1]).toBe('token-2');
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('reports authExpired when the rotation is refused, without a third attempt', async () => {
    api.fetchAdminEntities.mockRejectedValue(new HttpError('http', 'Unauthorized', 401));
    auth.refreshAccessToken.mockResolvedValue(null);
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('authExpired'));
    expect(api.fetchAdminEntities).toHaveBeenCalledTimes(1);
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it('surfaces transport failures as error, never as an empty list', async () => {
    api.fetchAdminEntities.mockRejectedValue(new HttpError('network', '无法连接 Chamber 服务'));
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('error'));
    expect(text('message')).toBe('无法连接 Chamber 服务');
    expect(text('count')).toBe('');
  });

  it('keeps the previous rows when a refresh of the same query fails', async () => {
    api.fetchAdminEntities
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new HttpError('timeout', '接口请求超时'));
    const user = userEvent.setup();
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    await user.click(screen.getByRole('button', { name: 'reload' }));
    await waitFor(() => expect(text('failure')).toBe('接口请求超时'));
    expect(status()).toBe('ready');
    expect(text('count')).toBe('1');
  });

  it('drops rows from a different search term instead of showing them under a new filter', async () => {
    api.fetchAdminEntities
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new HttpError('timeout', '接口请求超时'));
    const { rerender } = render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    rerender(<Probe query={{ q: '薪火', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('error'));
    expect(text('count')).toBe('');
  });

  it('drops rows when only the kind changes and the new query fails', async () => {
    api.fetchAdminEntities
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new HttpError('timeout', '接口请求超时'));
    const { rerender } = render(<Probe query={{ q: '', kind: 'human', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    rerender(<Probe query={{ q: '', kind: 'agent', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('error'));
    // 查询键包含 kind：否则这里会把 human 的行留在 agent Tab 下。
    expect(text('count')).toBe('');
  });

  it('aborts the in-flight request when the query changes', async () => {
    const signals: AbortSignal[] = [];
    api.fetchAdminEntities.mockImplementation(
      (_query: AdminEntitiesQuery, _token: string, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new HttpError('aborted', '请求已取消')));
        });
      },
    );
    const { rerender } = render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(signals).toHaveLength(1));
    rerender(<Probe query={{ q: '薪火', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0].aborted).toBe(true);
  });

  it('stays idle and never fetches while the session is restoring', async () => {
    auth.status = 'restoring';
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    expect(status()).toBe('idle');
    expect(api.fetchAdminEntities).not.toHaveBeenCalled();
  });
});

describe('提交', () => {
  it('reloads after a successful create and returns the created profile', async () => {
    api.fetchAdminEntities.mockResolvedValue(page);
    usersApi.createAdminUser.mockResolvedValue({
      id: 'u9',
      email: 'a@b.co',
      name: 'n',
      role: UserRole.EDITOR,
      status: 'active',
      createdAt: null,
      lastLoginAt: null,
    });
    const user = userEvent.setup();
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    await user.click(screen.getByRole('button', { name: 'create' }));
    await waitFor(() => expect(api.fetchAdminEntities).toHaveBeenCalledTimes(2));
    expect(usersApi.createAdminUser).toHaveBeenCalledWith(
      { email: 'a@b.co', name: 'n', password: 'password1' },
      'token-1',
    );
  });

  it('does not reload on a refused mutation', async () => {
    api.fetchAdminEntities.mockResolvedValue(page);
    usersApi.deleteAdminUser.mockRejectedValue(new HttpError('http', 'User not found', 404, 6000));
    const user = userEvent.setup();
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    await user.click(screen.getByRole('button', { name: 'delete' }));
    await waitFor(() => expect(usersApi.deleteAdminUser).toHaveBeenCalledTimes(1));
    expect(api.fetchAdminEntities).toHaveBeenCalledTimes(1);
  });

  it('rotates once for mutations as well', async () => {
    api.fetchAdminEntities.mockResolvedValue(page);
    usersApi.updateAdminUser
      .mockRejectedValueOnce(new HttpError('http', 'Unauthorized', 401))
      .mockResolvedValueOnce({
        id: 'u2',
        email: 'editor@dev.local',
        name: '新名',
        role: UserRole.EDITOR,
        status: 'active',
        createdAt: null,
        lastLoginAt: null,
      });
    const user = userEvent.setup();
    render(<Probe query={{ q: '', kind: 'all', page: 1 }} />);
    await waitFor(() => expect(status()).toBe('ready'));
    await user.click(screen.getByRole('button', { name: 'update' }));
    await waitFor(() => expect(usersApi.updateAdminUser).toHaveBeenCalledTimes(2));
    expect(usersApi.updateAdminUser.mock.calls[1][2]).toBe('token-2');
  });
});
