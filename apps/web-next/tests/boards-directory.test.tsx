import { fireEvent, render, screen, within } from '@testing-library/react';
import { httpRequest, HttpError } from '../src/lib/http';
import BoardsScene from '../src/scenes/boards/BoardsScene';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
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
  expect(within(distribution).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['准备0', '核对2', '交付3']);
  expect(screen.getByRole('link', { name: '上一页' })).toHaveAttribute('href', '/boards');
  expect(screen.getByRole('link', { name: '下一页' })).toHaveAttribute('href', '/boards?page=3');
  const stats = screen.getByLabelText('看板目录统计');
  expect(within(stats).getAllByRole('term').map((item) => item.textContent)).toEqual(['看板', '全部任务', '已完成任务', '完成率']);
  expect(within(stats).getAllByRole('definition').map((item) => item.textContent)).toEqual(['30', '160', '100', '63%']);
  expect(within(stats).getByRole('progressbar', { hidden: true })).toHaveAttribute('aria-valuenow', '62.5');
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({
    method: 'GET', path: '/boards?page=2&pageSize=12&includeSummary=true', accessToken: 'access', signal: expect.any(AbortSignal),
  }));
});

it('leaves unknown counts unreported and displays explicit zero counts', async () => {
  request.mockResolvedValueOnce({
    ...directory,
    summary: undefined,
    items: [
      { id: 'partial', name: '尚未返回统计' },
      { id: 'empty', name: '空看板', taskCount: 0, completedTaskCount: 0, memberCount: 0, lists: [] },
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
    ...directory, items: [], page: 1, total: 0, totalPages: 0, hasNext: false, hasPrev: false,
    summary: { taskCount: 0, completedTaskCount: 0 },
  });
  render(<BoardsScene page={1} />);

  const stats = await screen.findByLabelText('看板目录统计');
  expect(within(stats).getAllByRole('definition').map((item) => item.textContent)).toEqual(['0', '0', '0', '—']);
  expect(within(stats).queryByRole('progressbar', { hidden: true })).not.toBeInTheDocument();
});

it('reports impossible directory counts as an invalid response', async () => {
  request.mockResolvedValueOnce({ ...directory, summary: { taskCount: 1, completedTaskCount: 2 } });
  render(<BoardsScene page={2} />);

  expect(await screen.findByRole('alert')).toHaveTextContent('summary.completedTaskCount 超出任务总数');
});

it('shows loading, reports an error, and retries the current page to a recoverable empty result', async () => {
  request.mockRejectedValueOnce(new HttpError('http', '看板暂不可读取。', 503)).mockResolvedValueOnce({
    ...directory, items: [], page: 9, hasNext: false,
  });
  render(<BoardsScene page={9} />);

  expect(screen.getByRole('status', { name: '正在读取看板目录' })).toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('看板暂不可读取。');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { name: '本页没有看板' })).toBeVisible();
  expect(within(screen.getByLabelText('看板目录统计')).getByText('160')).toBeVisible();
  expect(screen.getByRole('link', { name: '返回第一页' })).toHaveAttribute('href', '/boards');
  expect(request.mock.calls.map(([options]) => options.path)).toEqual([
    '/boards?page=9&pageSize=12&includeSummary=true', '/boards?page=9&pageSize=12&includeSummary=true',
  ]);
});
