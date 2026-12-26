import '../src/instrumentation-client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TaskStatus } from '@agent-chamber/shared';
import { httpRequest, HttpError } from '../src/lib/http';
import BoardScene from '../src/scenes/boards/BoardScene';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));
// Jest's CommonJS runner cannot import react-markdown. The browser exercises the actual renderer.
jest.mock('../src/scenes/boards/BoardTaskDescription', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <pre>{children}</pre>,
}));

const mockAuth = {
  status: 'authenticated',
  user: { id: 'human', role: 'editor' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};
const request = jest.mocked(httpRequest);
const boardId = '75672059-3bf0-4551-9ac9-8f018d57a063';
const taskId = '0ee92739-e50d-4560-8fa5-dff1962091d8';
const boardPath = `/boards/${boardId}`;
const milestoneId = '07cd70e2-c1ed-4fca-93a6-c4c671fb690a';
const nextMilestoneId = '32ab6c6f-8e63-487c-a754-274ce17b1a8b';
const exactLabel = ' Release, QA ';
const milestone = { id: milestoneId, boardId, name: '发版' };
const queued = {
  id: 'queued',
  boardId,
  name: '计划列',
  position: 0,
  mappedStatus: 'todo',
  taskCount: 0,
};
const work = {
  id: 'work',
  boardId,
  name: '验证区',
  position: 2,
  mappedStatus: null,
  taskCount: 36,
};
const board = {
  id: boardId,
  name: '实时传输冲刺',
  taskCount: 36,
  completedTaskCount: 9,
  taskLabels: ['发布', exactLabel, exactLabel, ''],
  description: null as string | null,
  lists: [work, queued],
  members: [{ id: 'reviewer', name: '审阅员', type: 'agent', deletedAt: null }],
};
const card = {
  id: taskId,
  title: '验证部署步骤',
  boardId,
  listId: work.id,
  listName: work.name,
  status: 'review',
  priority: 'p1',
  assigneeId: 'reviewer',
  assigneeName: '审阅员',
  dueDate: '2026-11-19T00:00:00Z',
  updatedAt: '2026-11-18T13:20:00.000Z',
  labels: ['发布'],
  hasBlockers: true,
};

function page(items: (typeof card)[], page = 1, total = items.length, hasNext = false) {
  return { items, page, total, hasNext };
}

function columnPath(columnId: string, page = 1) {
  return `${boardPath}/lists/${columnId}/tasks?page=${page}&pageSize=30&status=all`;
}

function milestonePath(page: number) {
  return `/tasks/milestones?boardId=${boardId}&page=${page}&pageSize=100`;
}

function mockWorkspace(read: (path: string) => Promise<unknown>) {
  request.mockImplementation(({ path }) => {
    if (path === milestonePath(1)) {
      return Promise.resolve({ items: [milestone], page: 1, hasNext: false });
    }
    return read(path);
  });
}

function scene(
  initialFilter: Parameters<typeof BoardScene>[0]['initialFilter'] = { q: '', status: 'all' },
  initialTaskId: string | null = null,
) {
  return (
    <BoardScene
      boardId={boardId}
      directoryPage={3}
      initialFilter={initialFilter}
      initialTaskId={initialTaskId}
    />
  );
}

beforeEach(() => {
  request.mockReset();
  window.history.replaceState(null, '', `${boardPath}?page=3`);
});

afterEach(() => jest.restoreAllMocks());

it.each([403, 404])(
  'gates columns, search, milestones and task detail when the Board endpoint returns %i',
  async (status) => {
    request.mockRejectedValueOnce(new HttpError('http', 'private Board metadata', status));
    render(
      scene({ q: 'release', status: 'all', milestone: milestoneId, label: exactLabel }, taskId),
    );

    expect(screen.getByRole('status', { name: '正在读取看板' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '无法打开此看板' })).toBeVisible();
    expect(screen.getByText('此看板不存在，或当前账号无权查看。')).toBeVisible();
    expect(screen.queryByText('private Board metadata')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '返回看板目录' })).toHaveAttribute(
      'href',
      '/boards?page=3',
    );
    expect(request.mock.calls.map(([options]) => options.path)).toEqual([boardPath]);
  },
);

it('uses configured positions, task states and completion counts, and retries a later page without duplicating cards', async () => {
  let resolveBoard!: (value: typeof board) => void;
  const firstBoard = new Promise<typeof board>((resolve) => {
    resolveBoard = resolve;
  });
  let attempts = 0;
  mockWorkspace((path) => {
    if (path === boardPath) return firstBoard;
    if (path === columnPath(queued.id)) return Promise.resolve(page([]));
    if (path === columnPath(work.id)) return Promise.resolve(page([card], 1, 36, true));
    if (path === columnPath(work.id, 2)) {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new HttpError('network', '读取后页失败'));
      return Promise.resolve(page([card, { ...card, id: 'next', title: '后页任务' }], 2, 36));
    }
    throw new Error(path);
  });

  render(scene());
  expect(request.mock.calls.map(([options]) => options.path)).toEqual([boardPath]);
  await act(async () => resolveBoard(board));
  expect(screen.getByRole('heading', { name: board.name, level: 1 })).toBeVisible();
  expect(screen.getByRole('progressbar', { name: '已完成 9 / 36 项任务' })).toHaveAttribute(
    'aria-valuenow',
    '25',
  );

  const columns = screen.getByRole('region', { name: '看板任务列' });
  expect(
    within(columns)
      .getAllByRole('heading', { level: 2 })
      .map((heading) => heading.textContent),
  ).toEqual([queued.name, work.name]);
  expect(within(columns).getByRole('img', { name: '无映射状态' })).toBeVisible();
  const first = await within(columns).findByRole('button', { name: card.title });
  expect(screen.queryByRole('button', { name: '看板说明' })).not.toBeInTheDocument();
  expect(first).toHaveTextContent('评审中');
  expect(first).toHaveTextContent('有阻塞');
  expect(first).toHaveTextContent('#发布');
  expect(first).toHaveTextContent('审阅员');
  expect(within(first).getByText('11/19')).toHaveAttribute('dateTime', card.dueDate);
  expect(first.querySelector(`time[datetime="${card.updatedAt}"]`)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '加载更多验证区任务' }));
  const failure = await screen.findByRole('alert');
  expect(first).toBeVisible();
  expect(failure).toHaveTextContent('读取后页失败');
  fireEvent.click(within(failure).getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('button', { name: '后页任务' })).toBeVisible();
  expect(screen.getAllByRole('button', { name: card.title })).toEqual([first]);
  expect(
    request.mock.calls.map(([options]) => options.path).filter((path) => path !== milestonePath(1)),
  ).toEqual([
    boardPath,
    columnPath(queued.id),
    columnPath(work.id),
    columnPath(work.id, 2),
    columnPath(work.id, 2),
  ]);
});

it('combines full-Board filters across pages and keeps the mounted results on Drawer open and close', async () => {
  window.history.replaceState(null, '', `${boardPath}?page=3&other=1#position`);
  const resultCard = { ...card, title: '未加载的匹配项', listName: '长列表' };
  mockWorkspace((path) => {
    if (path === boardPath) return Promise.resolve(board);
    if (path.startsWith(`${boardPath}/lists/`)) return Promise.resolve(page([]));
    if (path.startsWith('/tasks?')) {
      const requestedPage = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return Promise.resolve(
        requestedPage === 1
          ? page([resultCard], 1, 2, true)
          : page([{ ...resultCard, id: 'later', title: '另一条匹配任务' }], 2, 2),
      );
    }
    if (path === `/tasks/${taskId}?includeEditPermission=true`)
      return Promise.resolve({
        ...resultCard,
        description: null,
        updatedAt: '2026-11-19T00:00:00Z',
      });
    throw new Error(path);
  });

  render(scene());
  await screen.findByRole('heading', { name: board.name });
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索任务' }), {
    target: { value: ' release ' },
  });
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  const query = `/tasks?boardId=${boardId}&status=all&page=1&pageSize=20&q=release`;
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: query })),
  );
  expect(await screen.findByRole('button', { name: resultCard.title })).toBeVisible();

  fireEvent.change(screen.getByRole('combobox', { name: '任务状态' }), {
    target: { value: 'review' },
  });
  const filteredQuery = query.replace('status=all', 'status=review');
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: filteredQuery }));
  const milestoneSelect = screen.getByRole('combobox', { name: '里程碑' });
  await within(milestoneSelect).findByRole('option', { name: milestone.name });
  fireEvent.change(milestoneSelect, { target: { value: 'none' } });
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ path: `${filteredQuery}&withoutMilestone=true` }),
  );
  fireEvent.change(milestoneSelect, { target: { value: milestoneId } });
  const labelSelect = screen.getByRole('combobox', { name: '任务标签' });
  expect(
    within(labelSelect)
      .getAllByRole('option')
      .map((option) => (option as HTMLOptionElement).value),
  ).toEqual(['', '发布', exactLabel]);
  fireEvent.change(labelSelect, { target: { value: exactLabel } });
  const labelQuery = new URLSearchParams([
    ['labels', exactLabel],
    ['labels', exactLabel],
  ]);
  const combinedQuery = `${filteredQuery}&milestoneId=${milestoneId}&${labelQuery}`;
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: combinedQuery }));
  const result = await screen.findByRole('button', { name: resultCard.title });
  expect(result).toHaveTextContent('长列表');
  expect(result).toHaveTextContent('更新于');
  expect(result.querySelector('time[title]')).toHaveAttribute('datetime', card.updatedAt);
  fireEvent.click(screen.getByRole('button', { name: '加载更多匹配任务' }));
  expect(await screen.findByRole('button', { name: '另一条匹配任务' })).toBeVisible();
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ path: combinedQuery.replace('page=1', 'page=2') }),
  );

  result.focus();
  fireEvent.click(result);
  expect(await screen.findByRole('heading', { name: resultCard.title, level: 3 })).toBeVisible();
  expect(result).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('button', { name: resultCard.title })).toBe(result);
  expect(screen.getByRole('searchbox', { name: '搜索任务' })).toHaveValue('release');
  expect(new URLSearchParams(window.location.search)).toEqual(
    new URLSearchParams({
      page: '3',
      other: '1',
      q: 'release',
      status: 'review',
      milestone: milestoneId,
      label: exactLabel,
      taskId,
    }),
  );
  expect(window.location.hash).toBe('#position');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭对话框' }));
  await waitFor(() => expect(result).toHaveFocus());
  expect(new URLSearchParams(window.location.search)).toEqual(
    new URLSearchParams({
      page: '3',
      other: '1',
      q: 'release',
      status: 'review',
      milestone: milestoneId,
      label: exactLabel,
    }),
  );
  expect(window.location.hash).toBe('#position');
  expect(screen.getByRole('button', { name: '另一条匹配任务' })).toBeVisible();
  expect(request.mock.calls.filter(([options]) => options.path.startsWith('/tasks?'))).toHaveLength(
    6,
  );
});

it('passes server-rendered Board filters and a valid task deep link into the workspace', async () => {
  const { default: BoardPage } = await import('../src/app/boards/[id]/page');
  mockWorkspace((path) => {
    if (path === boardPath) return Promise.resolve(board);
    if (path === `/tasks/${taskId}?includeEditPermission=true`) {
      return Promise.resolve({ ...card, description: null, updatedAt: '2026-11-19T00:00:00Z' });
    }
    if (path.startsWith('/tasks?')) return Promise.resolve(page([card]));
    throw new Error(path);
  });

  render(
    await BoardPage({
      params: Promise.resolve({ id: boardId }),
      searchParams: Promise.resolve({
        page: '3',
        q: 'a'.repeat(205),
        status: 'review',
        milestone: 'none',
        label: '发布',
        taskId,
      }),
    }),
  );

  expect(await screen.findByRole('button', { name: card.title })).toHaveAttribute(
    'aria-current',
    'true',
  );
  expect(screen.getByRole('link', { name: '返回看板目录' })).toHaveAttribute(
    'href',
    '/boards?page=3',
  );
  expect(await screen.findByRole('heading', { name: card.title, level: 3 })).toBeVisible();
  const paths = request.mock.calls.map(([options]) => options.path);
  expect(paths[0]).toBe(boardPath);
  expect(paths.slice(1).sort()).toEqual([
    `/tasks/${taskId}?includeEditPermission=true`,
    milestonePath(1),
    `/tasks?boardId=${boardId}&status=review&page=1&pageSize=20&q=${'a'.repeat(200)}&withoutMilestone=true&labels=%E5%8F%91%E5%B8%83`,
  ]);
});

it('drops previously loaded cards when a later column read loses Board access', async () => {
  mockWorkspace((path) => {
    if (path === boardPath) return Promise.resolve(board);
    if (path === columnPath(queued.id)) return Promise.resolve(page([]));
    if (path === columnPath(work.id)) return Promise.resolve(page([card], 1, 36, true));
    return Promise.reject(new HttpError('http', 'private Board metadata', 403));
  });

  render(scene());
  expect(await screen.findByRole('button', { name: card.title })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '加载更多验证区任务' }));
  expect(await screen.findByRole('heading', { name: '无法打开此看板' })).toBeVisible();
  expect(screen.queryByRole('button', { name: card.title })).not.toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: board.name })).not.toBeInTheDocument();
  expect(screen.queryByText('private Board metadata')).not.toBeInTheDocument();
});

it('restores a combined history entry including its directory page and clears all task filters together', async () => {
  mockWorkspace((path) => {
    if (path === boardPath) return Promise.resolve(board);
    if (path.startsWith('/tasks?')) return Promise.resolve(page([card]));
    if (path.startsWith(`${boardPath}/lists/`)) return Promise.resolve(page([]));
    throw new Error(path);
  });
  render(scene());
  await screen.findByRole('heading', { name: board.name });
  const historyQuery = new URLSearchParams({
    page: '4',
    q: ' 发布 ',
    status: 'review',
    milestone: milestoneId.toUpperCase(),
    label: exactLabel,
  });
  window.history.pushState(null, '', `${boardPath}?${historyQuery}#restored`);
  fireEvent(window, new PopStateEvent('popstate'));

  expect(await screen.findByRole('button', { name: card.title })).toBeVisible();
  expect(screen.getByRole('searchbox', { name: '搜索任务' })).toHaveValue('发布');
  expect(screen.getByRole('combobox', { name: '任务状态' })).toHaveValue('review');
  expect(screen.getByRole('combobox', { name: '里程碑' })).toHaveValue(milestoneId);
  expect(screen.getByRole('combobox', { name: '任务标签' })).toHaveValue(exactLabel);
  expect(screen.getByRole('link', { name: '返回看板目录' })).toHaveAttribute(
    'href',
    '/boards?page=4',
  );
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(await screen.findByRole('region', { name: '看板任务列' })).toBeVisible();
  expect(screen.getByRole('searchbox', { name: '搜索任务' })).toHaveValue('');
  expect(window.location.search).toBe('?page=4');
  expect(window.location.hash).toBe('#restored');
});

it('loads milestone options after Board authorization, validating and deduplicating across pages with an independent retry', async () => {
  let milestoneReads = 0;
  request.mockImplementation(({ path }) => {
    if (path === boardPath) return Promise.resolve(board);
    if (path === columnPath(work.id)) return Promise.resolve(page([card]));
    if (path === columnPath(queued.id)) return Promise.resolve(page([]));
    if (path === milestonePath(1)) {
      return Promise.resolve({ items: [milestone], page: 1, hasNext: true });
    }
    if (path === milestonePath(2)) {
      milestoneReads += 1;
      const other = { id: nextMilestoneId, boardId, name: '后页里程碑' };
      const second =
        milestoneReads === 1
          ? { ...other, boardId: nextMilestoneId, name: '跨板数据' }
          : milestoneReads === 2
            ? { ...other, id: 'invalid', name: '无效数据' }
            : other;
      return Promise.resolve({ items: [milestone, second], page: 2, hasNext: false });
    }
    throw new Error(path);
  });
  render(scene());
  expect(request.mock.calls.map(([options]) => options.path)).toEqual([boardPath]);
  const task = await screen.findByRole('button', { name: card.title });
  const milestoneSelect = screen.getByRole('combobox', { name: '里程碑' });
  let failure = await screen.findByRole('alert');
  expect(failure).toHaveTextContent('里程碑加载失败');
  expect(
    within(milestoneSelect).queryByRole('option', { name: '跨板数据' }),
  ).not.toBeInTheDocument();
  fireEvent.click(within(failure).getByRole('button', { name: '重试里程碑' }));
  failure = await screen.findByRole('alert');
  expect(
    within(milestoneSelect).queryByRole('option', { name: '无效数据' }),
  ).not.toBeInTheDocument();
  fireEvent.click(within(failure).getByRole('button', { name: '重试里程碑' }));

  expect(await within(milestoneSelect).findByRole('option', { name: '后页里程碑' })).toHaveValue(
    nextMilestoneId,
  );
  expect(within(milestoneSelect).getAllByRole('option', { name: milestone.name })).toHaveLength(1);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: card.title })).toBe(task);
  const paths = request.mock.calls.map(([options]) => options.path);
  expect(paths.filter((path) => path.startsWith('/tasks/milestones?'))).toEqual([
    milestonePath(1),
    milestonePath(2),
    milestonePath(1),
    milestonePath(2),
    milestonePath(1),
    milestonePath(2),
  ]);
  expect(paths.filter((path) => path === columnPath(work.id))).toHaveLength(1);
});

it('passes the Board description to the existing Markdown component and restores dialog focus', async () => {
  const description = '## 核对发布\n\n[清单](/boards)';
  mockWorkspace(async (path) => {
    if (path === boardPath) {
      return { ...board, description };
    }
    if (path.startsWith(`${boardPath}/lists/`)) return page([]);
    throw new Error(path);
  });
  render(scene());
  const trigger = await screen.findByRole('button', { name: '看板说明' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '看板说明' });
  expect(
    await within(dialog).findByText(description, {
      normalizer: (value) => value,
    }),
  ).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭对话框' }));
  await waitFor(() => expect(trigger).toHaveFocus());
});

it('marks overdue open tasks by timestamp and lowers completed and archived titles', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-19T13:00:00Z'));
  const past = '2026-11-19T20:59:59+08:00';
  const future = '2026-11-19T21:00:01+08:00';
  mockWorkspace(async (path) => {
    if (path === boardPath) return board;
    if (path === columnPath(queued.id)) return page([]);
    if (path === columnPath(work.id)) {
      return page([
        { ...card, dueDate: past, title: '超过截止时间' },
        { ...card, id: 'done', dueDate: past, status: 'done', title: '已结束任务' },
        { ...card, id: 'archived', dueDate: past, status: 'archived', title: '归档任务' },
        { ...card, id: 'future', dueDate: future, title: '尚未到期' },
      ]);
    }
    throw new Error(path);
  });
  render(scene());
  const overdue = await screen.findByRole('button', { name: '超过截止时间' });
  expect(overdue).toHaveAccessibleDescription(expect.stringContaining('已逾期'));
  expect(within(overdue).getByText('已逾期').parentElement).toHaveClass('text-rose');
  expect(overdue).toHaveClass('chamfer-tr');
  for (const title of ['已结束任务', '归档任务']) {
    const task = screen.getByRole('button', { name: title });
    expect(task).not.toHaveTextContent('已逾期');
    expect(within(task).getByText(title)).toHaveClass('text-ink2');
  }
  expect(screen.getByRole('button', { name: '尚未到期' })).not.toHaveTextContent('已逾期');
});

it('revalidates the loaded windows after a terminal move, replacing pages and keeping the Drawer and scroll owner', async () => {
  jest
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation((callback) => window.setTimeout(() => callback(performance.now()), 0));
  const done = { ...queued, name: '完成列', mappedStatus: 'done' };
  const effect = { ...card, id: nextMilestoneId, title: '阻塞标记待更新' };
  const pageTwo = { ...card, id: milestoneId, title: '第二页保留项目', hasBlockers: false };
  const saved = {
    ...card,
    listId: done.id,
    listName: done.name,
    title: '已完成验证',
    status: 'done',
    labels: ['重验标签'],
    completedAt: '2026-11-19T10:00:00.000Z',
  };
  const detailPath = `/tasks/${taskId}?includeEditPermission=true`;
  let committed = false;
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH') {
      committed = true;
      return saved;
    }
    if (path === detailPath) return { ...(committed ? saved : card), canEdit: true };
    if (path === milestonePath(1)) return { items: [], page: 1, hasNext: false };
    if (path === boardPath) {
      return committed
        ? { ...board, lists: [work, done], taskLabels: ['重验标签'], completedTaskCount: 10 }
        : { ...board, lists: [work, done] };
    }
    if (path === columnPath(work.id)) {
      return page(committed ? [{ ...effect, hasBlockers: false }] : [card, effect], 1, 36, true);
    }
    if (path === columnPath(work.id, 2)) return page([pageTwo], 2, 36);
    if (path === columnPath(done.id)) return page(committed ? [saved] : []);
    throw new Error(path);
  });
  render(scene());
  const opener = await screen.findByRole('button', { name: new RegExp(card.title) });
  fireEvent.click(screen.getByRole('button', { name: '加载更多验证区任务' }));
  await screen.findByRole('button', { name: new RegExp(pageTwo.title) });
  const workRegion = screen.getByRole('region', { name: '验证区任务' });
  const boardRegion = screen.getByRole('region', { name: '看板任务列' });
  boardRegion.scrollLeft = 60;
  workRegion.scrollTop = 40;
  fireEvent.click(opener);
  const drawer = within(await screen.findByRole('dialog', { name: '任务详情' }));
  await drawer.findByRole('form', { name: '编辑任务' });
  fireEvent.change(drawer.getByRole('combobox', { name: '任务状态' }), {
    target: { value: 'done' },
  });
  fireEvent.click(drawer.getByRole('button', { name: '保存' }));
  await drawer.findByRole('heading', { name: saved.title });

  const doneRegion = screen.getByRole('region', { name: '完成列任务' });
  await within(doneRegion).findByRole('button', { name: new RegExp(saved.title) });
  await waitFor(() =>
    expect(
      within(workRegion).queryByRole('button', { name: new RegExp(card.title) }),
    ).not.toBeInTheDocument(),
  );
  expect(within(workRegion).getByRole('button', { name: new RegExp(pageTwo.title) })).toBeVisible();
  expect(within(workRegion).queryByText('有阻塞')).not.toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: '已完成 10 / 36 项任务' })).toBeInTheDocument();
  expect(
    within(screen.getByRole('combobox', { name: '任务标签' })).getByRole('option', {
      name: '重验标签',
    }),
  ).toBeInTheDocument();
  expect(request.mock.calls.filter(([{ path }]) => path === columnPath(work.id, 2))).toHaveLength(
    2,
  );
  expect(window.location.search).toContain(`taskId=${taskId}`);
  expect(boardRegion.scrollLeft).toBe(60);
  expect(workRegion.scrollTop).toBe(40);

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.getByRole('heading', { name: board.name })).toHaveFocus());
  expect(boardRegion.scrollLeft).toBe(60);
  expect(window.location.search).toBe('?page=3');
});

it('replaces current filtered results after saving and guards history-driven task navigation', async () => {
  const nextId = nextMilestoneId;
  const detail = `/tasks/${taskId}?includeEditPermission=true`;
  const nextDetail = `/tasks/${nextId}?includeEditPermission=true`;
  const search = `/tasks?boardId=${boardId}&status=review&page=1&pageSize=20`;
  const saved = { ...card, title: '已完成且离开筛选', status: 'done' };
  let committed = false;
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH') {
      committed = true;
      return saved;
    }
    if (path === detail) return { ...(committed ? saved : card), canEdit: true };
    if (path === nextDetail) return { ...card, id: nextId, title: '另一个任务' };
    if (path === boardPath) return board;
    if (path === milestonePath(1)) return { items: [], page: 1, hasNext: false };
    if (path === search) return page(committed ? [] : [card]);
    throw new Error(path);
  });
  window.history.replaceState(
    null,
    '',
    `${boardPath}?page=3&status=review&taskId=${taskId}#position`,
  );
  render(scene({ q: '', status: TaskStatus.REVIEW }, taskId));
  const drawer = within(await screen.findByRole('dialog', { name: '任务详情' }));
  await drawer.findByRole('form', { name: '编辑任务' });
  const title = drawer.getByRole('textbox', { name: '任务标题' });
  fireEvent.change(title, { target: { value: saved.title } });
  const current = window.location.href;
  window.history.replaceState(null, '', `${boardPath}?page=3&status=review&taskId=${nextId}`);
  fireEvent(window, new PopStateEvent('popstate'));
  const confirm = within(screen.getByRole('dialog', { name: '放弃未保存的修改？' }));
  expect(window.location.href).toBe(current);
  expect(title).toHaveValue(saved.title);
  expect(request.mock.calls.some(([{ path }]) => path === nextDetail)).toBe(false);
  fireEvent.click(confirm.getByRole('button', { name: '继续编辑' }));
  fireEvent.change(drawer.getByRole('combobox', { name: '任务状态' }), {
    target: { value: 'done' },
  });
  fireEvent.click(drawer.getByRole('button', { name: '保存' }));
  await drawer.findByRole('heading', { name: saved.title });
  await screen.findByRole('heading', { name: '没有匹配的任务' });
  expect(window.location.href).toBe(current);
  expect(request.mock.calls.filter(([{ path }]) => path === search)).toHaveLength(2);
});

function leavingPage() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

async function deepLinkEditor(onPatch?: () => Promise<unknown>) {
  const detail = `/tasks/${taskId}?includeEditPermission=true`;
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH' && onPatch) return onPatch();
    if (path === detail) return { ...card, canEdit: true };
    if (path === boardPath) return board;
    if (path === milestonePath(1)) return { items: [], page: 1, hasNext: false };
    if (path === columnPath(queued.id) || path === columnPath(work.id)) return page([]);
    throw new Error(path);
  });
  window.history.replaceState(
    { __NA: true, position: 21 },
    '',
    `${boardPath}?page=3&taskId=${taskId}#position`,
  );
  // 模拟前进时服务端快照仍为未选任务，当前历史项带浅更新后的 taskId。
  const view = render(scene());
  const drawer = within(await screen.findByRole('dialog', { name: '任务详情' }));
  const title = await drawer.findByRole('textbox', { name: '任务标题' });
  return { drawer, title, view };
}

it('keeps the current draft through repeated cross-path Back attempts and replays only a confirmed exit', async () => {
  const { title, view } = await deepLinkEditor();
  const router = jest.fn();
  const go = jest.spyOn(window.history, 'go').mockImplementation(() => undefined);
  window.addEventListener('popstate', router);
  const back = () => {
    window.history.replaceState({ __NA: true }, '', '/boards?page=3');
    fireEvent(window, new PopStateEvent('popstate'));
  };
  try {
    const origin = window.location.href;
    expect(leavingPage()).toBe(false);
    fireEvent.change(title, { target: { value: '尚未提交' } });
    expect(leavingPage()).toBe(true);
    back();
    expect(router).not.toHaveBeenCalled();
    expect(window.location.href).toBe(origin);
    expect(window.history.state).toMatchObject({ __NA: true, position: 21 });
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(title).toHaveValue('尚未提交');
    expect(go).not.toHaveBeenCalled();
    back();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }));
    expect(go).toHaveBeenCalledWith(-1);
    back();
    expect(router).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).toBeNull();
    expect(request.mock.calls.filter(([input]) => input.method === 'PATCH')).toHaveLength(0);
    view.unmount();
    expect(leavingPage()).toBe(false);
  } finally {
    window.removeEventListener('popstate', router);
  }
});

it('blocks cross-route navigation and reload while saving, then releases the guard after readback', async () => {
  let resolve!: (value: typeof card) => void;
  const saving = new Promise<typeof card>((done) => {
    resolve = done;
  });
  const { title, drawer } = await deepLinkEditor(() => saving);
  const origin = window.location.href;
  fireEvent.change(title, { target: { value: '已提交修改' } });
  fireEvent.click(drawer.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(request.mock.calls.some(([input]) => input.method === 'PATCH')).toBe(true),
  );
  expect(leavingPage()).toBe(true);
  window.history.replaceState(null, '', '/boards');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(window.location.href).toBe(origin);
  expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).toBeNull();
  await act(async () => {
    resolve(card);
    await saving;
  });
  await waitFor(() => expect(leavingPage()).toBe(false));
  expect(request.mock.calls.filter(([input]) => input.method === 'PATCH')).toHaveLength(1);
});
