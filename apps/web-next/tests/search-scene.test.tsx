import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpError, httpRequest } from '../src/lib/http';
import SearchScene from '../src/scenes/search/SearchScene';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({
  status: 'authenticated', user: { id: 'reader', role: 'editor' }, getAccessToken: () => 'token', refreshAccessToken: jest.fn(),
}) }));
jest.mock('next/navigation', () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
}));
jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));

const request = jest.mocked(httpRequest);
const mockReplace = jest.fn();
let currentParams = new URLSearchParams();
const messageId = '11111111-1111-4111-8111-111111111111';
const topicId = '22222222-2222-4222-8222-222222222222';
const taskId = '33333333-3333-4333-8333-333333333333';
const boardId = '44444444-4444-4444-8444-444444444444';
const docId = '55555555-5555-4555-8555-555555555555';
const otherDocId = '88888888-8888-4888-8888-888888888888';
const spaceId = '66666666-6666-4666-8666-666666666666';
const assigneeId = '77777777-7777-4777-8777-777777777777';

const message = (index = 0, overrides: Record<string, unknown> = {}) => ({
  id: index === 0 ? messageId : `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
  topicId, senderName: `ATLAS ${index}`, senderType: 'agent', senderDeletedAt: null,
  createdAt: '2026-11-23T01:00:00.000Z', contentSnippet: `message ${index}`, highlight: `<<<message>>> ${index}`, ...overrides,
});
const task = (index = 0, overrides: Record<string, unknown> = {}) => ({
  id: index === 0 ? taskId : `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`,
  boardId, title: `task ${index}`, status: 'in_progress', priority: 'high', assigneeId,
  createdAt: '2026-11-23T02:00:00.000Z', descriptionSnippet: `description ${index}`, highlight: `<<<task>>> ${index}`, ...overrides,
});
const doc = (position = 0, overrides: Record<string, unknown> = {}) => ({
  docId, spaceId, docPath: 'guides/release.md', docTitle: 'Release guide', headingPath: 'Release § Window', position,
  snippet: `section ${position}`, ...overrides,
});
const page = (items: unknown[], overrides: Record<string, unknown> = {}) => ({
  items, total: items.length, page: 1, pageSize: 20, totalPages: items.length ? 1 : 0,
  hasNext: false, hasPrev: false, ...overrides,
});
const all = () => ({
  messages: page([0, 1, 2, 3].map((index) => message(index)), { total: 7 }),
  tasks: page([0, 1, 2, 3].map((index) => task(index)), { total: 6 }),
  docs: [doc(1), doc(2), doc(0, { docId: otherDocId, docTitle: 'Other guide' })],
});

function payloadFor(path: string): unknown {
  const params = new URLSearchParams(path.split('?')[1]);
  const type = params.get('type') ?? 'all';
  const currentPage = Number(params.get('page') ?? 1);
  if (type === 'all') return all();
  if (type === 'docs') return { messages: null, tasks: null, docs: [doc(1)] };
  if (type === 'tasks') return { messages: null, tasks: page([task()], { page: currentPage }), docs: null };
  return { messages: page([message()], { page: currentPage }), tasks: null, docs: null };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  currentParams = new URLSearchParams();
  mockReplace.mockReset();
  request.mockReset();
  request.mockImplementation(async ({ path }) => payloadFor(path));
  (window.requestAnimationFrame as jest.Mock).mockImplementation((callback: FrameRequestCallback) => { callback(0); return 1; });
});

afterEach(() => jest.useRealTimers());

it('keeps empty q request-free with a lightweight start state and no Tabs', () => {
  currentParams = new URLSearchParams('q=%20&type=messages&page=3');
  render(<SearchScene />);
  expect(screen.getByRole('heading', { name: '从一个关键词开始' })).toBeInTheDocument();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByText('搜索你有权访问的消息、任务和文档。')).toBeInTheDocument();
  expect(screen.queryByText(/结果只保留在当前页面内存中/)).toBeNull();
  expect(screen.queryByText(/按 Enter 立即搜索/)).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('debounces URL writes for 300ms and Enter submits immediately without a second write', async () => {
  jest.useFakeTimers();
  const view = render(<SearchScene />);
  const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
  fireEvent.change(input, { target: { value: '  port  ' } });
  act(() => jest.advanceTimersByTime(299));
  expect(mockReplace).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(1));
  expect(mockReplace).toHaveBeenCalledWith('/search?q=port', { scroll: false });
  view.unmount();

  mockReplace.mockClear();
  render(<SearchScene />);
  const second = screen.getByRole('searchbox', { name: '全局搜索关键词' });
  fireEvent.change(second, { target: { value: 'enter now' } });
  fireEvent.keyDown(second, { key: 'Enter' });
  expect(mockReplace).toHaveBeenCalledWith('/search?q=enter+now', { scroll: false });
  act(() => jest.advanceTimersByTime(400));
  expect(mockReplace).toHaveBeenCalledTimes(1);
});

it('adopts external URL edits but does not swallow a trailing space from its own trimmed write', () => {
  currentParams = new URLSearchParams('q=port');
  const view = render(<SearchScene />);
  const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
  fireEvent.change(input, { target: { value: 'port ' } });
  view.rerender(<SearchScene />);
  expect(input).toHaveValue('port ');
  currentParams = new URLSearchParams('q=external&type=docs');
  view.rerender(<SearchScene />);
  expect(input).toHaveValue('external');
});

it('restores q/type/page and ignores late responses from an aborted URL snapshot', async () => {
  currentParams = new URLSearchParams('q=old&type=messages&page=2');
  const old = deferred<unknown>();
  const fresh = deferred<unknown>();
  const signals = new Map<string, AbortSignal | undefined>();
  request.mockImplementation(({ path, signal }) => {
    signals.set(path.includes('q=old') ? 'old' : 'fresh', signal);
    return (path.includes('q=old') ? old.promise : fresh.promise) as Promise<unknown>;
  });
  const view = render(<SearchScene />);
  await waitFor(() => expect(signals.has('old')).toBe(true));
  currentParams = new URLSearchParams('q=fresh&type=tasks&page=3');
  view.rerender(<SearchScene />);
  await waitFor(() => expect(signals.has('fresh')).toBe(true));
  expect(signals.get('old')?.aborted).toBe(true);
  fresh.resolve({ messages: null, tasks: page([{ ...task(), title: 'fresh task' }], { page: 3 }), docs: null });
  expect(await screen.findByRole('link', { name: '打开任务：fresh task' })).toBeInTheDocument();
  expect(screen.getByRole('searchbox')).toHaveValue('fresh');
  expect(screen.getByRole('tab', { name: /任务/ })).toHaveAttribute('aria-selected', 'true');
  old.resolve({ messages: page([{ ...message(), contentSnippet: 'stale message', highlight: null }], { page: 2 }), tasks: null, docs: null });
  await Promise.resolve();
  expect(screen.queryByText('stale message')).toBeNull();
});

it('uses server totals, three-row previews, docId dedupe and real deep links', async () => {
  currentParams = new URLSearchParams('q=release');
  render(<SearchScene />);
  expect(await screen.findByText('另有1段命中')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: /消息.*07/ })).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: /任务.*06/ })).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: '文档' })).toBeInTheDocument();
  expect(screen.getAllByRole('link', { name: /打开消息：/ })).toHaveLength(3);
  expect(screen.getAllByRole('link', { name: /打开任务：/ })).toHaveLength(3);
  expect(screen.getAllByRole('link', { name: /打开文档：/ })).toHaveLength(2);
  expect(screen.getByRole('link', { name: '打开消息：message 0' })).toHaveAttribute('href', `/topics/${topicId}?message=${messageId}`);
  expect(screen.getByRole('link', { name: '打开任务：task 0' })).toHaveAttribute('href', `/boards/${boardId}?taskId=${taskId}`);
  expect(screen.getByRole('link', { name: '打开文档：Release guide' })).toHaveAttribute('href', `/docs/${spaceId}/${docId}#section-1`);
  expect(screen.getByRole('link', { name: /在经验库中继续搜索/ })).toHaveAttribute('href', '/experiences?q=release');
});

it('distinguishes document links by path after grouping repeated preview hits', async () => {
  currentParams = new URLSearchParams('q=release');
  request.mockResolvedValue({ ...all(), docs: [doc(0), doc(1), doc(2, { docId: otherDocId, docPath: 'archive/release.md' })] });
  render(<SearchScene />);
  expect(await screen.findByRole('link', { name: '打开文档：Release guide，guides/release.md' }))
    .toHaveAttribute('href', `/docs/${spaceId}/${docId}#section-0`);
  expect(screen.getByRole('link', { name: '打开文档：Release guide，archive/release.md' }))
    .toHaveAttribute('href', `/docs/${spaceId}/${otherDocId}#section-2`);
  expect(screen.getByText('另有1段命中')).toBeInTheDocument();
});

it('uses visible positions when one path matches several sections or spaces', async () => {
  currentParams = new URLSearchParams('q=release&type=docs');
  request.mockResolvedValue({ messages: null, tasks: null, docs: [
    doc(1), doc(2), doc(1, { spaceId: boardId, docId: otherDocId }),
  ] });
  render(<SearchScene />);
  const links = await screen.findAllByRole('link', { name: /打开文档：Release guide，guides\/release.md，第\d条/ });
  expect(links).toHaveLength(3);
  links.forEach((link, index) => {
    expect(link).toHaveTextContent(`第${index + 1}条`);
    expect(link).toHaveAccessibleName(`打开文档：Release guide，guides/release.md，第${index + 1}条`);
  });
  expect(links[1]).toHaveAttribute('href', `/docs/${spaceId}/${docId}#section-2`);
  expect(links[2]).toHaveAttribute('href', `/docs/${boardId}/${otherDocId}#section-1`);
});

it('moves focus to the newly committed result heading after preview and pagination navigation', async () => {
  currentParams = new URLSearchParams('q=release');
  const view = render(<SearchScene />);
  await screen.findByText('另有1段命中');
  fireEvent.click(screen.getAllByRole('button', { name: '查看全部' })[0]);
  expect(mockReplace).toHaveBeenCalledWith('/search?q=release&type=messages', { scroll: false });
  currentParams = new URLSearchParams('q=release&type=messages');
  view.rerender(<SearchScene />);
  await screen.findByRole('link', { name: '打开消息：message 0' });
  expect(screen.getByRole('heading', { name: '消息搜索结果' })).toHaveFocus();

  request.mockResolvedValue({ messages: page([message()], { total: 40, page: 1, totalPages: 2, hasNext: true }), tasks: null, docs: null });
  currentParams = new URLSearchParams('q=release&type=messages&page=1');
  view.rerender(<SearchScene />);
  await waitFor(() => expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  currentParams = new URLSearchParams('q=release&type=messages&page=2');
  view.rerender(<SearchScene />);
  expect(await screen.findByRole('heading', { name: '消息搜索结果' })).toHaveFocus();
});

it('distinguishes zero results from a legal out-of-range page and exposes both recovery directions', async () => {
  currentParams = new URLSearchParams('q=none&type=messages&page=9');
  request.mockResolvedValue({ messages: page([], { total: 20, page: 9, totalPages: 1 }), tasks: null, docs: null });
  render(<SearchScene />);
  expect(await screen.findByRole('heading', { name: '这一页没有结果' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '回第1页' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '上一页' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '没有找到消息' })).toBeNull();
});

it('reports docs section limits without pagination and never links a task with a null board', async () => {
  currentParams = new URLSearchParams('q=release&type=docs');
  request.mockResolvedValue({ messages: null, tasks: null, docs: Array.from({ length: 20 }, (_, index) => doc(index)) });
  const view = render(<SearchScene />);
  expect(await screen.findByText('前20段命中（可能还有更多）')).toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: /分页/ })).toBeNull();
  view.unmount();

  currentParams = new URLSearchParams('q=release&type=tasks');
  request.mockResolvedValue({ messages: null, tasks: page([task(0, { boardId: null })]), docs: null });
  render(<SearchScene />);
  expect(await screen.findByText('任务详情不可用')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '打开任务：task 0' })).toBeNull();
});

it('distinguishes aggregate, single-type and docs zero results with real next steps', async () => {
  currentParams = new URLSearchParams('q=none');
  request.mockResolvedValue({ messages: page([]), tasks: page([]), docs: [] });
  const view = render(<SearchScene />);
  expect(await screen.findByRole('heading', { name: '没有找到结果' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /在经验库中继续搜索/ })).toBeInTheDocument();
  view.unmount();

  currentParams = new URLSearchParams('q=none&type=messages');
  request.mockResolvedValue({ messages: page([]), tasks: null, docs: null });
  const messagesView = render(<SearchScene />);
  expect(await screen.findByRole('heading', { name: '没有找到消息' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '修改关键词' })).toBeInTheDocument();
  expect(screen.getByRole('status')).not.toHaveTextContent('第1/0页');
  expect(screen.getByRole('status')).toHaveTextContent('消息共0条');
  expect(screen.queryByRole('heading', { name: '这一页没有结果' })).toBeNull();
  messagesView.unmount();

  currentParams = new URLSearchParams('q=none&type=docs');
  request.mockResolvedValue({ messages: null, tasks: null, docs: [] });
  render(<SearchScene />);
  expect(await screen.findByRole('heading', { name: '没有找到文档' })).toBeInTheDocument();
  expect(screen.getByText('共0段命中', { exact: true })).toBeInTheDocument();
});

it('keeps errors distinct from empty results and retries the authenticated read', async () => {
  currentParams = new URLSearchParams('q=release');
  let attempts = 0;
  let retrySucceeds = false;
  request.mockImplementation(() => {
    attempts += 1;
    if (attempts === 1) return Promise.reject(new HttpError('network', '搜索网络失败'));
    if (!retrySucceeds) return Promise.reject(new HttpError('network', '重试仍然失败'));
    return Promise.resolve(all());
  });
  render(<SearchScene />);
  expect(await screen.findByRole('heading', { name: '搜索失败' })).toBeInTheDocument();
  expect(screen.getByText('搜索网络失败')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '没有找到结果' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试搜索' }));
  expect(await screen.findByText('重试仍然失败')).toBeInTheDocument();
  expect(screen.getByLabelText('搜索错误')).toHaveFocus();
  retrySucceeds = true;
  fireEvent.click(screen.getByRole('button', { name: '重试搜索' }));
  expect(await screen.findByText('另有1段命中')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '搜索总览' })).toHaveFocus();
  expect(attempts).toBeGreaterThanOrEqual(3);
});

it('renders highlight/XSS strings only as text and mark, and clear removes q/type/page', async () => {
  currentParams = new URLSearchParams('q=xss&type=messages');
  const xss = '<img src=x onerror=alert(1)><script>window.__xss=1</script>';
  request.mockResolvedValue({ messages: page([message(0, { contentSnippet: xss, highlight: `<<<safe>>>${xss}` })]), tasks: null, docs: null });
  render(<SearchScene />);
  expect(await screen.findByText('safe')).toBeInTheDocument();
  expect(screen.getByText('safe').tagName).toBe('MARK');
  expect(screen.getByText(xss)).toBeInTheDocument();
  expect(document.querySelector('#root img, img[src="x"], script')).toBeNull();
  expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
  expect(screen.getByRole('searchbox')).toHaveValue('');
  expect(mockReplace).toHaveBeenCalledWith('/search', { scroll: false });
});


describe('review regressions', () => {
  it('does not let a delayed local echo overwrite a newer draft', () => {
    jest.useFakeTimers();
    const view = render(<SearchScene />);
    const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
    fireEvent.change(input, { target: { value: 'abc' } });
    act(() => jest.advanceTimersByTime(300));
    expect(mockReplace).toHaveBeenCalledWith('/search?q=abc', { scroll: false });
    fireEvent.change(input, { target: { value: 'abcd' } });
    currentParams = new URLSearchParams('q=abc');
    view.rerender(<SearchScene />);
    expect(input).toHaveValue('abcd');
    act(() => jest.advanceTimersByTime(300));
    expect(mockReplace).toHaveBeenLastCalledWith('/search?q=abcd', { scroll: false });
    currentParams = new URLSearchParams('q=abcd');
    view.rerender(<SearchScene />);
    expect(input).toHaveValue('abcd');
  });

  it('does not let the clear echo swallow immediately typed text', () => {
    jest.useFakeTimers();
    currentParams = new URLSearchParams('q=abc');
    const view = render(<SearchScene />);
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
    fireEvent.change(input, { target: { value: 'x' } });
    currentParams = new URLSearchParams();
    view.rerender(<SearchScene />);
    expect(input).toHaveValue('x');
    act(() => jest.advanceTimersByTime(300));
    expect(mockReplace).toHaveBeenLastCalledWith('/search?q=x', { scroll: false });
  });

  it('restores an external page three request and UI without writing the URL again', async () => {
    currentParams = new URLSearchParams('q=old');
    const view = render(<SearchScene />);
    await screen.findByText('另有1段命中');
    mockReplace.mockClear();
    request.mockResolvedValue({ messages: page([message()], { total: 60, page: 3, totalPages: 3, hasPrev: true }), tasks: null, docs: null });
    currentParams = new URLSearchParams('q=external&type=messages&page=3');
    view.rerender(<SearchScene />);
    await screen.findByRole('link', { name: '打开消息：message 0' });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/search?q=external&type=messages&page=3&pageSize=20' }));
    expect(screen.getByText('第3/3页', { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('external');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('focuses the error container when a tab request fails', async () => {
    currentParams = new URLSearchParams('q=release');
    const view = render(<SearchScene />);
    await screen.findByText('另有1段命中');
    fireEvent.click(screen.getAllByRole('button', { name: '查看全部' })[0]);
    request.mockRejectedValueOnce(new HttpError('network', 'tab failed'));
    currentParams = new URLSearchParams('q=release&type=messages');
    view.rerender(<SearchScene />);
    expect(await screen.findByText('tab failed')).toBeInTheDocument();
    expect(screen.getByLabelText('搜索错误')).toHaveFocus();
    expect(document.body).not.toHaveFocus();
  });

  it('returns an invalid page directly to page one from both recovery actions', async () => {
    currentParams = new URLSearchParams('q=none&type=messages&page=9');
    request.mockResolvedValue({ messages: page([], { total: 20, page: 9, totalPages: 1 }), tasks: null, docs: null });
    render(<SearchScene />);
    fireEvent.click(await screen.findByRole('button', { name: '上一页' }));
    expect(mockReplace).toHaveBeenCalledWith('/search?q=none&type=messages', { scroll: false });
    fireEvent.click(screen.getByRole('button', { name: '回第1页' }));
    expect(mockReplace).toHaveBeenLastCalledWith('/search?q=none&type=messages', { scroll: false });
    expect(mockReplace).toHaveBeenCalledTimes(2);
  });

  it('enforces UTF-16 input length and lets IME Enter debounce exactly once', () => {
    jest.useFakeTimers();
    render(<SearchScene />);
    const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
    fireEvent.change(input, { target: { value: '😀'.repeat(201) } });
    expect(input).toHaveValue('😀'.repeat(100));
    expect((input as HTMLInputElement).value.length).toBe(200);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(mockReplace).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(300));
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace.mock.calls[0][0]).toContain('/search?q=');
  });

  it('falls back from empty highlights and renders Chinese status with full readable time', async () => {
    currentParams = new URLSearchParams('q=fallback');
    request.mockResolvedValue({
      messages: page([message(0, { contentSnippet: 'fallback body', highlight: '' })]),
      tasks: page([task(0, { title: 'fallback task', highlight: '' })]),
      docs: [],
    });
    render(<SearchScene />);
    expect(await screen.findByText('fallback body')).toBeInTheDocument();
    expect(screen.getByText('fallback task')).toBeInTheDocument();
    expect(screen.getByText('进行中')).toBeInTheDocument();
    const times = Array.from(document.querySelectorAll('time'));
    expect(times.length).toBeGreaterThanOrEqual(2);
    for (const time of times) {
      expect(time).toHaveAttribute('title', expect.stringContaining(':'));
      expect(time.textContent).toMatch(/\d{2}:\d{2}/);
      expect(time.textContent).not.toMatch(/:\d{2}:\d{2}/);
    }
  });

  it('keeps stale doc ownership unlinkable while normal docs and XSS text remain visible', async () => {
    currentParams = new URLSearchParams('q=xss&type=docs');
    const xss = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    request.mockResolvedValue({ messages: null, tasks: null, docs: [
      doc(1, { spaceId: '', docTitle: xss, docPath: xss, snippet: xss }),
      doc(2, { docId: otherDocId, docTitle: 'healthy doc' }),
    ] });
    render(<SearchScene />);
    expect(await screen.findByText('文档归属不可用')).toBeInTheDocument();
    expect(screen.getAllByText(xss).length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByRole('link', { name: `打开文档：${xss}` })).toBeNull();
    expect(screen.getByRole('link', { name: '打开文档：healthy doc' })).toHaveAttribute('href', `/docs/${spaceId}/${otherDocId}#section-2`);
    expect(document.querySelector('img[src="x"], script')).toBeNull();
  });

  it('renders exact 19-hit copy and turns 21 hits into an error instead of 21 rows', async () => {
    currentParams = new URLSearchParams('q=release&type=docs');
    request.mockResolvedValueOnce({ messages: null, tasks: null, docs: Array.from({ length: 19 }, (_, index) => doc(index)) });
    const view = render(<SearchScene />);
    expect(await screen.findByText('共19段命中', { exact: true })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /打开文档：/ })).toHaveLength(19);
    view.unmount();

    request.mockResolvedValueOnce({ messages: null, tasks: null, docs: Array.from({ length: 21 }, (_, index) => doc(index)) });
    render(<SearchScene />);
    expect(await screen.findByRole('heading', { name: '搜索失败' })).toBeInTheDocument();
    expect(screen.queryAllByRole('link', { name: /打开文档：/ })).toHaveLength(0);
    expect(document.querySelectorAll('li')).toHaveLength(0);
  });

  it('keeps mobile 44px classes on rows, clear, pagination and experience entry', async () => {
    currentParams = new URLSearchParams('q=release&type=messages');
    request.mockResolvedValue({ messages: page([message()], { total: 40, totalPages: 2, hasNext: true }), tasks: null, docs: null });
    render(<SearchScene />);
    const row = await screen.findByRole('link', { name: '打开消息：message 0' });
    expect(row).toHaveClass('min-h-11');
    expect(screen.getByRole('searchbox', { name: '全局搜索关键词' })).toHaveClass('max-sm:min-h-11');
    expect(screen.getByRole('tab', { name: /消息/ })).toHaveClass('max-sm:min-h-11');
    expect(screen.getByRole('button', { name: '清空搜索' })).toHaveClass('h-11', 'w-11');
    expect(screen.getByRole('button', { name: '上一页' })).toHaveClass('max-sm:min-h-11');
    expect(screen.getByRole('button', { name: '下一页' })).toHaveClass('max-sm:min-h-11');
    expect(screen.getByRole('link', { name: /在经验库中继续搜索/ })).toHaveClass('min-h-11');
  });
});


it('keeps the real task title visible when only its description matches', async () => {
  currentParams = new URLSearchParams('q=latency&type=tasks');
  const title = 'Load test: 500 concurrent SSE streams';
  const context = '<<<p95/p99>>> latency remains within the reconnect budget';
  request.mockResolvedValue({ messages: null, tasks: page([task(0, {
    title,
    highlight: context,
    descriptionSnippet: 'p95/p99 latency remains within the reconnect budget',
  })]), docs: null });
  render(<SearchScene />);
  const row = await screen.findByRole('link', { name: `打开任务：${title}` });
  expect(screen.getByText(title)).toBeVisible();
  expect(row).toHaveTextContent(title);
  expect(row).toHaveTextContent('latency remains within the reconnect budget');
  expect(screen.getByText('p95/p99').tagName).toBe('MARK');
  expect(row).toHaveTextContent('进行中');
  expect(row.querySelector('time')).toHaveAttribute('title', expect.stringContaining(':'));
});


describe('final state and presentation contracts', () => {
  it('consumes each [A,B,A] echo once without adopting B externally', () => {
    jest.useFakeTimers();
    const view = render(<SearchScene />);
    const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
    for (const value of ['a', 'b', 'a']) {
      fireEvent.change(input, { target: { value } });
      act(() => jest.advanceTimersByTime(300));
    }
    expect(mockReplace.mock.calls.map(([href]) => href)).toEqual(['/search?q=a', '/search?q=b', '/search?q=a']);
    currentParams = new URLSearchParams('q=a');
    view.rerender(<SearchScene />);
    expect(input).toHaveValue('a');
    currentParams = new URLSearchParams('q=b');
    view.rerender(<SearchScene />);
    expect(input).toHaveValue('a');
    currentParams = new URLSearchParams('q=a');
    view.rerender(<SearchScene />);
    expect(input).toHaveValue('a');
  });

  it('does not retain focus intent after clicking the selected same-href tab', async () => {
    currentParams = new URLSearchParams('q=release');
    const view = render(<SearchScene />);
    await screen.findByText('另有1段命中');
    fireEvent.click(screen.getByRole('tab', { name: '全部' }));
    expect(mockReplace).not.toHaveBeenCalled();
    const input = screen.getByRole('searchbox', { name: '全局搜索关键词' });
    input.focus();
    fireEvent.change(input, { target: { value: 'next' } });
    currentParams = new URLSearchParams('q=next');
    view.rerender(<SearchScene />);
    await screen.findByText('另有1段命中');
    expect(input).toHaveFocus();
    expect(screen.getByRole('heading', { name: '搜索总览' })).not.toHaveFocus();
  });

  it('shows the real Reconnect summary and only the messages extra-content action', async () => {
    currentParams = new URLSearchParams('q=Reconnect');
    request.mockResolvedValue({
      messages: page([0, 1, 2, 3].map((index) => message(index)), { total: 4 }),
      tasks: page([task(0), task(1)], { total: 2 }),
      docs: [doc(0), doc(1, { docId: otherDocId }), doc(2, { docId: assigneeId })],
    });
    render(<SearchScene />);
    expect(await screen.findByText('消息 4 · 任务 2 · 文档 3 段命中', { exact: true })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '查看全部' })).toHaveLength(1);
    expect(within(screen.getByRole('region', { name: '消息' })).getByRole('button', { name: '查看全部' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: '任务' })).queryByRole('button', { name: '查看全部' })).toBeNull();
    expect(within(screen.getByRole('region', { name: '文档' })).queryByRole('button', { name: '查看全部' })).toBeNull();
  });

  it('uses the bounded all-docs summary without inventing a total', async () => {
    currentParams = new URLSearchParams('q=bounded');
    request.mockResolvedValue({ messages: page([]), tasks: page([]), docs: Array.from({ length: 20 }, (_, index) => doc(index)) });
    render(<SearchScene />);
    expect(await screen.findByText('消息 0 · 任务 0 · 文档前20段（可能更多）', { exact: true })).toBeInTheDocument();
  });

  it('omits single-page pagination and renders uppercase priority tones', async () => {
    currentParams = new URLSearchParams('q=priority&type=tasks');
    request.mockResolvedValue({ messages: null, tasks: page([
      task(0, { priority: 'p0' }), task(1, { priority: 'p1' }), task(2, { priority: 'p2' }), task(3, { priority: 'p3' }),
    ], { total: 4, totalPages: 1 }), docs: null });
    render(<SearchScene />);
    expect(await screen.findByText('P0')).toHaveClass('border-rose/60');
    expect(screen.getByText('P1')).toHaveClass('border-amber/60');
    expect(screen.getByText('P2')).toHaveClass('border-line2');
    expect(screen.getByText('P3')).toHaveClass('border-line2');
    expect(screen.queryByRole('navigation', { name: '任务搜索结果分页' })).toBeNull();
  });
});
