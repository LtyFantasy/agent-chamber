import { TopicStatus } from '@agent-chamber/shared';
import {
  DASHBOARD_PATHS,
  fetchAgentActivity,
  fetchDashboardStats,
  fetchLeaderboard,
  fetchRecentTopics,
  parseDashboardStats,
  parseLeaderboard,
  parseRecentTopics,
} from '../src/lib/platform-api';
import { HttpError } from '../src/lib/http';

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

const stats = {
  totalAgents: 12,
  activeAgents: 7,
  totalTopics: 9,
  activeTopics: 5,
  totalTasks: 40,
  completedTasks: 31,
  totalMessages: 1000,
  totalBoards: 3,
  boardTaskCount: 25,
  boardCompletedTaskCount: 20,
  docSpaceCount: 2,
  docCount: 147,
};
const activity = [
  {
    agentId: 'a1',
    agentName: '薪火',
    messageCount: 5,
    taskCount: 2,
    lastActiveAt: '2026-11-15T08:00:00.000Z',
  },
];
const leaderboard = [
  {
    id: 'a1',
    name: '薪火',
    avatarUrl: null,
    messageCount: 5,
    completedTaskCount: 2,
    activityScore: 11,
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

function envelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: jest.fn(async () => ({ code: 200, message: 'success', data })),
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

it('reads all four admin endpoints through the single http owner', async () => {
  mockFetch
    .mockResolvedValueOnce(envelope(stats))
    .mockResolvedValueOnce(envelope(activity))
    .mockResolvedValueOnce(envelope(leaderboard))
    .mockResolvedValueOnce(envelope(topics));
  await expect(fetchDashboardStats('token')).resolves.toEqual(stats);
  await expect(fetchAgentActivity('token')).resolves.toEqual(activity);
  await expect(fetchLeaderboard('token')).resolves.toEqual(leaderboard);
  await expect(fetchRecentTopics('token')).resolves.toEqual(topics);
  expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
    `/api/v1${DASHBOARD_PATHS.stats}`,
    `/api/v1${DASHBOARD_PATHS.agentActivity}`,
    `/api/v1${DASHBOARD_PATHS.leaderboard}`,
    `/api/v1${DASHBOARD_PATHS.recentTopics}`,
  ]);
  for (const [, init] of mockFetch.mock.calls)
    expect(init.headers.Authorization).toBe('Bearer token');
});

it('keeps the admin-only 403 verbatim so the caller can tell permission from session loss', async () => {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status: 403,
    json: async () => ({ code: 40300, message: 'Forbidden resource' }),
  });
  const error = await fetchDashboardStats('editor-token').catch((cause) => cause);
  expect(error).toBeInstanceOf(HttpError);
  expect(error).toMatchObject({ kind: 'http', status: 403 });
});

it('rejects a stats payload with a missing or mistyped field instead of rendering it as 0', async () => {
  expect(() => parseDashboardStats({ ...stats, totalMessages: undefined })).toThrow(HttpError);
  expect(() => parseDashboardStats({ ...stats, docCount: '147' })).toThrow(HttpError);
  expect(() => parseDashboardStats({ ...stats, totalTasks: -1 })).toThrow(HttpError);
  expect(() => parseDashboardStats({ ...stats, activeAgents: 1.5 })).toThrow(HttpError);
  expect(() => parseDashboardStats(null)).toThrow(/stats 不是对象/);
  mockFetch.mockResolvedValueOnce(envelope({ ...stats, totalAgents: null }));
  await expect(fetchDashboardStats('token')).rejects.toMatchObject({ kind: 'invalid-response' });
});

it('accepts an empty lastActiveAt but rejects an unparseable timestamp', () => {
  expect(parseDashboardStats(stats).totalAgents).toBe(12);
  expect(() => parseLeaderboard([{ ...leaderboard[0], activityScore: null }])).toThrow(HttpError);
  expect(() => parseRecentTopics([{ ...topics[0], status: 'unknown-state' }])).toThrow(
    /不在 TopicStatus 闭集内/,
  );
  expect(() => parseRecentTopics([{ ...topics[0], updatedAt: 'yesterday' }])).toThrow(HttpError);
  expect(
    parseRecentTopics([{ ...topics[0], lastMessageAt: '2026-11-15T09:00:00.000Z' }])[0]
      .lastMessageAt,
  ).toBe('2026-11-15T09:00:00.000Z');
});

it('treats a non-array list payload as invalid instead of iterating over an object', async () => {
  mockFetch.mockResolvedValueOnce(envelope({ items: leaderboard }));
  await expect(fetchLeaderboard('token')).rejects.toMatchObject({ kind: 'invalid-response' });
  expect(() => parseLeaderboard([{ ...leaderboard[0], avatarUrl: 5 }])).toThrow(HttpError);
});

it('accepts the backend empty-string lastActiveAt for an agent that never acted', async () => {
  mockFetch.mockResolvedValueOnce(envelope([{ ...activity[0], lastActiveAt: '' }]));
  await expect(fetchAgentActivity('token')).resolves.toEqual([
    { ...activity[0], lastActiveAt: '' },
  ]);
});
