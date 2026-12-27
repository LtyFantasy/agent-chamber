import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '../src/ui';
import { SiteUpdateProvider } from '../src/components/SiteUpdateProvider';
import { httpReadRaw, httpRequest } from '../src/lib/http';
import {
  parseActivityPage, parseApiLogExport, parseApiLogPage, parseApiUsage, parseHealth, parseSystemPulse,
} from '../src/lib/ops-api';
import {
  activityState, activityTimeWindow, opsHref, parseOpsSearchParams, usageTimeWindow,
} from '../src/lib/ops-routes';
import OpsScene from '../src/scenes/ops/OpsScene';

jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: mockUser,
    ...mockAccess,
  }),
}));

jest.mock('next/navigation', () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
}));

jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
  httpReadRaw: jest.fn(),
}));

const request = jest.mocked(httpRequest);
const mockAccess = { getAccessToken: () => 'token', refreshAccessToken: jest.fn() };
const raw = jest.mocked(httpReadRaw);
const mockPush = jest.fn();
const mockReplace = jest.fn();
let currentParams = new URLSearchParams();
let mockUser: { id: string; name: string; role: string } = { id: 'admin-1', name: 'Admin', role: 'admin' };

const ISO = '2026-11-25T02:00:00.000Z';
const healthPayload = {
  status: 'ok', timestamp: ISO, uptime: 7_200, version: '9.9.9', commit: 'abc1234',
};
const overviewPayload = {
  generatedAt: ISO,
  // 圆桌字段：读取层必须丢弃，页面也不得渲染。
  runners: { total: 2, online: 1, offline: 1, items: [{ id: 'r1', name: 'runner-a' }] },
  seats: { total: 3, unbound: 1, byStatus: { active: 2 }, items: [{ id: 's1', label: 'seat-a' }] },
  injection: { latencySamples: 5, latencyAvgMs: 12, latencyMaxMs: 30, retryCount: 0, failCount: 0 },
  events: { total: 42, last24h: 7, latestEventAt: ISO, byTypeLast24h: [{ eventType: 'task.created', count: 4 }] },
  webhooks: { total: 9, pending: 1, success: 7, failed: 1, retrying: 1, successRate: 0.875, avgResponseTimeMs: 123 },
  sse: { activeConnections: 3 },
};
const activityItem = {
  id: 'log-1', action: 'update', entityType: 'task', entityId: 'task-1',
  actorId: 'actor-1', actorType: 'human', actorName: 'Ada', actorDeletedAt: null,
  ipAddress: '127.0.0.1', userAgent: 'jest', createdAt: ISO,
  oldData: { title: 'old' }, newData: { title: 'new' }, diff: { title: ['old', 'new'] }, source: 'api',
};
const activityPayload = {
  items: [activityItem], total: 2, page: 1, pageSize: 20, totalPages: 2,
  hasNext: true, hasPrev: false, scope: null,
};
const apiLogItem = {
  id: 'api-1', action: 'read', entityType: 'doc', entityId: 'doc-1',
  actorId: 'actor-1', actorType: 'human', ipAddress: '127.0.0.1', userAgent: 'jest', createdAt: ISO,
};
const apiLogPayload = {
  items: [apiLogItem], total: 1, page: 1, pageSize: 20, totalPages: 1,
  hasNext: false, hasPrev: false, todayCount: 5, uniqueActors: 2,
};
const usagePayload = {
  items: [
    { key: '/api/v1/tasks', callCount: 12, distinctActors: 3, avgLatencyMs: 8.4, maxLatencyMs: 30, errorRate: 0.0833 },
  ],
  meta: {
    windowFrom: ISO, windowTo: ISO, earliestBucketStart: ISO,
    dataCoverageDays: 12.5, groupBy: 'route', metric: null,
  },
};

function payloadFor(path: string): unknown {
  if (path.startsWith('/activity-logs')) return activityPayload;
  if (path.startsWith('/system/api-logs/export')) return { data: [apiLogItem], count: 1, exportedAt: ISO };
  if (path.startsWith('/system/api-logs')) return apiLogPayload;
  if (path.startsWith('/system/api-usage')) return usagePayload;
  if (path.startsWith('/system/overview')) return overviewPayload;
  if (path === '/system/update') return {
    currentVersion: '9.9.9', checkedAt: ISO, comparison: 'current', host: null,
    release: { version: '9.9.9', notes: '', url: 'https://github.com/LtyFantasy/agent-chamber/releases/tag/v9.9.9' },
  };
  if (path.startsWith('/admin/entities')) {
    return {
      items: [{ id: 'actor-1', kind: 'human', name: 'Ada', role: 'admin', status: 'active' }],
      total: 1, page: 1, pageSize: 8, totalPages: 1, hasNext: false, hasPrev: false,
      kindCounts: { all: 1, human: 1, agent: 0 },
    };
  }
  throw new Error(`unexpected path: ${path}`);
}

beforeEach(() => {
  currentParams = new URLSearchParams();
  mockUser = { id: 'admin-1', name: 'Admin', role: 'admin' };
  mockPush.mockReset();
  mockReplace.mockReset();
  request.mockReset();
  raw.mockReset();
  request.mockImplementation(async ({ path }) => payloadFor(path));
  raw.mockImplementation(async () => healthPayload);
});

function renderScene() {
  return render(
    <ToastProvider>
      <SiteUpdateProvider><OpsScene /></SiteUpdateProvider>
    </ToastProvider>,
  );
}

describe('ops payload parsers', () => {
  it('health 校验必填字段并允许缺省 version / commit', () => {
    expect(parseHealth(healthPayload)).toEqual({
      status: 'ok', timestamp: ISO, uptime: 7_200, version: '9.9.9', commit: 'abc1234',
    });
    expect(parseHealth({ ...healthPayload, version: undefined, commit: undefined }))
      .toMatchObject({ version: null, commit: null });
    expect(() => parseHealth({ ...healthPayload, uptime: -1 })).toThrow('uptime 不是非负整数');
  });

  it('system pulse 只投影非圆桌字段，runners / seats / injection 被丢弃', () => {
    const pulse = parseSystemPulse(overviewPayload);
    expect(Object.keys(pulse).sort()).toEqual(['events', 'generatedAt', 'sse', 'webhooks']);
    expect(pulse.webhooks.successRate).toBe(0.875);
    expect(pulse.sse.activeConnections).toBe(3);
  });

  it('webhook 的 null 保持 null（未知不是 0）', () => {
    const pulse = parseSystemPulse({
      ...overviewPayload,
      webhooks: { ...overviewPayload.webhooks, successRate: null, avgResponseTimeMs: null },
    });
    expect(pulse.webhooks.successRate).toBeNull();
    expect(pulse.webhooks.avgResponseTimeMs).toBeNull();
  });

  it('activity 保留 scope 回声；非 admin 缺 IP 字段投影为 undefined', () => {
    expect(parseActivityPage(activityPayload).scope).toBeNull();
    const { ipAddress: _ip, userAgent: _ua, ...withoutDisclosure } = activityItem;
    const restricted = parseActivityPage({
      ...activityPayload,
      scope: ['actor-1'],
      items: [withoutDisclosure],
    });
    expect(restricted.scope).toEqual(['actor-1']);
    expect(restricted.items[0].ipAddress).toBeUndefined();
    expect(restricted.items[0].userAgent).toBeUndefined();
  });

  it('api logs / export / usage 的契约字段被校验', () => {
    expect(parseApiLogPage(apiLogPayload).todayCount).toBe(5);
    expect(parseApiLogExport({ data: [apiLogItem], count: 1, exportedAt: ISO }).count).toBe(1);
    const usage = parseApiUsage(usagePayload);
    expect(usage.meta.metric).toBeNull();
    expect(usage.items[0].errorRate).toBe(0.0833);
    expect(() => parseApiUsage({ ...usagePayload, meta: { ...usagePayload.meta, groupBy: 'status' } }))
      .toThrow('groupBy 不在词表内');
  });
});

describe('ops URL state', () => {
  it('空查询回落到默认值，词表外取值被忽略', () => {
    const state = parseOpsSearchParams(new URLSearchParams('tab=nope&range=30d&groupBy=status&limit=999'));
    expect(state.tab).toBe('status');
    expect(state.activity.range).toBe('24h');
    expect(state.api.groupBy).toBe('route');
    expect(state.api.limit).toBe(20);
  });

  it('activity 过滤与两个独立分页都进 URL', () => {
    const state = parseOpsSearchParams(new URLSearchParams(
      'tab=activity&actorId=a1&actorName=Ada&entityType=task&action=update&page=2&logPage=3',
    ));
    expect(state.activity).toMatchObject({ actorId: 'a1', actorName: 'Ada', entityType: 'task', action: 'update', page: 2 });
    expect(state.api.logPage).toBe(3);
    const href = opsHref(state);
    expect(href).toContain('tab=activity');
    expect(href).toContain('page=2');
    expect(href).toContain('logPage=3');
  });

  it('时间窗物化为绝对区间：预设档用同一个 now，custom 解析本地时间', () => {
    const now = new Date('2026-11-25T12:00:00.000Z');
    expect(activityTimeWindow({ range: '1h', from: '', to: '' }, now))
      .toEqual({ from: '2026-11-25T11:00:00.000Z' });
    expect(activityTimeWindow({ range: 'custom', from: '2026-11-25T09:30', to: '' }, now).from)
      .toBe(new Date('2026-11-25T09:30').toISOString());
    expect(usageTimeWindow('7d', now)).toEqual({
      from: '2026-11-18T12:00:00.000Z', to: '2026-11-25T12:00:00.000Z',
    });
  });
});

describe('OpsScene', () => {
  it('admin：运行状态读取 health 与非圆桌脉冲，页面不出现圆桌字段', async () => {
    renderScene();
    expect(await screen.findByText('9.9.9')).toBeInTheDocument();
    expect(await screen.findByText('42')).toBeInTheDocument();
    expect(screen.getByText('87.5%')).toBeInTheDocument();
    expect(screen.queryByText(/圆桌/)).not.toBeInTheDocument();
    expect(screen.queryByText(/runner-a/)).not.toBeInTheDocument();
    expect(screen.queryByText(/seat-a/)).not.toBeInTheDocument();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/system/overview' }));
    expect(await screen.findByText('已是最新正式版')).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/system/update', method: 'GET' }));
  });

  it('非 admin：API 用量显示权限面板且不请求任何 API 端点', async () => {
    mockUser = { id: 'editor-1', name: 'Editor', role: 'editor' };
    currentParams = new URLSearchParams('tab=api');
    renderScene();
    expect(await screen.findByText(/仅管理员可查看 API 调用日志和 API\/MCP 用量/)).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it('非 admin：运行状态只读公开 health，不请求 overview', async () => {
    mockUser = { id: 'editor-1', name: 'Editor', role: 'editor' };
    renderScene();
    expect(await screen.findByText('9.9.9')).toBeInTheDocument();
    expect(screen.getByText(/仅对管理员开放/)).toBeInTheDocument();
    expect(screen.queryByText('检查更新')).toBeNull();
    await waitFor(() => expect(raw).toHaveBeenCalled());
    expect(request).not.toHaveBeenCalled();
  });

  it('活动日志：scope 徽章 + 行展开显示 diff，翻页写回 URL', async () => {
    currentParams = new URLSearchParams('tab=activity');
    renderScene();
    expect(await screen.findByText('全量可见（管理员）')).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /roundtable/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '展开详情' }));
    expect(screen.getByText('变更')).toBeInTheDocument();
    expect(screen.getAllByText(/"old"/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(mockReplace).toHaveBeenCalledWith(expect.stringContaining('page=2'), { scroll: false });
  });

  it('API 用量：聚合表渲染 Top-N 并提示不是全量', async () => {
    currentParams = new URLSearchParams('tab=api');
    renderScene();
    expect(await screen.findByText('/api/v1/tasks')).toBeInTheDocument();
    expect(screen.getByText(/仅显示排名前 20 的键/)).toBeInTheDocument();
    expect(screen.getByText(/数据覆盖 12.5 天/)).toBeInTheDocument();
  });

  it('Tab 切换走 push（位置语义）', () => {
    renderScene();
    fireEvent.click(screen.getByRole('tab', { name: '活动日志' }));
    expect(mockPush).toHaveBeenCalledWith(expect.stringContaining('tab=activity'), { scroll: false });
  });
});

describe('ops state helpers', () => {
  it('过滤变化把页码重置到 1', () => {
    const state = parseOpsSearchParams(new URLSearchParams('tab=activity&page=3'));
    expect(activityState(state, { entityType: 'task', page: 1 }).activity).toMatchObject({ entityType: 'task', page: 1 });
  });
});
