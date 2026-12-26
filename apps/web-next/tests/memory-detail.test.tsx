import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import MemoryDetailScene from '../src/scenes/memory/MemoryDetailScene';
import { HttpError } from '../src/lib/http';
import { memoryWorkbenchHref } from '../src/lib/memory-routes';
import {
  parseMemoryHistory, parseMemoryRepresentationResponse, parseMemoryView, readMemoryCorrectionChain, readMemoryHistory,
  readMemoryNomination, readMemoryRepresentation, readMemorySourceTask, readMemoryView,
} from '../src/lib/memory-api';
import {
  BOARD_ID, DOC_ID, LEDGER_ID, LEDGER_ID_2, memoryFullRow, memoryHistoryWire, memoryMetadataRow, memorySource,
  memoryViewWire, PROJECT_ID, PROJECT_ID_2, representationBody, SPACE_ID, TASK_ID,
} from './memory-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({
  status: 'authenticated', user: { id: 'reader', role: 'editor' }, getAccessToken: detailAuthAccess, refreshAccessToken: detailAuthRefresh,
}) }));
const detailAuthAccess = () => 'token';
const detailAuthRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../src/lib/memory-api', () => ({
  ...jest.requireActual('../src/lib/memory-api'),
  readMemoryNomination: jest.fn(), readMemoryCorrectionChain: jest.fn(), readMemoryView: jest.fn(),
  readMemoryHistory: jest.fn(), readMemoryRepresentation: jest.fn(), readMemorySourceTask: jest.fn(),
}));
const nominationMock = jest.mocked(readMemoryNomination);
const chainMock = jest.mocked(readMemoryCorrectionChain);
const viewMock = jest.mocked(readMemoryView);
const historyMock = jest.mocked(readMemoryHistory);
const representationMock = jest.mocked(readMemoryRepresentation);
const sourceTaskMock = jest.mocked(readMemorySourceTask);
const mockPush = jest.fn();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  mockPush.mockReset();
  nominationMock.mockReset(); chainMock.mockReset(); viewMock.mockReset(); historyMock.mockReset(); representationMock.mockReset(); sourceTaskMock.mockReset();
  nominationMock.mockResolvedValue(memoryFullRow());
  chainMock.mockResolvedValue({ rows: [memoryFullRow()], truncated: false });
  viewMock.mockResolvedValue(parseMemoryView(memoryViewWire()));
  historyMock.mockResolvedValue(parseMemoryHistory(memoryHistoryWire()));
  representationMock.mockResolvedValue(parseMemoryRepresentationResponse({ engine: { representation: representationBody({ representation_id: 'rep_old', body: '历史完整正文' }) }, trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: 'advisory' }));
});

it('uses response projectId over URL, renders frozen content as text, and creates only context-backed source links', async () => {
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID_2} version={null} />);
  expect(await screen.findByTestId('memory-detail-content')).toHaveTextContent('<script>alert(1)</script>');
  expect(document.querySelector('script')).toBeNull();
  expect(chainMock).toHaveBeenCalledWith('token', PROJECT_ID, expect.any(AbortSignal));
  expect(screen.getByText(/URL 的 project 与详情响应不一致/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '打开当前文档' })).toHaveAttribute('href', `/docs/${SPACE_ID}/${DOC_ID}#section-3`);
});

it('keeps chain cap and current-version navigation visible without gating the body', async () => {
  const root = memoryFullRow({ id: LEDGER_ID, status: 'superseded' });
  const current = memoryFullRow({ id: LEDGER_ID_2, correctionOf: LEDGER_ID, createdAt: '2026-11-24T02:00:00.000Z' });
  chainMock.mockResolvedValue({ rows: [root, current], truncated: true });
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  expect(await screen.findByTestId('memory-detail-content')).toBeInTheDocument();
  expect(await screen.findByText(/5 页 × 100 行上限/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '回到现行版本' }));
  expect(mockPush).toHaveBeenCalledWith(`/memory/${LEDGER_ID}?project=${PROJECT_ID}&v=${LEDGER_ID_2}`, { scroll: false });
});

it('switches versions in place and hides page-only chrome when rendered in the drawer', async () => {
  const root = memoryFullRow({ id: LEDGER_ID, status: 'superseded' });
  const current = memoryFullRow({ id: LEDGER_ID_2, correctionOf: LEDGER_ID, createdAt: '2026-11-24T02:00:00.000Z' });
  chainMock.mockResolvedValue({ rows: [root, current], truncated: false });
  const onSelectVersion = jest.fn();
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} variant="drawer" onSelectVersion={onSelectVersion} />);
  expect(await screen.findByTestId('memory-detail-content')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /返回原账本视图|返回当前项目账本/ })).toBeNull();
  expect(screen.getByTestId('memory-detail-scene')).toHaveAttribute('data-variant', 'drawer');
  fireEvent.click(await screen.findByRole('button', { name: '回到现行版本' }));
  expect(mockPush).not.toHaveBeenCalled();
  expect(onSelectVersion).toHaveBeenCalledWith(LEDGER_ID_2);
});

it('shows four ladder states, opens current body with zero representation request, and lazy-loads history/body', async () => {
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  await screen.findByTestId('memory-slot-R0');
  expect(screen.getByTestId('memory-slot-R0')).toHaveAttribute('data-state', 'current_materialized');
  expect(screen.getByTestId('memory-slot-R1')).toHaveAttribute('data-state', 'historical_only');
  expect(screen.getByTestId('memory-slot-R2')).toHaveAttribute('data-state', 'missing_within_available');
  expect(screen.getByTestId('memory-slot-R3')).toHaveAttribute('data-state', 'beyond_available');
  expect(historyMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('memory-slot-R0'));
  expect((await screen.findAllByText('当前表示正文')).length).toBeGreaterThan(0);
  expect(representationMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }));
  fireEvent.click(screen.getByRole('button', { name: '展开并读取' }));
  await waitFor(() => expect(historyMock).toHaveBeenCalledTimes(1));
  fireEvent.click(await screen.findByText('旧版本预览'));
  expect(await screen.findByText('历史完整正文')).toBeInTheDocument();
  expect(representationMock).toHaveBeenCalledWith('token', PROJECT_ID, 'mem_1', 'rep_old', expect.any(AbortSignal));
});

it('makes no engine request for unformed or metadata rows and keeps the reasons distinct', async () => {
  nominationMock.mockResolvedValue(memoryFullRow({ engineMemoryIds: [] }));
  const view = render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  expect(await screen.findByText(/尚未形成引擎记忆/)).toBeInTheDocument();
  expect(viewMock).not.toHaveBeenCalled();
  expect(historyMock).not.toHaveBeenCalled();
  nominationMock.mockResolvedValue(memoryMetadataRow());
  chainMock.mockResolvedValue({ rows: [memoryMetadataRow()], truncated: false });
  view.rerender(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={LEDGER_ID_2} />);
  expect(await screen.findByText(/当前仅有元数据权限/)).toBeInTheDocument();
  expect(viewMock).not.toHaveBeenCalled();
});

it('degrades a 404 engine projection independently while retaining the ledger body', async () => {
  viewMock.mockRejectedValue(new HttpError('http', 'missing', 404, 14003));
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  expect(await screen.findByTestId('memory-detail-content')).toBeInTheDocument();
  expect(await screen.findByText(/映射可能缺失，或来源已不可见/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
});

it('resolves task/comment source boardId from the real task read before linking', async () => {
  nominationMock.mockResolvedValue(memoryFullRow({ sources: [memorySource({ type: 'task', id: TASK_ID, parent: null, readWith: { tool: 'follow_up_task', params: { taskId: TASK_ID } } })] }));
  sourceTaskMock.mockResolvedValue({ id: TASK_ID, boardId: BOARD_ID });
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  const link = await screen.findByRole('link', { name: '打开当前任务' });
  expect(link).toHaveAttribute('href', `/boards/${BOARD_ID}?taskId=${TASK_ID}`);
  expect(sourceTaskMock).toHaveBeenCalledWith('token', TASK_ID, expect.any(AbortSignal));
});

it('renders a single uncapped row as a concise no-correction state rather than a one-node chain', async () => {
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  expect(await screen.findByText('这条账本没有更正关系。')).toBeInTheDocument();
  expect(screen.queryByRole('list', { name: '更正主链' })).toBeNull();
});

it('uses response projectId for view and history when the URL project is wrong', async () => {
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID_2} version={null} />);
  await screen.findByTestId('memory-slot-R0');
  expect(viewMock).toHaveBeenCalledWith('token', PROJECT_ID, 'mem_1', expect.any(AbortSignal));
  fireEvent.click(screen.getByRole('button', { name: '展开并读取' }));
  await waitFor(() => expect(historyMock).toHaveBeenCalledWith('token', PROJECT_ID, 'mem_1', 'R0', expect.any(AbortSignal)));
});

it('labels a 100-of-101 history response with a cursor as a bounded window', async () => {
  const wire = memoryHistoryWire();
  wire.engine.page = { ...wire.engine.page, total: 101, loaded: 100, next_cursor: 'next-page', partial: true, truncated: true };
  historyMock.mockResolvedValue(parseMemoryHistory(wire));
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  await screen.findByTestId('memory-slot-R0');
  fireEvent.click(screen.getByRole('button', { name: '展开并读取' }));
  expect(await screen.findByTestId('memory-history-window')).toHaveTextContent('当前展示 100/101 条');
  expect(screen.getByText(/历史投影 partial\/truncated/)).toBeInTheDocument();
});

it('aborts R0 history on an R1 switch and ignores the late R0 response', async () => {
  const r0 = deferred<Awaited<ReturnType<typeof parseMemoryHistory>>>();
  const r1 = deferred<Awaited<ReturnType<typeof parseMemoryHistory>>>();
  historyMock.mockImplementation((_token, _project, _memory, resolution) => resolution === 'R0' ? r0.promise : r1.promise);
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  await screen.findByTestId('memory-slot-R0');
  fireEvent.click(screen.getByRole('button', { name: '展开并读取' }));
  await waitFor(() => expect(historyMock).toHaveBeenCalledWith('token', PROJECT_ID, 'mem_1', 'R0', expect.any(AbortSignal)));
  const firstSignal = historyMock.mock.calls[0][4];
  fireEvent.change(screen.getByLabelText('历史分辨率'), { target: { value: 'R1' } });
  await waitFor(() => expect(historyMock).toHaveBeenCalledWith('token', PROJECT_ID, 'mem_1', 'R1', expect.any(AbortSignal)));
  expect(firstSignal.aborted).toBe(true);
  const r1Wire = memoryHistoryWire();
  r1Wire.engine.resolution = 'R1';
  r1Wire.engine.items = [{ ...r1Wire.engine.items[0], resolution: 'R1', representation_id: 'rep_r1', preview: 'R1 ONLY' }];
  await act(async () => r1.resolve(parseMemoryHistory(r1Wire)));
  expect(await screen.findByText('R1 ONLY')).toBeInTheDocument();
  await act(async () => r0.resolve(parseMemoryHistory(memoryHistoryWire())));
  expect(screen.queryByText('旧版本预览')).toBeNull();
  expect(screen.getByText('R1 ONLY')).toBeInTheDocument();
});

it('keeps withdrawn out of the main chain but clickable in the audit area without changing current', async () => {
  const withdrawnId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const root = memoryFullRow({ id: LEDGER_ID, status: 'superseded' });
  const current = memoryFullRow({ id: LEDGER_ID_2, correctionOf: LEDGER_ID, subject: 'Current correction' });
  const withdrawn = memoryFullRow({ id: withdrawnId, status: 'withdrawn', formationState: 'failed', engineMemoryIds: [], correctionOf: LEDGER_ID, subject: 'Withdrawn audit attempt' });
  chainMock.mockResolvedValue({ rows: [root, current, withdrawn], truncated: false });
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  const main = await screen.findByRole('list', { name: '更正主链' });
  expect(within(main).queryByText('Withdrawn audit attempt')).toBeNull();
  expect(within(main).getByText('Current correction')).toBeInTheDocument();
  expect(within(main).getByText('现行版本')).toBeInTheDocument();
  const audit = screen.getByRole('region', { name: '未达成更正尝试' });
  fireEvent.click(within(audit).getByRole('button', { name: /Withdrawn audit attempt/ }));
  expect(mockPush).toHaveBeenCalledWith(`/memory/${LEDGER_ID}?project=${PROJECT_ID}&v=${withdrawnId}`, { scroll: false });
});

it('warns instead of re-anchoring a missing route A to an explicit version B', async () => {
  nominationMock.mockResolvedValue(memoryFullRow({ id: LEDGER_ID_2 }));
  chainMock.mockResolvedValue({ rows: [memoryFullRow({ id: LEDGER_ID_2 })], truncated: false });
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={LEDGER_ID_2} />);
  expect(await screen.findByText(/不会用显式 \?v= 版本替代锚点/)).toBeInTheDocument();
  expect(screen.queryByRole('list', { name: '更正主链' })).toBeNull();
  expect(screen.getByTestId('memory-detail-content')).toBeInTheDocument();
});

it('does not expose an unknown engine error message in the DOM', async () => {
  const secret = 'secret-engine-upstream-error';
  viewMock.mockRejectedValue(new HttpError('http', secret, 500));
  render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} />);
  expect(await screen.findByText('引擎投影暂时不可读，请稍后手动重试。')).toBeInTheDocument();
  expect(screen.queryByText(new RegExp(secret))).toBeNull();
});

it('restores a validated ledger from URL, preserves it across versions, and focuses the ready version heading', async () => {
  const from = memoryWorkbenchHref({ project: PROJECT_ID, tab: 'inactive', q: 'owner', mode: 'literal', page: 1, formation: 'all' });
  const root = memoryFullRow({ id: LEDGER_ID, status: 'superseded' });
  const current = memoryFullRow({ id: LEDGER_ID_2, correctionOf: LEDGER_ID, subject: 'Current from version' });
  nominationMock.mockImplementation(async (_token, id) => id === LEDGER_ID_2 ? current : root);
  chainMock.mockResolvedValue({ rows: [root, current], truncated: false });
  const view = render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} from={from} />);
  expect(await screen.findByRole('link', { name: '返回原账本视图' })).toHaveAttribute('href', from);
  fireEvent.click(await screen.findByRole('button', { name: '回到现行版本' }));
  expect(mockPush).toHaveBeenCalledWith(`/memory/${LEDGER_ID}?project=${PROJECT_ID}&v=${LEDGER_ID_2}&from=${encodeURIComponent(from)}`, { scroll: false });
  view.rerender(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={LEDGER_ID_2} from={from} />);
  await waitFor(() => expect(screen.getByTestId('memory-version-heading')).toHaveFocus());
});

it('rejects external and cross-project from contexts and falls back to the response project default', async () => {
  for (const from of ['https://evil.example/memory?project=' + PROJECT_ID, memoryWorkbenchHref({ project: PROJECT_ID_2, tab: 'committed', q: '', mode: 'semantic', page: 1, formation: 'all' })]) {
    nominationMock.mockResolvedValue(memoryFullRow());
    const view = render(<MemoryDetailScene id={LEDGER_ID} urlProject={PROJECT_ID} version={null} from={from} />);
    expect(await screen.findByRole('link', { name: '返回当前项目账本' })).toHaveAttribute('href', `/memory?project=${PROJECT_ID}`);
    view.unmount();
  }
});
