import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '../src/ui';
import { HttpError, httpRequest } from '../src/lib/http';
import { buildActivityQuery, parseActivityLogPage } from '../src/lib/audit-api';
import {
  localDateTimeToIso, parseLogsQuery, resolveTimeRange, serializeLogsQuery,
} from '../src/lib/logs-routes';
import LogsScene from '../src/scenes/logs/LogsScene';

/** 引用必须稳定：真实 AuthProvider 用 useCallback 包这两个函数，effect 依赖它们。 */
const mockAccess = {
  getAccessToken: () => 'token',
  refreshAccessToken: jest.fn(),
};
let mockRole: 'admin' | 'editor' = 'admin';

jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'u1', email: 'ada@example.com', name: 'Ada', role: mockRole, avatar: null },
    ...mockAccess,
  }),
}));

let currentParams = new URLSearchParams();
const mockReplace = jest.fn();

jest.mock('next/navigation', () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
}));

jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const request = jest.mocked(httpRequest);
const ISO = '2026-11-27T02:00:00.000Z';

const adminLog = {
  id: 'l1', action: 'update', entityType: 'task', entityId: 'abcdef01-2345-4678-89ab-cdef01234567',
  actorId: 'u9', actorType: 'human', actorName: 'Ada', actorDeletedAt: null,
  ipAddress: '10.0.0.1', userAgent: 'jest', createdAt: ISO,
  oldData: { status: 'todo' }, newData: { status: 'done' }, diff: null, source: 'api',
};

/** 非 admin 响应：服务端剔除 ipAddress / userAgent（决策 7）。 */
const scopedLog = { ...adminLog, id: 'l2' };
delete (scopedLog as Record<string, unknown>).ipAddress;
delete (scopedLog as Record<string, unknown>).userAgent;

function envelope(items: unknown[], scope: string[] | null, extra: Record<string, unknown> = {}) {
  return { items, total: items.length, page: 1, pageSize: 20, totalPages: 1, hasNext: false, hasPrev: false, scope, ...extra };
}

function renderScene() {
  return render(<LogsScene />, { wrapper: ({ children }) => <ToastProvider>{children}</ToastProvider> });
}

beforeEach(() => {
  currentParams = new URLSearchParams();
  mockRole = 'admin';
  mockReplace.mockReset();
  request.mockReset();
});

describe('logs url state', () => {
  it('falls back to the 24h default instead of an unbounded window', () => {
    const state = parseLogsQuery('');
    expect(state.preset).toBe('24h');
    expect(state.page).toBe(1);
    expect(state.actorId).toBeUndefined();
  });

  it('drops malformed values rather than passing them to the endpoint', () => {
    const state = parseLogsQuery(new URLSearchParams({
      actorId: 'not-a-uuid', entityType: 'BAD TYPE', action: 'DROP TABLE', preset: 'forever', page: '-3',
    }));
    expect(state.actorId).toBeUndefined();
    expect(state.entityType).toBeUndefined();
    expect(state.action).toBeUndefined();
    expect(state.preset).toBe('24h');
    expect(state.page).toBe(1);
  });

  it('keeps custom datetimes only under the custom preset', () => {
    const custom = parseLogsQuery('preset=custom&from=2026-11-01T00:00&to=2026-11-02T12:30');
    expect(custom.from).toBe('2026-11-01T00:00');
    expect(custom.to).toBe('2026-11-02T12:30');

    const preset = parseLogsQuery('preset=7d&from=2026-11-01T00:00');
    expect(preset.from).toBeUndefined();
  });

  it('omits defaults when serializing so the URL stays canonical', () => {
    expect(serializeLogsQuery({ preset: '24h', page: 1 })).toBe('');
    expect(serializeLogsQuery({ preset: '7d', page: 3, entityType: 'task' })).toBe('entityType=task&preset=7d&page=3');
  });

  it('derives a lower bound only for presets, and a local-time window for custom', () => {
    const now = Date.parse('2026-11-27T12:00:00.000Z');
    expect(resolveTimeRange({ preset: '1h', page: 1 }, now)).toEqual({ from: '2026-11-27T11:00:00.000Z' });
    expect(resolveTimeRange({ preset: '24h', page: 1 }, now)).toEqual({ from: '2026-11-26T12:00:00.000Z' });

    const local = localDateTimeToIso('2026-11-27T08:30');
    expect(local).toBe(new Date('2026-11-27T08:30').toISOString());
    expect(localDateTimeToIso('not-a-time')).toBeUndefined();
  });
});

describe('activity log contract', () => {
  it('accepts a scoped response whose ip/userAgent fields were stripped', () => {
    const parsed = parseActivityLogPage(envelope([scopedLog], ['u1']));
    expect(parsed.items[0].ipAddress).toBeNull();
    expect(parsed.items[0].userAgent).toBeNull();
    expect(parsed.scope).toEqual(['u1']);
  });

  it('requires an explicit scope echo', () => {
    const withoutScope = envelope([adminLog], null);
    delete (withoutScope as Record<string, unknown>).scope;
    expect(() => parseActivityLogPage(withoutScope)).toThrow(/scope/);
  });

  it('rejects a non-object payload snapshot', () => {
    expect(() => parseActivityLogPage(envelope([{ ...adminLog, newData: 'oops' }], null))).toThrow(/newData/);
  });

  it('omits empty filters and pins the page size', () => {
    const query = buildActivityQuery({ page: 0, from: '2026-11-27T00:00:00.000Z' });
    expect(query).toEqual({ from: '2026-11-27T00:00:00.000Z', page: 1, pageSize: 20 });
    expect(buildActivityQuery({ page: 2, entityType: 'task' })).toEqual({ entityType: 'task', page: 2, pageSize: 20 });
  });
});

describe('logs scene', () => {
  it('renders a row per entry and distinguishes the system actor', async () => {
    request.mockResolvedValue(envelope([
      adminLog,
      { ...adminLog, id: 'l3', actorId: null, actorName: null, entityType: 'doc', entityId: 'ffffffff-2345-4678-89ab-cdef01234567' },
    ], null));
    renderScene();
    await screen.findByText('Ada');
    expect(screen.getByText('系统')).toBeInTheDocument();
    expect(screen.getByText('任务 · abcdef01')).toBeInTheDocument();
    expect(screen.getByText('文档 · ffffffff')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '看板成员' })).toHaveValue('board_member');
    expect(screen.getByRole('option', { name: '重置 API 密钥' })).toHaveValue('reset_api_key');
    expect(document.querySelector('option[value^="roundtable_"]')).toBeNull();
  });

  it('shows the orphan actor copy instead of a blank cell', async () => {
    request.mockResolvedValue(envelope([{ ...adminLog, actorName: null }], ['u1']));
    renderScene();
    expect(await screen.findByText('未知操作者')).toBeInTheDocument();
  });

  it('renders the IP column for admins even when a row carries no IP value', async () => {
    // 服务端契约是「非 admin 响应剔除字段」，所以 admin 的列存在性由身份决定，不由值决定：
    // 若按值判断，admin 遇到全为 null 的页会永久隐藏整列，正好掩盖契约是否生效。
    request.mockResolvedValue(envelope([{ ...adminLog, ipAddress: null }], null));
    renderScene();
    await screen.findByText('Ada');
    expect(screen.getByText('IP')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('hides the IP column for non-admins whose payload was stripped', async () => {
    mockRole = 'editor';
    request.mockResolvedValue(envelope([scopedLog], ['u1']));
    renderScene();
    await screen.findByText('Ada');
    expect(screen.queryByText('IP')).not.toBeInTheDocument();
  });

  it('expands a row into its payload snapshots', async () => {
    request.mockResolvedValue(envelope([adminLog], null));
    renderScene();
    const row = await screen.findByRole('button', { name: /Ada/ });
    fireEvent.click(row);
    expect(await screen.findByText('变更后')).toBeInTheDocument();
    expect(screen.getByText(/"status": "done"/)).toBeInTheDocument();
  });

  it('writes the preset into the URL and resets to page 1', async () => {
    currentParams = new URLSearchParams('page=3');
    request.mockResolvedValue(envelope([adminLog], null));
    renderScene();
    await screen.findByText('Ada');
    fireEvent.click(screen.getByRole('button', { name: '7 天' }));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/logs?preset=7d', { scroll: false }));
  });

  it('surfaces the restricted scope banner for narrowed queries', async () => {
    mockRole = 'editor';
    request.mockResolvedValue(envelope([scopedLog], ['u1']));
    renderScene();
    expect(await screen.findByText(/被服务端收窄到 1 个操作者/)).toBeInTheDocument();
  });

  it('keeps the empty state actionable', async () => {
    request.mockResolvedValue(envelope([], null));
    renderScene();
    expect(await screen.findByText(/这个时间窗内没有记录/)).toBeInTheDocument();
  });

  it('reports a contract failure instead of rendering an empty table', async () => {
    request.mockRejectedValue(new HttpError('invalid-response', '活动日志接口返回的载荷不可信：scope 缺失'));
    renderScene();
    expect(await screen.findByText(/scope 缺失/)).toBeInTheDocument();
  });
});
