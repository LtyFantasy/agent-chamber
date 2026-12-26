import { TopicStatus } from '@agent-chamber/shared';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpError } from '../src/lib/http';
import { usePlatformData, type PlatformDataState } from '../src/lib/use-platform-data';
import {
  fetchAgentActivity,
  fetchDashboardStats,
  fetchLeaderboard,
  fetchRecentTopics,
} from '../src/lib/platform-api';

/** 假 AuthProvider：只提供数据层真正要用的四个值，登录状态机不在本测试范围。 */
const mockAuth = {
  status: 'authenticated' as string,
  user: { id: 'user-1' },
  getAccessToken: jest.fn((): string | null => 'token-1'),
  refreshAccessToken: jest.fn(async (_signal?: AbortSignal): Promise<string | null> => 'token-2'),
};

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('../src/lib/platform-api', () => ({
  ...jest.requireActual('../src/lib/platform-api'),
  fetchDashboardStats: jest.fn(),
  fetchAgentActivity: jest.fn(),
  fetchLeaderboard: jest.fn(),
  fetchRecentTopics: jest.fn(),
}));

const statsMock = fetchDashboardStats as jest.MockedFunction<typeof fetchDashboardStats>;
const activityMock = fetchAgentActivity as jest.MockedFunction<typeof fetchAgentActivity>;
const leaderboardMock = fetchLeaderboard as jest.MockedFunction<typeof fetchLeaderboard>;
const topicsMock = fetchRecentTopics as jest.MockedFunction<typeof fetchRecentTopics>;

const stats = {
  totalAgents: 4,
  activeAgents: 2,
  totalTopics: 3,
  activeTopics: 1,
  totalTasks: 6,
  completedTasks: 3,
  totalMessages: 40,
  totalBoards: 1,
  boardTaskCount: 5,
  boardCompletedTaskCount: 2,
  docSpaceCount: 1,
  docCount: 9,
};
const activity = [
  {
    agentId: 'a1',
    agentName: '薪火',
    messageCount: 2,
    taskCount: 1,
    lastActiveAt: '2026-11-15T08:00:00.000Z',
  },
];
const leaderboard = [
  {
    id: 'a1',
    name: '薪火',
    avatarUrl: null,
    messageCount: 2,
    completedTaskCount: 1,
    activityScore: 5,
  },
];
const topics = [
  {
    id: 't1',
    title: '协作现场',
    status: TopicStatus.ACTIVE,
    lastMessageAt: null,
    updatedAt: '2026-11-15T08:00:00.000Z',
  },
];

const unauthorized = new HttpError('http', 'Token expired', 401, 40101);

/** 四个读取器同时成功/同时失败，模拟它们共享同一 guard 的真实行为。 */
function resolveAll() {
  statsMock.mockResolvedValue(stats);
  activityMock.mockResolvedValue(activity);
  leaderboardMock.mockResolvedValue(leaderboard);
  topicsMock.mockResolvedValue(topics);
}
function rejectAll(error: Error) {
  statsMock.mockRejectedValue(error);
  activityMock.mockRejectedValue(error);
  leaderboardMock.mockRejectedValue(error);
  topicsMock.mockRejectedValue(error);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
function ready(result: { current: { state: PlatformDataState } }) {
  const state = result.current.state;
  if (state.status !== 'ready') throw new Error(`expected ready, got ${state.status}`);
  return state;
}

beforeEach(() => {
  mockAuth.status = 'authenticated';
  mockAuth.getAccessToken.mockReset().mockReturnValue('token-1');
  mockAuth.refreshAccessToken.mockReset().mockResolvedValue('token-2');
  statsMock.mockReset();
  activityMock.mockReset();
  leaderboardMock.mockReset();
  topicsMock.mockReset();
});

it('stays idle and never touches the network while the session is not authenticated', async () => {
  mockAuth.status = 'anonymous';
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('idle'));
  expect(statsMock).not.toHaveBeenCalled();
  expect(activityMock).not.toHaveBeenCalled();
});

it('loads all four endpoints in parallel and exposes the validated snapshot plus indicators', async () => {
  resolveAll();
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  const state = ready(result);
  expect(state.snapshot).toEqual({
    stats,
    agentActivity: activity,
    leaderboard,
    recentTopics: topics,
    failures: [],
  });
  expect(state.indicators.length).toBeGreaterThan(0);
  expect(
    state.indicators.every(
      (indicator) => indicator.provenance === 'real' || indicator.provenance === 'derived',
    ),
  ).toBe(true);
  for (const mock of [statsMock, activityMock, leaderboardMock, topicsMock]) {
    expect(mock).toHaveBeenCalledWith('token-1', expect.any(AbortSignal));
  }
});

it('treats 403 as the editor path: admin-required with a visible reason, never an empty success', async () => {
  rejectAll(new HttpError('http', 'Forbidden resource', 403, 40300));
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('adminRequired'));
  const state = result.current.state;
  if (state.status !== 'adminRequired') throw new Error('unreachable');
  expect(state.message).toContain('管理员');
  expect(mockAuth.refreshAccessToken).not.toHaveBeenCalled();
});

it('refreshes exactly once on 401 and retries once with the rotated token', async () => {
  statsMock.mockRejectedValueOnce(unauthorized).mockResolvedValue(stats);
  activityMock.mockRejectedValueOnce(unauthorized).mockResolvedValue(activity);
  leaderboardMock.mockRejectedValueOnce(unauthorized).mockResolvedValue(leaderboard);
  topicsMock.mockRejectedValueOnce(unauthorized).mockResolvedValue(topics);
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  expect(mockAuth.refreshAccessToken).toHaveBeenCalledTimes(1);
  expect(statsMock).toHaveBeenCalledTimes(2);
  expect(statsMock).toHaveBeenLastCalledWith('token-2', expect.any(AbortSignal));
  expect(ready(result).snapshot.stats).toEqual(stats);
});

it('never retries a second time: a 401 after the refresh attempt is auth-expired', async () => {
  rejectAll(unauthorized);
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('authExpired'));
  const state = result.current.state;
  if (state.status !== 'authExpired') throw new Error('unreachable');
  expect(state.message).toContain('重新登录');
  expect(mockAuth.refreshAccessToken).toHaveBeenCalledTimes(1);
  expect(statsMock).toHaveBeenCalledTimes(2);
});

it('goes auth-expired without a retry when the refresh yields no token', async () => {
  rejectAll(unauthorized);
  mockAuth.refreshAccessToken.mockResolvedValue(null);
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('authExpired'));
  expect(statsMock).toHaveBeenCalledTimes(1);
});

it('reports a transport failure during the refresh as an explicit error, not as an expiry', async () => {
  rejectAll(unauthorized);
  mockAuth.refreshAccessToken.mockRejectedValue(new HttpError('network', '无法连接'));
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('error'));
  const state = result.current.state;
  if (state.status !== 'error') throw new Error('unreachable');
  expect(state.message).toContain('无法连接');
  expect(statsMock).toHaveBeenCalledTimes(1);
});

it('surfaces a partial failure explicitly instead of collapsing it into a zero', async () => {
  resolveAll();
  leaderboardMock.mockRejectedValue(new HttpError('timeout', '超时'));
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  const state = ready(result);
  expect(state.snapshot.leaderboard).toBeNull();
  expect(state.snapshot.stats).toEqual(stats);
  expect(state.snapshot.failures).toEqual([
    { endpoint: 'leaderboard', kind: 'timeout', status: undefined, message: '超时' },
  ]);
  expect(state.indicators.some((indicator) => indicator.id === 'leaderboard-sample')).toBe(false);
});

it('aborts the in-flight requests on unmount and keeps the stale response out of state', async () => {
  const pending = deferred<typeof stats>();
  statsMock.mockReturnValue(pending.promise);
  activityMock.mockReturnValue(new Promise(() => {}));
  leaderboardMock.mockReturnValue(new Promise(() => {}));
  topicsMock.mockReturnValue(new Promise(() => {}));
  const { result, unmount } = renderHook(() => usePlatformData());
  await waitFor(() => expect(statsMock).toHaveBeenCalledTimes(1));
  const signal = statsMock.mock.calls[0][1] as AbortSignal;
  expect(signal.aborted).toBe(false);
  unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => {
    pending.resolve(stats);
  });
  expect(result.current.state.status).toBe('loading');
});

it('refuses to fetch without a token and says why', async () => {
  mockAuth.getAccessToken.mockReturnValue(null);
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('error'));
  const state = result.current.state;
  if (state.status !== 'error') throw new Error('unreachable');
  expect(state.message).toContain('访问令牌');
  expect(statsMock).not.toHaveBeenCalled();
});

it('reload() re-runs the whole orchestration', async () => {
  resolveAll();
  const { result } = renderHook(() => usePlatformData());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  act(() => {
    result.current.reload();
  });
  await waitFor(() => expect(statsMock).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
});
