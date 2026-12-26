import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '../src/ui';
import { HttpError, httpRequest } from '../src/lib/http';
import {
  agentHandoffText,
  connectEndpoints,
  createAgent,
  createAgentKey,
  keyCheckCommand,
  parseAgentPage,
  skillInstallCommand,
} from '../src/lib/agent-connect-api';
import SettingsConnect from '../src/scenes/settings/SettingsConnect';

/** 引用必须稳定：真实 AuthProvider 用 useCallback 包这两个函数，effect 依赖它们；
 *  若 mock 每次返回新函数，任何依赖它的 effect 都会无限重跑。 */
const mockAccess = {
  getAccessToken: () => 'token',
  refreshAccessToken: jest.fn(),
  updateUser: jest.fn(),
};

jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'u1', email: 'ada@example.com', name: 'Ada', role: 'admin', avatar: null },
    ...mockAccess,
  }),
}));

jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const request = jest.mocked(httpRequest);
const ISO = '2026-11-27T02:00:00.000Z';

const mine = {
  id: 'a1', name: '影', ownerId: 'u1', status: 'active', apiKeyPrefix: 'ask_abc1',
  descriptionSnippet: '负责前端', createdAt: ISO, lastActiveAt: ISO,
};
/** admin 调 /agents 会拿到别人的 Agent，但后端已剥离 apiKeyPrefix。 */
const others = {
  id: 'a2', name: '别人的助手', ownerId: 'u2', status: 'active',
  descriptionSnippet: null, createdAt: ISO, lastActiveAt: null,
};
const page = { items: [mine, others], total: 2, page: 1, pageSize: 100, totalPages: 1, hasNext: false, hasPrev: false };

const activeKey = {
  id: 'k1', name: 'ci-runner', keyPrefix: 'ask_abc1', scopes: ['read', 'write'],
  createdAt: ISO, lastUsedAt: null, expiresAt: null, revokedAt: null,
};
const revokedKey = {
  ...activeKey, id: 'k2', name: '旧钥匙', keyPrefix: 'ask_old9', revokedAt: ISO,
};

function routePayload(path: string, method: string): unknown {
  if (path.startsWith('/agents?') && method === 'GET') return page;
  if (path === '/agents/a1/keys' && method === 'GET') return [activeKey, revokedKey];
  throw new Error(`unexpected ${method} ${path}`);
}

function renderScene() {
  return render(<SettingsConnect />, { wrapper: ({ children }) => <ToastProvider>{children}</ToastProvider> });
}

beforeEach(() => {
  request.mockReset();
  request.mockImplementation(async ({ path, method }) => routePayload(path, method ?? 'GET'));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: jest.fn().mockResolvedValue(undefined) },
  });
});

describe('agent connect contract', () => {
  it('parses the agent page and keeps a missing prefix as null', () => {
    const parsed = parseAgentPage(page);
    expect(parsed.items[0].apiKeyPrefix).toBe('ask_abc1');
    expect(parsed.items[1].apiKeyPrefix).toBeNull();
    expect(parsed.total).toBe(2);
  });

  it('rejects a page without a numeric total and an unknown status', () => {
    expect(() => parseAgentPage({ items: [], total: '2' })).toThrow(HttpError);
    expect(() => parseAgentPage({ items: [{ ...mine, status: 'asleep' }], total: 1 })).toThrow(/status/);
  });

  it('refuses a created key whose plaintext is not an ask_ secret', async () => {
    request.mockResolvedValueOnce({ ...activeKey, apiKey: 'not-a-key' });
    await expect(createAgentKey('t', 'a1', 'x', new AbortController().signal)).rejects.toThrow(/明文/);
  });

  it('returns the Default Key plaintext issued with a new agent, and refuses a response without one', async () => {
    request.mockResolvedValueOnce({ ...mine, apiKey: 'ask_createdsecret' });
    const created = await createAgent('t', { name: 'Nova' }, new AbortController().signal);
    expect(created.agent.id).toBe(mine.id);
    expect(created.apiKey).toBe('ask_createdsecret');

    request.mockResolvedValueOnce({ ...mine });
    await expect(createAgent('t', { name: 'Nova' }, new AbortController().signal)).rejects.toThrow(/明文/);
  });

  it('builds a self-sufficient handoff text carrying endpoints, key and -u', () => {
    const endpoints = connectEndpoints('/api/v1', 'https://chamber.acme.dev');
    const text = agentHandoffText('影', 'ask_secret', endpoints);
    expect(text).toContain('你是 Agent「影」');
    expect(text).toContain('https://chamber.acme.dev/mcp');
    expect(text).toContain('ask_secret');
    expect(text).toContain('-u https://chamber.acme.dev');
  });

  it('derives endpoints from an absolute API root and from a relative one plus origin', () => {
    const dev = connectEndpoints('http://localhost:8743/api/v1', 'http://localhost:41742');
    expect(dev.serverBase).toBe('http://localhost:8743');
    expect(dev.mcp).toBe('http://localhost:8743/mcp');
    expect(dev.apiBase).toBe('http://localhost:8743/api/v1');

    const prod = connectEndpoints('/api/v1', 'https://platform.example.com');
    expect(prod.serverBase).toBe('https://platform.example.com');
    expect(prod.skillInstaller).toBe('https://platform.example.com/install-skill.sh');

    const ssr = connectEndpoints('/api/v1', null);
    expect(ssr.mcp).toBe('/mcp');
  });

  it('pins -u into the install command so a self-hosted instance never pulls from the default domain', () => {
    const endpoints = connectEndpoints('/api/v1', 'https://chamber.acme.dev');
    const command = skillInstallCommand(endpoints);
    expect(command).toContain('https://chamber.acme.dev/install-skill.sh');
    expect(command).toContain('-u https://chamber.acme.dev');
    expect(command).toContain('-n agent-chamber');
    expect(keyCheckCommand(endpoints)).toContain('https://chamber.acme.dev/api/v1/agents/me');
  });
});

describe('agent connect scene', () => {
  it('shows only agents owned by the current user', async () => {
    renderScene();
    await screen.findByText('影');
    expect(screen.queryByText('别人的助手')).not.toBeInTheDocument();
  });

  it('loads keys on expand and separates revoked rows', async () => {
    renderScene();
    fireEvent.click(await screen.findByRole('button', { name: /影/ }));
    await screen.findByText('ci-runner');
    expect(screen.getByText('生效中')).toBeInTheDocument();
    expect(screen.getByText('已撤销')).toBeInTheDocument();
  });

  it('surfaces the plaintext once in the handoff dialog after creating a key', async () => {
    renderScene();
    fireEvent.click(await screen.findByRole('button', { name: /影/ }));
    await screen.findByText('ci-runner');
    request.mockResolvedValueOnce({ ...activeKey, id: 'k3', name: 'laptop', apiKey: 'ask_brandnewsecret' });
    fireEvent.change(screen.getByLabelText('新钥匙名称'), { target: { value: 'laptop' } });
    fireEvent.click(screen.getByRole('button', { name: '创建 API Key' }));
    await screen.findByText('ask_brandnewsecret');
    expect(screen.getByText('仅显示这一次')).toBeInTheDocument();
    // 两种复制是这一屏的核心动作：只转钥匙 / 转整个接入上下文。
    expect(screen.getByRole('button', { name: '复制 API Key' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制交接全文' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }));
    expect(screen.queryByText('ask_brandnewsecret')).not.toBeInTheDocument();
  });

  it('requires a second click before revoking', async () => {
    renderScene();
    fireEvent.click(await screen.findByRole('button', { name: /影/ }));
    await screen.findByText('ci-runner');
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE' }));
    request.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'DELETE', path: '/agents/a1/keys/k1',
    })));
  });

  it('creates an agent from the empty state', async () => {
    request.mockImplementation(async ({ path, method }) => {
      if (path.startsWith('/agents?')) return { items: [], total: 0, page: 1, pageSize: 100, totalPages: 0, hasNext: false, hasPrev: false };
      if (path === '/agents' && method === 'POST') return { ...mine, id: 'a9', name: 'Nova', apiKeyPrefix: undefined, apiKey: 'ask_newagent' };
      if (path === '/agents/a9/keys') return [];
      throw new Error(`unexpected ${method} ${path}`);
    });
    renderScene();
    await screen.findByText('创建第一个 Agent');
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Nova' } });
    fireEvent.click(screen.getByRole('button', { name: '创建 Agent' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST', path: '/agents', body: { name: 'Nova' },
    })));
    // 创建即签发 Default Key：交接框直接弹出，不需要第二次建 key。
    await screen.findByText('ask_newagent');
  });
});
