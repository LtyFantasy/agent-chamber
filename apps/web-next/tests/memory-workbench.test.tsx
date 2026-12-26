import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '../src/ui';
import MemoryWorkbench from '../src/scenes/memory/MemoryWorkbench';
import { memoryCredentialRefLooksSecret } from '../src/scenes/memory/MemoryProjectCreateDialog';
import { HttpError } from '../src/lib/http';
import { memoryWorkbenchHref } from '../src/lib/memory-routes';
import {
  createMemoryProject, readMemoryBindingTargets, readMemoryCorrectionChain, readMemoryNomination, readMemoryNominations, readMemoryProjects, readMemoryView, recallMemory,
} from '../src/lib/memory-api';
import {
  LEDGER_ID, LEDGER_ID_2, memoryFullRow, memoryMetadataRow, memoryNominationPage, memoryProject, memoryProjectPage, memoryRecall,
  PROJECT_ID, PROJECT_ID_2, TOPIC_ID, USER_ID,
} from './memory-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({
  status: 'authenticated', user: { id: USER_ID, role: 'editor' }, getAccessToken: authAccess, refreshAccessToken: authRefresh,
}) }));
const authAccess = () => 'token';
const authRefresh = jest.fn();
jest.mock('next/navigation', () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
}));
jest.mock('../src/lib/memory-api', () => ({
  ...jest.requireActual('../src/lib/memory-api'),
  readMemoryProjects: jest.fn(), readMemoryNominations: jest.fn(), recallMemory: jest.fn(),
  readMemoryBindingTargets: jest.fn(), createMemoryProject: jest.fn(),
  readMemoryNomination: jest.fn(), readMemoryCorrectionChain: jest.fn(), readMemoryView: jest.fn(),
}));

const projectsMock = jest.mocked(readMemoryProjects);
const nominationsMock = jest.mocked(readMemoryNominations);
const recallMock = jest.mocked(recallMemory);
const targetsMock = jest.mocked(readMemoryBindingTargets);
const createMock = jest.mocked(createMemoryProject);
const nominationMock = jest.mocked(readMemoryNomination);
const chainMock = jest.mocked(readMemoryCorrectionChain);
const viewMock = jest.mocked(readMemoryView);
const mockReplace = jest.fn();
const mockPush = jest.fn();
let currentParams = new URLSearchParams();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function renderWorkbench() { return render(<ToastProvider><MemoryWorkbench /></ToastProvider>); }

beforeEach(() => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&q=owner+ruling`);
  mockReplace.mockReset(); mockPush.mockReset();
  projectsMock.mockReset(); nominationsMock.mockReset(); recallMock.mockReset(); targetsMock.mockReset(); createMock.mockReset();
  nominationMock.mockReset(); chainMock.mockReset(); viewMock.mockReset();
  nominationMock.mockResolvedValue(memoryFullRow());
  chainMock.mockResolvedValue({ rows: [memoryFullRow()], truncated: false });
  viewMock.mockRejectedValue(new HttpError('http', 'engine unavailable', 503, 14000));
  projectsMock.mockResolvedValue(memoryProjectPage());
  targetsMock.mockResolvedValue([]);
  nominationsMock.mockImplementation(async (_token, _project, filters) => memoryNominationPage({
    items: [], total: 0, page: filters.page, pageSize: filters.pageSize,
  }));
  recallMock.mockResolvedValue(memoryRecall());
});
afterEach(() => jest.useRealTimers());

it('restores semantic URL state with the ledger visible, then swaps to recall results and back without auto POST', async () => {
  renderWorkbench();
  expect(await screen.findByRole('tablist', { name: '记忆账本归属' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '按需召回，不自动消耗配额' })).toBeNull();
  expect(recallMock).not.toHaveBeenCalled();
  expect(nominationsMock).toHaveBeenCalled();
  fireEvent.submit(screen.getByRole('search', { name: '记忆搜索工具' }));
  await waitFor(() => expect(recallMock).toHaveBeenCalledTimes(1));
  await screen.findByText(/召回主张/);
  expect(screen.queryByRole('tablist', { name: '记忆账本归属' })).toBeNull();
  const [, projectId, input] = recallMock.mock.calls[0];
  expect(projectId).toBe(PROJECT_ID);
  expect(input).toEqual({
    query: 'owner ruling', view: 'current', maxItems: 20,
    contextIdentity: `web-next:user:${USER_ID}:project:${PROJECT_ID}`, contextEpoch: expect.any(Number),
  });
  expect(input.contextEpoch).toBeLessThanOrEqual(1_000_000_000);
  expect(input.contextIdentity).not.toContain(input.query);
  expect(screen.queryByText(/排序权重 0/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回账本' }));
  expect(await screen.findByRole('tablist', { name: '记忆账本归属' })).toBeInTheDocument();
  expect(screen.queryByText(/召回主张/)).toBeNull();
});

it('aborts and discards a late recall when the project changes, without auto-submitting the new draft', async () => {
  const pending = deferred<Awaited<ReturnType<typeof recallMemory>>>();
  recallMock.mockReturnValue(pending.promise);
  projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject(), memoryProject({ id: PROJECT_ID_2, name: 'Second', slug: 'second' })], total: 2 }));
  const view = renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.submit(screen.getByRole('search', { name: '记忆搜索工具' }));
  await waitFor(() => expect(recallMock).toHaveBeenCalledTimes(1));
  const signal = recallMock.mock.calls[0][3];
  currentParams = new URLSearchParams(`project=${PROJECT_ID_2}&q=new+question`);
  view.rerender(<ToastProvider><MemoryWorkbench /></ToastProvider>);
  await screen.findByText('Second');
  expect(signal.aborted).toBe(true);
  await act(async () => { pending.resolve(memoryRecall({ items: [{ ...memoryRecall().items[0], subject: '迟到旧结果' }] })); });
  expect(screen.queryByText('迟到旧结果')).toBeNull();
  expect(recallMock).toHaveBeenCalledTimes(1);
});

it('distinguishes all-filtered zero results and preserves the trust frame', async () => {
  recallMock.mockResolvedValue(memoryRecall({ items: [], emptyReason: 'all_filtered', filteredByPermission: true }));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.submit(screen.getByRole('search', { name: '记忆搜索工具' }));
  expect(await screen.findByRole('heading', { name: '匹配内容均未显示' })).toBeInTheDocument();
  expect(screen.getByText(/必要时申请权限/)).toBeInTheDocument();
  expect(screen.queryByText(/群摘要/)).toBeNull();
  expect(screen.getByText('recall_test_1', { exact: false })).toBeInTheDocument();
});

it('explains unmapped hits without asking for source permissions', async () => {
  recallMock.mockResolvedValue(memoryRecall({ items: [], emptyReason: 'all_filtered', engineDataSuspect: true }));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.submit(screen.getByRole('search', { name: '记忆搜索工具' }));
  expect(await screen.findByText(/引擎自动生成的群摘要/)).toBeInTheDocument();
  expect(screen.getByText(/回到账本查看提名状态/)).toBeInTheDocument();
  expect(screen.queryByText(/申请权限|因来源权限被过滤/)).toBeNull();
});

it('keeps successful aggregate routes visible with per-route failure, real counts and the 100-row cap', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=nominations&mode=literal`);
  nominationsMock.mockImplementation(async (_token, _project, filters) => {
    if (filters.formationState === 'failed') throw new HttpError('http', 'failed route', 500);
    if (filters.formationState === 'submitted') return memoryNominationPage({
      items: [memoryFullRow({ formationState: 'submitted' })], total: 101, page: 1, pageSize: 100,
    });
    return memoryNominationPage({ items: [], total: 0, page: filters.page, pageSize: filters.pageSize });
  });
  renderWorkbench();
  expect(await screen.findByText(/1 路读取失败/)).toBeInTheDocument();
  expect(screen.getByText('保持 Chamber 账本独立')).toBeInTheDocument();
  expect(screen.getByText(/每路最多加载 100 条/)).toBeInTheDocument();
  expect(screen.getByText(/共 101 条，当前 1 条/)).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: '提名记录' })).toHaveTextContent('提名记录');
  expect(screen.getByRole('tab', { name: '提名记录' })).not.toHaveTextContent('101');
});

it('does not silently replace an unlisted URL project with the first visible project', async () => {
  currentParams = new URLSearchParams('project=not-listed&mode=literal');
  renderWorkbench();
  expect(await screen.findByRole('heading', { name: 'URL 中的项目不在当前可见列表' })).toBeInTheDocument();
  expect(nominationsMock).not.toHaveBeenCalled();
  expect(recallMock).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
});

it('validates the engine triple and preserves every draft field after a failed create without retrying', async () => {
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  createMock.mockRejectedValue(new HttpError('network', 'offline'));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Draft project' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'draft-project' } });
  fireEvent.change(screen.getByLabelText('引擎'), { target: { value: 'hument' } });
  fireEvent.click(screen.getByText('已有引擎绑定三键'));
  fireEvent.change(screen.getByLabelText('工作区 ID'), { target: { value: 'workspace-only' } });
  expect(screen.getByRole('button', { name: '创建项目' })).toBeDisabled();
  expect(screen.getByText(/三键必须全部填写或全部留空/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('引擎'), { target: { value: 'none' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  expect(await screen.findByText(/草稿已保留/)).toBeInTheDocument();
  expect(screen.getByLabelText('项目名称')).toHaveValue('Draft project');
  expect(screen.getByLabelText('短标识')).toHaveValue('draft-project');
  expect(screen.getAllByText('Readable topic').length).toBeGreaterThan(0);
  expect(createMock).toHaveBeenCalledTimes(1);
});

it('refreshes the project list before selecting a successfully created project', async () => {
  const created = memoryProject({ id: PROJECT_ID_2, name: 'Created', slug: 'created', engine: 'none', engineAvailability: { engine: 'none', available: false, reason: 'project_engine_unbound' } });
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  createMock.mockResolvedValue(created);
  projectsMock.mockResolvedValueOnce(memoryProjectPage()).mockResolvedValueOnce(memoryProjectPage({ items: [memoryProject(), created], total: 2 }));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Created' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'created' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(expect.stringContaining(`project=${PROJECT_ID_2}`), { scroll: false }));
  expect(projectsMock).toHaveBeenCalledTimes(2);
  expect(createMock).toHaveBeenCalledWith('token', {
    name: 'Created', slug: 'created', engine: 'none', bindings: [{ type: 'topic', id: TOPIC_ID }],
  }, expect.any(AbortSignal));
  expect(projectsMock.mock.invocationCallOrder[1]).toBeLessThan(mockPush.mock.invocationCallOrder[0]);
});

it('does not let default-first restoration race the selection of a project created from zero projects', async () => {
  currentParams = new URLSearchParams();
  const created = memoryProject({ id: PROJECT_ID_2, name: 'First created', slug: 'first-created', engine: 'none', engineAvailability: { engine: 'none', available: false, reason: 'project_engine_unbound' } });
  projectsMock.mockResolvedValueOnce(memoryProjectPage({ items: [], total: 0 })).mockResolvedValueOnce(memoryProjectPage({ items: [created], total: 1 }));
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  createMock.mockResolvedValue(created);
  renderWorkbench();
  expect(await screen.findByRole('heading', { name: '还没有记忆项目' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'First created' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'first-created' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/memory?project=${PROJECT_ID_2}`, { scroll: false }));
  expect(mockReplace).not.toHaveBeenCalled();
});

it('keeps the ledger dominant when semantic recall is disabled by the engine', async () => {
  projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject({
    engine: 'none', engineAvailability: { engine: 'none', available: false, reason: 'project_engine_unbound' },
  })] }));
  renderWorkbench();
  expect(await screen.findByRole('tablist', { name: '记忆账本归属' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '召回' })).toBeDisabled();
  expect(screen.getByText(/引擎不可用，账本仍可阅读/)).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '按需召回，不自动消耗配额' })).toBeNull();
  expect(recallMock).not.toHaveBeenCalled();
});

it('queries active nomination routes and defensively excludes withdrawn+failed rows from rows and counts', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=nominations`);
  const activeFailed = memoryFullRow({ id: LEDGER_ID, formationState: 'failed', subject: 'Active failed row' });
  const withdrawnFailed = memoryFullRow({
    id: LEDGER_ID_2, formationState: 'failed', status: 'withdrawn', engineMemoryIds: [], subject: 'Withdrawn failed row',
  });
  nominationsMock.mockImplementation(async (_token, _project, filters) => {
    if (filters.status === 'active' && filters.formationState === 'failed') {
      return memoryNominationPage({ items: [activeFailed, withdrawnFailed], total: 2, page: 1, pageSize: 100 });
    }
    if (filters.status === 'withdrawn') {
      return memoryNominationPage({ items: [withdrawnFailed], total: 1, page: 1, pageSize: 100 });
    }
    return memoryNominationPage({ items: [], total: 0, page: filters.page, pageSize: filters.pageSize });
  });
  const view = renderWorkbench();
  expect(await screen.findByText('Active failed row')).toBeInTheDocument();
  expect(screen.queryByText('Withdrawn failed row')).toBeNull();
  expect(screen.getByRole('tab', { name: '提名记录' })).not.toHaveTextContent('01');
  const nominationCalls = nominationsMock.mock.calls.filter(([, , filters]) => !!filters.formationState && filters.formationState !== 'committed');
  expect(nominationCalls).toHaveLength(6);
  for (const [, , filters] of nominationCalls) expect(filters.status).toBe('active');
  const aggregateCalls = nominationsMock.mock.calls.filter(([, , filters]) => filters.pageSize === 100);
  expect(aggregateCalls).toHaveLength(8);
  for (const [, , filters] of aggregateCalls) expect(filters).toMatchObject({ page: 1, pageSize: 100 });

  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=inactive`);
  view.rerender(<ToastProvider><MemoryWorkbench /></ToastProvider>);
  expect(await screen.findByText('Withdrawn failed row')).toBeInTheDocument();
  expect(screen.queryByText('Active failed row')).toBeNull();
});

it('debounces trimmed URL writes for 300ms, preserves a trailing-space draft and never auto-recalls', async () => {
  const view = renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  jest.useFakeTimers();
  const input = screen.getByRole('searchbox', { name: '搜索记忆' });
  fireEvent.change(input, { target: { value: 'owner ruling ' } });
  act(() => jest.advanceTimersByTime(500));
  expect(mockReplace).not.toHaveBeenCalled();
  view.rerender(<ToastProvider><MemoryWorkbench /></ToastProvider>);
  expect(input).toHaveValue('owner ruling ');
  expect(recallMock).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: 'owner ruling next' } });
  act(() => jest.advanceTimersByTime(200));
  fireEvent.change(input, { target: { value: 'owner ruling final ' } });
  act(() => jest.advanceTimersByTime(299));
  expect(mockReplace).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(1));
  expect(mockReplace).toHaveBeenCalledTimes(1);
  expect(mockReplace).toHaveBeenCalledWith(expect.stringContaining('q=owner+ruling+final'), { scroll: false });
  const writtenHref = mockReplace.mock.calls[0][0] as string;
  currentParams = new URLSearchParams(writtenHref.slice(writtenHref.indexOf('?') + 1));
  view.rerender(<ToastProvider><MemoryWorkbench /></ToastProvider>);
  expect(input).toHaveValue('owner ruling final ');
  expect(mockReplace).toHaveBeenCalledTimes(1);
  expect(recallMock).not.toHaveBeenCalled();
  view.unmount();
  act(() => jest.runOnlyPendingTimers());
  expect(mockReplace).toHaveBeenCalledTimes(1);
});

it('keeps project details collapsed and labels a none engine as a local ledger', async () => {
  projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject({
    engine: 'none', engineAvailability: { engine: 'none', available: false, reason: 'project_engine_unbound' },
  })] }));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  expect(screen.getByTestId('memory-project-disclosure')).not.toHaveAttribute('open');
  expect(screen.getByText('本地账本')).toBeInTheDocument();
  expect(screen.queryByText('引擎降级')).toBeNull();
});

it('recognizes common secret shapes while allowing ordinary ref-* credential references', () => {
  for (const secret of [
    'sk-secret', 'apikey_secret', 'ghp_secret', 'github_pat_secret', 'xoxb-secret', 'xoxp-secret',
    'AKIA1234567890ABCDEF', 'ASIA1234567890ABCDEF', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature',
  ]) expect(memoryCredentialRefLooksSecret(secret)).toBe(true);
  expect(memoryCredentialRefLooksSecret('ref-chamber-prod')).toBe(false);
  expect(memoryCredentialRefLooksSecret('credential-ref-1')).toBe(false);
});

it('blocks a secret-looking credential before create and reports the field error', async () => {
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Secret guard' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'secret-guard' } });
  fireEvent.change(screen.getByLabelText('引擎'), { target: { value: 'hument' } });
  fireEvent.click(screen.getByText('已有引擎绑定三键'));
  fireEvent.change(screen.getByLabelText('工作区 ID'), { target: { value: 'workspace' } });
  fireEvent.change(screen.getByLabelText('操作者 ID'), { target: { value: 'actor' } });
  fireEvent.change(screen.getByLabelText('凭据引用'), { target: { value: 'sk-do-not-send' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  expect(await screen.findByText('内容疑似密钥，已阻止提交。请改填 ref-* 等凭据引用。')).toBeInTheDocument();
  expect(createMock).not.toHaveBeenCalled();
});

it('sends an exact Hument triple payload, sanitizes failures and preserves every draft field', async () => {
  const secretFailure = 'top-secret-upstream-message-must-not-render';
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  createMock.mockRejectedValue(new HttpError('http', secretFailure, 500));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Hument draft' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'hument-draft' } });
  fireEvent.change(screen.getByLabelText('引擎'), { target: { value: 'hument' } });
  fireEvent.click(screen.getByText('已有引擎绑定三键'));
  fireEvent.change(screen.getByLabelText('工作区 ID'), { target: { value: 'workspace-1' } });
  fireEvent.change(screen.getByLabelText('操作者 ID'), { target: { value: 'actor-1' } });
  fireEvent.change(screen.getByLabelText('凭据引用'), { target: { value: 'ref-safe-production' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  expect(await screen.findByText(/服务暂时无法完成创建/)).toBeInTheDocument();
  expect(screen.queryByText(new RegExp(secretFailure))).toBeNull();
  expect(createMock).toHaveBeenCalledWith('token', {
    name: 'Hument draft', slug: 'hument-draft', engine: 'hument', bindings: [{ type: 'topic', id: TOPIC_ID }],
    engineWorkspaceId: 'workspace-1', engineActorId: 'actor-1', engineCredentialRef: 'ref-safe-production',
  }, expect.any(AbortSignal));
  expect(screen.getByLabelText('项目名称')).toHaveValue('Hument draft');
  expect(screen.getByLabelText('短标识')).toHaveValue('hument-draft');
  expect(screen.getByLabelText('引擎')).toHaveValue('hument');
  expect(screen.getByLabelText('工作区 ID')).toHaveValue('workspace-1');
  expect(screen.getByLabelText('操作者 ID')).toHaveValue('actor-1');
  expect(screen.getByLabelText('凭据引用')).toHaveValue('ref-safe-production');
  expect(screen.getByRole('button', { name: '移除绑定 Readable topic' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }));
  expect(await screen.findByTestId('memory-draft-close-confirmation')).toBeInTheDocument();
});

it('keeps governance-only workbench rows free of full content and disables recall submission', async () => {
  projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject({ canReadContent: false })] }));
  const full = memoryFullRow({ subject: 'SECRET SUBJECT', scope: 'SECRET SCOPE', contentExcerpt: 'SECRET EXCERPT', content: 'SECRET CONTENT' });
  nominationsMock.mockImplementation(async (_token, _project, filters) => memoryNominationPage({
    items: filters.formationState === 'committed' ? [full, memoryMetadataRow({ id: LEDGER_ID_2 })] : [],
    total: filters.formationState === 'committed' ? 2 : 0, page: filters.page, pageSize: filters.pageSize,
  }));
  renderWorkbench();
  expect(await screen.findByRole('region', { name: '仅元数据账本' })).toBeInTheDocument();
  for (const secret of ['SECRET SUBJECT', 'SECRET SCOPE', 'SECRET EXCERPT', full.sources[0].locator]) {
    expect(screen.queryByText(new RegExp(secret))).toBeNull();
  }
  expect(document.body.textContent).not.toContain('SECRET CONTENT');
  expect(screen.getAllByRole('link', { name: '查看账本元数据' })[0]).toHaveClass('min-h-11', 'inline-flex');
  expect(screen.getByRole('button', { name: '召回' })).toBeDisabled();
  fireEvent.submit(screen.getByRole('search', { name: '记忆搜索工具' }));
  expect(recallMock).not.toHaveBeenCalled();
});

it('blocks duplicate Enter synchronously without aborting the first recall', async () => {
  const pending = deferred<Awaited<ReturnType<typeof recallMemory>>>();
  recallMock.mockReturnValue(pending.promise);
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  const input = screen.getByRole('searchbox', { name: '搜索记忆' });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(recallMock).toHaveBeenCalledTimes(1);
  expect(recallMock.mock.calls[0][3].aborted).toBe(false);
});

it.each(['success', 'failure'] as const)('returning to the ledger aborts and ignores a late %s', async (outcome) => {
  const pending = deferred<Awaited<ReturnType<typeof recallMemory>>>();
  recallMock.mockReturnValue(pending.promise);
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.keyDown(screen.getByRole('searchbox', { name: '搜索记忆' }), { key: 'Enter' });
  const signal = recallMock.mock.calls[0][3];
  fireEvent.click(screen.getByRole('button', { name: '返回账本' }));
  expect(signal.aborted).toBe(true);
  await act(async () => {
    if (outcome === 'success') pending.resolve(memoryRecall({ items: [{ ...memoryRecall().items[0], subject: 'LATE RESULT' }] }));
    else pending.reject(new HttpError('http', 'late failure', 500));
  });
  expect(screen.queryByText(/LATE RESULT/)).toBeNull();
  expect(screen.queryByText('本次召回未完成')).toBeNull();
  expect(await screen.findByRole('tablist', { name: '记忆账本归属' })).toBeInTheDocument();
});

it('allows a changed draft to supersede the first request and ignores its later response', async () => {
  const first = deferred<Awaited<ReturnType<typeof recallMemory>>>();
  const second = deferred<Awaited<ReturnType<typeof recallMemory>>>();
  recallMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  const input = screen.getByRole('searchbox', { name: '搜索记忆' });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.change(input, { target: { value: 'second query' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(recallMock).toHaveBeenCalledTimes(2);
  expect(recallMock.mock.calls[0][3].aborted).toBe(true);
  await act(async () => {
    second.resolve(memoryRecall({ items: [{ ...memoryRecall().items[0], subject: 'SECOND RESULT' }] }));
  });
  expect(await screen.findByText(/SECOND RESULT/)).toBeInTheDocument();
  await act(async () => {
    first.resolve(memoryRecall({ items: [{ ...memoryRecall().items[0], subject: 'FIRST LATE RESULT' }] }));
  });
  expect(screen.queryByText(/FIRST LATE RESULT/)).toBeNull();
  expect(screen.getByText(/SECOND RESULT/)).toBeInTheDocument();
});

it('uses readable recall titles/body, folded diagnostics and sources, and focuses the ready heading', async () => {
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.submit(screen.getByRole('search', { name: '记忆搜索工具' }));
  const resultHeading = await screen.findByRole('heading', { name: '召回结果' });
  await waitFor(() => expect(resultHeading).toHaveFocus());
  expect(screen.getByRole('heading', { name: '召回主张' })).toHaveClass('text-subtitle', 'tracking-normal');
  expect(screen.getByText('冻结召回正文')).toHaveClass('text-body');
  const diagnostics = screen.getByTestId('memory-recall-diagnostics');
  expect(diagnostics).not.toHaveAttribute('open');
  expect(screen.getByText('1 条来源')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '查看账本详情' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '回账本' })).toBeNull();
});

it('shows only an error when every route for the current tab fails', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=nominations&mode=literal`);
  nominationsMock.mockImplementation(async (_token, _project, filters) => {
    if (filters.formationState === 'committed') return memoryNominationPage({ items: [], total: 0, page: filters.page, pageSize: filters.pageSize });
    throw new HttpError('http', 'unavailable', 500);
  });
  renderWorkbench();
  expect(await screen.findByRole('heading', { name: '当前账本分类暂不可读' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '没有提名记录' })).toBeNull();
  expect(screen.queryByTestId('memory-partial-empty')).toBeNull();
});

it('shows partial-zero feedback instead of a true empty state when some routes fail with zero rows', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=nominations&mode=literal`);
  nominationsMock.mockImplementation(async (_token, _project, filters) => {
    if (filters.formationState === 'failed') throw new HttpError('http', 'failed', 500);
    return memoryNominationPage({ items: [], total: 0, page: filters.page, pageSize: filters.pageSize });
  });
  renderWorkbench();
  expect(await screen.findByTestId('memory-partial-empty')).toHaveTextContent('已加载 0 条');
  expect(screen.queryByRole('heading', { name: '没有提名记录' })).toBeNull();
});

it('shows category-unavailable rather than zero matches when the selected formation route fails', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=nominations&formation=failed&mode=literal&q=needle`);
  nominationsMock.mockImplementation(async (_token, _project, filters) => {
    if (filters.formationState === 'failed') throw new HttpError('http', 'failed', 500);
    return memoryNominationPage({ items: [], total: 0, page: filters.page, pageSize: filters.pageSize });
  });
  renderWorkbench();
  expect(await screen.findByRole('heading', { name: '该分类暂不可读' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '当前窗口没有匹配行' })).toBeNull();
});

it('offers a real clear-keyword action in a literal empty state', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&mode=literal&q=no-match`);
  renderWorkbench();
  expect(await screen.findByRole('heading', { name: '当前页没有字面匹配' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '清除关键词' }));
  expect(mockReplace).toHaveBeenCalledWith(`/memory?project=${PROJECT_ID}&mode=literal`, { scroll: false });
});

it('carries a complete literal ledger from URL into detail links', async () => {
  currentParams = new URLSearchParams(`project=${PROJECT_ID}&tab=inactive&mode=literal&q=Linked`);
  const withdrawn = memoryFullRow({ status: 'withdrawn', formationState: 'failed', engineMemoryIds: [], subject: 'Linked withdrawn' });
  nominationsMock.mockImplementation(async (_token, _project, filters) => memoryNominationPage({
    items: filters.status === 'withdrawn' ? [withdrawn] : [], total: filters.status === 'withdrawn' ? 1 : 0,
    page: filters.page, pageSize: filters.pageSize,
  }));
  renderWorkbench();
  const link = await screen.findByRole('link', { name: /Linked withdrawn/ });
  const from = memoryWorkbenchHref({ project: PROJECT_ID, tab: 'inactive', q: 'Linked', mode: 'literal', page: 1, formation: 'all' });
  expect(link.getAttribute('href')).toContain(`from=${encodeURIComponent(from)}`);
});

it('opens the ledger detail in a right drawer without leaving the workbench', async () => {
  const row = memoryFullRow({ id: LEDGER_ID, subject: '抽屉里的主张', content: '冻结正文抽屉', engineMemoryIds: [] });
  nominationsMock.mockImplementation(async (_token, _project, filters) => memoryNominationPage({ items: [row], total: 1, page: filters.page, pageSize: filters.pageSize }));
  nominationMock.mockResolvedValue(row);
  renderWorkbench();
  fireEvent.click(await screen.findByRole('link', { name: /抽屉里的主张/ }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveAttribute('aria-modal', 'true');
  expect(await within(dialog).findByTestId('memory-detail-content')).toHaveTextContent('冻结正文抽屉');
  expect(mockPush).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭对话框' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps modifier-click on a ledger card as a real link to the detail route', async () => {
  const row = memoryFullRow({ id: LEDGER_ID, subject: '新标签页主张', engineMemoryIds: [] });
  nominationsMock.mockImplementation(async (_token, _project, filters) => memoryNominationPage({ items: [row], total: 1, page: filters.page, pageSize: filters.pageSize }));
  renderWorkbench();
  const link = await screen.findByRole('link', { name: /新标签页主张/ });
  // jsdom 会真的跟随 href；这里只阻断默认导航，应用侧不 preventDefault 才能证明修饰键走了链接。
  link.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(link, { ctrlKey: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(nominationMock).not.toHaveBeenCalled();
  expect(link.getAttribute('href')).toContain(`/memory/${LEDGER_ID}`);
});

it('requires inline confirmation before auto-registering Hument and invalidates it on edits', async () => {
  const created = memoryProject({ id: PROJECT_ID_2, name: 'Auto Hument', slug: 'auto-hument' });
  projectsMock.mockResolvedValueOnce(memoryProjectPage({ provisioningAvailable: true }))
    .mockResolvedValueOnce(memoryProjectPage({ items: [memoryProject(), created], total: 2, provisioningAvailable: true }));
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  createMock.mockResolvedValue(created);
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  expect(screen.getByLabelText('引擎')).toHaveValue('none');
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Auto Hument' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'auto-hument' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.change(screen.getByLabelText('引擎'), { target: { value: 'hument' } });
  const submit = screen.getByRole('button', { name: '创建项目并注册 Hument 工作区' });
  expect(submit).toBeInTheDocument();
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  expect(await screen.findByTestId('memory-registration-confirmation')).toBeInTheDocument();
  expect(createMock).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: 'Auto Hument edited' } });
  await waitFor(() => expect(screen.queryByTestId('memory-registration-confirmation')).toBeNull());
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  const confirmRegistration = await screen.findByRole('button', { name: '确认注册并创建' });
  fireEvent.click(confirmRegistration);
  await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
});

it('uses the same dirty-close confirmation for X and cancel', async () => {
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Dirty' } });
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }));
  expect(await screen.findByTestId('memory-draft-close-confirmation')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(await screen.findByTestId('memory-draft-close-confirmation')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '放弃并关闭' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps a pending dialog open with visible close feedback', async () => {
  const pending = deferred<Awaited<ReturnType<typeof createMemoryProject>>>();
  const created = memoryProject({ id: PROJECT_ID_2, name: 'Pending', slug: 'pending' });
  targetsMock.mockResolvedValue([{ id: TOPIC_ID, label: 'Readable topic' }]);
  createMock.mockReturnValue(pending.promise);
  projectsMock.mockResolvedValueOnce(memoryProjectPage()).mockResolvedValueOnce(memoryProjectPage({ items: [memoryProject(), created], total: 2 }));
  renderWorkbench();
  await screen.findByRole('tablist', { name: '记忆账本归属' });
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: 'Pending' } });
  fireEvent.change(screen.getByLabelText('短标识'), { target: { value: 'pending' } });
  fireEvent.change(await screen.findByLabelText('可读目标'), { target: { value: TOPIC_ID } });
  fireEvent.click(screen.getByRole('button', { name: '添加绑定' }));
  fireEvent.submit(screen.getByRole('form', { name: '创建记忆项目' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(await screen.findByText(/创建仍在处理中，暂时不能关闭/)).toBeInTheDocument();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  await act(async () => pending.resolve(created));
});

describe('project model usage', () => {
  const fetch = jest.fn();
  const originalFetch = globalThis.fetch;
  const totals = {
    counts: { evidence_rows: 35, logical_calls: 27, physical_calls: null, known_physical_calls: 31, unknown_physical_units: 4 },
    tokens: { total_tokens: null, known_total_tokens: 3184, unknown_total_rows: 3 },
    cost: { actual_micros: null, estimated_micros: 0, known_estimated_micros: 0, unknown_estimated_rows: 0 },
  };
  const echo = { since: '2026-11-24T08:00:00.123456+00:00', until: '2026-12-01T08:00:00.123456+00:00' };
  const summary = {
    filter: echo, as_of: '2026-12-01T08:01:00Z', totals,
    groups: [{ operation: 'formation', provider_operation: 'generation', model: 'model-a', model_basis: 'resolved',
      totals: { ...totals, counts: { ...totals.counts, logical_calls: 3 } } }],
    coverage: { status: 'partial', excluded_untimed_rows: 2, sources: [{ source: 'formation', status: 'partial', reasons: ['capture_missing'] }] },
  };
  const row = {
    id: 'usage-1', source: 'formation', evidence_kind: 'physical_call', entity_id: 'mem_1',
    model: 'model-a', model_basis: 'resolved', provider: 'example', operation: 'formation', provider_operation: 'generation',
    started_at: '2026-11-30T08:47:01Z', elapsed_ms: 20, response_complete: true,
    input_tokens: 10, output_tokens: null, total_tokens: null, token_basis: 'provider_reported', usage_source: 'provider',
    actual_cost_micros: null, estimated_cost_micros: 0, cost_status: 'estimated', request_bytes: 31, response_bytes: null,
  };
  const response = (engine: unknown) => ({ ok: true, status: 200, json: async () => ({ code: 200, data: { engine } }) });
  const requestedUrls = () => fetch.mock.calls.map(([url]) => new URL(url, 'https://local.invalid'));

  beforeEach(() => {
    fetch.mockReset();
    globalThis.fetch = fetch as typeof globalThis.fetch;
    currentParams = new URLSearchParams(`project=${PROJECT_ID}&view=usage`);
  });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it.each([
    ['权限', { canReadUsage: false } as const, '当前账号无法查看模型用量'],
    ['引擎不可用', { engineAvailability: { engine: 'hument', available: false, reason: 'not_configured' } } as const, 'Hument 用量暂不可用'],
    ['本地项目', { engine: 'none' } as const, '当前项目没有 Hument 用量'],
  ])('blocks both usage requests for %s even on a direct URL', async (_, project, title) => {
    projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject(project)] }));
    renderWorkbench();
    await screen.findByRole('heading', { name: title });
    expect(fetch).not.toHaveBeenCalled();
    expect(nominationsMock).not.toHaveBeenCalled();
  });

  it('uses the full totals and the original time echo, and recovers an expired trace cursor once', async () => {
    // Usage is independently granted. An account with only ledger metadata can still have permission here.
    projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject({ canReadContent: false })] }));
    fetch
      .mockResolvedValueOnce(response(summary))
      .mockResolvedValueOnce(response({ rows: [row], total_rows: 35, has_more: true, next_cursor: 'opaque+/==' }))
      .mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({
        code: 14004, data: { reason: 'engine_error', hintCode: 'cursor_reset_required', unused: 'ignored' },
      }) })
      .mockResolvedValueOnce(response({ rows: [{ ...row, id: 'usage-fresh' }], total_rows: 36, has_more: false }));
    renderWorkbench();
    const metrics = await screen.findByTestId('memory-usage-totals');
    expect(metrics).toHaveTextContent('逻辑调用27');
    expect(metrics).toHaveTextContent('Token 总量未知');
    expect(metrics).toHaveTextContent('实际成本 · micros未知');
    expect(metrics).toHaveTextContent('估计成本 · micros0');
    expect(screen.getByText(/另有 2 条证据缺少开始时间/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requestedUrls()[0].pathname).toBe(`/api/v1/memory/projects/${PROJECT_ID}/usage/summary`);
    const summaryParams = requestedUrls()[0].searchParams;
    expect(Date.parse(summaryParams.get('until')!) - Date.parse(summaryParams.get('since')!)).toBe(7 * 86_400_000);

    fireEvent.click(screen.getByRole('button', { name: '查看明细' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看调用明细 usage-1' }));
    const detail = await screen.findByRole('dialog', { name: '模型调用明细' });
    expect(detail).toHaveTextContent('输出 Token未知');
    expect(detail).toHaveTextContent('估计成本（micros）0');
    fireEvent.click(within(detail).getByRole('button', { name: '关闭对话框' }));
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));

    await screen.findByRole('button', { name: '查看调用明细 usage-fresh' });
    expect(screen.getByText('明细快照已更新，已回到首页。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上一页' })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [index, url] of requestedUrls().slice(1).entries()) {
      expect(url.pathname).toBe(`/api/v1/memory/projects/${PROJECT_ID}/usage/trace`);
      expect(url.searchParams.get('since')).toBe(echo.since);
      expect(url.searchParams.get('until')).toBe(echo.until);
      expect(url.searchParams.get('cursor')).toBe(index === 1 ? 'opaque+/==' : null);
      expect(url.searchParams.get('limit')).toBe('100');
    }
  });

  it('discards a late response when changing projects and distinguishes missing timestamps from empty usage', async () => {
    const pending = deferred<ReturnType<typeof response>>();
    fetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response({
      ...summary, groups: [], totals: {
        ...totals, counts: { ...totals.counts, evidence_rows: 0, logical_calls: 0 },
        tokens: { ...totals.tokens, known_total_tokens: 0 },
      },
    }));
    projectsMock.mockResolvedValue(memoryProjectPage({ items: [memoryProject(), memoryProject({ id: PROJECT_ID_2 })], total: 2 }));
    const view = renderWorkbench();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    currentParams = new URLSearchParams(`project=${PROJECT_ID_2}&view=usage`);
    view.rerender(<ToastProvider><MemoryWorkbench /></ToastProvider>);
    await screen.findByRole('heading', { name: '没有可计入的用量记录' });
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => { pending.resolve(response(summary)); });
    expect(screen.queryByText('model-a')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看明细' })).toBeNull();
  });

  it('shows a shared binding conflict without retrying or fetching trace', async () => {
    fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({
      code: 14006, data: { hintCode: 'shared_engine_binding' },
    }) });
    renderWorkbench();
    await screen.findByRole('heading', { name: 'Hument 绑定被多个项目共用' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(screen.queryByRole('button', { name: '查看明细' })).toBeNull();
  });
});
