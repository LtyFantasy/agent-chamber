import { TopicStatus, LOGIN_PATH } from '@agent-chamber/shared';
import { render, screen, within } from '@testing-library/react';
import OverviewScene from '../src/scenes/overview/OverviewScene';
import { buildOverviewMetrics } from '../src/lib/overview-metrics';
import {
  ADMIN_REQUIRED_MESSAGE,
  AUTH_EXPIRED_MESSAGE,
  type PlatformDataState,
} from '../src/lib/use-platform-data';

// 区间面板有独立取数回归；这里仅固定其身份环境，本套件不发网络请求。
jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({ status: 'anonymous', user: null }),
}));
jest.mock('../src/ui/mesh-adapter', () => ({
  mountMeshScene: jest.fn(async () => Object.assign(jest.fn(), { updateColors: jest.fn() })),
}));
jest.mock('../src/theme/resolve', () => ({
  resolveColor: jest.fn((token: string) => `resolved:${token}`),
  resolveTokenValue: jest.fn((token: string) => `resolved:${token}`),
}));
jest.mock('../src/theme/ThemeProvider', () => ({
  ...jest.requireActual('../src/theme/ThemeProvider'),
  useTheme: () => ({
    theme: 'animus',
    themeRevision: 0,
    setTheme: jest.fn(),
    storageAvailable: true,
  }),
}));
/**
 * 状态容器在工厂内部创建，避免 `jest.mock` 提升后访问尚未初始化的外层 const（TDZ）。
 * 测试通过 `__state.current` 切换 idle / loading / ready / adminRequired / authExpired。
 */
jest.mock('../src/lib/use-platform-data', () => {
  const state: { current: unknown } = { current: { status: 'idle' } };
  return {
    ...jest.requireActual('../src/lib/use-platform-data'),
    __state: state,
    usePlatformData: () => ({ state: state.current, reload: jest.fn() }),
  };
});
const mockedPlatform = jest.requireMock('../src/lib/use-platform-data') as {
  __state: { current: PlatformDataState };
};

/** 真实字段形状的固定样例；数字刻意用个位与 3/7 这类可手算的比值，便于逐条对账。 */
const stats = {
  totalAgents: 7,
  activeAgents: 3,
  totalTopics: 5,
  activeTopics: 2,
  totalTasks: 9,
  completedTasks: 4,
  totalMessages: 1234,
  totalBoards: 2,
  boardTaskCount: 6,
  boardCompletedTaskCount: 3,
  docSpaceCount: 4,
  docCount: 88,
};
const agentActivity = [
  {
    agentId: 'agent-1',
    agentName: '星火',
    messageCount: 41,
    taskCount: 6,
    lastActiveAt: '2026-11-15T02:30:00.000Z',
  },
  {
    agentId: 'agent-2',
    agentName: '拾贝',
    messageCount: 12,
    taskCount: 2,
    lastActiveAt: '2026-11-15T01:10:00.000Z',
  },
];
const leaderboard = [
  {
    id: 'agent-1',
    name: '星火',
    avatarUrl: null,
    messageCount: 41,
    completedTaskCount: 5,
    activityScore: 87.5,
  },
];
const recentTopics = [
  {
    id: 'topic-1',
    title: 'M79 Overview 交付',
    status: TopicStatus.ACTIVE,
    lastMessageAt: '2026-11-15T01:00:00.000Z',
    updatedAt: '2026-11-15T01:00:00.000Z',
  },
];

const readyState: PlatformDataState = {
  status: 'ready',
  snapshot: { stats, agentActivity, leaderboard, recentTopics, failures: [] },
  indicators: buildOverviewMetrics({ stats, agentActivity, leaderboard, recentTopics }),
};

/** 所有带 data-metric 的节点；用于逐条核对「数字必有出处」。 */
function metricNodes(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-metric]'));
}

describe('Overview ready 态', () => {
  beforeEach(() => {
    mockedPlatform.__state.current = readyState;
  });

  it('renders real totals with real provenance on every occurrence', () => {
    render(<OverviewScene />);
    expect(screen.getByRole('heading', { name: '协作网络总览' })).toBeInTheDocument();
    const stage = document.querySelector('[data-layout="interlock"]');
    expect(stage).toBeInTheDocument();
    expect(stage?.querySelectorAll('polyline')).toHaveLength(4);
    // 总量只在主舞台标注里出现一次；重复的底部 KPI 卡已移除（人均消息并入舞台右上角）。
    const totals = Array.from(document.querySelectorAll('[data-metric="total-agents"]'));
    expect(totals.length).toBeGreaterThan(0);
    for (const node of totals) {
      expect(node).toHaveAttribute('data-provenance', 'real');
      expect(node).toHaveAttribute('data-source', 'stats.totalAgents');
      expect(node.textContent).toBe('7');
    }
    expect(document.querySelector('[data-metric="doc-count"]')?.textContent).toBe('88');
  });

  it('labels derived rates as derived and honours the decimals contract', () => {
    render(<OverviewScene />);
    expect(screen.getByText('已启用 Agent 占比')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '已启用 Agent 占比' })).toBeInTheDocument();
    const rates = Array.from(document.querySelectorAll('[data-metric="agent-active-rate"]'));
    expect(rates.length).toBeGreaterThan(0);
    for (const node of rates) {
      expect(node).toHaveAttribute('title', expect.stringContaining('已启用 Agent 占比'));
      expect(node).toHaveAttribute('data-provenance', 'derived');
      expect(node).toHaveAttribute('data-source', 'activeAgents / totalAgents × 100');
      expect(node.textContent).toBe('42.9%');
    }
    expect(document.querySelector('[data-metric="task-completion-rate"]')?.textContent).toBe(
      '44.4%',
    );
    expect(document.querySelector('[data-metric="board-task-completion-rate"]')?.textContent).toBe(
      '50.0%',
    );
  });

  it('gives every rendered number one of the two legal provenances', () => {
    render(<OverviewScene />);
    const nodes = metricNodes();
    expect(nodes.length).toBeGreaterThan(10);
    for (const node of nodes) {
      expect(['real', 'derived']).toContain(node.getAttribute('data-provenance'));
      expect(node.getAttribute('data-source')).toBeTruthy();
    }
  });

  it('renders the sample lists from the snapshot fields with their own provenance', () => {
    render(<OverviewScene />);
    expect(document.querySelector('[data-metric="leaderboard-message-count"]')?.textContent).toBe(
      '41',
    );
    expect(
      document.querySelector('[data-metric="leaderboard-completed-task-count"]')?.textContent,
    ).toBe('5');
    expect(
      document.querySelector('[data-metric="agent-activity-message-count"]')?.textContent,
    ).toBe('41');
    expect(document.querySelector('[data-metric="agent-activity-last-active"]')).toHaveAttribute(
      'data-provenance',
      'real',
    );
    expect(document.querySelector('[data-metric="recent-topic-last-message"]')).toHaveAttribute(
      'data-provenance',
      'real',
    );
    expect(document.querySelector('[data-metric="leaderboard-rank"]')).toHaveAttribute(
      'data-provenance',
      'derived',
    );
    expect(screen.getByText('M79 Overview 交付')).toBeInTheDocument();
  });

  it('links recent topics and sampled agents to their real detail destinations', () => {
    render(<OverviewScene />);

    // 话题行整行是链接，指向真实 topic.id。
    const topicLink = screen.getByRole('link', { name: '打开话题 M79 Overview 交付' });
    expect(topicLink).toHaveAttribute('href', '/topics/topic-1');
    expect(within(topicLink).getByText('M79 Overview 交付')).toBeInTheDocument();

    // Leaderboard 与 Activity 都用真实 agent id 生成实体深链；同一 Agent 出现两次即两条链接。
    const agentLinks = screen.getAllByRole('link', { name: '查看 星火 的实体详情' });
    expect(agentLinks).toHaveLength(2);
    for (const link of agentLinks) expect(link).toHaveAttribute('href', '/users?entity=agent-1');

    // 指标与出处仍在链接内部，没有被链接重构丢掉。
    const leaderboardLink = agentLinks.find((link) =>
      link.querySelector('[data-metric="leaderboard-message-count"]'),
    ) as HTMLElement;
    expect(within(leaderboardLink).getByText('41')).toHaveAttribute('data-provenance', 'real');
    expect(
      leaderboardLink.querySelector('[data-metric="leaderboard-activity-score"]'),
    ).toHaveAttribute('data-provenance', 'real');

    const activityLink = agentLinks.find((link) =>
      link.querySelector('[data-metric="agent-activity-message-count"]'),
    ) as HTMLElement;
    expect(
      activityLink.querySelector('[data-metric="agent-activity-last-active"]'),
    ).toHaveAttribute('data-provenance', 'real');
  });
});

describe('Overview 无数据态不渲染任何数字', () => {
  it('idle / loading 只渲染骨架，DOM 里没有带出处的数字', () => {
    mockedPlatform.__state.current = { status: 'loading' };
    render(<OverviewScene />);
    expect(metricNodes()).toHaveLength(0);
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: '协作网络总览' })).toBeInTheDocument();
  });

  it('部分端点失败时显示显式失败行而不是 0', () => {
    mockedPlatform.__state.current = {
      ...readyState,
      snapshot: {
        ...readyState.snapshot,
        leaderboard: null,
        failures: [
          {
            endpoint: 'leaderboard',
            kind: 'http',
            status: 500,
            message: 'leaderboard 端点返回 500',
          },
        ],
      },
    } as PlatformDataState;
    render(<OverviewScene />);
    expect(screen.getByText('部分端点未取到')).toBeInTheDocument();
    expect(screen.getByText('leaderboard 端点返回 500')).toBeInTheDocument();
    expect(document.querySelector('[data-metric="leaderboard-rank"]')).toBeNull();
  });
});

describe('Overview 权限与会话态', () => {
  it('adminRequired（403）给出管理员权限说明与真实下一步', () => {
    mockedPlatform.__state.current = { status: 'adminRequired', message: ADMIN_REQUIRED_MESSAGE };
    render(<OverviewScene />);
    expect(screen.getByText('需要管理员权限')).toBeInTheDocument();
    expect(screen.getByText(ADMIN_REQUIRED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText(/editor 登录后必然走到这里/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '浏览看板' })).toHaveAttribute('href', '/boards');
    expect(metricNodes()).toHaveLength(0);
  });

  it('authExpired（401）给出重新登录入口', () => {
    mockedPlatform.__state.current = { status: 'authExpired', message: AUTH_EXPIRED_MESSAGE };
    render(<OverviewScene />);
    expect(screen.getByText('请重新登录')).toBeInTheDocument();
    expect(screen.getByText(AUTH_EXPIRED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '去登录' })).toHaveAttribute('href', LOGIN_PATH);
    expect(metricNodes()).toHaveLength(0);
  });

  it('error 态提供可执行的重取动作', () => {
    mockedPlatform.__state.current = { status: 'error', message: '仪表盘取数未完成，请稍后重试。' };
    render(<OverviewScene />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新取数' })).toBeInTheDocument();
    expect(metricNodes()).toHaveLength(0);
  });
});
