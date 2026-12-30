import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { BOARD_DESCRIPTION_MAX_LENGTH } from '@agent-chamber/shared';
import { LanguageProvider } from '../src/i18n/client';
import en from '../src/i18n/messages/en.json';
import zhCN from '../src/i18n/messages/zh-CN.json';
import { httpRequest, HttpError } from '../src/lib/http';
import BoardsScene from '../src/scenes/boards/BoardsScene';
import { ToastProvider } from '../src/ui';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const mockAuth = {
  status: 'authenticated',
  user: { id: 'human', role: 'editor' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};
const request = jest.mocked(httpRequest);
const mockPush = jest.fn();

const board = {
  id: 'board-1',
  name: '项目验收',
  descriptionSnippet: '跟进测试和交接',
  updatedAt: '2026-11-19T08:00:00Z',
  taskCount: 8,
  completedTaskCount: 6,
  memberCount: 3,
  lists: [
    { id: 'queued', name: '准备', taskCount: 0, mappedStatus: 'todo' },
    { id: 'active', name: '核对', taskCount: 2, mappedStatus: null },
    { id: 'done', name: '交付', taskCount: 3, mappedStatus: 'done' },
  ],
};
const directory = {
  items: [board],
  total: 30,
  summary: { taskCount: 160, completedTaskCount: 100 },
  page: 2,
  pageSize: 12,
  totalPages: 3,
  hasNext: true,
  hasPrev: true,
};

const newBoardId = '08d053a5-c132-4b09-9256-620408bd52cc';

it('keeps a failed private board draft, locks pending writes and opens the receipt ID without the old page', async () => {
  let complete!: (value: unknown) => void;
  const saving = new Promise((resolve) => {
    complete = resolve;
  });
  request
    .mockResolvedValueOnce(directory)
    .mockRejectedValueOnce(new HttpError('http', '名称冲突', 409))
    .mockReturnValueOnce(saving);
  render(
    <ToastProvider>
      <BoardsScene page={2} />
    </ToastProvider>,
  );
  await screen.findByRole('link', { name: board.name });
  fireEvent.click(screen.getByRole('button', { name: '新建看板' }));
  const form = within(screen.getByRole('dialog', { name: '新建看板' }));
  const name = form.getByRole('textbox', { name: '看板名称' });
  const description = form.getByRole('textbox', { name: '看板说明' });
  const visibility = form.getByRole('combobox', { name: '可见性' });
  const submit = form.getByRole('button', { name: '创建并进入' });
  expect(visibility).toHaveValue('open');
  fireEvent.change(name, { target: { value: '   ' } });
  fireEvent.click(submit);
  expect(name).toBeInvalid();
  fireEvent.change(name, { target: { value: '测'.repeat(101) } });
  fireEvent.change(description, {
    target: { value: 'x'.repeat(BOARD_DESCRIPTION_MAX_LENGTH + 1) },
  });
  fireEvent.click(submit);
  expect(name).toBeInvalid();
  expect(description).toBeInvalid();
  expect(request).toHaveBeenCalledTimes(1);

  fireEvent.change(name, { target: { value: '  甲  ' } });
  fireEvent.change(description, { target: { value: '  # 说明  ' } });
  fireEvent.change(visibility, { target: { value: 'private' } });
  fireEvent.click(submit);
  expect(await form.findByRole('alert')).toHaveTextContent('名称冲突');
  expect(name).toHaveValue('  甲  ');
  expect(visibility).toHaveValue('private');
  expect(mockPush).not.toHaveBeenCalled();
  fireEvent.click(submit);
  fireEvent.submit(submit.closest('form')!);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(submit).toBeDisabled();
  expect(name).toBeDisabled();
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2][0]).toMatchObject({
    method: 'POST',
    path: '/boards',
    accessToken: 'access',
  });
  expect(request.mock.calls[2][0].body).toStrictEqual({
    name: '甲',
    description: '# 说明',
    visibility: 'private',
  });
  await act(async () => {
    complete({ id: newBoardId });
    await saving;
  });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(mockPush).toHaveBeenCalledWith(`/boards/${newBoardId}`);
  expect(screen.getByText('看板已创建。')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '新建看板' }));
  expect(screen.queryByText('看板已创建。')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '看板名称' })).toHaveValue('');
});

it('shares one dialog across empty-directory actions and keeps drafts across locale changes only for the same account', async () => {
  request.mockResolvedValue({
    ...directory,
    items: [],
    page: 1,
    total: 0,
    totalPages: 0,
    hasNext: false,
    hasPrev: false,
  });
  const view = (locale: 'en' | 'zh-CN') => (
    <LanguageProvider locale={locale} messages={locale === 'en' ? en : zhCN}>
      <ToastProvider>
        <BoardsScene page={1} />
      </ToastProvider>
    </LanguageProvider>
  );
  const { rerender } = render(view('zh-CN'));
  await screen.findByRole('heading', { name: '没有可查看的看板' });
  const buttons = screen.getAllByRole('button', { name: '新建看板' });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[1]);
  const input = screen.getByRole('textbox', { name: '看板名称' });
  fireEvent.change(input, { target: { value: '我的草稿' } });
  rerender(view('en'));
  expect(screen.getByRole('textbox', { name: 'Board name' })).toBe(input);
  expect(input).toHaveValue('我的草稿');
  expect(request).toHaveBeenCalledTimes(1);
  try {
    mockAuth.user.id = 'another-user';
    rerender(view('en'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await screen.findByRole('heading', { name: en.boards.noVisibleBoards });
    fireEvent.click(screen.getAllByRole('button', { name: 'New board' })[0]);
    expect(screen.getByRole('textbox', { name: 'Board name' })).toHaveValue('');
  } finally {
    mockAuth.user.id = 'human';
    request.mockReset();
  }
});

it('requests one authenticated directory page and presents the distinct board and column counts', async () => {
  request.mockResolvedValueOnce(directory);
  render(<BoardsScene page={2} />);

  const link = await screen.findByRole('link', { name: board.name });
  expect(link).toHaveAttribute('href', '/boards/board-1?page=2');
  expect(link).toHaveAccessibleDescription('6 / 8 项任务已完成');
  expect(within(link).getByText('75%')).toBeInTheDocument();
  expect(within(link).getByText(board.descriptionSnippet)).toBeVisible();
  expect(within(link).getByText('3 位成员')).toBeVisible();
  expect(within(link).getByText('8 项任务')).toBeVisible();
  const distribution = within(link).getByRole('list', { name: '各列任务数' });
  expect(
    within(distribution)
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(['准备0', '核对2', '交付3']);
  expect(screen.getByRole('link', { name: '上一页' })).toHaveAttribute('href', '/boards');
  expect(screen.getByRole('link', { name: '下一页' })).toHaveAttribute('href', '/boards?page=3');
  const stats = screen.getByLabelText('看板目录统计');
  expect(
    within(stats)
      .getAllByRole('term')
      .map((item) => item.textContent),
  ).toEqual(['看板', '全部任务', '已完成任务', '完成率']);
  expect(
    within(stats)
      .getAllByRole('definition')
      .map((item) => item.textContent),
  ).toEqual(['30', '160', '100', '63%']);
  expect(within(stats).getByRole('progressbar', { hidden: true })).toHaveAttribute(
    'aria-valuenow',
    '62.5',
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'GET',
      path: '/boards?page=2&pageSize=12&includeSummary=true',
      accessToken: 'access',
      signal: expect.any(AbortSignal),
    }),
  );
});

it('opens only the selected board, verifies the deletion receipt and reloads the original page', async () => {
  const selected = { ...board, id: newBoardId };
  const path = '/boards/' + selected.id;
  const listing = '/boards?page=2&pageSize=12&includeSummary=true';
  let removed = false;
  let attempts = 0;
  request.mockImplementation(async ({ method, path: url }) => {
    if (url === listing)
      return {
        ...directory,
        items: removed
          ? [{ ...board, name: '剩余看板' }]
          : [selected, { ...board, name: '另一看板' }],
      };
    if (url === path && method === 'GET')
      return {
        ...selected,
        taskLabels: [],
        lists: [],
        creatorId: mockAuth.user.id,
        visibility: 'open',
      };
    if (url === path && method === 'DELETE') {
      if (++attempts === 1) return { deleted: true };
      removed = true;
      return true;
    }
    throw new Error(url);
  });
  render(
    <ToastProvider>
      <BoardsScene page={2} />
    </ToastProvider>,
  );
  const details = await screen.findByRole('button', { name: '查看「项目验收」详情' });
  expect(details.closest('a')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(details);
  fireEvent.click(await screen.findByRole('button', { name: '设置' }));
  fireEvent.click(screen.getByRole('button', { name: '删除看板' }));
  const dialog = within(screen.getByRole('dialog', { name: '删除看板' }));
  expect(dialog.getByText(/8 项任务/)).toHaveTextContent('解除绑定');
  expect(attempts).toBe(0);
  fireEvent.click(dialog.getByRole('button', { name: '删除' }));
  await screen.findByText(/无法确认删除结果/);
  expect(removed).toBe(false);
  fireEvent.click(dialog.getByRole('button', { name: '删除' }));
  await screen.findByRole('link', { name: '剩余看板' });
  expect(request.mock.calls.map(([input]) => input.path)).toEqual([
    listing,
    path,
    path,
    path,
    listing,
  ]);
  expect(mockPush).not.toHaveBeenCalled();
});

it('leaves unknown counts unreported and displays explicit zero counts', async () => {
  request.mockResolvedValueOnce({
    ...directory,
    summary: undefined,
    items: [
      { id: 'partial', name: '尚未返回统计' },
      {
        id: 'empty',
        name: '空看板',
        taskCount: 0,
        completedTaskCount: 0,
        memberCount: 0,
        lists: [],
      },
    ],
  });
  render(<BoardsScene page={2} />);

  const partial = await screen.findByRole('link', { name: '尚未返回统计' });
  expect(partial).not.toHaveAccessibleDescription();
  expect(partial).not.toHaveTextContent(/%|项任务|位成员/);
  const empty = screen.getByRole('link', { name: '空看板' });
  expect(empty).toHaveAccessibleDescription('0 / 0 项任务已完成');
  expect(within(empty).getByText('暂无任务')).toBeInTheDocument();
  expect(within(empty).getByText('0 项任务')).toBeVisible();
  expect(within(empty).getByText('0 位成员')).toBeVisible();
  expect(within(screen.getByLabelText('看板目录统计')).getAllByRole('definition')).toHaveLength(1);
});

it('shows zero directory counts and leaves the rate undefined when there are no tasks', async () => {
  request.mockResolvedValueOnce({
    ...directory,
    items: [],
    page: 1,
    total: 0,
    totalPages: 0,
    hasNext: false,
    hasPrev: false,
    summary: { taskCount: 0, completedTaskCount: 0 },
  });
  render(<BoardsScene page={1} />);

  const stats = await screen.findByLabelText('看板目录统计');
  expect(
    within(stats)
      .getAllByRole('definition')
      .map((item) => item.textContent),
  ).toEqual(['0', '0', '0', '—']);
  expect(within(stats).queryByRole('progressbar', { hidden: true })).not.toBeInTheDocument();
});

it('reports impossible directory counts as an invalid response', async () => {
  request.mockResolvedValueOnce({ ...directory, summary: { taskCount: 1, completedTaskCount: 2 } });
  render(<BoardsScene page={2} />);

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'summary.completedTaskCount 超出任务总数',
  );
});

it('shows loading, reports an error, and retries the current page to a recoverable empty result', async () => {
  request
    .mockRejectedValueOnce(new HttpError('http', '看板暂不可读取。', 503))
    .mockResolvedValueOnce({
      ...directory,
      items: [],
      page: 9,
      hasNext: false,
    });
  render(<BoardsScene page={9} />);

  expect(screen.getByRole('status', { name: '正在读取看板目录' })).toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('看板暂不可读取。');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { name: '本页没有看板' })).toBeVisible();
  expect(within(screen.getByLabelText('看板目录统计')).getByText('160')).toBeVisible();
  expect(screen.getByRole('link', { name: '返回第一页' })).toHaveAttribute('href', '/boards');
  expect(request.mock.calls.map(([options]) => options.path)).toEqual([
    '/boards?page=9&pageSize=12&includeSummary=true',
    '/boards?page=9&pageSize=12&includeSummary=true',
  ]);
});
