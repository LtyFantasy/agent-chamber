import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { httpRequest, HttpError } from '../src/lib/http';
import { BoardTaskDrawer } from '../src/scenes/boards/BoardTaskDrawer';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
// Jest lacks the App Router runtime. Exercise the Link navigation event contract here.
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    children,
    href,
    onNavigate,
  }: {
    children: ReactNode;
    href: string;
    onNavigate: (event: { preventDefault: () => void }) => void;
  }) => (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        let blocked = false;
        onNavigate({
          preventDefault: () => {
            blocked = true;
          },
        });
        if (!blocked) mockPush(href);
      }}
    >
      {children}
    </a>
  ),
}));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));
jest.mock('../src/scenes/boards/BoardTaskDescription', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <pre>{children}</pre>,
}));

let token = 'first-account-token';
const mockAuth = {
  status: 'authenticated',
  user: { id: 'writer' },
  getAccessToken: () => token,
  refreshAccessToken: jest.fn(),
};
const request = jest.mocked(httpRequest);
const mockPush = jest.fn();

const board = { id: '75672059-3bf0-4551-9ac9-8f018d57a063', name: '发布看板', lists: [] };
const taskId = '0ee92739-e50d-4560-8fa5-dff1962091d8';
const relatedId = '264756d0-6ed3-4bb1-8493-0eefe783f161';
const taskPath = `/tasks/${taskId}`;
const taskDetail = `${taskPath}?includeEditPermission=true`;
const milestoneId = '07cd70e2-c1ed-4fca-93a6-c4c671fb690a';
const humanId = '32ab6c6f-8e63-487c-a754-274ce17b1a8b';
const agentId = 'cf090506-9e81-4ca9-952b-aa18aac38b75';
const historicalActorId = 'cf090506-9e81-4ca9-952b-aa18aac38b74';
const original = {
  id: taskId,
  boardId: board.id,
  title: '归档流程',
  description: '**原始说明**',
  descriptionFormat: 'markdown',
  priority: 'p1',
  status: 'review',
  listId: 'verification',
  labels: ['发布, QA', '', '发布, QA'],
  dueDate: '2026-11-20T10:20:43.128+08:00',
  updatedAt: '2026-11-19T09:14:54.717+08:00',
  assigneeId: historicalActorId,
  assigneeName: '历史负责人',
  assigneeDeletedAt: '2026-11-18T21:00:00.000Z',
  milestoneId,
  canEdit: true,
};
const receipt = { id: taskId, boardId: board.id, listId: 'verification', status: 'review' };

function drawer(props: Partial<Parameters<typeof BoardTaskDrawer>[0]> = {}) {
  return (
    <BoardTaskDrawer
      board={board}
      taskId={taskId}
      onSelect={jest.fn()}
      milestones={[{ id: milestoneId, name: '发版' }]}
      {...props}
    />
  );
}

function dialog() {
  return within(screen.getByRole('dialog', { name: '任务详情' }));
}

async function edit() {
  return dialog().findByRole('form', { name: '编辑任务' });
}

function fill(name: string, value: string) {
  fireEvent.change(dialog().getByRole('textbox', { name }), { target: { value } });
}

function save() {
  fireEvent.click(dialog().getByRole('button', { name: '保存' }));
}

const patches = () =>
  request.mock.calls.map(([args]) => args).filter(({ method }) => method === 'PATCH');

beforeEach(() => {
  request.mockReset();
  mockPush.mockReset();
  mockAuth.refreshAccessToken.mockReset();
  mockAuth.user.id = 'writer';
  token = 'first-account-token';
});

it.each([undefined, false, 'true'])(
  'requires a strictly boolean capability (%s) from the scoped GET',
  async (canEdit) => {
    request.mockResolvedValue({ ...original, canEdit });
    render(drawer());
    await dialog().findByRole('heading', { name: original.title });
    expect(dialog().queryByRole('form', { name: '编辑任务' })).not.toBeInTheDocument();
    expect(dialog().getByLabelText('任务记录')).toBeVisible();
    expect(request.mock.calls[0][0]).toMatchObject({ path: taskDetail, method: 'GET' });
    expect(patches()).toHaveLength(0);
  },
);

it('disables no-op saves and sends only changed fields, preserving the original version and historical values', async () => {
  const onSaved = jest.fn();
  request
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce(receipt)
    .mockResolvedValueOnce({
      ...original,
      title: '归档流程确认',
      updatedAt: '2026-11-19T11:00:00.000Z',
    });
  render(drawer({ onSaved }));
  const form = await edit();
  expect(dialog().queryByRole('button', { name: '编辑任务' })).not.toBeInTheDocument();
  expect(dialog().getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
  expect(within(form).getByRole('textbox', { name: '任务说明' })).not.toHaveFocus();
  expect(within(form).getByRole('textbox', { name: '任务标题' })).not.toHaveFocus();
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled();
  expect(dialog().getByText('历史负责人（已删除）')).toBeVisible();
  expect(dialog().getByLabelText('截止时间（UTC）')).toHaveValue('2026-11-20T02:20');
  fireEvent.submit(form);
  fill('任务标题', '归档流程确认');
  fill('任务标题', original.title);
  fireEvent.submit(form);
  expect(patches()).toHaveLength(0);

  fill('任务标题', '归档流程确认');
  save();
  expect(await dialog().findByRole('heading', { name: '归档流程确认' })).toBeVisible();
  expect(dialog().getByRole('status')).toHaveTextContent('任务已保存');
  expect(patches().map((patch) => patch.body)).toEqual([
    { title: '归档流程确认', expectedUpdatedAt: original.updatedAt },
  ]);
  expect(request.mock.calls.map(([{ method, path }]) => [method, path])).toEqual([
    ['GET', taskDetail],
    ['PATCH', taskPath],
    ['GET', taskDetail],
  ]);
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it('keeps raw labels and uses the directory and explicit empty values for edited fields', async () => {
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH') return receipt;
    if (path === taskDetail) return original;
    if (path === '/users?page=1&pageSize=12')
      return { page: 1, hasNext: true, items: [{ id: humanId, name: '目录人类' }] };
    if (path === '/users?page=2&pageSize=12')
      return { page: 2, hasNext: false, items: [{ id: humanId, name: '另一页的人类' }] };
    if (path === '/agents/directory?page=1&pageSize=12')
      return { page: 1, hasNext: true, items: [] };
    if (path === '/agents/directory?page=1&pageSize=12&q=QA%2C+Agent')
      return { page: 1, hasNext: false, items: [{ id: agentId, name: '目录 Agent' }] };
    throw new Error(path);
  });
  render(drawer());
  await edit();
  fireEvent.click(dialog().getByRole('button', { name: '选择负责人' }));
  await dialog().findByRole('button', { name: '目录人类' });
  fireEvent.click(dialog().getByRole('button', { name: '下一页' }));
  await dialog().findByRole('button', { name: '另一页的人类' });
  fireEvent.change(dialog().getByRole('combobox', { name: '负责人类别' }), {
    target: { value: 'agent' },
  });
  fireEvent.change(dialog().getByRole('searchbox', { name: '搜索负责人' }), {
    target: { value: 'QA, Agent' },
  });
  fireEvent.click(dialog().getByRole('button', { name: '搜索负责人候选' }));
  fireEvent.click(await dialog().findByRole('button', { name: '目录 Agent' }));
  expect(dialog().getByText('目录 Agent')).toBeVisible();
  fireEvent.click(dialog().getByRole('button', { name: '取消分配' }));
  fireEvent.change(dialog().getByRole('combobox', { name: '里程碑' }), { target: { value: '' } });
  fireEvent.click(dialog().getByRole('button', { name: '清空截止时间' }));
  fill('任务说明', '');
  fill('标签', '新标签, punctuation');
  fireEvent.click(dialog().getByRole('button', { name: '添加标签' }));
  save();
  await dialog().findByText('任务已保存');
  expect(patches().map((patch) => patch.body)).toEqual([
    {
      assigneeId: null,
      milestoneId: null,
      dueDate: null,
      description: '',
      labels: [...original.labels, '新标签, punctuation'],
      expectedUpdatedAt: original.updatedAt,
    },
  ]);
});

it('rereads and rebases after a conflict, exposing both sides of an overlapping edit', async () => {
  const latest = {
    ...original,
    title: '服务器标题',
    priority: 'p2',
    updatedAt: '2026-11-19T10:02:00.000Z',
  };
  request
    .mockResolvedValueOnce(original)
    .mockRejectedValueOnce(new HttpError('http', 'version conflict', 409, 9001))
    .mockResolvedValueOnce(latest)
    .mockResolvedValueOnce(receipt)
    .mockResolvedValueOnce({ ...latest, title: '草稿标题' });
  render(drawer());
  await edit();
  fill('任务标题', '草稿标题');
  save();
  await dialog().findByRole('button', { name: '读取最新任务' });
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled();
  expect(dialog().getByRole('textbox', { name: '任务标题' })).toHaveValue('草稿标题');
  fireEvent.click(dialog().getByRole('button', { name: '读取最新任务' }));
  const comparison = within(await dialog().findByLabelText('待核对的并发变更'));
  expect(comparison.getByText('服务器最新值：服务器标题')).toBeVisible();
  expect(comparison.getByText('当前草稿：草稿标题')).toBeVisible();
  expect(dialog().getByRole('combobox', { name: '优先级' })).toHaveValue('p2');
  expect(patches()).toHaveLength(1);
  save();
  await dialog().findByRole('heading', { name: '草稿标题' });
  expect(patches().map((patch) => patch.body)).toEqual([
    { title: '草稿标题', expectedUpdatedAt: original.updatedAt },
    { title: '草稿标题', expectedUpdatedAt: latest.updatedAt },
  ]);
});

it('reads again after a confirmed save failure to read back without sending another PATCH', async () => {
  const onSaved = jest.fn();
  request
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce(receipt)
    .mockRejectedValueOnce(new HttpError('network', 'offline'))
    .mockResolvedValueOnce({ ...original, title: '已保存的标题', canEdit: false });
  render(drawer({ onSaved }));
  await edit();
  fill('任务标题', '已保存的标题');
  save();
  expect(await dialog().findByRole('alert')).toHaveTextContent('任务已保存');
  fireEvent.click(dialog().getByRole('button', { name: '重新读取任务' }));
  await dialog().findByRole('heading', { name: '已保存的标题' });
  expect(dialog().queryByRole('form', { name: '编辑任务' })).not.toBeInTheDocument();
  expect(patches()).toHaveLength(1);
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it('checks a lost response by rebasing to the committed field value', async () => {
  request
    .mockResolvedValueOnce(original)
    .mockRejectedValueOnce(new HttpError('timeout', 'unknown'))
    .mockResolvedValueOnce({ ...original, title: '可能已保存' });
  render(drawer());
  await edit();
  fill('任务标题', '可能已保存');
  save();
  fireEvent.click(await dialog().findByRole('button', { name: '读取最新任务' }));
  await waitFor(() =>
    expect(dialog().queryByRole('button', { name: '读取最新任务' })).not.toBeInTheDocument(),
  );
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled();
  expect(dialog().queryByLabelText('待核对的并发变更')).not.toBeInTheDocument();
  expect(patches()).toHaveLength(1);
});

it('stops replay when a late 401 arrives after changing the task and actor', async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<never>((_, fail) => {
    reject = fail;
  });
  const onSaved = jest.fn();
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH') return pending;
    if (path === taskDetail) return original;
    return { ...original, id: relatedId, title: '另一个任务', canEdit: false };
  });
  const { rerender } = render(drawer({ onSaved }));
  await edit();
  fill('任务标题', '留在第一个任务的草稿');
  save();
  expect(patches()).toHaveLength(1);
  mockAuth.user.id = 'other-actor';
  token = 'other-account-token';
  rerender(drawer({ taskId: relatedId, onSaved }));
  await act(async () => reject(new HttpError('http', 'expired', 401)));
  expect(await dialog().findByRole('heading', { name: '另一个任务' })).toBeVisible();
  expect(patches()[0].signal?.aborted).toBe(true);
  expect(mockAuth.refreshAccessToken).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
  expect(patches()).toHaveLength(1);
});

it('keeps the draft when Escape is cancelled and discards it only after confirmation', async () => {
  request.mockResolvedValue(original);
  const onSelect = jest.fn();
  render(drawer({ onSelect }));
  await edit();
  fill('任务标题', '草稿标题');
  fireEvent.keyDown(document, { key: 'Escape' });
  const confirm = within(screen.getByRole('dialog', { name: '放弃未保存的修改？' }));
  fireEvent.click(confirm.getByRole('button', { name: '继续编辑' }));
  expect(dialog().getByRole('textbox', { name: '任务标题' })).toHaveValue('草稿标题');
  fireEvent.click(dialog().getByRole('button', { name: '取消' }));
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '放弃未保存的修改？' })).getByRole('button', {
      name: '放弃修改',
    }),
  );
  expect(dialog().getByRole('textbox', { name: '任务标题' })).toHaveValue(original.title);
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled();
  expect(onSelect).not.toHaveBeenCalled();
  expect(patches()).toHaveLength(0);
});

it('checks read access after a denied write and retains a read-only draft when the task is still readable', async () => {
  request
    .mockResolvedValueOnce(original)
    .mockRejectedValueOnce(new HttpError('http', 'permission changed', 403))
    .mockResolvedValueOnce({ ...original, title: '当前可读标题', canEdit: false });
  render(drawer());
  await edit();
  fill('任务标题', '仍可复制的草稿');
  save();
  expect(await dialog().findByRole('alert')).toHaveTextContent('草稿已保留');
  const locked = dialog().getByRole('textbox', { name: '任务标题' });
  expect(locked).toHaveValue('仍可复制的草稿');
  expect(locked).toHaveAttribute('readonly');
  expect(locked).toBeEnabled();
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled();
  fireEvent.click(dialog().getByRole('button', { name: '取消' }));
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '放弃未保存的修改？' })).getByRole('button', {
      name: '放弃修改',
    }),
  );
  await dialog().findByRole('heading', { name: '当前可读标题' });
  expect(dialog().queryByRole('form', { name: '编辑任务' })).not.toBeInTheDocument();
  expect(request.mock.calls.map(([{ method, path }]) => [method, path])).toEqual([
    ['GET', taskDetail],
    ['PATCH', taskPath],
    ['GET', taskDetail],
  ]);
});

it('clears the old task after a denied write if the scoped read also denies access', async () => {
  request
    .mockResolvedValueOnce(original)
    .mockRejectedValueOnce(new HttpError('http', 'task moved', 404))
    .mockRejectedValueOnce(new HttpError('http', 'read denied', 403));
  render(drawer());
  await edit();
  fill('任务标题', '输入中的草稿');
  save();
  await dialog().findByRole('heading', { name: '无法打开此任务' });
  expect(dialog().queryByRole('heading', { name: original.title })).not.toBeInTheDocument();
  expect(dialog().queryByRole('form')).not.toBeInTheDocument();
  expect(patches()).toHaveLength(1);
});

it('keeps an unverified receipt out of the Board and requires an authorized read', async () => {
  const onSaved = jest.fn();
  request.mockResolvedValueOnce(original).mockResolvedValueOnce({ ...receipt, id: relatedId });
  render(drawer({ onSaved }));
  await edit();
  fill('任务标题', '待核对的草稿');
  save();
  expect(await dialog().findByRole('alert')).toHaveTextContent('无法确认是否保存成功');
  expect(dialog().getByRole('button', { name: '读取最新任务' })).toBeEnabled();
  expect(onSaved).not.toHaveBeenCalled();
  expect(request.mock.calls).toHaveLength(2);
});

it('does not try new credentials when a 401 arrives before the account rerender', async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<never>((_, fail) => {
    reject = fail;
  });
  request.mockResolvedValueOnce(original).mockReturnValueOnce(pending);
  render(drawer());
  await edit();
  fill('任务标题', '留在旧账号内');
  save();
  token = 'other-account-token';
  await act(async () => reject(new HttpError('http', 'expired', 401)));
  expect(mockAuth.refreshAccessToken).not.toHaveBeenCalled();
  expect(patches()).toHaveLength(1);
  expect(patches()[0].accessToken).toBe('first-account-token');
});

it('edits Markdown directly and preserves the draft across tabs and related document preview', async () => {
  const docId = milestoneId;
  request.mockImplementation(async ({ path }) => {
    if (path === taskDetail) return { ...original, docs: [{ docId }] };
    if (path === `${taskPath}/comments?limit=50`) return [];
    if (path === `/docs/${docId}?maxFullTokens=0`)
      return { id: docId, title: '关联操作手册', path: 'guide.md' };
    if (path === `/docs/${docId}?maxFullTokens=1200`) {
      return { id: docId, title: '关联操作手册', path: 'guide.md', mode: 'outline', sections: [] };
    }
    throw new Error(path);
  });
  render(drawer());
  const form = await edit();
  const summary = dialog().getByRole('textbox', { name: '任务说明' });
  expect(summary.tagName).toBe('TEXTAREA');
  expect(within(form).queryByRole('tablist')).not.toBeInTheDocument();
  expect(summary.compareDocumentPosition(dialog().getByRole('textbox', { name: '任务标题' }))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  fill('任务说明', '尚未保存的 **说明**');

  fireEvent.click(dialog().getByRole('tab', { name: '评论' }));
  expect(await dialog().findByText('暂无评论。')).toBeVisible();
  expect(dialog().queryByRole('textbox', { name: '任务说明' })).not.toBeInTheDocument();
  expect(form.closest('[role=tabpanel]')).toHaveAttribute('hidden');
  expect(form.closest('[role=tabpanel]')).not.toHaveAttribute('tabindex');
  fireEvent.click(dialog().getByRole('tab', { name: '概览' }));
  expect(dialog().getByRole('textbox', { name: '任务说明' })).toBe(summary);
  expect(summary).toHaveValue('尚未保存的 **说明**');

  fireEvent.click(await dialog().findByRole('button', { name: /关联操作手册/ }));
  const preview = await screen.findByRole('dialog', { name: '文档预览' });
  expect(await within(preview).findByRole('heading', { name: '关联操作手册' })).toBeVisible();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '文档预览' })).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).not.toBeInTheDocument();
  expect(dialog().getByRole('textbox', { name: '任务说明' })).toHaveValue('尚未保存的 **说明**');
  expect(dialog().getByLabelText('任务记录')).toBeVisible();
  expect(patches()).toHaveLength(0);
});

it('uses the same confirmation for following a related task or topic', async () => {
  const topicId = historicalActorId;
  const onSelect = jest.fn();
  request.mockImplementation(async ({ path }) => {
    if (path === taskDetail) return { ...original, topicId };
    if (path === `/topics/${topicId}`) return { id: topicId, title: '需求讨论' };
    if (path === `${taskPath}/dependencies`)
      return [{ id: milestoneId, taskId, dependsOnTaskId: relatedId, type: 'relates_to' }];
    if (path === `${taskPath}/blockers`) return [];
    if (path.startsWith('/tasks?')) {
      return {
        page: 1,
        items: [{ id: relatedId, boardId: board.id, title: '关联任务', status: 'todo' }],
      };
    }
    throw new Error(path);
  });
  render(drawer({ onSelect }));
  await edit();
  fill('任务标题', '待确认的草稿');
  fireEvent.click(dialog().getByRole('tab', { name: '依赖' }));
  fireEvent.click(await dialog().findByRole('button', { name: '关联任务' }));
  const confirm = () => within(screen.getByRole('dialog', { name: '放弃未保存的修改？' }));
  fireEvent.click(confirm().getByRole('button', { name: '继续编辑' }));
  expect(onSelect).not.toHaveBeenCalled();

  fireEvent.click(dialog().getByRole('tab', { name: '概览' }));
  expect(dialog().getByRole('textbox', { name: '任务标题' })).toHaveValue('待确认的草稿');
  const topic = await dialog().findByRole('link', { name: '需求讨论' });
  expect(topic).toHaveAttribute('href', `/topics/${topicId}`);
  fireEvent.click(topic);
  fireEvent.click(confirm().getByRole('button', { name: '继续编辑' }));
  expect(mockPush).not.toHaveBeenCalled();
  fireEvent.click(topic);
  fireEvent.click(confirm().getByRole('button', { name: '放弃修改' }));
  expect(mockPush).toHaveBeenCalledWith(`/topics/${topicId}`);
  expect(patches()).toHaveLength(0);
});

it('retains the active Tab and revalidates activity on save using the new edit baseline', async () => {
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const updatedAt = '2026-11-19T10:00:00.000Z';
  let committed = false;
  request.mockImplementation(async ({ path, method }) => {
    if (method === 'PATCH') return pending;
    if (path === taskDetail)
      return committed ? { ...original, title: '首次保存的标题', updatedAt } : original;
    if (path === `${taskPath}/activities?limit=50`) {
      return committed
        ? [
            {
              taskId,
              id: milestoneId,
              action: 'updated',
              actorName: '测试用户',
              details: '保存后刷新活动',
              createdAt: updatedAt,
            },
          ]
        : [];
    }
    throw new Error(path);
  });
  render(drawer());
  await edit();
  fill('任务标题', '首次保存的标题');
  save();
  fireEvent.click(dialog().getByRole('tab', { name: '活动' }));
  expect(await dialog().findByText('暂无活动记录。')).toBeVisible();
  committed = true;
  await act(async () => release(receipt));
  expect(await dialog().findByText('保存后刷新活动')).toBeVisible();
  expect(dialog().getByRole('tab', { name: '活动' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(dialog().getByRole('tab', { name: '概览' }));
  expect(dialog().getByRole('textbox', { name: '任务标题' })).toHaveValue('首次保存的标题');
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled();
  expect(patches()).toHaveLength(1);
  fill('任务标题', '其次编辑的标题');
  await act(async () => save());
  expect(patches()[1].body).toEqual({ title: '其次编辑的标题', expectedUpdatedAt: updatedAt });
});
