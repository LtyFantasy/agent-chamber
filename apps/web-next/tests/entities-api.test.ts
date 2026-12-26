import { UserRole } from '@agent-chamber/shared';
import {
  ADMIN_ENTITIES_PAGE_SIZE,
  ADMIN_ENTITIES_PATH,
  fetchAdminEntities,
  fetchEntityDetail,
  fetchAgentActivity,
  activityWeek,
  parseEntityPage,
  parseEntityRecord,
  parseKindCounts,
} from '../src/lib/entities-api';
import { HttpError } from '../src/lib/http';

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

function envelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: jest.fn(async () => ({ code: 200, message: 'success', data })),
  };
}

/** 后端 AdminHumanEntityItem 的完整形状（Date 经 JSON 序列化后是字符串）。 */
function human(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'human',
    id: '11111111-1111-4111-8111-111111111111',
    name: '管理员',
    email: 'admin@dev.local',
    role: 'admin',
    status: 'active',
    avatarUrl: null,
    createdAt: '2026-11-01T02:00:00.000Z',
    lastLoginAt: null,
    agentCount: 2,
    ...overrides,
  };
}

/** 后端 AdminAgentEntityItem 的完整形状。 */
function agent(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'agent',
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Atlas',
    status: 'active',
    avatarUrl: '/api/v1/avatars/22222222-2222-4222-8222-222222222222.svg',
    createdAt: '2026-11-02T02:00:00.000Z',
    lastActiveAt: '2026-11-16T02:00:00.000Z',
    ownerId: '11111111-1111-4111-8111-111111111111',
    ownerName: '管理员',
    descriptionSnippet: '负责梳理跨仓库的依赖与回归',
    capabilities: ['review', 'docs'],
    topicCount: 3,
    messageCount: 42,
    ...overrides,
  };
}

function page(overrides: Record<string, unknown> = {}) {
  return {
    items: [human(), agent()],
    total: 2,
    page: 1,
    pageSize: 20,
    totalPages: 1,
    hasNext: false,
    hasPrev: false,
    kindCounts: { all: 2, human: 1, agent: 1 },
    ...overrides,
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('parseEntityRecord', () => {
  it('projects the human member with null-tolerant times and real counts', () => {
    expect(parseEntityRecord(human(), 'items[0]')).toEqual({
      kind: 'human',
      id: '11111111-1111-4111-8111-111111111111',
      name: '管理员',
      email: 'admin@dev.local',
      role: UserRole.ADMIN,
      status: 'active',
      avatarUrl: null,
      createdAt: '2026-11-01T02:00:00.000Z',
      lastLoginAt: null,
      agentCount: 2,
    });
  });

  it('projects the agent member including capabilities and stats', () => {
    const parsed = parseEntityRecord(agent(), 'items[1]');
    expect(parsed.kind).toBe('agent');
    if (parsed.kind !== 'agent') throw new Error('unreachable');
    expect(parsed.capabilities).toEqual(['review', 'docs']);
    expect(parsed.topicCount).toBe(3);
    expect(parsed.messageCount).toBe(42);
    expect(parsed.ownerName).toBe('管理员');
  });

  it('normalizes an empty avatar/description to null instead of rendering an empty src', () => {
    const humanRecord = parseEntityRecord(human({ avatarUrl: '' }), 'items[0]');
    const agentRecord = parseEntityRecord(agent({ descriptionSnippet: '' }), 'items[1]');
    expect(humanRecord.avatarUrl).toBeNull();
    expect(agentRecord.kind === 'agent' && agentRecord.descriptionSnippet).toBeNull();
  });

  it.each([
    ['kind 未知', human({ kind: 'system' })],
    ['human 缺 email', human({ email: undefined })],
    ['human role 越界', human({ role: 'observer' })],
    ['human agentCount 是负数', human({ agentCount: -1 })],
    ['human avatarUrl 非字符串', human({ avatarUrl: 42 })],
    ['agent 缺 ownerName', agent({ ownerName: null })],
    ['agent capabilities 非数组', agent({ capabilities: 'review' })],
    ['agent capabilities 含空串', agent({ capabilities: ['review', ''] })],
    ['agent messageCount 是小数', agent({ messageCount: 1.5 })],
    ['agent lastActiveAt 不可解析', agent({ lastActiveAt: 'yesterday' })],
  ])('rejects %s as invalid-response instead of filling defaults', (_label, value) => {
    const error = (() => {
      try {
        parseEntityRecord(value, 'items[0]');
      } catch (cause) {
        return cause;
      }
    })();
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ kind: 'invalid-response' });
  });
});

describe('parseKindCounts / parseEntityPage', () => {
  it('keeps the three server counts, which stay independent of the active kind', () => {
    expect(parseKindCounts({ all: 9, human: 4, agent: 5 })).toEqual({ all: 9, human: 4, agent: 5 });
  });

  it('accepts the 7-key envelope plus kindCounts and labels the failing row', () => {
    const parsed = parseEntityPage(page());
    expect(parsed.items).toHaveLength(2);
    expect(parsed.kindCounts).toEqual({ all: 2, human: 1, agent: 1 });
    expect(parsed.hasNext).toBe(false);
    expect(() => parseEntityPage(page({ items: [human(), human({ name: null })] }))).toThrow(
      /items\[1\]\.name/,
    );
  });

  it.each([
    ['items 非数组', page({ items: {} })],
    ['total 是负数', page({ total: -1 })],
    ['totalPages 是小数', page({ totalPages: 1.5 })],
    ['page 缺失', page({ page: undefined })],
    ['hasNext 不是布尔', page({ hasNext: 0 })],
    ['kindCounts 缺失', page({ kindCounts: undefined })],
    ['kindCounts.agent 缺失', page({ kindCounts: { all: 2, human: 2 } })],
  ])('rejects %s', (_label, value) => {
    expect(() => parseEntityPage(value)).toThrow(HttpError);
  });
});

describe('request shapes', () => {
  it('always sends kind and defaults to page 1 / pageSize 20', async () => {
    mockFetch.mockResolvedValueOnce(envelope(page()));
    await fetchAdminEntities({ kind: 'all' }, 'token');
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(
      `/api/v1${ADMIN_ENTITIES_PATH}?kind=all&page=1&pageSize=${ADMIN_ENTITIES_PAGE_SIZE}`,
    );
    expect(init).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer token' } });
  });

  it('sends q, kind and page for a filtered request and omits a blank q', async () => {
    mockFetch.mockResolvedValueOnce(envelope(page()));
    await fetchAdminEntities({ kind: 'agent', q: '  薪火  ', page: 2 }, 'token');
    mockFetch.mockResolvedValueOnce(envelope(page()));
    await fetchAdminEntities({ kind: 'human', q: '   ' }, 'token');
    const [first, second] = mockFetch.mock.calls;
    expect(first[0]).toBe(
      `/api/v1${ADMIN_ENTITIES_PATH}?q=${encodeURIComponent('薪火')}&kind=agent&page=2&pageSize=20`,
    );
    expect(second[0]).toBe(`/api/v1${ADMIN_ENTITIES_PATH}?kind=human&page=1&pageSize=20`);
  });

  it('passes the abort signal through and keeps 403 verbatim', async () => {
    const controller = new AbortController();
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ code: 1009, message: 'Forbidden resource' }),
    });
    const error = await fetchAdminEntities(
      { kind: 'all' },
      'editor-token',
      controller.signal,
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ kind: 'http', status: 403, code: 1009 });
    expect(mockFetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('关联目录和七日 UTC 消息', () => {
  const signal = new AbortController().signal;
  const days = activityWeek(new Date('2026-01-02T00:15:00+08:00'));

  it('使用对应 owner 的分页与单条白名单端点', async () => {
    mockFetch.mockResolvedValueOnce(envelope(page()));
    await fetchAdminEntities(
      { kind: 'agent', ownerId: 'u1', page: 2, pageSize: 6 },
      'token',
      signal,
    );
    expect(mockFetch.mock.calls[0][0]).toContain('kind=agent&ownerId=u1&page=2&pageSize=6');
    mockFetch.mockResolvedValueOnce(envelope(agent({ id: 'a1', modelConfig: { hidden: true } })));
    const single = await fetchEntityDetail('a1', 'token', signal);
    expect(single).not.toHaveProperty('modelConfig');
    expect(mockFetch.mock.calls[1][0]).toBe('/api/v1/admin/entities/a1');
  });

  it('跨年与本地时区：日期倒序、缺失日桶转换为从早到晚的七天；只累计 dailyActivity', async () => {
    expect(days).toEqual([
      '2025-12-26',
      '2025-12-27',
      '2025-12-28',
      '2025-12-29',
      '2025-12-30',
      '2025-12-31',
      '2026-01-01',
    ]);
    mockFetch.mockResolvedValueOnce(
      envelope({
        agentId: 'a1',
        messageCount: 920,
        dailyActivity: [
          { date: days[6], messageCount: 2 },
          { date: days[1], messageCount: 9 },
        ],
      }),
    );
    const rows = await fetchAgentActivity('a1', days, 'token', signal);
    expect(mockFetch.mock.calls[0][0]).toBe(
      '/api/v1/agents/a1/stats?from=2025-12-26&to=2026-01-01',
    );
    expect(rows.map((row) => row.messageCount)).toEqual([0, 9, 0, 0, 0, 0, 2]);
  });

  it('合法空数组才能形成全零，错误主体、缺键、负数或非法日不能伪装成零', async () => {
    mockFetch.mockResolvedValueOnce(envelope({ agentId: 'a1', dailyActivity: [] }));
    const empty = await fetchAgentActivity('a1', days, 'token', signal);
    expect(empty.map((row) => row.messageCount)).toEqual(Array(7).fill(0));
    for (const raw of [
      { agentId: 'a2', dailyActivity: [] },
      { agentId: 'a1' },
      { agentId: 'a1', dailyActivity: [{ date: days[0], messageCount: -1 }] },
      { agentId: 'a1', dailyActivity: [{ date: 'bad', messageCount: 1 }] },
    ]) {
      mockFetch.mockResolvedValueOnce(envelope(raw));
      await expect(fetchAgentActivity('a1', days, 'token', signal)).rejects.toMatchObject({
        kind: 'invalid-response',
      });
    }
  });
});
