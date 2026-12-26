import { TopicStatus } from '@agent-chamber/shared';
import {
  buildOverviewMetrics,
  findIndicator,
  LIST_ENDPOINT_LIMITS,
  OVERVIEW_PROVENANCES,
} from '../src/lib/overview-metrics';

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
  {
    agentId: 'a2',
    agentName: '远山',
    messageCount: 1,
    taskCount: 0,
    lastActiveAt: '2026-11-15T07:00:00.000Z',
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

function build(overrides: Partial<Parameters<typeof buildOverviewMetrics>[0]> = {}) {
  return buildOverviewMetrics({
    stats,
    agentActivity: activity,
    leaderboard,
    recentTopics: topics,
    ...overrides,
  });
}

/**
 * 允许出现在 Overview 上的指标 id 白名单。新增任何指标都必须先改这里，
 * 目的是让「页面多出一个数字」永远伴随一次显式评审，而不是悄悄上线。
 */
const EXPECTED_IDS = [
  'total-agents',
  'active-agents',
  'total-topics',
  'active-topics',
  'total-tasks',
  'completed-tasks',
  'total-messages',
  'total-boards',
  'board-task-count',
  'board-completed-task-count',
  'doc-space-count',
  'doc-count',
  'agent-active-rate',
  'topic-active-rate',
  'task-completion-rate',
  'board-task-completion-rate',
  'open-tasks',
  'messages-per-agent',
  'agent-activity-sample',
  'leaderboard-sample',
  'recent-topic-sample',
];

it('emits exactly the whitelisted indicators, in page reading order', () => {
  expect(build().map((indicator) => indicator.id)).toEqual(EXPECTED_IDS);
});

it('labels every indicator with a real or derived provenance and a non-empty source', () => {
  for (const indicator of build()) {
    expect(OVERVIEW_PROVENANCES).toContain(indicator.provenance);
    expect(indicator.source.trim()).not.toBe('');
    expect(indicator.label.trim()).not.toBe('');
  }
});

it('maps real indicators straight onto the backend stats fields', () => {
  const indicators = build();
  expect(findIndicator(indicators, 'total-agents')).toMatchObject({
    value: 4,
    provenance: 'real',
    source: 'stats.totalAgents',
  });
  expect(findIndicator(indicators, 'total-messages')).toMatchObject({
    value: 40,
    provenance: 'real',
    source: 'stats.totalMessages',
  });
  expect(findIndicator(indicators, 'doc-count')).toMatchObject({
    value: 9,
    provenance: 'real',
    source: 'stats.docCount',
  });
});

it('states the formula for every derived indicator instead of leaving a bare number', () => {
  const indicators = build();
  expect(findIndicator(indicators, 'task-completion-rate')).toMatchObject({
    value: 50,
    unit: 'percent',
    provenance: 'derived',
    source: 'completedTasks / totalTasks × 100',
  });
  expect(findIndicator(indicators, 'agent-active-rate')).toMatchObject({
    value: 50,
    source: 'activeAgents / totalAgents × 100',
  });
  expect(findIndicator(indicators, 'open-tasks')).toMatchObject({
    value: 3,
    source: 'totalTasks - completedTasks',
  });
  expect(findIndicator(indicators, 'messages-per-agent')).toMatchObject({
    value: 10,
    source: 'totalMessages / totalAgents',
  });
});

it('returns null rather than 0 when a derived denominator is zero', () => {
  const indicators = build({
    stats: {
      ...stats,
      totalAgents: 0,
      activeAgents: 0,
      totalTopics: 0,
      activeTopics: 0,
      totalTasks: 0,
      completedTasks: 0,
      boardTaskCount: 0,
      boardCompletedTaskCount: 0,
      totalMessages: 0,
    },
  });
  for (const id of [
    'agent-active-rate',
    'topic-active-rate',
    'task-completion-rate',
    'board-task-completion-rate',
    'messages-per-agent',
  ]) {
    expect(findIndicator(indicators, id)?.value).toBeNull();
  }
  expect(findIndicator(indicators, 'open-tasks')?.value).toBe(0);
});

it('never invents a trend or time series the stats endpoint cannot provide', () => {
  const ids = build().map((indicator) => indicator.id);
  for (const forbidden of ['trend', 'spark', 'series', 'throughput', 'delta', 'sync', 'uptime']) {
    expect(ids.some((id) => id.includes(forbidden))).toBe(false);
  }
});

it('reports sample sizes with the backend cap in the label', () => {
  const indicators = build();
  expect(findIndicator(indicators, 'agent-activity-sample')).toMatchObject({
    value: activity.length,
    label: `近活跃 Agent（前 ${LIST_ENDPOINT_LIMITS.agentActivity}）`,
  });
  expect(findIndicator(indicators, 'leaderboard-sample')?.value).toBe(leaderboard.length);
  expect(findIndicator(indicators, 'recent-topic-sample')?.value).toBe(topics.length);
});

it('omits the sample indicator of a failed endpoint instead of reporting a fake zero', () => {
  const indicators = build({ leaderboard: null });
  expect(findIndicator(indicators, 'leaderboard-sample')).toBeUndefined();
  expect(findIndicator(indicators, 'agent-activity-sample')).toBeDefined();
  expect(findIndicator(indicators, 'recent-topic-sample')).toBeDefined();
});

it('keeps an empty-but-loaded list distinguishable from an unreadable one', () => {
  const indicators = build({ agentActivity: [] });
  expect(findIndicator(indicators, 'agent-activity-sample')?.value).toBe(0);
  expect(findIndicator(build({ agentActivity: null }), 'agent-activity-sample')).toBeUndefined();
});

it('returns undefined for an unknown id instead of fabricating a placeholder', () => {
  expect(findIndicator(build(), 'not-a-metric')).toBeUndefined();
});
