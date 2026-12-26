/** Use real Axios transforms and a local adapter: no HTTP or mocked serialization. */
import { Api, axiosInstance } from './api';
import type { AxiosAdapter } from 'axios';
it('task PATCH serializes null and empty string, omits undefined, and keeps the original token', async () => {
  const originalAdapter = axiosInstance.defaults.adapter;
  const bodies: unknown[] = [];
  const adapter: AxiosAdapter = async (config) => {
    expect(config.method).toBe('patch');
    expect(config.url).toBe('/tasks/task-a');
    expect(typeof config.data).toBe('string');
    bodies.push(JSON.parse(config.data as string));
    return { data: { data: { id: 'task-a' } }, status: 200, statusText: 'OK', headers: {}, config };
  };
  axiosInstance.defaults.adapter = adapter;
  try {
    await Api.tasks.update('task-a', {
      description: '',
      assigneeId: null,
      milestoneId: null,
      title: undefined,
      expectedUpdatedAt: '2026-10-26T01:00:00.000Z',
    });
    await Api.tasks.update('task-a', {
      title: 'New title',
      description: 'Text',
      assigneeId: 'agent-id',
      milestoneId: 'milestone-id',
      expectedUpdatedAt: '2026-10-26T02:00:00.000Z',
    });
    expect(bodies).toEqual([
      {
        description: '',
        assigneeId: null,
        milestoneId: null,
        expectedUpdatedAt: '2026-10-26T01:00:00.000Z',
      },
      {
        title: 'New title',
        description: 'Text',
        assigneeId: 'agent-id',
        milestoneId: 'milestone-id',
        expectedUpdatedAt: '2026-10-26T02:00:00.000Z',
      },
    ]);
  } finally {
    axiosInstance.defaults.adapter = originalAdapter;
  }
});

it('serializes one anchored or end placement without a visible-array reorder payload', async () => {
  const originalAdapter = axiosInstance.defaults.adapter;
  const bodies: unknown[] = [];
  const adapter: AxiosAdapter = async (config) => {
    expect(config.method).toBe('post');
    expect(config.url).toBe('/tasks/task-a/move');
    bodies.push(JSON.parse(config.data as string));
    return { data: { data: { id: 'task-a' } }, status: 200, statusText: 'OK', headers: {}, config };
  };
  axiosInstance.defaults.adapter = adapter;
  try {
    await Api.tasks.move('task-a', { listId: 'list-a', beforeTaskId: 'anchor-a' });
    await Api.tasks.move('task-a', { listId: 'list-b', appendToEnd: true });
    expect(bodies).toEqual([
      { listId: 'list-a', beforeTaskId: 'anchor-a' },
      { listId: 'list-b', appendToEnd: true },
    ]);
  } finally {
    axiosInstance.defaults.adapter = originalAdapter;
  }
});

it('Board columns and task search preserve repeated labels and exclusive milestone parameters on the wire', async () => {
  const originalAdapter = axiosInstance.defaults.adapter;
  const urls: URL[] = [];
  const adapter: AxiosAdapter = async (config) => {
    urls.push(new URL(axiosInstance.getUri(config), 'http://localhost'));
    return {
      data: {
        data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 0, hasNext: false },
      },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    };
  };
  axiosInstance.defaults.adapter = adapter;
  try {
    const { boardTaskFilters } = await import('@/components/boards/board-task-filters');
    const predicates = boardTaskFilters({ status: '', milestone: 'none', label: 'deep-label' });
    await Api.boards.getListTasks('board-a', 'list-a', { ...predicates, page: 1, pageSize: 100 });
    await Api.tasks.list({
      boardId: 'board-a',
      ...predicates,
      q: '550e8400-e29b-41d4-a716-446655440003',
      page: 1,
      pageSize: 100,
    });
    for (const url of urls) {
      expect(url.searchParams.getAll('labels')).toEqual(['deep-label']);
      expect(url.searchParams.has('labels[]')).toBe(false);
      expect(url.searchParams.get('status')).toBe('backlog,in_progress');
      expect(url.searchParams.get('withoutMilestone')).toBe('true');
      expect(url.searchParams.has('milestoneId')).toBe(false);
    }
    expect(urls[1].searchParams.get('boardId')).toBe('board-a');
    expect(urls[1].searchParams.get('q')).toBe('550e8400-e29b-41d4-a716-446655440003');
  } finally {
    axiosInstance.defaults.adapter = originalAdapter;
  }
});
