import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UserRole } from '@agent-chamber/shared';
import EntitiesScene from '../src/scenes/entities/EntitiesScene';
import { ToastProvider } from '../src/ui';
import type { AdminEntitiesQuery, AdminEntitiesState } from '../src/lib/use-admin-users';
import {
  fetchAdminEntities,
  fetchAgentActivity,
  fetchEntityDetail,
  type AgentEntityRecord,
  type HumanEntityRecord,
  type EntityPage,
} from '../src/lib/entities-api';
import { parseEntityLink, type EntityLink } from '../src/lib/entity-routes';
import { HttpError } from '../src/lib/http';

jest.mock('../src/components/auth/AuthProvider', () => {
  const auth = {
    status: 'authenticated',
    user: { id: 'u1' },
    getAccessToken: () => 'token',
    refreshAccessToken: async () => 'rotated',
  };
  return { useAuth: () => auth };
});

jest.mock('../src/lib/entities-api', () => ({
  ...jest.requireActual('../src/lib/entities-api'),
  fetchAdminEntities: jest.fn(),
  fetchEntityDetail: jest.fn(),
  fetchAgentActivity: jest.fn(),
}));

/** 场景只用 replace 清深链；push 保留给未来跳转，测试可同时断言。 */
jest.mock('next/navigation', () => {
  const mock = { replace: jest.fn(), push: jest.fn() };
  return { __mock: mock, useRouter: () => mock };
});
const routerMock = (
  jest.requireMock('next/navigation') as {
    __mock: { replace: jest.Mock; push: jest.Mock };
  }
).__mock;

/**
 * 数据层与鉴权整层替换：场景测试只关心「状态 → UI → 回调」，
 * 取数状态机本身由 use-admin-users.test.tsx 覆盖（包括 401 轮换、切 Tab 丢弃与 abort）。
 */
jest.mock('../src/lib/use-admin-users', () => {
  const mock = {
    state: { current: { status: 'loading' } as unknown },
    queries: [] as AdminEntitiesQuery[],
    reload: jest.fn(),
    createUser: jest.fn(),
    updateUser: jest.fn(),
    deleteUser: jest.fn(),
    currentUserId: 'u1' as string | null,
  };
  return {
    ...jest.requireActual('../src/lib/use-admin-users'),
    __mock: mock,
    useAdminUsers: (query: AdminEntitiesQuery) => {
      mock.queries.push(query);
      return {
        state: mock.state.current,
        currentUserId: mock.currentUserId,
        reload: mock.reload,
        createUser: mock.createUser,
        updateUser: mock.updateUser,
        deleteUser: mock.deleteUser,
      };
    },
  };
});

const mock = (
  jest.requireMock('../src/lib/use-admin-users') as {
    __mock: {
      state: { current: AdminEntitiesState };
      queries: AdminEntitiesQuery[];
      reload: jest.Mock;
      createUser: jest.Mock;
      updateUser: jest.Mock;
      deleteUser: jest.Mock;
      currentUserId: string | null;
    };
  }
).__mock;

/** 相对当前时间的固定口径：断言「今天 / N 天前」时不依赖真实日历日期。 */
const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

const self: HumanEntityRecord = {
  kind: 'human',
  id: 'u1',
  email: 'admin@dev.local',
  name: '管理员本人',
  role: UserRole.ADMIN,
  status: 'active',
  avatarUrl: null,
  createdAt: daysAgo(40),
  lastLoginAt: daysAgo(0),
  agentCount: 2,
};
const editor: HumanEntityRecord = {
  kind: 'human',
  id: 'u2',
  email: 'editor@dev.local',
  name: '编辑甲',
  role: UserRole.EDITOR,
  status: 'active',
  avatarUrl: null,
  createdAt: daysAgo(30),
  lastLoginAt: null,
  agentCount: 0,
};
const suspended: HumanEntityRecord = {
  kind: 'human',
  id: 'u3',
  email: 'paused@dev.local',
  name: '停用乙',
  role: UserRole.EDITOR,
  status: 'disabled',
  avatarUrl: null,
  createdAt: daysAgo(20),
  lastLoginAt: daysAgo(5),
  agentCount: 1,
};
const atlas: AgentEntityRecord = {
  kind: 'agent',
  id: 'a1',
  name: 'Atlas',
  status: 'active',
  avatarUrl: null,
  createdAt: daysAgo(60),
  lastActiveAt: daysAgo(0),
  ownerId: 'u1',
  ownerName: '管理员本人',
  descriptionSnippet: '梳理跨仓库依赖与回归',
  capabilities: ['review', 'docs'],
  topicCount: 3,
  messageCount: 42,
};

/** 构造 ready 态；kindCounts 恒为全量口径（与当前 kind 无关）。 */
function ready(
  items: (HumanEntityRecord | AgentEntityRecord)[] = [self, editor, suspended, atlas],
  overrides: Partial<AdminEntitiesState & { status: 'ready' }> = {},
): AdminEntitiesState {
  return {
    status: 'ready',
    queryKey: '\u0000all\u00001',
    refreshing: false,
    failure: null,
    page: {
      items,
      total: items.length,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      hasNext: false,
      hasPrev: false,
      kindCounts: {
        all: items.length,
        human: items.filter((item) => item.kind === 'human').length,
        agent: items.filter((item) => item.kind === 'agent').length,
      },
    },
    ...overrides,
  } as AdminEntitiesState;
}

/* ------------------------------------------------------------------ *
 * 可控制的 matchMedia：宽屏/窄屏与 reduced-motion 都由测试显式决定，
 * 不靠猜实现里的断点或调用形态。
 * ------------------------------------------------------------------ */
const media = { wide: true, reduced: false };
const mediaListeners = new Map<string, Set<() => void>>();

function matchesFor(query: string): boolean {
  if (query.includes('prefers-reduced-motion')) return media.reduced;
  if (query.includes('min-width: 1280px')) return media.wide;
  return false;
}

function setMedia(next: Partial<typeof media>) {
  Object.assign(media, next);
  act(() => {
    for (const [query, listeners] of mediaListeners) {
      if (query.includes('prefers-reduced-motion') || query.includes('min-width: 1280px')) {
        for (const listener of [...listeners]) listener();
      }
    }
  });
}

let scrollSpy: jest.Mock;

beforeEach(() => {
  for (const read of [fetchAdminEntities, fetchEntityDetail, fetchAgentActivity]) {
    (read as jest.Mock).mockReset().mockImplementation(() => new Promise(() => {}));
  }
  media.wide = true;
  media.reduced = false;
  mediaListeners.clear();
  (window.matchMedia as jest.Mock).mockImplementation((query: string) => ({
    get matches() {
      return matchesFor(query);
    },
    media: query,
    addEventListener: (_event: string, listener: () => void) => {
      const set = mediaListeners.get(query) ?? new Set<() => void>();
      set.add(listener);
      mediaListeners.set(query, set);
    },
    removeEventListener: (_event: string, listener: () => void) => {
      mediaListeners.get(query)?.delete(listener);
    },
  }));
  scrollSpy = jest.fn();
  (Element.prototype as unknown as { scrollIntoView: jest.Mock }).scrollIntoView = scrollSpy;
  routerMock.replace.mockReset();
  routerMock.push.mockReset();
  mock.state.current = ready();
  mock.queries.length = 0;
  mock.currentUserId = 'u1';
  mock.reload.mockReset();
  mock.createUser.mockReset();
  mock.updateUser.mockReset();
  mock.deleteUser.mockReset();
});

function renderScene(props: { entityLink?: EntityLink } = {}) {
  return render(
    <ToastProvider>
      <EntitiesScene {...props} />
    </ToastProvider>,
  );
}

/** 行按钮的可访问名包含整行文本，用邮箱/名称定位最稳。 */
function rowOf(label: string): HTMLElement {
  return screen.getByRole('button', {
    name: new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  });
}

function profile(): HTMLElement | null {
  return document.querySelector('[data-profile-id]');
}

function profileId(): string | null {
  return profile()?.getAttribute('data-profile-id') ?? null;
}

describe('目录与 Tabs', () => {
  it('renders real Human and Agent fields with server kind counts', () => {
    renderScene();
    expect(screen.getByRole('heading', { name: '用户与 Agent 实体' })).toBeInTheDocument();
    // 计数来自 kindCounts（03/03 人类 03、Agent 01），不是当前页过滤出来的。
    expect(within(screen.getByRole('tab', { name: /全部/ })).getByText('04')).toBeInTheDocument();
    expect(within(screen.getByRole('tab', { name: /人类/ })).getByText('03')).toBeInTheDocument();
    expect(within(screen.getByRole('tab', { name: /^Agent/ })).getByText('01')).toBeInTheDocument();

    const selfRow = rowOf('admin@dev.local');
    expect(within(selfRow).getByText('ADMIN')).toBeInTheDocument();
    expect(within(selfRow).getByText('2 个 Agent')).toBeInTheDocument();
    expect(within(selfRow).getByText('今天')).toBeInTheDocument();

    const editorRow = rowOf('editor@dev.local');
    expect(within(editorRow).getByText('EDITOR')).toBeInTheDocument();
    expect(within(editorRow).getByText('从未')).toBeInTheDocument();
    expect(within(rowOf('paused@dev.local')).getByText('已停用')).toBeInTheDocument();

    const agentRow = rowOf('Atlas');
    expect(within(agentRow).getByText('AGENT')).toBeInTheDocument();
    expect(within(agentRow).getByText('梳理跨仓库依赖与回归')).toBeInTheDocument();
    expect(within(agentRow).getByText('管理员本人')).toBeInTheDocument();
    expect(within(agentRow).getByText('42 条消息')).toBeInTheDocument();

    expect(screen.getByText('SHOWING 4 / 4')).toBeInTheDocument();
    expect(profileId()).toBe('u1');
  });

  it('switches kind through the server query instead of filtering the current page', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(screen.getByRole('tab', { name: /^Agent/ }));
    expect(mock.queries.at(-1)).toEqual({ q: '', kind: 'agent', page: 1 });
    // 本页仍是被 mock 返回的同一批行：若场景自己做了角色过滤，人类行会在这里消失。
    expect(rowOf('admin@dev.local')).toBeInTheDocument();
    expect(rowOf('Atlas')).toBeInTheDocument();
  });

  it('keeps the pagination toolbar at the bottom with real disabled semantics', async () => {
    const user = userEvent.setup();
    mock.state.current = ready([self, editor], {
      page: {
        items: [self, editor],
        total: 45,
        page: 2,
        pageSize: 20,
        totalPages: 3,
        hasNext: true,
        hasPrev: true,
        kindCounts: { all: 45, human: 40, agent: 5 },
      },
    });
    renderScene();
    const toolbar = screen.getByText(/SHOWING 2 \/ 45/).closest('div') as HTMLElement;
    expect(within(toolbar).getByRole('button', { name: '上一页' })).toBeEnabled();
    expect(within(toolbar).getByRole('button', { name: '下一页' })).toBeEnabled();
    expect(within(toolbar).getByRole('button', { name: '刷新实体目录' })).toBeEnabled();
    expect(within(toolbar).getByText('第 2 / 3 页')).toBeInTheDocument();

    await user.click(within(toolbar).getByRole('button', { name: '下一页' }));
    expect(mock.queries.at(-1)).toEqual({ q: '', kind: 'all', page: 3 });
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
  });

  it('disables pagination and refresh while refreshing and on page edges', () => {
    mock.state.current = ready([self], {
      refreshing: true,
      page: {
        items: [self],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        hasNext: false,
        hasPrev: false,
        kindCounts: { all: 1, human: 1, agent: 0 },
      },
    });
    renderScene();
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '刷新实体目录' })).toBeDisabled();
  });

  it('scopes the page-change scroll to reduced-motion preference', async () => {
    media.reduced = true;
    mock.state.current = ready([self], {
      page: {
        items: [self],
        total: 40,
        page: 1,
        pageSize: 20,
        totalPages: 2,
        hasNext: true,
        hasPrev: false,
        kindCounts: { all: 40, human: 39, agent: 1 },
      },
    });
    const user = userEvent.setup();
    renderScene();
    await user.click(screen.getByRole('button', { name: '下一页' }));
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'auto', block: 'start' });
  });
});

describe('空态与显式状态', () => {
  it('distinguishes an empty directory from a filtered miss and resets in one click', async () => {
    mock.state.current = ready([]);
    const { unmount } = renderScene();
    expect(screen.getByText('目录还是空的')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重置筛选' })).not.toBeInTheDocument();
    unmount();

    mock.state.current = ready([self, editor, atlas]);
    const user = userEvent.setup();
    const { rerender } = renderScene();
    await user.click(screen.getByRole('tab', { name: /^Agent/ }));
    await user.type(screen.getByLabelText('搜索实体名称、邮箱或描述'), '不存在');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    mock.state.current = ready([], {
      page: {
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
        kindCounts: { all: 3, human: 2, agent: 1 },
      },
    });
    // 空态判定看 kindCounts.all（全量为 3）而不是当前页长度：这是「筛选无结果」。
    rerender(
      <ToastProvider>
        <EntitiesScene />
      </ToastProvider>,
    );
    expect(screen.getByText('没有匹配的实体')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(mock.queries.at(-1)).toEqual({ q: '', kind: 'all', page: 1 });
  });

  it('shows adminRequired and error instead of an empty list', () => {
    mock.state.current = { status: 'adminRequired', message: '当前账号不是管理员（admin）。' };
    const { unmount } = renderScene();
    expect(screen.getByText('需要管理员权限')).toBeInTheDocument();
    expect(screen.queryByText('目录还是空的')).not.toBeInTheDocument();
    unmount();

    mock.state.current = { status: 'error', message: '无法连接 Chamber 服务' };
    renderScene();
    expect(screen.getByText('实体目录读取失败')).toBeInTheDocument();
    expect(screen.getByText('无法连接 Chamber 服务')).toBeInTheDocument();
  });
});

describe('宽屏内联 Profile', () => {
  it('updates the inline profile without scrolling when a row is selected', async () => {
    const user = userEvent.setup();
    renderScene();
    expect(profileId()).toBe('u1');
    await user.click(rowOf('editor@dev.local'));
    expect(profileId()).toBe('u2');
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders real Agent facts and no fake actions in read-only mode', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(rowOf('Atlas'));
    const inline = profile() as HTMLElement;
    expect(within(inline).getByText('AGENT')).toBeInTheDocument();
    expect(within(inline).getByText('梳理跨仓库依赖与回归')).toBeInTheDocument();
    expect(within(inline).getByText('review')).toBeInTheDocument();
    expect(within(inline).getByText('docs')).toBeInTheDocument();
    expect(within(inline).getByText('参与 Topic')).toBeInTheDocument();
    expect(within(inline).getByText('发送消息')).toBeInTheDocument();
    expect(within(inline).getAllByText('最后活跃').length).toBeGreaterThan(0);
    expect(within(inline).queryByRole('button', { name: '编辑账号' })).not.toBeInTheDocument();
    expect(within(inline).queryByRole('button', { name: '删除账号' })).not.toBeInTheDocument();
    expect(within(inline).getByText(/当前目录仅提供只读资料/)).toBeInTheDocument();
  });

  it('protects the signed-in account from deletion and shows its real facts', async () => {
    const user = userEvent.setup();
    renderScene();
    const inline = profile() as HTMLElement;
    expect(within(inline).getByRole('button', { name: '删除账号' })).toBeDisabled();
    expect(within(inline).getByText(/这是当前登录账号/)).toBeInTheDocument();
    expect(within(inline).getByText('名下 Agent')).toBeInTheDocument();

    await user.click(rowOf('editor@dev.local'));
    expect(
      within(profile() as HTMLElement).getByRole('button', { name: '删除账号' }),
    ).toBeEnabled();
  });

  it('drops a dangling selection when the entity disappears from the page', async () => {
    const view = renderScene();
    fireEvent.click(rowOf('editor@dev.local'));
    expect(profileId()).toBe('u2');
    mock.state.current = ready([self, atlas]);
    view.rerender(
      <ToastProvider>
        <EntitiesScene />
      </ToastProvider>,
    );
    await waitFor(() => expect(profileId()).toBe('u1'));
  });
});

describe('窄屏 Drawer', () => {
  beforeEach(() => {
    media.wide = false;
  });

  it('does not render an inline profile or open a drawer on load', () => {
    renderScene();
    expect(profile()).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens on row click and closes via X, mask and Esc with focus returned', async () => {
    const user = userEvent.setup();
    renderScene();
    const row = rowOf('editor@dev.local');
    await user.click(row);
    const dialog = screen.getByRole('dialog', { name: '实体详情' });
    expect(within(dialog).getByText('editor@dev.local')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '关闭对话框' })).toHaveFocus();
    expect(scrollSpy).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: '关闭对话框' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row).toHaveFocus();

    await user.click(row);
    fireEvent.click(screen.getByTestId('overlay-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row).toHaveFocus();

    await user.click(row);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row).toHaveFocus();
  });

  it('traps focus inside the drawer', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(rowOf('editor@dev.local'));
    const dialog = screen.getByRole('dialog', { name: '实体详情' });
    const close = within(dialog).getByRole('button', { name: '关闭对话框' });
    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: '删除账号' })).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
  });

  it('closes the drawer on kind, search and page changes', async () => {
    const user = userEvent.setup();
    mock.state.current = ready([self, editor, atlas], {
      page: {
        items: [self, editor, atlas],
        total: 60,
        page: 1,
        pageSize: 20,
        totalPages: 3,
        hasNext: true,
        hasPrev: false,
        kindCounts: { all: 60, human: 59, agent: 1 },
      },
    });
    renderScene();

    await user.click(rowOf('editor@dev.local'));
    await user.click(screen.getByRole('tab', { name: /^Agent/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(rowOf('editor@dev.local'));
    await user.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(rowOf('editor@dev.local'));
    // Drawer 打开时搜索框在浮层后面（焦点被约束），这里验证的是状态层的防御：
    // 一旦关键字真的变化，Drawer 必须关闭，不能停留在旧查询的详情上。
    fireEvent.change(screen.getByLabelText('搜索实体名称、邮箱或描述'), {
      target: { value: '薪火' },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes the drawer when the viewport becomes wide and shows the inline profile', () => {
    renderScene();
    fireEvent.click(rowOf('editor@dev.local'));
    expect(screen.getByRole('dialog', { name: '实体详情' })).toBeInTheDocument();
    setMedia({ wide: true });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(profileId()).toBe('u2');
  });

  it('keeps nested dialog focus working inside the drawer', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(rowOf('editor@dev.local'));
    const drawer = screen.getByRole('dialog', { name: '实体详情' });
    await user.click(within(drawer).getByRole('button', { name: '编辑账号' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '编辑账号' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '实体详情' })).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: '编辑账号' })).toHaveFocus();
  });
});

describe('新建 / 编辑 / 删除', () => {
  it('validates locally before touching the API', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(screen.getByRole('button', { name: /新建用户/ }));
    await user.click(screen.getByRole('button', { name: /创建账号/ }));
    expect(screen.getByText('请输入有效邮箱（例如 name@example.com）。')).toBeInTheDocument();
    expect(screen.getByText('名称不能为空。')).toBeInTheDocument();
    expect(screen.getByText('初始密码至少 8 位。')).toBeInTheDocument();
    expect(mock.createUser).not.toHaveBeenCalled();
  });

  it('creates an account without offering a role at all', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(screen.getByRole('button', { name: /新建用户/ }));
    // 建号者必是唯一的 active admin，后端对新增 admin 恒回 409：不给角色栏，也不给死选项。
    expect(screen.queryByLabelText('角色')).not.toBeInTheDocument();
  });

  it('creates a human and switches the directory to the human tab', async () => {
    const user = userEvent.setup();
    mock.createUser.mockResolvedValue({
      ok: true,
      data: { ...editor, id: 'u9', email: 'new@dev.local', name: '新人' },
    });
    renderScene();
    await user.type(screen.getByLabelText('搜索实体名称、邮箱或描述'), '旧筛选');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await user.click(screen.getByRole('button', { name: /新建用户/ }));
    await user.type(screen.getByLabelText('邮箱'), 'new@dev.local');
    await user.type(screen.getByLabelText('显示名称'), '新人');
    await user.type(screen.getByLabelText('初始密码'), 'password123');
    await user.click(screen.getByRole('button', { name: /创建账号/ }));
    await waitFor(() =>
      expect(mock.createUser).toHaveBeenCalledWith({
        email: 'new@dev.local',
        name: '新人',
        password: 'password123',
      }),
    );
    expect(await screen.findByText('已创建账号 新人')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mock.queries.at(-1)).toEqual({ q: '', kind: 'human', page: 1 });
    expect(screen.getByLabelText('搜索实体名称、邮箱或描述')).toHaveValue('');
  });

  it('locks status for the signed-in account and submits only changed fields', async () => {
    const user = userEvent.setup();
    mock.updateUser.mockResolvedValue({ ok: true, data: { ...editor, name: '编辑甲改' } });
    renderScene();
    await user.click(screen.getByRole('button', { name: '编辑账号' }));
    // 自降级被双端拦死，角色栏对此面没有合法选项，因此根本不渲染。
    expect(screen.queryByLabelText('角色')).not.toBeInTheDocument();
    expect(screen.getByLabelText('账号状态')).toBeDisabled();
    expect(screen.getByText('不能停用当前登录账号：停用后你将无法再登录。')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(rowOf('editor@dev.local'));
    await user.click(screen.getByRole('button', { name: '编辑账号' }));
    expect(screen.getByRole('button', { name: /保存改动/ })).toBeDisabled();
    const nameInput = screen.getByLabelText('显示名称');
    await user.clear(nameInput);
    await user.type(nameInput, '编辑甲改');
    await user.click(screen.getByRole('button', { name: /保存改动/ }));
    await waitFor(() => expect(mock.updateUser).toHaveBeenCalledWith('u2', { name: '编辑甲改' }));
    expect(Object.keys(mock.updateUser.mock.calls[0][1])).toEqual(['name']);
  });

  it('never offers a role change for an editor account', async () => {
    const user = userEvent.setup();
    renderScene();
    await user.click(rowOf('editor@dev.local'));
    await user.click(screen.getByRole('button', { name: '编辑账号' }));
    // 提权恒 409（单管理员），编辑者账号没有任何可选角色——渲染下拉就是死控件。
    expect(screen.queryByLabelText('角色')).not.toBeInTheDocument();
    expect(mock.updateUser).not.toHaveBeenCalled();
  });

  it('offers demotion only when editing another admin', async () => {
    const user = userEvent.setup();
    const secondAdmin: HumanEntityRecord = {
      ...self,
      id: 'u4',
      email: 'second-admin@dev.local',
      name: '第二管理员',
    };
    mock.state.current = ready([self, secondAdmin]);
    mock.updateUser.mockResolvedValue({
      ok: true,
      data: { ...secondAdmin, role: UserRole.EDITOR },
    });
    renderScene();
    await user.click(rowOf('second-admin@dev.local'));
    await user.click(screen.getByRole('button', { name: '编辑账号' }));
    await user.selectOptions(screen.getByLabelText('角色'), UserRole.EDITOR);
    await user.click(screen.getByRole('button', { name: /保存改动/ }));
    await waitFor(() =>
      expect(mock.updateUser).toHaveBeenCalledWith('u4', { role: UserRole.EDITOR }),
    );
  });

  it('keeps the edit dialog open and shows backend failures inline', async () => {
    const user = userEvent.setup();
    mock.updateUser.mockResolvedValue({ ok: false, message: '用户不存在或已被删除，请刷新列表。' });
    renderScene();
    await user.click(rowOf('editor@dev.local'));
    await user.click(screen.getByRole('button', { name: '编辑账号' }));
    const nameInput = screen.getByLabelText('显示名称');
    await user.clear(nameInput);
    await user.type(nameInput, '编辑甲改');
    await user.click(screen.getByRole('button', { name: /保存改动/ }));
    expect(await screen.findByText('用户不存在或已被删除，请刷新列表。')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('asks for confirmation before a soft delete and reports success', async () => {
    const user = userEvent.setup();
    mock.deleteUser.mockResolvedValue({ ok: true, data: null });
    renderScene();
    await user.click(rowOf('paused@dev.local'));
    await user.click(screen.getByRole('button', { name: '删除账号' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('paused@dev.local')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /确认删除/ }));
    await waitFor(() => expect(mock.deleteUser).toHaveBeenCalledWith('u3'));
    expect(await screen.findByText('已删除账号 停用乙')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('surfaces a refused deletion without closing the dialog', async () => {
    const user = userEvent.setup();
    mock.deleteUser.mockResolvedValue({ ok: false, message: '用户不存在或已被删除，请刷新列表。' });
    renderScene();
    await user.click(rowOf('editor@dev.local'));
    await user.click(screen.getByRole('button', { name: '删除账号' }));
    await user.click(screen.getByRole('button', { name: /确认删除/ }));
    expect(await screen.findByText('用户不存在或已被删除，请刷新列表。')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('功能文字的弱层级角色', () => {
  it('keeps entity copy on mute-strong and decorative marks on mute', async () => {
    const user = userEvent.setup();
    renderScene();
    // 表头与 SHOWING 承载功能信息：回退到装饰用的 text-mute 会降对比度。
    expect(screen.getByText('Entity').parentElement).toHaveClass('text-mute-strong');
    expect(screen.getByText(/SHOWING 4 \/ 4/)).toHaveClass('text-mute-strong');
    // 行内邮箱与详情头的邮箱/归属人。
    expect(screen.getByText('editor@dev.local')).toHaveClass('text-mute-strong');
    const inline = profile() as HTMLElement;
    expect(within(inline).getByText('admin@dev.local')).toHaveClass('text-mute-strong');
    expect(within(inline).getByText(/删除是软删除/)).toHaveClass('text-mute-strong');

    await user.click(rowOf('Atlas'));
    const agent = profile() as HTMLElement;
    expect(within(agent).getByText(/Agent 的凭证与配置由所属人类管理/)).toHaveClass(
      'text-mute-strong',
    );
    // 装饰性标识仍是弱层级，不能被顺手改成功能色。
    expect(within(agent).getByText(/^ENTITY /)).toHaveClass('text-mute/80');
  });
});

describe('归属关系浏览', () => {
  const fleet = Array.from({ length: 11 }, (_, i) => ({
    ...atlas,
    id: `remote-${i + 1}`,
    name: `巡查 ${i + 1}`,
  }));
  function mockFleet(agents: AgentEntityRecord[]) {
    jest.mocked(fetchAdminEntities).mockImplementation(async ({ page = 1, pageSize = 6 }) => ({
      items: agents.slice((page - 1) * pageSize, page * pageSize),
      total: agents.length,
      page,
      pageSize,
      totalPages: Math.ceil(agents.length / pageSize),
      hasPrev: page > 1,
      hasNext: page * pageSize < agents.length,
      kindCounts: { human: 0, agent: agents.length, all: agents.length },
    }));
    jest
      .mocked(fetchEntityDetail)
      .mockImplementation(async (id) =>
        id === self.id ? self : agents.find((item) => item.id === id)!,
      );
  }

  it('11 个 Agent 的轨道只展示首 6 个；完整名单可翻页，键盘打开跨页实体后返回保留原页和目录筛选', async () => {
    const user = userEvent.setup();
    const root = { ...self, agentCount: 11 };
    const page: EntityPage = {
      items: [root],
      total: 21,
      page: 1,
      pageSize: 20,
      totalPages: 2,
      hasNext: true,
      hasPrev: false,
      kindCounts: { human: 21, agent: 0, all: 21 },
    };
    mock.state.current = ready([root], { page });
    mockFleet(fleet);
    renderScene();
    await user.click(screen.getByRole('tab', { name: /人类/ }));
    await user.type(screen.getByRole('textbox', { name: '搜索实体名称、邮箱或描述' }), 'admin');
    await waitFor(() => expect(mock.queries.at(-1)?.q).toBe('admin'));
    await user.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(mock.queries.at(-1)?.page).toBe(2));
    const orbit = document.querySelector('[data-fleet-orbit]') as HTMLElement;
    expect(within(orbit).getAllByRole('button')).toHaveLength(6);
    expect(fetchAgentActivity).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '查看全部 11 名 Agent' }));
    await user.click(screen.getByRole('button', { name: '归属名单下一页' }));
    const pick = await screen.findByRole('button', { name: '查看 Agent 巡查 11' });
    pick.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(profileId()).toBe('remote-11'));
    expect(fetchEntityDetail).toHaveBeenCalledWith('remote-11', 'token', expect.any(AbortSignal));
    expect(fetchAgentActivity).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '返回上一实体' }));
    expect(await screen.findByRole('button', { name: '查看 Agent 巡查 11' })).toBeInTheDocument();
    expect(rowOf('admin@dev.local')).toHaveAttribute('aria-pressed', 'true');
    expect(mock.queries.at(-1)).toEqual({ kind: 'human', q: 'admin', page: 2 });
  });

  it('窄屏从 Agent 找跨页 Owner，先显示名单，Esc 关闭并归还触发行焦点', async () => {
    media.wide = false;
    mock.state.current = ready([atlas]);
    mockFleet(fleet);
    const user = userEvent.setup();
    renderScene();
    expect(fetchAgentActivity).not.toHaveBeenCalled();
    const row = rowOf('Atlas');
    await user.click(row);
    const drawer = screen.getByRole('dialog');
    await user.click(within(drawer).getByRole('button', { name: '查看所有者 管理员本人' }));
    expect(
      await within(drawer).findByRole('button', { name: '查看 Agent 巡查 1' }),
    ).toBeInTheDocument();
    expect(document.querySelector('[data-fleet-orbit]')).toBeNull();
    expect(drawer).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(row).toHaveFocus();
  });

  it('无 Agent 不发名单查询，单个 Agent 用双头像连接，不绘制轨道', async () => {
    mock.state.current = ready([editor, self]);
    mockFleet([atlas]);
    const user = userEvent.setup();
    renderScene();
    expect(screen.getByText('尚无名下 Agent')).toBeInTheDocument();
    expect(fetchAdminEntities).not.toHaveBeenCalled();
    await user.click(rowOf('admin@dev.local'));
    expect(await screen.findByRole('button', { name: '查看 Agent Atlas' })).toBeInTheDocument();
    expect(document.querySelector('[data-fleet-orbit]')).toBeNull();
  });

  it('可见 Agent 才取趋势：切换取消旧请求，失败、重试成功全零与加载明确区分', async () => {
    const other = { ...atlas, id: 'a2', name: 'Rhea' };
    mock.state.current = ready([atlas, other]);
    let late!: (rows: { date: string; messageCount: number }[]) => void;
    jest
      .mocked(fetchAgentActivity)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            late = resolve;
          }),
      )
      .mockRejectedValueOnce(new HttpError('network', '网络中断'))
      .mockImplementationOnce(async (_id, days) => days.map((date) => ({ date, messageCount: 0 })));
    const user = userEvent.setup();
    renderScene();
    expect(screen.getByRole('status', { name: '正在读取近七日消息' })).toBeInTheDocument();
    const oldSignal = jest.mocked(fetchAgentActivity).mock.calls[0][3];
    await user.click(rowOf('Rhea'));
    expect(oldSignal.aborted).toBe(true);
    await screen.findByText('消息趋势读取失败');
    await act(async () => late([{ date: '2000-01-01', messageCount: 900 }]));
    expect(screen.queryByText('900 条')).toBeNull();
    expect(screen.queryByText('这 7 天没有发送消息。')).toBeNull();
    await user.click(
      within(screen.getByRole('region', { name: '近七日消息趋势' })).getByRole('button', {
        name: '重试',
      }),
    );
    expect(await screen.findByText('这 7 天没有发送消息。')).toBeInTheDocument();
  });
});

describe('实体深链（?entity=）', () => {
  const remote: AgentEntityRecord = { ...atlas, id: 'a9', name: '远岸' };

  it('宽屏显示不在当前页的深链实体，且不被首行回落覆盖', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(remote);
    renderScene({ entityLink: { status: 'id', id: 'a9' } });

    await waitFor(() => expect(profileId()).toBe('a9'));
    const inline = profile() as HTMLElement;
    expect(within(inline).getByText('远岸')).toBeInTheDocument();
    // 目录仍是原来的第一页；深链实体不替换列表，也不触发「无选中回落首行」。
    expect(rowOf('admin@dev.local')).toBeInTheDocument();
    expect(rowOf('admin@dev.local')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/它不在本页 4 条目录中/)).toBeInTheDocument();
    expect(fetchEntityDetail).toHaveBeenCalledWith('a9', 'token', expect.any(AbortSignal));
  });

  it('读取失败时明确说明不可用，不静默选中首行，并提供清除出口', async () => {
    jest.mocked(fetchEntityDetail).mockRejectedValue(new HttpError('http', '无权查看该实体', 403));
    const user = userEvent.setup();
    renderScene({ entityLink: { status: 'id', id: 'a9' } });

    expect(await screen.findByText('深链实体不可用')).toBeInTheDocument();
    expect(screen.getAllByText(/无权查看该实体/).length).toBeGreaterThan(0);
    expect(profile()).toBeNull();
    expect(rowOf('admin@dev.local')).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getAllByRole('button', { name: '返回实体目录' })[0]);
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    // 清除后恢复普通目录交互：宽屏回落首行。
    await waitFor(() => expect(profileId()).toBe('u1'));
  });

  it('非法 UUID 有独立反馈，不请求后端也不回落首行', async () => {
    const user = userEvent.setup();
    renderScene({ entityLink: { status: 'invalid', raw: 'not-a-uuid' } });

    expect(screen.getAllByText(/不是有效 UUID/).length).toBeGreaterThan(0);
    expect(fetchEntityDetail).not.toHaveBeenCalled();
    expect(profile()).toBeNull();
    expect(rowOf('admin@dev.local')).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getAllByRole('button', { name: '返回实体目录' })[0]);
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    await waitFor(() => expect(profileId()).toBe('u1'));
  });

  it('用户选另一行即清除深链与 URL，且不会在下一次选择后复活', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(remote);
    const user = userEvent.setup();
    renderScene({ entityLink: { status: 'id', id: 'a9' } });
    await waitFor(() => expect(profileId()).toBe('a9'));

    await user.click(rowOf('editor@dev.local'));
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    expect(profileId()).toBe('u2');
    expect(screen.queryByText(/它不在本页/)).not.toBeInTheDocument();

    // 已清空后再次选择不应重复导航（旧 query 不再复活）。
    await user.click(rowOf('admin@dev.local'));
    expect(routerMock.replace).toHaveBeenCalledTimes(1);
    expect(profileId()).toBe('u1');
  });

  it('切 Tab、翻页与搜索都会清除深链查询', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(remote);
    mock.state.current = ready([self, editor, atlas], {
      page: {
        items: [self, editor, atlas],
        total: 60,
        page: 1,
        pageSize: 20,
        totalPages: 3,
        hasNext: true,
        hasPrev: false,
        kindCounts: { all: 60, human: 59, agent: 1 },
      },
    });

    // 切 Tab
    const first = renderScene({ entityLink: { status: 'id', id: 'a9' } });
    await waitFor(() => expect(profileId()).toBe('a9'));
    await userEvent.setup().click(screen.getByRole('tab', { name: /^Agent/ }));
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    first.unmount();

    // 翻页
    routerMock.replace.mockClear();
    renderScene({ entityLink: { status: 'id', id: 'a9' } });
    await waitFor(() => expect(profileId()).toBe('a9'));
    await userEvent.setup().click(screen.getByRole('button', { name: '下一页' }));
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    expect(mock.queries.at(-1)).toEqual({ q: '', kind: 'all', page: 2 });
  });

  it('搜索关键字落库时清除深链', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(remote);
    renderScene({ entityLink: { status: 'id', id: 'a9' } });
    await waitFor(() => expect(profileId()).toBe('a9'));

    fireEvent.change(screen.getByLabelText('搜索实体名称、邮箱或描述'), {
      target: { value: '远岸' },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    expect(mock.queries.at(-1)).toEqual({ q: '远岸', kind: 'all', page: 1 });
  });

  it('浏览器前进/后退（searchParams 变化）恢复同一深链', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(remote);
    const view = renderScene();
    expect(profileId()).toBe('u1');

    view.rerender(
      <ToastProvider>
        <EntitiesScene entityLink={{ status: 'id', id: 'a9' }} />
      </ToastProvider>,
    );
    await waitFor(() => expect(profileId()).toBe('a9'));

    view.rerender(
      <ToastProvider>
        <EntitiesScene entityLink={{ status: 'none' }} />
      </ToastProvider>,
    );
    await waitFor(() => expect(profileId()).toBe('u1'));
  });

  it('大写 UUID 深链归一成小写后再读取详情', async () => {
    const lower = 'a1b2c3d4-0000-4000-8000-000000000009';
    jest.mocked(fetchEntityDetail).mockResolvedValue({ ...remote, id: lower, name: '远岸' });
    renderScene({ entityLink: parseEntityLink({ entity: lower.toUpperCase() }) });

    await waitFor(() => expect(profileId()).toBe(lower));
    // 后端只返回小写，fetchEntityDetail 还会校验回执 ID：归一必须发生在请求之前。
    expect(fetchEntityDetail).toHaveBeenCalledWith(lower, 'token', expect.any(AbortSignal));
    expect(within(profile() as HTMLElement).getByText('远岸')).toBeInTheDocument();
  });

  it('删除深链实体后同时清除深链与 URL，回到普通目录', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(editor);
    mock.state.current = ready([self, suspended, atlas]);
    mock.deleteUser.mockResolvedValue({ ok: true, data: null });
    const user = userEvent.setup();
    renderScene({ entityLink: { status: 'id', id: 'u2' } });
    await waitFor(() => expect(profileId()).toBe('u2'));

    await user.click(screen.getByRole('button', { name: '删除账号' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /确认删除/ }));
    await waitFor(() => expect(mock.deleteUser).toHaveBeenCalledWith('u2'));

    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
    // 不能继续按旧 URL 读取已删实体：深链态清空后回到普通目录的宽屏首行。
    await waitFor(() => expect(profileId()).toBe('u1'));
    expect(screen.queryByText(/当前显示深链实体/)).not.toBeInTheDocument();
  });

  it('普通列表行删除保持原行为，不触碰深链 URL', async () => {
    mock.deleteUser.mockResolvedValue({ ok: true, data: null });
    const user = userEvent.setup();
    renderScene();
    await user.click(rowOf('paused@dev.local'));
    await user.click(screen.getByRole('button', { name: '删除账号' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /确认删除/ }));
    await waitFor(() => expect(mock.deleteUser).toHaveBeenCalledWith('u3'));
    expect(routerMock.replace).not.toHaveBeenCalled();
  });
});

describe('窄屏深链 Drawer', () => {
  beforeEach(() => {
    media.wide = false;
  });

  it('深链读取成功后自动打开对应 Drawer，关闭即清除 URL', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue({ ...atlas, id: 'a9', name: '远岸' });
    const user = userEvent.setup();
    renderScene({ entityLink: { status: 'id', id: 'a9' } });

    const dialog = await screen.findByRole('dialog', { name: '实体详情' });
    expect(within(dialog).getByText('远岸')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '关闭对话框' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
  });

  it('读取失败不打开 Drawer，但列表上方仍给出不可用说明', async () => {
    jest.mocked(fetchEntityDetail).mockRejectedValue(new HttpError('http', '实体已删除', 404));
    renderScene({ entityLink: { status: 'id', id: 'a9' } });

    expect(await screen.findByText(/此实体已移除或无法查看/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '返回实体目录' }).length).toBeGreaterThan(0);
  });

  it('删除深链实体后关闭 Drawer 并清除 URL', async () => {
    jest.mocked(fetchEntityDetail).mockResolvedValue(editor);
    mock.state.current = ready([self, atlas]);
    mock.deleteUser.mockResolvedValue({ ok: true, data: null });
    const user = userEvent.setup();
    renderScene({ entityLink: { status: 'id', id: 'u2' } });

    const drawer = await screen.findByRole('dialog', { name: '实体详情' });
    await user.click(within(drawer).getByRole('button', { name: '删除账号' }));
    await user.click(
      within(screen.getByRole('dialog', { name: '删除账号' })).getByRole('button', {
        name: /确认删除/,
      }),
    );

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(routerMock.replace).toHaveBeenCalledWith('/users', { scroll: false });
  });
});
