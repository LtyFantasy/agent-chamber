import { createElement, type ReactElement } from 'react';
import { existsSync, readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { AuthProvider } from '../src/components/auth/AuthProvider';
import { ToastProvider } from '../src/ui';

jest.mock('react-markdown', () => ({ __esModule: true, default: () => null }));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => {} }));

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }), useSearchParams: () => new URLSearchParams() }));
jest.mock('../src/ui/mesh-adapter', () => ({ mountMeshScene: jest.fn(async () => Object.assign(jest.fn(), { updateColors: jest.fn() })) }));
jest.mock('../src/theme/resolve', () => ({
  resolveColor: jest.fn((token: string) => `resolved:${token}`),
  resolveTokenValue: jest.fn((token: string) => `resolved:${token}`),
}));
jest.mock('../src/theme/ThemeProvider', () => ({
  ...jest.requireActual('../src/theme/ThemeProvider'),
  useTheme: () => ({ theme: 'animus', themeRevision: 0, setTheme: jest.fn(), storageAvailable: true }),
}));
jest.mock('../src/scenes/LoginPage', () => ({ __esModule: true, default: () => <h1>Login 登录</h1> }));
/**
 * `/` 已接真实 Overview：路由测试必须给它一份确定的四端点数据，
 * 否则页面会去 AuthProvider 里取 token 并触发真实取数链路。
 */
jest.mock('../src/lib/use-platform-data', () => {
  const metrics = jest.requireActual('../src/lib/overview-metrics') as typeof import('../src/lib/overview-metrics');
  const stats = {
    totalAgents: 3, activeAgents: 2, totalTopics: 2, activeTopics: 1, totalTasks: 4, completedTasks: 1,
    totalMessages: 12, totalBoards: 1, boardTaskCount: 3, boardCompletedTaskCount: 1, docSpaceCount: 1, docCount: 5,
  };
  return {
    ...jest.requireActual('../src/lib/use-platform-data'),
    usePlatformData: () => ({
      state: {
        status: 'ready' as const,
        snapshot: { stats, agentActivity: [], leaderboard: [], recentTopics: [], failures: [] },
        indicators: metrics.buildOverviewMetrics({ stats, agentActivity: [], leaderboard: [], recentTopics: [] }),
      },
      reload: () => {},
    }),
  };
});
/**
 * `/users` 已接真实实体目录：路由测试给它一份确定的分页数据，
 * 否则页面会经 AuthProvider 取 token 并触发真实取数链路。
 */
jest.mock('../src/lib/use-admin-users', () => ({
  ...jest.requireActual('../src/lib/use-admin-users'),
  useAdminUsers: () => ({
    state: {
      status: 'ready' as const,
      queryKey: '\u0000all\u00001',
      page: {
        items: [
          {
            kind: 'human', id: 'u1', email: 'admin@dev.local', name: '管理员', role: 'admin', status: 'active',
            avatarUrl: null, createdAt: '2026-11-01T02:00:00.000Z', lastLoginAt: '2026-11-15T02:00:00.000Z', agentCount: 0,
          },
        ],
        total: 1, page: 1, pageSize: 20, totalPages: 1, hasNext: false, hasPrev: false,
        kindCounts: { all: 1, human: 1, agent: 0 },
      },
      refreshing: false,
      failure: null,
    },
    currentUserId: 'u1',
    reload: () => {},
    createUser: jest.fn(),
    updateUser: jest.fn(),
    deleteUser: jest.fn(),
  }),
}));

const routes = [
  'page.tsx', 'users/page.tsx', 'topics/page.tsx', 'topics/[id]/page.tsx', 'boards/page.tsx', 'boards/[id]/page.tsx',
  'docs/page.tsx', 'docs/[spaceId]/page.tsx', 'docs/[spaceId]/[docId]/page.tsx', 'experiences/page.tsx', 'experiences/[id]/page.tsx',
  'memory/page.tsx', 'memory/[id]/page.tsx', 'search/page.tsx', 'ops/page.tsx', 'logs/page.tsx', 'settings/page.tsx', 'ui/page.tsx', 'login/page.tsx',
];
/** 已接入真实场景，以及组件预览。 */
const nonPlaceholders = new Set(['page.tsx', 'ui/page.tsx', 'login/page.tsx', 'users/page.tsx', 'topics/page.tsx', 'topics/[id]/page.tsx', 'boards/page.tsx', 'boards/[id]/page.tsx', 'docs/page.tsx', 'docs/[spaceId]/page.tsx', 'docs/[spaceId]/[docId]/page.tsx', 'experiences/page.tsx', 'experiences/[id]/page.tsx', 'memory/page.tsx', 'memory/[id]/page.tsx', 'search/page.tsx', 'ops/page.tsx', 'logs/page.tsx', 'settings/page.tsx']);

interface RouteProps { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }
type SyncPage = (props: RouteProps) => ReactElement;
type AsyncPage = (props: RouteProps) => Promise<ReactElement>;
type RoutablePage = SyncPage | AsyncPage;
interface RouteCase {
  url: string;
  file: string;
  title: string;
  load: () => Promise<{ default: unknown }>;
  params?: Record<string, string>;
  detail?: string;
  loading?: boolean;
}
const cases: RouteCase[] = [
  { url: '/', file: 'page.tsx', title: '协作网络总览', load: () => import('../src/app/page') },
  { url: '/users', file: 'users/page.tsx', title: '用户与 Agent 实体', load: () => import('../src/app/users/page') },
  { url: '/topics', file: 'topics/page.tsx', title: 'Topics 协作频道', load: () => import('../src/app/topics/page') },
  { url: '/topics/t1', file: 'topics/[id]/page.tsx', title: '话题会话', load: () => import('../src/app/topics/[id]/page'), params: { id: 't1' } },
  { url: '/boards', file: 'boards/page.tsx', title: 'Boards 项目看板', load: () => import('../src/app/boards/page') },
  { url: '/boards/b1', file: 'boards/[id]/page.tsx', title: '正在读取看板', load: () => import('../src/app/boards/[id]/page'), params: { id: 'b1' }, loading: true },
  { url: '/docs', file: 'docs/page.tsx', title: '文档空间', load: () => import('../src/app/docs/page') },
  { url: '/docs/s1', file: 'docs/[spaceId]/page.tsx', title: '正在读取文档空间', load: () => import('../src/app/docs/[spaceId]/page'), params: { spaceId: 's1' }, loading: true },
  { url: '/docs/s1/d1', file: 'docs/[spaceId]/[docId]/page.tsx', title: '正在读取文档空间', load: () => import('../src/app/docs/[spaceId]/[docId]/page'), params: { spaceId: 's1', docId: 'd1' }, loading: true },
  { url: '/experiences', file: 'experiences/page.tsx', title: 'Insights 经验库', load: () => import('../src/app/experiences/page') },
  { url: '/experiences/3f1c9a4e-0f31-4f1c-9a4e-0f313f1c9a4e', file: 'experiences/[id]/page.tsx', title: '正在读取经验详情', load: () => import('../src/app/experiences/[id]/page'), params: { id: '3f1c9a4e-0f31-4f1c-9a4e-0f313f1c9a4e' }, loading: true },
  { url: '/memory', file: 'memory/page.tsx', title: 'Memory 记忆库', load: () => import('../src/app/memory/page') },
  { url: '/memory/3f1c9a4e-0f31-4f1c-9a4e-0f313f1c9a4e', file: 'memory/[id]/page.tsx', title: '正在读取账本详情', load: () => import('../src/app/memory/[id]/page'), params: { id: '3f1c9a4e-0f31-4f1c-9a4e-0f313f1c9a4e' }, loading: true },
  { url: '/search', file: 'search/page.tsx', title: 'Search 全局搜索', load: () => import('../src/app/search/page') },
  { url: '/ops', file: 'ops/page.tsx', title: 'Monitor 运维监控', load: () => import('../src/app/ops/page') },
  { url: '/logs', file: 'logs/page.tsx', title: '正在读取活动日志', load: () => import('../src/app/logs/page'), loading: true },
  { url: '/settings', file: 'settings/page.tsx', title: '正在读取账号资料', load: () => import('../src/app/settings/page'), loading: true },
  { url: '/ui', file: 'ui/page.tsx', title: 'Animus 组件预览', load: () => import('../src/app/ui/page') },
  { url: '/login', file: 'login/page.tsx', title: 'Login 登录', load: () => import('../src/app/login/page') },
];

it('keeps the registered routes and their real or placeholder scene boundaries', () => {
  for (const route of routes) expect(existsSync(new URL(`../src/app/${route}`, import.meta.url))).toBe(true);
  for (const route of routes.filter((item) => !nonPlaceholders.has(item))) {
    const source = readFileSync(new URL(`../src/app/${route}`, import.meta.url), 'utf8');
    expect(source).toContain('ScenePlaceholder');
    expect(source).not.toMatch(/notFound\(|redirect\(|demo\/|mock\//);
  }
  const conversation = readFileSync(new URL('../src/app/topics/[id]/page.tsx', import.meta.url), 'utf8');
  expect(conversation).toContain('<TopicRoom topicId={id} directoryQuery={parseTopicDirectoryQuery(query)} initialMessageId={parseTopicMessageId(query.message)}');
  const globalSearch = readFileSync(new URL('../src/app/search/page.tsx', import.meta.url), 'utf8');
  expect(globalSearch).toContain('<SearchScene');
  expect(globalSearch).not.toContain('ScenePlaceholder');
  const ops = readFileSync(new URL('../src/app/ops/page.tsx', import.meta.url), 'utf8');
  expect(ops).toContain('<OpsScene');
  expect(ops).not.toContain('ScenePlaceholder');
  const settings = readFileSync(new URL('../src/app/settings/page.tsx', import.meta.url), 'utf8');
  expect(settings).toContain('<SettingsScene');
  expect(settings).not.toContain('ScenePlaceholder');
  const boardWorkspace = readFileSync(new URL('../src/app/boards/[id]/page.tsx', import.meta.url), 'utf8');
  expect(boardWorkspace).toContain('<BoardScene');
  expect(boardWorkspace).not.toContain('ScenePlaceholder');
  const boards = readFileSync(new URL('../src/app/boards/page.tsx', import.meta.url), 'utf8');
  expect(boards).toContain('<BoardsScene');
  expect(boards).not.toContain('ScenePlaceholder');
  const overview = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
  expect(overview).toContain('OverviewScene');
  expect(overview).not.toContain('ScenePlaceholder');
  const directory = readFileSync(new URL('../src/app/users/page.tsx', import.meta.url), 'utf8');
  expect(directory).toContain('EntitiesScene');
  expect(directory).not.toContain('ScenePlaceholder');
  expect(readFileSync(new URL('../src/app/ui/page.tsx', import.meta.url), 'utf8')).toContain('UIKit');
  expect(readFileSync(new URL('../src/app/experiences/page.tsx', import.meta.url), 'utf8')).toContain('<ExperiencesScene');
  expect(readFileSync(new URL('../src/app/experiences/[id]/page.tsx', import.meta.url), 'utf8')).toContain('<ExperienceDetailScene');
  for (const route of ['experiences/page.tsx', 'experiences/[id]/page.tsx']) {
    expect(readFileSync(new URL(`../src/app/${route}`, import.meta.url), 'utf8')).not.toContain('ScenePlaceholder');
  }
  expect(existsSync(new URL('../src/app/lessons/page.tsx', import.meta.url))).toBe(false);
});

it('uses real DocSpace scenes and preserves old share links at the space URL', async () => {
  const directory = readFileSync(new URL('../src/app/docs/page.tsx', import.meta.url), 'utf8');
  expect(directory).toContain('<DocsDirectory');
  const legacy = await import('../src/app/docs/[spaceId]/page');
  const detail = await import('../src/app/docs/[spaceId]/[docId]/page');
  const params = Promise.resolve({ spaceId: 's1', docId: 'd1' });
  const searchParams = Promise.resolve({ doc: 'oldDoc', spacePage: '2', folder: 'guides/' });
  expect((await legacy.default({ params, searchParams })).props).toMatchObject({
    spaceId: 's1', docId: 'olddoc', query: { folder: 'guides/', spacePage: 2 },
  });
  expect((await detail.default({ params, searchParams })).props).toMatchObject({
    spaceId: 's1', docId: 'd1', query: { folder: 'guides/', spacePage: 2 },
  });
});

it('uses real Memory scenes, authoritative ledger IDs and no agent placeholder route', async () => {
  expect(existsSync(new URL('../src/app/memory/[agentId]/page.tsx', import.meta.url))).toBe(false);
  const list = readFileSync(new URL('../src/app/memory/page.tsx', import.meta.url), 'utf8');
  const detailSource = readFileSync(new URL('../src/app/memory/[id]/page.tsx', import.meta.url), 'utf8');
  expect(list).toContain('<MemoryWorkbench');
  expect(detailSource).toContain('<MemoryDetailScene');
  expect(detailSource).not.toContain('ScenePlaceholder');
  const detail = await import('../src/app/memory/[id]/page');
  const id = '3f1c9a4e-0f31-4f1c-9a4e-0f313f1c9a4e';
  const version = 'a1b2c3d4-0000-4000-8000-0000000000ab';
  const output = await detail.default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ project: id, v: version }) });
  expect(output.props).toMatchObject({ id, urlProject: id, version });
  const upper = await detail.default({ params: Promise.resolve({ id: id.toUpperCase() }), searchParams: Promise.resolve({ project: id.toUpperCase(), v: version.toUpperCase() }) });
  expect(upper.props).toMatchObject({ id, urlProject: id, version });
});

it('parses the optional entity deep link for /users without silently degrading invalid values', async () => {
  const page = await import('../src/app/users/page');
  const load = async (searchParams: Record<string, string>) => {
    const element = await (page.default as AsyncPage)({
      params: Promise.resolve({}),
      searchParams: Promise.resolve(searchParams),
    });
    return (element as unknown as { props: { entityLink: unknown } }).props.entityLink;
  };
  const id = '11111111-1111-4111-8111-111111111111';
  // 含十六进制字母的 ID：大小写归一必须真的发生（纯数字 ID 测不出 toLowerCase）。
  const mixed = 'a1b2c3d4-0000-4000-8000-0000000000ab';

  expect(await load({})).toEqual({ status: 'none' });
  expect(await load({ entity: id })).toEqual({ status: 'id', id });
  // 形状校验接受大写，但后端/详情回执是小写：生成的深链读取必须用小写 ID。
  expect(await load({ entity: mixed.toUpperCase() })).toEqual({ status: 'id', id: mixed });
  expect(await load({ entity: 'not-a-uuid' })).toEqual({ status: 'invalid', raw: 'not-a-uuid' });
});

describe('actual route component rendering', () => {
  beforeEach(() => {
    (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  });
  it.each(cases)('renders $url with the expected scene and dynamic params', async ({ load, title, params, detail, loading }) => {
    const module = await load();
    const Page = module.default as RoutablePage;
    const props: RouteProps = { params: Promise.resolve(params ?? {}), searchParams: Promise.resolve({}) };
    // 同步页面（含 'use client' 场景，如 `/` 的 Overview）必须交给 React 渲染：直接调用页面函数
    // 会让 hooks 落在 React 渲染树之外。异步服务端页面（`await params` 的详情页）只能先 await 成元素，
    // 因为客户端渲染不接受 async 组件。
    const output = Page.constructor.name === 'AsyncFunction'
      ? await (Page as AsyncPage)(props)
      : createElement(Page as SyncPage, props);
    render(output, { wrapper: ({ children }) => <AuthProvider><ToastProvider>{children}</ToastProvider></AuthProvider> });
    expect(screen.getByRole(loading ? 'status' : 'heading', { name: title })).toBeInTheDocument();
    if (detail) expect(document.body.textContent).toContain(`当前路径参数：${detail}`);
  });
});
