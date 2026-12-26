import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpError, httpRequest } from '../src/lib/http';
import ExperiencesScene from '../src/scenes/experiences/ExperiencesScene';
import { creatorId, experienceFacets, experienceList, experienceSummary, otherExperienceId } from './experience-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({
  status: 'authenticated', user: { id: 'reader', role: 'editor' }, getAccessToken: () => 'token', refreshAccessToken: jest.fn(),
}) }));
jest.mock('next/navigation', () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
}));
jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));
jest.mock('../src/ui', () => ({ ...jest.requireActual('../src/ui'), useToast: () => ({ toast: jest.fn() }) }));
const request = jest.mocked(httpRequest);
const mockReplace = jest.fn();
let currentParams = new URLSearchParams();

function mockDirectory(options: { list?: unknown; facets?: unknown; facetError?: HttpError } = {}) {
  request.mockImplementation(async ({ path }) => {
    if (path === '/experiences/facets') {
      if (options.facetError) throw options.facetError;
      return options.facets ?? experienceFacets();
    }
    if (path.startsWith('/experiences?')) return options.list ?? experienceList();
    throw new Error(`Unexpected ${path}`);
  });
}

afterEach(() => jest.useRealTimers());

beforeEach(() => {
  currentParams = new URLSearchParams();
  mockReplace.mockReset();
  request.mockReset();
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
});

it('renders real totals, match explanations and all three attribution states before trust counts', async () => {
  const active = experienceSummary();
  const deleted = experienceSummary({ id: otherExperienceId, title: '软删归属', createdByName: '历史 Coder', createdByDeletedAt: '2026-11-10T00:00:00Z', score: 0.31, signalsMatched: ['econnrefused'] });
  const orphan = experienceSummary({ id: '264756d0-6ed3-4bb1-8493-0eefe783f161', title: '孤儿归属', createdById: creatorId, createdByName: null });
  mockDirectory({ list: { ...experienceList([active, deleted, orphan]), total: 42 } });
  render(<ExperiencesScene />);
  expect(await screen.findByText('Docker 重启后端口映射失效')).toBeInTheDocument();
  expect(screen.getByText('42 条真实结果')).toBeInTheDocument();
  const cards = screen.getAllByTestId('experience-card');
  expect(within(cards[0]).getByText('Coder')).toBeInTheDocument();
  expect(within(cards[1]).getByText('历史 Coder')).toBeInTheDocument();
  expect(within(cards[1]).getByText('已删除')).toBeInTheDocument();
  expect(within(cards[2]).getByText(creatorId.slice(0, 8))).toBeInTheDocument();
  expect(within(cards[1]).getByTestId('experience-match-explanation')).toHaveTextContent('econnrefused');
  expect(within(cards[1]).getByTestId('experience-match-explanation')).not.toHaveTextContent('0.310');
  expect(within(cards[0]).getByText(/有效 2 \/ 无效 1/)).toBeInTheDocument();
  for (const card of cards) expect(card.querySelectorAll('a')).toHaveLength(0);
});

it('compacts zero feedback and extra signals without hiding matched-signal evidence', async () => {
  mockDirectory({ list: experienceList([experienceSummary({
    signals: ['one', 'two', 'three', 'four', 'five'], signalsMatched: ['five'],
    helpedCount: 0, notHelpfulCount: 0, distinctHelpedCount: 0,
  })]) });
  render(<ExperiencesScene />);
  const card = await screen.findByTestId('experience-card');
  expect(card).toHaveTextContent('one · two · three');
  expect(card).toHaveTextContent('+2');
  expect(card).not.toHaveTextContent('four');
  expect(within(card).getByTestId('experience-match-explanation')).toHaveTextContent('five');
  expect(within(card).getByText('暂无反馈')).toBeInTheDocument();
  expect(card).not.toHaveTextContent('有效 0 / 无效 0');
});

it('keeps negative-only feedback real and shows distinct helped only when it adds information', async () => {
  mockDirectory({ list: experienceList([experienceSummary({ helpedCount: 0, notHelpfulCount: 3, distinctHelpedCount: 0 })]) });
  const negative = render(<ExperiencesScene />);
  const negativeCard = await screen.findByTestId('experience-card');
  expect(within(negativeCard).getByText(/有效 0 \/ 无效 3/)).toBeInTheDocument();
  expect(within(negativeCard).queryByText('暂无反馈')).not.toBeInTheDocument();
  negative.unmount();

  mockDirectory({ list: experienceList([experienceSummary({ helpedCount: 3, notHelpfulCount: 0, distinctHelpedCount: 1 })]) });
  render(<ExperiencesScene />);
  const deduplicatedCard = await screen.findByTestId('experience-card');
  expect(within(deduplicatedCard).getByText(/有效 3 \/ 无效 0 · 去重有效 1/)).toBeInTheDocument();
});

it('debounces q for 300ms, writes the URL and resets to page one', async () => {
  jest.useFakeTimers();
  currentParams = new URLSearchParams('page=3&quality=verified');
  mockDirectory({ list: { ...experienceList(), page: 3, hasPrev: true } });
  render(<ExperiencesScene />);
  fireEvent.change(screen.getByRole('searchbox', { name: '全文症状检索' }), { target: { value: '  端口  ' } });
  expect(mockReplace).not.toHaveBeenCalled();
  jest.advanceTimersByTime(299);
  expect(mockReplace).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  expect(mockReplace).toHaveBeenCalledWith('/experiences?q=%E7%AB%AF%E5%8F%A3&quality=verified', { scroll: false });
  jest.useRealTimers();
});

it('navigates with server hasPrev/hasNext and never recomputes totalPages', async () => {
  currentParams = new URLSearchParams('page=2');
  mockDirectory({ list: { ...experienceList(), total: 99, page: 2, totalPages: 9, hasPrev: true, hasNext: true } });
  render(<ExperiencesScene />);
  expect(await screen.findByTestId('experience-pagination')).toHaveTextContent('第 2 / 9 页 · 共 99 条');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(mockReplace).toHaveBeenCalledWith('/experiences?page=3', { scroll: false });
});

it('keeps a selected creator outside top20 and exposes truncation rather than a fake count', async () => {
  currentParams = new URLSearchParams(`createdById=${creatorId}`);
  mockDirectory({ facets: experienceFacets({ byCreator: [], byCreatorTruncated: true }) });
  render(<ExperiencesScene />);
  fireEvent.click(screen.getByRole('button', { name: /高级筛选/ }));
  const select = await screen.findByRole('combobox', { name: '录入者' });
  await waitFor(() => expect(select).toBeEnabled());
  expect(select).toHaveValue(creatorId);
  expect(select).toHaveTextContent('计数未知');
  expect(screen.getByText(/仅显示前 20 位/)).toBeInTheDocument();
});

it('distinguishes empty recovery actions, most_used honesty and the create entry', async () => {
  currentParams = new URLSearchParams('q=none&sort=most_used&page=2');
  mockDirectory({ list: { ...experienceList([]), page: 2, hint: 'zero' } });
  render(<ExperiencesScene />);
  expect(await screen.findByRole('heading', { name: '没有匹配的经验' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '回到第 1 页' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '清除筛选' })).toBeInTheDocument();
  expect(screen.queryByTestId('experience-most-used-notice')).not.toBeInTheDocument();
  expect(screen.getByText(/融合相关性接管排序/)).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: '录入新经验' })[0]);
  expect(await screen.findByRole('form', { name: '录入经验' })).toBeInTheDocument();
});

it('shows the self-report caution only when most_used is the effective sorting mode', async () => {
  currentParams = new URLSearchParams('sort=most_used');
  mockDirectory();
  render(<ExperiencesScene />);
  expect(await screen.findByTestId('experience-most-used-notice')).toHaveTextContent('可被操纵');
  expect(screen.queryByText(/融合相关性接管排序/)).not.toBeInTheDocument();
});

it('keeps list data usable on facet failure and offers a real facet retry', async () => {
  mockDirectory({ facetError: new HttpError('network', '分面网络失败') });
  render(<ExperiencesScene />);
  expect(await screen.findByText('Docker 重启后端口映射失效')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /高级筛选/ }));
  expect(screen.getByRole('alert')).toHaveTextContent('分面网络失败');
  expect(screen.getByRole('combobox', { name: '录入者' })).toBeDisabled();
  mockDirectory();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getByRole('combobox', { name: '录入者' })).toBeEnabled());
});

it('aborts directory reads on unmount so late responses cannot write back', async () => {
  let listSignal: AbortSignal | undefined;
  mockDirectory();
  request.mockImplementation(({ path, signal }) => {
    if (path === '/experiences/facets') return Promise.resolve(experienceFacets());
    listSignal = signal;
    return new Promise(() => {});
  });
  const view = render(<ExperiencesScene />);
  await waitFor(() => expect(listSignal).toBeDefined());
  view.unmount();
  expect(listSignal?.aborted).toBe(true);
});


it('keeps common quality filters visible, resets page and sends the selected quality to the real request', async () => {
  currentParams = new URLSearchParams('quality=verified&page=3');
  mockDirectory({ list: { ...experienceList(), page: 3, hasPrev: true } });
  const view = render(<ExperiencesScene />);
  await screen.findByTestId('experience-pagination');
  fireEvent.click(screen.getByRole('button', { name: /^未终审/ }));
  expect(mockReplace).toHaveBeenCalledWith('/experiences?quality=unverified', { scroll: false });
  currentParams = new URLSearchParams('quality=unverified');
  mockDirectory({ list: experienceList() });
  view.rerender(<ExperiencesScene />);
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/experiences?quality=unverified&page=1&pageSize=20' })));
  expect(screen.getByText('计数为全库口径。', { exact: false })).toBeInTheDocument();
});

it('drafts advanced text without routing per key, then applies creator/env/source and includeExpired with page reset', async () => {
  currentParams = new URLSearchParams('page=4');
  mockDirectory({ list: { ...experienceList(), page: 4, hasPrev: true } });
  render(<ExperiencesScene />);
  await screen.findByTestId('experience-pagination');
  fireEvent.click(screen.getByRole('button', { name: /高级筛选/ }));
  const drawer = within(screen.getByRole('dialog', { name: '高级筛选' }));
  fireEvent.change(drawer.getByRole('textbox', { name: '来源项目（自报）' }), { target: { value: 'chamber' } });
  fireEvent.change(drawer.getByRole('textbox', { name: 'OS' }), { target: { value: 'wsl2' } });
  expect(mockReplace).not.toHaveBeenCalled();
  fireEvent.change(drawer.getByRole('combobox', { name: '录入者' }), { target: { value: creatorId } });
  expect(mockReplace).toHaveBeenCalledWith(expect.stringContaining(`createdById=${creatorId}`), { scroll: false });
  mockReplace.mockClear();
  fireEvent.click(drawer.getByRole('switch', { name: '包含已过期经验' }));
  expect(mockReplace).toHaveBeenCalledWith(expect.stringContaining('includeExpired=true'), { scroll: false });
  mockReplace.mockClear();
  fireEvent.click(drawer.getByRole('button', { name: '应用文本筛选' }));
  const href = mockReplace.mock.calls[0][0] as string;
  const applied = new URL(href, 'https://local.test').searchParams;
  expect(applied.get('sourceProject')).toBe('chamber');
  expect(applied.get('envOs')).toBe('wsl2');
  expect(applied.get('page')).toBeNull();
});

it('distinguishes a truly empty library from filtered zero hits and an invalid nonempty page', async () => {
  mockDirectory({ list: experienceList([]) });
  const empty = render(<ExperiencesScene />);
  expect(await screen.findByRole('heading', { name: '经验库还是空的' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '清除筛选' })).not.toBeInTheDocument();
  empty.unmount();

  currentParams = new URLSearchParams('q=none');
  mockDirectory({ list: experienceList([]) });
  const filtered = render(<ExperiencesScene />);
  expect(await screen.findByRole('heading', { name: '没有匹配的经验' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '清除筛选' })).toBeInTheDocument();
  filtered.unmount();

  currentParams = new URLSearchParams('page=3');
  mockDirectory({ list: { ...experienceList([]), total: 12, page: 3, totalPages: 2, hasPrev: true } });
  render(<ExperiencesScene />);
  expect(await screen.findByRole('heading', { name: '当前页已失效' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '回到第 1 页' })).toBeInTheDocument();
});

it('shows the enabled advanced-filter summary without duplicating reviewer identity or exposing score as quality', async () => {
  currentParams = new URLSearchParams('signals=a&envOs=wsl2&includeExpired=true');
  mockDirectory({ list: experienceList([experienceSummary({ verifiedByName: 'Reviewer', score: 0.9 })]) });
  render(<ExperiencesScene />);
  expect(screen.getByRole('button', { name: /高级筛选 · 3 项已启用/ })).toBeInTheDocument();
  expect(await screen.findByText('Docker 重启后端口映射失效')).toBeInTheDocument();
  expect(screen.queryByText('终审人 Reviewer')).not.toBeInTheDocument();
  expect(screen.queryByText(/0.900/)).not.toBeInTheDocument();
});

it('clears every advanced filter with a whole-query replace and the next read sends none of them', async () => {
  currentParams = new URLSearchParams(`q=port&intent=repair&quality=verified&signals=a&domains=docker&envOs=wsl2&envTool=docker&envVersion=24&envRuntime=node&sourceProject=chamber&createdById=${creatorId}&includeExpired=true&sort=most_used&page=2`);
  mockDirectory({ list: { ...experienceList(), page: 2, hasPrev: true } });
  const view = render(<ExperiencesScene />);
  await screen.findByTestId('experience-pagination');
  fireEvent.click(screen.getByRole('button', { name: /高级筛选/ }));
  const drawer = within(screen.getByRole('dialog', { name: '高级筛选' }));
  mockReplace.mockClear();
  fireEvent.click(drawer.getByRole('button', { name: '清除筛选（保留排序）' }));
  expect(mockReplace).toHaveBeenCalledTimes(1);
  expect(mockReplace).toHaveBeenCalledWith('/experiences?sort=most_used', { scroll: false });

  currentParams = new URLSearchParams('sort=most_used');
  request.mockClear();
  view.rerender(<ExperiencesScene />);
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/experiences?sort=most_used&page=1&pageSize=20' })));
  expect(request.mock.calls.some(([call]) => call.path.startsWith('/experiences?') && /[?&](q|intent|quality|signals|domains|envOs|envTool|envVersion|envRuntime|sourceProject|createdById|includeExpired)=/.test(call.path))).toBe(false);
});

it('writes intent and sort from the UI into the URL and sends both to the real API', async () => {
  mockDirectory();
  const view = render(<ExperiencesScene />);
  await screen.findByText('Docker 重启后端口映射失效');
  fireEvent.click(screen.getByRole('button', { name: /^修复/ }));
  expect(mockReplace).toHaveBeenCalledWith('/experiences?intent=repair', { scroll: false });

  currentParams = new URLSearchParams('intent=repair');
  request.mockClear();
  view.rerender(<ExperiencesScene />);
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/experiences?intent=repair&page=1&pageSize=20' })));

  fireEvent.change(screen.getByRole('combobox', { name: '排序' }), { target: { value: 'most_used' } });
  expect(mockReplace).toHaveBeenCalledWith('/experiences?intent=repair&sort=most_used', { scroll: false });

  currentParams = new URLSearchParams('intent=repair&sort=most_used');
  request.mockClear();
  view.rerender(<ExperiencesScene />);
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/experiences?intent=repair&sort=most_used&page=1&pageSize=20' })));
});

it('keeps the trailing space of a multi-word query while the URL receives the trimmed q', async () => {
  jest.useFakeTimers();
  mockDirectory();
  const view = render(<ExperiencesScene />);
  fireEvent.change(screen.getByRole('searchbox', { name: '全文症状检索' }), { target: { value: 'port ' } });
  jest.advanceTimersByTime(300);
  expect(mockReplace).toHaveBeenCalledWith('/experiences?q=port', { scroll: false });
  expect(screen.getByRole('searchbox', { name: '全文症状检索' })).toHaveValue('port ');

  // Apply the same URL the router just wrote; the write-back must not swallow the trailing space.
  currentParams = new URLSearchParams('q=port');
  mockReplace.mockClear();
  view.rerender(<ExperiencesScene />);
  expect(screen.getByRole('searchbox', { name: '全文症状检索' })).toHaveValue('port ');
  fireEvent.change(screen.getByRole('searchbox', { name: '全文症状检索' }), { target: { value: 'port 22' } });
  jest.advanceTimersByTime(300);
  expect(mockReplace).toHaveBeenCalledWith('/experiences?q=port+22', { scroll: false });
  jest.useRealTimers();
});

it('renders a retryable ErrorState when the directory read fails with 500', async () => {
  request.mockImplementation(async ({ path }) => {
    if (path === '/experiences/facets') return experienceFacets();
    throw new HttpError('http', '目录服务失败', 500);
  });
  render(<ExperiencesScene />);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('经验目录读取失败');
  expect(alert).toHaveTextContent('目录服务失败');
  expect(within(alert).getByRole('button', { name: '重试' })).toBeInTheDocument();
});
