/**
 * monitoring/page.test.tsx — 系统监控页渲染测试
 *
 * 覆盖：关注带、历史圆桌数据隐藏、webhook
 * 空态（无投递 → No deliveries yet 而非 0%）、事件总线区块渲染。
 * 文案断言用 en.json 快照。
 */

import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MonitoringPage from './page';
import { Api } from '@/lib/api';
import type { SystemOverview } from '@/types';

/** monitoring 命名空间的英语文案快照（同 en.json） */
const messages: Record<string, string> = {
  'monitoring.title': 'System Monitoring',
  'monitoring.description': 'View platform API audit logs and system status',
  'monitoring.exportLogs': 'Export Logs',
  'monitoring.todayCount': "Today's Operations",
  'monitoring.totalCount': 'Total Records',
  'monitoring.uniqueActors': 'Unique Actors',
  'monitoring.apiLogs': 'API Logs',
  'monitoring.noLogs': 'No logs',
  'monitoring.noLogsDesc': 'API call logs will appear here',
  'monitoring.attention.allClear': 'All systems normal',
  'monitoring.attention.needsAttention': 'Needs attention',
  'monitoring.attention.runnersOffline': '{count} runner(s) offline',
  'monitoring.attention.seatsBacklog': '{count} seat(s) with unconsumed messages',
  'monitoring.attention.webhookIssues': '{count} deliveries failed/retrying',
  'monitoring.system.title': 'System Info',
  'monitoring.system.version': 'Version',
  'monitoring.system.commit': 'Commit',
  'monitoring.system.uptime': 'Uptime',
  'monitoring.system.generatedAt': 'Data as of',
  'monitoring.roundtable.runners': 'Runners',
  'monitoring.roundtable.seats': 'Seats',
  'monitoring.roundtable.online': 'online',
  'monitoring.roundtable.noRunners': 'No runners registered',
  'monitoring.roundtable.noSeats': 'No seats',
  'monitoring.roundtable.seatCount': '{count} seat(s)',
  'monitoring.roundtable.neverSeen': 'never seen',
  'monitoring.roundtable.unbound': '{count} unbound',
  'monitoring.roundtable.unboundBadge': 'unbound',
  'monitoring.roundtable.backlog': '{count} unconsumed',
  'monitoring.roundtable.backlogUnknown': 'Unknown',
  'monitoring.roundtable.injection': 'Injection Pipeline',
  'monitoring.roundtable.latencyAvg': 'Avg injection latency',
  'monitoring.roundtable.latencyMax': 'Max injection latency',
  'monitoring.roundtable.latencySamples': '{count} sample(s)',
  'monitoring.roundtable.noSamples': 'Samples collected since this version',
  'monitoring.roundtable.retryCount': 'Send retries (total)',
  'monitoring.roundtable.failCount': 'Injection failures (total)',
  'monitoring.pipeline.events': 'Event Bus',
  'monitoring.pipeline.webhooks': 'Webhook Deliveries',
  'monitoring.pipeline.last24h': 'Events in last 24h',
  'monitoring.pipeline.total': 'Total events',
  'monitoring.pipeline.latestEvent': 'Latest event',
  'monitoring.pipeline.noEvents': 'No events',
  'monitoring.pipeline.successRate': 'Delivery success rate',
  'monitoring.pipeline.avgLatency': 'Avg latency',
  'monitoring.pipeline.failed': 'Failed',
  'monitoring.pipeline.retrying': 'Retrying',
  'monitoring.pipeline.noDeliveries': 'No deliveries yet',
  'monitoring.pipeline.sse': 'SSE Push',
  'monitoring.pipeline.activeConnections': 'Active connections',
  'monitoring.pipeline.sseDesc': 'In-process gauge of /events/stream',
};

jest.mock('next-intl', () => ({
  // 组件新增 useLocale 依赖（formatRelativeTime/formatDate locale 下传），mock 固定 en
  useLocale: () => 'en',
  useTranslations: (ns?: string) => (key: string, params?: Record<string, string | number>) => {
    const fullKey = ns ? `${ns}.${key}` : key;
    let text = messages[fullKey] ?? fullKey;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.split(`{${k}}`).join(String(v));
      }
    }
    return text;
  },
}));

jest.mock('@/lib/api', () => ({
  Api: {
    monitoring: {
      getOverview: jest.fn(),
      getHealth: jest.fn(),
      getApiLogs: jest.fn(),
      exportApiLogs: jest.fn(),
    },
  },
  // 值域常量（与 api.ts 单源一致；runner 状态 badge 消费）
  RUNNER_STATUS: { ONLINE: 'online', OFFLINE: 'offline' },
}));

const mockApi = Api.monitoring as jest.Mocked<typeof Api.monitoring>;

function makeOverview(overrides: Partial<SystemOverview> = {}): SystemOverview {
  return {
    generatedAt: '2026-08-15T09:00:00.000Z',
    events: {
      total: 100,
      last24h: 12,
      latestEventAt: '2026-08-15T08:59:30.000Z',
      byTypeLast24h: [{ eventType: 'message.created', count: 10 }],
    },
    webhooks: {
      total: 0,
      pending: 0,
      success: 0,
      failed: 0,
      retrying: 0,
      successRate: null,
      avgResponseTimeMs: null,
    },
    sse: { activeConnections: 0 },
    ...overrides,
  };
}

function renderPage(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MonitoringPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockApi.getHealth.mockResolvedValue({
    status: 'ok',
    timestamp: '2026-08-15T09:00:00.000Z',
    uptime: 90061,
    version: '1.52.0-dev',
    commit: '44fa9e3',
  });
  mockApi.getApiLogs.mockResolvedValue({
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 0,
    hasNext: false,
    hasPrev: false,
    // 后端全量聚合值（ce579dda）：取与页面其他数字不撞车的值以便断言
    todayCount: 42,
    uniqueActors: 17,
  });
});

describe('MonitoringPage', () => {
  it('shows healthy status with no runner, seat or injection data', async () => {
    mockApi.getOverview.mockResolvedValue(makeOverview());

    renderPage();

    await waitFor(() => expect(screen.getByText('All systems normal')).toBeInTheDocument());
    expect(screen.queryByText('Runners')).not.toBeInTheDocument();
    expect(screen.queryByText('Seats')).not.toBeInTheDocument();
    expect(screen.getByText('Event Bus')).toBeInTheDocument();
    expect(screen.getByText('Webhook Deliveries')).toBeInTheDocument();
    // 无 webhook 投递 → 空态文案而非 0%
    expect(screen.getByText('No deliveries yet')).toBeInTheDocument();
    // 系统信息（version/commit 来自 /health）
    await waitFor(() => expect(screen.getByText('1.52.0-dev')).toBeInTheDocument());
    expect(screen.getByText('44fa9e3')).toBeInTheDocument();
  });

  it('renders stat cards from backend aggregates (not client-side page filtering)', async () => {
    mockApi.getOverview.mockResolvedValue(makeOverview());

    renderPage();

    // todayCount=42 / uniqueActors=17 来自后端聚合 mock（items 为空，
    // 若按旧客户端过滤逻辑算会显示 0，据此可区分新旧实现）
    await waitFor(() => expect(screen.getByText('42')).toBeInTheDocument());
    expect(screen.getByText('17')).toBeInTheDocument();
    expect(screen.getByText("Today's Operations")).toBeInTheDocument();
    expect(screen.getByText('Unique Actors')).toBeInTheDocument();
  });

  it('reports webhook issues and ignores legacy offline runners and backlogged seats', async () => {
    const overview = makeOverview({
      runners: {
        total: 2,
        online: 1,
        offline: 1,
        items: [
          {
            id: 'r1',
            name: 'prod-kimi',
            status: 'online',
            version: null,
            lastSeenAt: null,
            seatCount: 1,
          },
          {
            id: 'r2',
            name: 'dead-runner',
            status: 'offline',
            version: null,
            lastSeenAt: null,
            seatCount: 0,
          },
        ],
      },
      seats: {
        total: 1,
        unbound: 0,
        byStatus: { active: 1 },
        items: [
          {
            id: 's1',
            label: 'kimi-1',
            vendor: 'kimi',
            status: 'active',
            topicId: 't1',
            runnerId: 'r1',
            backlogEstimate: 3,
          },
        ],
      },
      webhooks: {
        total: 10,
        pending: 2,
        success: 7,
        failed: 1,
        retrying: 1,
        successRate: 0.875,
        avgResponseTimeMs: 123,
      },
    });
    mockApi.getOverview.mockResolvedValue(overview);

    renderPage();

    await waitFor(() => expect(screen.getByText('Needs attention')).toBeInTheDocument());
    expect(screen.queryByText('1 runner(s) offline')).not.toBeInTheDocument();
    expect(screen.queryByText('1 seat(s) with unconsumed messages')).not.toBeInTheDocument();
    // failed 1 + retrying 1 = 2
    expect(screen.getByText('2 deliveries failed/retrying')).toBeInTheDocument();
    // webhook 成功率与耗时
    expect(screen.getByText('87.5%')).toBeInTheDocument();
    expect(screen.getByText('123ms')).toBeInTheDocument();
  });

  it('renders without overview (request pending/failed) and keeps api-logs section', async () => {
    mockApi.getOverview.mockRejectedValue(new Error('network'));

    renderPage();

    // 原有 api-logs 区块不受影响
    await waitFor(() => expect(screen.getByText('API Logs')).toBeInTheDocument());
    expect(await screen.findByText('No logs')).toBeInTheDocument();
    expect(screen.queryByText('All systems normal')).not.toBeInTheDocument();
  });

  it('renders SSE without an injection panel', async () => {
    mockApi.getOverview.mockResolvedValue(makeOverview());

    renderPage();

    // SSE 推送卡片：连接数渲染（组合文案 = 标签 + 进程内 gauge 说明；
    // 裸数字 0 与 statCards 的 0 撞车，故用组合文本断言）
    expect(await screen.findByText('SSE Push')).toBeInTheDocument();
    expect(screen.queryByText('Injection Pipeline')).not.toBeInTheDocument();
    expect(
      screen.getByText('Active connections · In-process gauge of /events/stream'),
    ).toBeInTheDocument();
  });

  it('ignores legacy injection data and keeps SSE counts visible', async () => {
    mockApi.getOverview.mockResolvedValue(
      makeOverview({
        injection: {
          latencySamples: 3,
          latencyAvgMs: 1234,
          latencyMaxMs: 1500,
          // 取值避开页面其他裸数字（statCards 42/0/17、events 12/100 等）以免 getByText 歧义
          retryCount: 7,
          failCount: 3,
        },
        sse: { activeConnections: 5 },
      }),
    );

    renderPage();

    expect(await screen.findByText('SSE Push')).toBeInTheDocument();
    expect(screen.queryByText('1234ms')).not.toBeInTheDocument();
    expect(screen.queryByText('Injection Pipeline')).not.toBeInTheDocument();
    // SSE 连接数渲染
    expect(screen.getByText('5')).toBeInTheDocument();
  });
});

it('log first error is not an empty log and local retry restores it', async () => {
  mockApi.getApiLogs.mockRejectedValue(new Error('Network Error'));
  renderPage();
  const retry = await screen.findByRole('button', { name: 'common.retry' });
  expect(screen.queryByText('No logs')).not.toBeInTheDocument();
  mockApi.getApiLogs.mockResolvedValue({
    items: [],
    page: 1,
    pageSize: 20,
    totalPages: 0,
    total: 0,
    hasPrev: false,
    hasNext: false,
    todayCount: 0,
    uniqueActors: 0,
  });
  fireEvent.click(retry);
  expect(await screen.findByText('No logs')).toBeInTheDocument();
});
it('page-two failure never relabels page-one logs, and retry stays on page two', async () => {
  const first = {
    items: [
      {
        id: 'log-1',
        action: 'First page action',
        entityType: 'task',
        entityId: 'task-1',
        actorId: null,
        actorType: null,
        ipAddress: null,
        userAgent: null,
        createdAt: '2026-10-26',
      },
    ],
    page: 1,
    pageSize: 20,
    totalPages: 2,
    total: 21,
    hasPrev: false,
    hasNext: true,
    todayCount: 21,
    uniqueActors: 1,
  };
  mockApi.getApiLogs.mockResolvedValue(first);
  renderPage();
  await screen.findByText('First page action');
  mockApi.getApiLogs.mockRejectedValue(new Error('Network Error'));
  fireEvent.click(screen.getByRole('button', { name: 'monitoring.nextPage' }));
  const retry = await screen.findByRole('button', { name: 'common.retry' });
  expect(screen.queryByText('First page action')).not.toBeInTheDocument();
  mockApi.getApiLogs.mockResolvedValue({
    ...first,
    items: [],
    page: 2,
    hasNext: false,
    hasPrev: true,
  });
  fireEvent.click(retry);
  await screen.findByText('No logs');
  expect(mockApi.getApiLogs).toHaveBeenLastCalledWith({ page: 2, pageSize: 20 });
});
it('cached empty logs remain an empty success with refresh feedback', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderPage(client);
  await screen.findByText('No logs');
  mockApi.getApiLogs.mockRejectedValue(new Error('Network Error'));
  await act(async () => {
    await client.refetchQueries({ queryKey: ['monitoring', 'logs'] });
  });
  expect(await screen.findByRole('status')).toHaveTextContent('common.refreshFailed');
  expect(screen.getByText('No logs')).toBeInTheDocument();
});
