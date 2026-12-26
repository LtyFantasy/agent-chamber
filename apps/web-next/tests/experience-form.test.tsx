import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpError, httpRequest } from '../src/lib/http';
import { ExperienceWorkbench } from '../src/scenes/experiences/ExperienceWorkbench';
import { emptyJudgment, experienceDetail, experienceId, otherExperienceId } from './experience-fixtures';
import { deferred } from './auth-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({
  status: 'authenticated', user: { id: 'writer', role: 'editor' }, getAccessToken: () => 'token', refreshAccessToken: jest.fn(),
}) }));
jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));
jest.mock('../src/ui', () => ({ ...jest.requireActual('../src/ui'), useToast: () => ({ toast: mockToast }) }));
const mockToast = jest.fn();
const request = jest.mocked(httpRequest);

function fillRequired() {
  fireEvent.change(screen.getByRole('textbox', { name: /标题（写症状/ }), { target: { value: '  连接被拒绝  ' } });
  fireEvent.change(screen.getByRole('textbox', { name: /摘要（必填）/ }), { target: { value: '  症状与修复  ' } });
  const signal = screen.getByRole('textbox', { name: '症状信号' });
  fireEvent.change(signal, { target: { value: ' ECONNREFUSED ' } });
  fireEvent.keyDown(signal, { key: 'Enter' });
}
function createBodies() { return request.mock.calls.map(([call]) => call).filter((call) => call.method === 'POST').map((call) => call.body as { clientRequestId: string; title: string }); }

beforeEach(() => { request.mockReset(); mockToast.mockReset(); });

it('validates required fields and supports Enter/add, dedupe, comma rejection and touch removal for chips', async () => {
  render(<ExperienceWorkbench open onClose={jest.fn()} onSaved={jest.fn()} />);
  const form = screen.getByRole('form', { name: '录入经验' });
  fireEvent.submit(form);
  expect(screen.getByRole('alert')).toHaveTextContent('至少一个症状信号');
  fillRequired();
  const domain = screen.getByRole('textbox', { name: '领域' });
  fireEvent.change(domain, { target: { value: 'bad,value' } });
  fireEvent.click(screen.getByRole('button', { name: '添加领域' }));
  expect(screen.getByText(/不能含逗号/)).toBeInTheDocument();
  fireEvent.change(domain, { target: { value: 'Docker' } });
  fireEvent.click(screen.getByRole('button', { name: '添加领域' }));
  fireEvent.change(domain, { target: { value: 'docker' } });
  fireEvent.keyDown(domain, { key: 'Enter' });
  expect(screen.getAllByText('docker')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '移除领域 docker' }));
  expect(screen.queryByText('docker')).not.toBeInTheDocument();
  expect((screen.getByRole('textbox', { name: 'Markdown 正文' }) as HTMLTextAreaElement).value).toContain('## How verified');
});

it('reuses an idempotency key for the same normalized payload and changes it only when payload changes', async () => {
  request.mockRejectedValueOnce(new HttpError('network', '网络失败')).mockResolvedValue({ id: experienceId, quality: 'unverified' });
  const onClose = jest.fn(); const onSaved = jest.fn();
  const firstView = render(<ExperienceWorkbench open onClose={onClose} onSaved={onSaved} />);
  fillRequired();
  const form = screen.getByRole('form', { name: '录入经验' });
  fireEvent.submit(form);
  await screen.findByText('网络失败');
  fireEvent.submit(form);
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  const keys = createBodies().map((body) => body.clientRequestId);
  expect(keys[0]).toBe(keys[1]);
  expect(createBodies()[0].title).toBe('连接被拒绝');

  firstView.unmount();
  request.mockClear();
  request.mockRejectedValueOnce(new HttpError('network', '第二次网络失败')).mockResolvedValue({ id: experienceId, quality: 'unverified' });
  render(<ExperienceWorkbench open onClose={jest.fn()} onSaved={jest.fn()} />);
  fillRequired();
  const secondForm = screen.getByRole('form', { name: '录入经验' });
  fireEvent.submit(secondForm);
  await waitFor(() => expect(createBodies()).toHaveLength(1));
  const firstKey = keys[0];
  const secondLogicalKey = createBodies()[0].clientRequestId;
  expect(secondLogicalKey).not.toBe(firstKey);
  fireEvent.change(screen.getByRole('textbox', { name: /标题（写症状/ }), { target: { value: '另一个症状' } });
  fireEvent.submit(secondForm);
  await waitFor(() => expect(createBodies()).toHaveLength(2));
  expect(createBodies()[0].clientRequestId).toBe(secondLogicalKey);
  expect(createBodies()[1].clientRequestId).not.toBe(secondLogicalKey);
});

it('shows persisted warnings, openable duplicates and nullable judgment without calling it pending confirmation', async () => {
  request.mockResolvedValue({
    id: experienceId, quality: 'unverified', warnings: ['请补验证方式'],
    possibleDuplicates: [{ id: otherExperienceId, title: '既有经验', quality: 'verified' }],
    judgment: { ...emptyJudgment, completeness: { level: 'thin', confidence: 0.6 } },
  });
  render(<ExperienceWorkbench open onClose={jest.fn()} onSaved={jest.fn()} />);
  fillRequired();
  fireEvent.submit(screen.getByRole('form', { name: '录入经验' }));
  expect(await screen.findByTestId('experience-form-result')).toHaveTextContent('经验已保存');
  expect(screen.getByText('请补验证方式')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '既有经验' })).toHaveAttribute('href', `/experiences/${otherExperienceId}`);
  expect(screen.getByTestId('experience-judgment-body')).toHaveTextContent('完整度');
  const result = within(screen.getByTestId('experience-form-result'));
  expect(result.getByRole('status')).toHaveTextContent('经验已保存。请查看以下提示。');
  expect(result.queryByText(/待确认写入/)).not.toBeInTheDocument();
});

it('keeps an edit draft on 409, requires explicit reread and submits with the new expectedUpdatedAt', async () => {
  const latest = experienceDetail({ title: '服务端新标题', updatedAt: '2026-11-03T02:00:00.000Z' });
  request.mockRejectedValueOnce(new HttpError('http', 'version conflict', 409, 9001)).mockResolvedValueOnce(latest).mockResolvedValueOnce(latest);
  const onSaved = jest.fn(); const onClose = jest.fn();
  render(<ExperienceWorkbench open entry={experienceDetail()} onClose={onClose} onSaved={onSaved} />);
  const title = screen.getByRole('textbox', { name: /标题（写症状/ });
  fireEvent.change(title, { target: { value: '我的草稿' } });
  const form = screen.getByRole('form', { name: '编辑经验' });
  fireEvent.submit(form);
  expect(await screen.findByRole('alert')).toHaveTextContent('草稿已保留');
  expect(title).toHaveValue('我的草稿');
  fireEvent.submit(form);
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '重读最新条目' }));
  expect(await screen.findByRole('region', { name: '服务端最新版本' })).toHaveTextContent('服务端新标题');
  expect(title).toHaveValue('我的草稿');
  expect(screen.getByRole('region', { name: '服务端最新版本' }).querySelector('pre')?.textContent).toBe(latest.content);
  expect(screen.getByRole('link', { name: '新标签打开最新详情' })).toHaveAttribute('rel', 'noopener noreferrer');
  fireEvent.submit(form);
  expect(request.mock.calls.filter(([call]) => call.method === 'PATCH')).toHaveLength(1);
  expect(await screen.findByRole('alert')).toHaveTextContent('显式确认');
  fireEvent.click(screen.getByRole('button', { name: '确认用草稿覆盖此版本' }));
  fireEvent.submit(form);
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(mockToast).toHaveBeenCalledWith(expect.stringContaining('已保存'), 'success');
  const patches = request.mock.calls.map(([call]) => call).filter((call) => call.method === 'PATCH');
  expect(patches[0].body).toMatchObject({ expectedUpdatedAt: '2026-11-02T02:00:00.000Z' });
  expect(patches[1].body).toMatchObject({ expectedUpdatedAt: '2026-11-03T02:00:00.000Z' });
  expect(request.mock.calls.some(([call]) => call.method === 'GET' && call.path === `/experiences/${experienceId}`)).toBe(true);
});

it('confirms a dirty non-busy Escape and closes only on explicit discard', async () => {
  const onClose = jest.fn();
  render(<ExperienceWorkbench open onClose={onClose} onSaved={jest.fn()} />);
  fillRequired();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(await screen.findByRole('dialog', { name: '放弃未保存草稿？' })).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '放弃并关闭' }));
  expect(onClose).toHaveBeenCalled();
});

it('blocks Escape, cancel and X while create is in flight, then allows closing after settle', async () => {
  const pending = deferred<unknown>();
  let signal: AbortSignal | undefined;
  request.mockImplementation(({ signal: requestSignal }) => { signal = requestSignal; return pending.promise; });
  const onClose = jest.fn();
  render(<ExperienceWorkbench open onClose={onClose} onSaved={jest.fn()} />);
  fillRequired();
  fireEvent.submit(screen.getByRole('form', { name: '录入经验' }));
  await waitFor(() => expect(screen.getByRole('textbox', { name: /标题（写症状/ })).toBeDisabled());
  expect(screen.getByTestId('experience-close-wait')).toHaveTextContent('完成前不能关闭');

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '放弃未保存草稿？' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }));
  expect(onClose).not.toHaveBeenCalled();
  expect(signal?.aborted).toBe(false);
  expect(screen.getByRole('form', { name: '录入经验' })).toBeInTheDocument();

  await act(async () => { pending.resolve({ id: experienceId, quality: 'unverified' }); });
  expect(await screen.findByTestId('experience-form-result')).toBeInTheDocument();
  expect(screen.queryByTestId('experience-close-wait')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('restores closure after the in-flight request settles', async () => {
  request.mockRejectedValueOnce(new HttpError('network', '网络失败'));
  const onClose = jest.fn();
  render(<ExperienceWorkbench open onClose={onClose} onSaved={jest.fn()} />);
  fillRequired();
  fireEvent.submit(screen.getByRole('form', { name: '录入经验' }));
  expect(await screen.findByText('网络失败')).toBeInTheDocument();
  expect(screen.queryByTestId('experience-close-wait')).not.toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(await screen.findByRole('dialog', { name: '放弃未保存草稿？' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '放弃并关闭' }));
  expect(onClose).toHaveBeenCalled();
});

it('shows every writable field of the concurrent server version, not only title/summary/content', async () => {
  const concurrent = experienceDetail({
    title: '并发标题', summary: '并发摘要', content: '## Symptom\n\n服务端并发正文',
    intent: 'pitfall', signals: ['new-signal-a', 'new-signal-b'], domains: ['docker', 'network'],
    env: { os: 'linux', tool: 'docker', version: '24.0.7', runtime: 'node20' },
    sourceProject: 'server-project', expiresAt: '2026-12-31T23:59:59.999Z',
    updatedAt: '2026-11-03T02:00:00.000Z',
  });
  request.mockRejectedValueOnce(new HttpError('http', 'version conflict', 409, 9001)).mockResolvedValueOnce(concurrent);
  render(<ExperienceWorkbench open entry={experienceDetail()} onClose={jest.fn()} onSaved={jest.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: /标题（写症状/ }), { target: { value: '本页草稿' } });
  fireEvent.submit(screen.getByRole('form', { name: '编辑经验' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('草稿已保留');
  fireEvent.click(screen.getByRole('button', { name: '重读最新条目' }));
  const region = await screen.findByRole('region', { name: '服务端最新版本' });
  const snapshot = within(region);
  expect(snapshot.getByTestId('experience-latest-intent')).toHaveTextContent('陷阱');
  expect(snapshot.getByTestId('experience-latest-signals')).toHaveTextContent('new-signal-a · new-signal-b');
  expect(snapshot.getByTestId('experience-latest-domains')).toHaveTextContent('docker · network');
  for (const [key, value] of [['os', 'linux'], ['tool', 'docker'], ['version', '24.0.7'], ['runtime', 'node20']] as const) {
    expect(snapshot.getByTestId(`experience-latest-env.${key}`)).toHaveTextContent(value);
  }
  expect(snapshot.getByTestId('experience-latest-sourceProject')).toHaveTextContent('server-project');
  expect(snapshot.getByTestId('experience-latest-expiresAt')).toHaveTextContent('2026-12-31T23:59:59.999Z');
  expect(region).toHaveTextContent('服务端并发正文');
});


it('omits untouched exact expiresAt on expired edits and sends null/empty collection clearing contracts', async () => {
  const baseline = experienceDetail({
    expired: true, expiresAt: '2026-11-01T09:00:17.123Z', sourceProject: 'old-project',
    domains: ['docker'], env: { tool: 'docker' },
  });
  request.mockResolvedValue(baseline);
  render(<ExperienceWorkbench open entry={baseline} onClose={jest.fn()} onSaved={jest.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: /标题（写症状/ }), { target: { value: '只改标题' } });
  fireEvent.change(screen.getByRole('textbox', { name: '来源项目（自报）' }), { target: { value: '' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'tool' }), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '移除领域 docker' }));
  fireEvent.submit(screen.getByRole('form', { name: '编辑经验' }));
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  const patch = request.mock.calls.map(([call]) => call).find((call) => call.method === 'PATCH');
  expect(patch?.body).toMatchObject({ title: '只改标题', sourceProject: null, domains: [], env: {} });
  expect(patch?.body).not.toHaveProperty('expiresAt');
  expect(screen.getByTestId('experience-expired-edit-hint')).toHaveTextContent('不改日期');
});

it('sends explicit null only when expiry is cleared and rejects a newly selected past date locally', async () => {
  const baseline = experienceDetail({ expired: true, expiresAt: '2026-11-01T09:00:17.123Z' });
  request.mockResolvedValue(baseline);
  render(<ExperienceWorkbench open entry={baseline} onClose={jest.fn()} onSaved={jest.fn()} />);
  const expiry = screen.getByLabelText('过期日期');
  fireEvent.change(expiry, { target: { value: '2020-01-01' } });
  fireEvent.submit(screen.getByRole('form', { name: '编辑经验' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('必须在未来');
  expect(request.mock.calls.filter(([call]) => call.method === 'PATCH')).toHaveLength(0);
  fireEvent.change(expiry, { target: { value: '' } });
  fireEvent.submit(screen.getByRole('form', { name: '编辑经验' }));
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  expect(request.mock.calls.map(([call]) => call).find((call) => call.method === 'PATCH')?.body).toMatchObject({ expiresAt: null });
});

it('keeps a persisted receipt and open link even when create has no warnings, duplicates or judgment', async () => {
  const onSaved = jest.fn();
  request.mockResolvedValue({ id: experienceId, quality: 'unverified' });
  render(<ExperienceWorkbench open onClose={jest.fn()} onSaved={onSaved} />);
  fillRequired();
  fireEvent.submit(screen.getByRole('form', { name: '录入经验' }));
  expect(await screen.findByTestId('experience-form-result')).toHaveTextContent('经验已保存');
  expect(screen.getByRole('link', { name: '打开新经验' })).toHaveAttribute('href', `/experiences/${experienceId}`);
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it('treats an unadded chip draft as dirty and confirms Escape closure', async () => {
  const onClose = jest.fn();
  render(<ExperienceWorkbench open onClose={onClose} onSaved={jest.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: '症状信号' }), { target: { value: 'not-added-yet' } });
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(await screen.findByRole('dialog', { name: '放弃未保存草稿？' })).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
});
