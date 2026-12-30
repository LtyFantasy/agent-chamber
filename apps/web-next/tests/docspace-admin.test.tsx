import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DocSpaceMemberRole, ErrorCode, type DocSpaceDetail } from '@agent-chamber/shared';
import { HttpError, httpReadBlob, httpRequest, httpUploadBlob } from '../src/lib/http';
import { parseDocBrowseQuery } from '../src/lib/docs-routes';
import DocSpaceScene from '../src/scenes/docs/DocSpaceScene';
import { ToastProvider } from '../src/ui';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
}));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
  httpReadBlob: jest.fn(),
  httpUploadBlob: jest.fn(),
}));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <>{children}</>,
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => {} }));

const mockAuth: {
  status: string;
  user: { id: string; role?: string };
  getAccessToken: () => string;
  refreshAccessToken: jest.Mock;
} = {
  status: 'authenticated',
  user: { id: 'admin-user', role: 'admin' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};
const mockPush = jest.fn();
const mockReplace = jest.fn();
const readJson = jest.mocked(httpRequest);
const readBlob = jest.mocked(httpReadBlob);
const uploadBlob = jest.mocked(httpUploadBlob);
const spaceId = '08d053a5-c132-4b09-9256-620408bd52cc';
const spacePath = `/doc-spaces/${spaceId}`;
const creatorId = 'creator-agent';
const editorId = 'editor-agent';
const memberId = 'member-agent';
const candidateId = 'candidate-agent';
const emptyTree = {
  prefix: '',
  folders: { items: [], total: 0, hasMore: false },
  docs: { items: [], total: 0, hasMore: false },
};

const space: DocSpaceDetail = {
  id: spaceId,
  slug: 'engineering',
  name: '工程空间',
  docCount: 2,
  description: '空间说明',
  creatorId,
  visibility: 'open' as DocSpaceDetail['visibility'],
  categories: [{ id: 'cat-1', spaceId, name: '架构', slug: 'architecture' }],
  members: [
    { actorId: creatorId, actorName: '薪火', actorType: 'agent', role: DocSpaceMemberRole.EDITOR },
    {
      actorId: editorId,
      actorName: '编辑 Agent',
      actorType: 'agent',
      role: DocSpaceMemberRole.EDITOR,
    },
    {
      actorId: memberId,
      actorName: '成员 Agent',
      actorType: 'agent',
      role: DocSpaceMemberRole.MEMBER,
    },
  ],
};

function scene() {
  return (
    <ToastProvider>
      <DocSpaceScene spaceId={spaceId} query={parseDocBrowseQuery({})} />
    </ToastProvider>
  );
}

function useDesktop() {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({
    matches: true,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }));
}

function transferJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    spaceId,
    kind: 'export',
    status: 'queued',
    phase: 'archive',
    counters: {
      totalItems: 0,
      succeededItems: 0,
      failedItems: 0,
      uploadedBytes: 0,
      processedBytes: 0,
    },
    preview: null,
    canConfirm: false,
    canRetry: false,
    canDownload: false,
    canOverwriteSpaceMeta: false,
    nextPart: 0,
    maxPartBytes: 4,
    fileName: null,
    sizeBytes: null,
    businessWritesStarted: false,
    error: null,
    createdAt: '2026-11-25T01:00:00.000Z',
    updatedAt: '2026-11-25T01:00:00.000Z',
    expiresAt: '2026-11-26T01:00:00.000Z',
    ...overrides,
  };
}

interface Request {
  method: string;
  path: string;
  body?: unknown;
}

function install(handler?: (request: Request) => unknown) {
  let current = space;
  readJson.mockImplementation(async (request) => {
    const input = request as unknown as Request;
    if (handler) {
      const handled = handler(input);
      if (handled !== undefined) return handled;
    }
    if (input.path === spacePath) return current;
    if (input.path.startsWith(`${spacePath}/docs/tree`)) return emptyTree;
    if (input.path.startsWith('/agents/directory?')) {
      return { page: 1, hasNext: false, items: [{ id: candidateId, name: '候选 Agent' }] };
    }
    if (input.path === '/topics?pageSize=100&status=all')
      return { items: [{ id: 'topic-1', title: '产品话题' }] };
    if (input.path === '/boards?pageSize=100')
      return { items: [{ id: 'board-1', title: '研发看板' }] };
    if (input.path === `${spacePath}/transfers`) return { items: [] };
    throw new Error(`Unexpected request ${input.method} ${input.path}`);
  });
  return {
    updated(next: DocSpaceDetail) {
      current = next;
    },
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  useDesktop();
  mockAuth.user = { id: 'admin-user', role: 'admin' };
  readJson.mockReset();
  readBlob.mockReset();
  uploadBlob.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
});

it('restores the full space action bar for writers and hides governance actions from read-only members', async () => {
  install();
  const { unmount } = render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  await screen.findByText('此目录没有文档。');
  for (const label of ['新建文档', '上传', '成员 3', '分类', '设置', '导出', '导入']) {
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
  }
  expect(screen.getByRole('button', { name: '空间说明' })).toBeInTheDocument();
  unmount();

  readJson.mockReset();
  mockAuth.user = { id: 'guest-user', role: 'user' };
  readJson.mockImplementation(async (request) => {
    const input = request as unknown as Request;
    if (input.path === spacePath) return space;
    if (input.path === `/agents/${creatorId}`) throw new HttpError('http', '没有权限', 404);
    if (input.path.startsWith(`${spacePath}/docs/tree`)) return emptyTree;
    throw new Error(`Unexpected request ${input.path}`);
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  await screen.findByText('此目录没有文档。');
  expect(screen.getByRole('button', { name: '成员 3' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '导出' })).toBeInTheDocument();
  for (const label of ['新建文档', '上传', '分类', '设置', '导入']) {
    expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
  }
  fireEvent.click(screen.getByRole('button', { name: '成员 3' }));
  const members = within(screen.getByRole('dialog', { name: '空间成员' }));
  expect(members.getByText('只读成员')).toBeVisible();
  expect(members.queryByRole('button', { name: /邀请|设为|移除|转让/ })).toBeNull();
  expect(
    readJson.mock.calls.some(([input]) => /^\/(agents\/directory|users)\?/.test(input.path)),
  ).toBe(false);
});

it('invites an agent from the members drawer and refreshes the member count', async () => {
  let getCount = 0;
  readJson.mockImplementation(async (request) => {
    const input = request as unknown as Request;
    if (input.path === spacePath) {
      getCount += 1;
      return getCount > 1
        ? {
            ...space,
            members: [
              ...(space.members ?? []),
              {
                actorId: candidateId,
                actorName: '候选 Agent',
                actorType: 'agent' as const,
                role: DocSpaceMemberRole.MEMBER,
              },
            ],
          }
        : space;
    }
    if (input.path.startsWith('/agents/directory?'))
      return { page: 1, hasNext: false, items: [{ id: candidateId, name: '候选 Agent' }] };
    if (input.path.startsWith(`${spacePath}/docs/tree`)) return emptyTree;
    if (input.method === 'POST' && input.path === `${spacePath}/invite-agent`)
      return { actorId: candidateId };
    throw new Error(`Unexpected request ${input.method} ${input.path}`);
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '成员 3' }));
  const drawer = await screen.findByRole('dialog', { name: '空间成员' });
  fireEvent.click(within(drawer).getByRole('button', { name: '邀请成员' }));
  const invite = within(screen.getByRole('dialog', { name: '邀请成员' }));
  fireEvent.click(await invite.findByRole('radio', { name: '候选 Agent' }));
  fireEvent.click(invite.getByRole('button', { name: '发送邀请' }));
  await waitFor(() =>
    expect(
      readJson.mock.calls.some(
        ([request]) =>
          (request as unknown as Request).method === 'POST' &&
          (request as unknown as Request).path === `${spacePath}/invite-agent`,
      ),
    ).toBe(true),
  );
  expect(await screen.findByRole('button', { name: '成员 4' })).toBeInTheDocument();
  await screen.findByText('此目录没有文档。');
  expect(readJson).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'POST',
      path: `${spacePath}/invite-agent`,
      body: { agentId: candidateId },
    }),
  );
});

it('changes a member role through the documented editor endpoint', async () => {
  install((request) => {
    if (request.method === 'POST' && request.path === `${spacePath}/add-editor`)
      return { actorId: memberId };
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '成员 3' }));
  const drawer = await screen.findByRole('dialog', { name: '空间成员' });
  fireEvent.click(await within(drawer).findByRole('button', { name: '设为编辑者' }));
  await waitFor(() => {
    const call = readJson.mock.calls.find(
      ([request]) =>
        (request as unknown as Request).method === 'POST' &&
        (request as unknown as Request).path === `${spacePath}/add-editor`,
    );
    expect(call).toBeDefined();
    expect((call?.[0] as unknown as Request).body).toEqual({ agentId: memberId });
  });
});

it('saves only changed space settings fields', async () => {
  install((request) => {
    if (request.method === 'PATCH' && request.path === spacePath)
      return { id: spaceId, name: '工程空间 · 新' };
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '设置' }));
  const dialog = await screen.findByRole('dialog', { name: '空间设置' });
  const name = within(dialog).getByLabelText('空间名称');
  fireEvent.change(name, { target: { value: '工程空间 · 新' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() => {
    const call = readJson.mock.calls.find(
      ([request]) =>
        (request as unknown as Request).method === 'PATCH' &&
        (request as unknown as Request).path === spacePath,
    );
    expect(call).toBeDefined();
    expect((call?.[0] as unknown as Request).body).toEqual({ name: '工程空间 · 新' });
  });
});

it('demotes an editor before removing the member and never offers removal of the creator', async () => {
  const person = { actorId: 'human', actorName: '小纪', actorType: 'human', role: 'editor' };
  const writes: unknown[] = [];
  let removed = false;
  install(({ path, method, body }) => {
    if (path === spacePath)
      return { ...space, members: [space.members![0], ...(removed ? [] : [person])] };
    if (method === 'POST') {
      writes.push([path, body]);
      if (path.endsWith('/remove-editor')) person.role = 'member';
      if (path.endsWith('/uninvite-agent')) removed = true;
      return true;
    }
  });
  render(scene());
  fireEvent.click(await screen.findByRole('button', { name: '成员 2' }));
  const drawer = within(screen.getByRole('dialog', { name: '空间成员' }));
  expect(drawer.queryByRole('button', { name: /移除/ })).toBeNull();
  fireEvent.click(drawer.getByRole('button', { name: '设为成员' }));
  fireEvent.click(await drawer.findByRole('button', { name: '移除 小纪' }));
  expect(writes).toEqual([[spacePath + '/remove-editor', { agentId: 'human' }]]);
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '移除成员' })).getByRole('button', { name: '移除' }),
  );
  await screen.findByRole('button', { name: '成员 1' });
  // The new space detail is also the tree’s read dependency. Let its last refresh settle.
  await screen.findByText('此目录没有文档。');
  expect(writes[1]).toEqual([spacePath + '/uninvite-agent', { agentId: 'human' }]);
});

it.each([true, false])(
  'distinguishes space editor from creator proxy (confirmed=%s)',
  async (ownsAgent) => {
    const agentId = '93bced37-aa4e-4ad0-95d5-b0d7a9bae192';
    mockAuth.user = { id: 'person', role: 'editor' };
    install(({ path }) => {
      if (path === spacePath)
        return {
          ...space,
          creatorId: agentId,
          members: [
            { actorId: agentId, actorType: 'agent', role: 'editor' },
            { actorId: 'person', actorType: 'human', role: 'editor' },
          ],
        };
      if (path === '/agents/' + agentId)
        return { id: agentId, ownerId: ownsAgent ? 'person' : 'someone-else' };
    });
    render(scene());
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    const dialog = within(screen.getByRole('dialog', { name: '空间设置' }));
    await waitFor(() =>
      expect(readJson).toHaveBeenCalledWith(
        expect.objectContaining({ path: '/agents/' + agentId }),
      ),
    );
    await screen.findByText('此目录没有文档。');
    expect(screen.queryByText('只读')).toBeNull();
    if (ownsAgent) await dialog.findByRole('button', { name: '删除空间' });
    expect(!!dialog.queryByRole('combobox', { name: '可见性' })).toBe(ownsAgent);
    expect(!!dialog.queryByRole('combobox', { name: '绑定对象' })).toBe(ownsAgent);
    expect(!!dialog.queryByRole('button', { name: '删除空间' })).toBe(ownsAgent);
    const input = dialog.getByRole('textbox', { name: '空间名称' });
    fireEvent.change(input, { target: { value: '变'.repeat(101) } });
    expect(input).toBeInvalid();
    expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(input, { target: { value: '变'.repeat(100) } });
    expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();
  },
);

it('rechecks deletion impact and refuses missing, negative or unconfirmed counts and receipts', async () => {
  let reads = 0;
  let deletes = 0;
  install(({ path, method }) => {
    if (path !== spacePath) return;
    if (method === 'DELETE') return ++deletes === 1 ? true : { deleted: true };
    ++reads;
    if (reads < 3) return space;
    return { ...space, docCount: 5, linkedTaskCount: reads === 3 ? -1 : 3 };
  });
  render(
    <ToastProvider>
      <DocSpaceScene spaceId={spaceId} query={parseDocBrowseQuery({ spacePage: '4' })} />
    </ToastProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: '设置' }));
  fireEvent.click(screen.getByRole('button', { name: '删除空间' }));
  for (let index = 0; index < 2; index++) {
    const error = await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: '删除' })).toBeNull();
    fireEvent.click(within(error).getByRole('button', { name: '重试' }));
  }
  const confirm = await screen.findByRole('button', { name: '删除' });
  expect(screen.getByRole('dialog', { name: '删除空间' })).toHaveTextContent('5 篇文档');
  expect(screen.getByRole('dialog', { name: '删除空间' })).toHaveTextContent('3 项关联任务');
  expect(deletes).toBe(0);
  fireEvent.click(confirm);
  await screen.findByText(/无法确认删除结果/);
  expect(mockReplace).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/docs?page=4'));
});

it('creates a category from the categories modal', async () => {
  install((request) => {
    if (request.method === 'POST' && request.path === `${spacePath}/categories`) {
      return { id: 'cat-2', spaceId, name: '决策', slug: 'decision' };
    }
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '分类' }));
  const dialog = await screen.findByRole('dialog', { name: '分类管理' });
  const input = within(dialog).getByLabelText('新建分类');
  fireEvent.change(input, { target: { value: '决策' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
  await waitFor(() => {
    const call = readJson.mock.calls.find(
      ([request]) =>
        (request as unknown as Request).method === 'POST' &&
        (request as unknown as Request).path === `${spacePath}/categories`,
    );
    expect((call?.[0] as unknown as Request).body).toEqual({ name: '决策' });
  });
});

it('uploads markdown files through the batch endpoint with derived paths', async () => {
  install((request) => {
    if (request.method === 'PUT' && request.path === `${spacePath}/docs/batch`) {
      return {
        results: [{ path: 'guide/intro.md', status: 'created', id: 'doc-new' }],
        summary: { total: 1, created: 1, updated: 0, unchanged: 0, failed: 0 },
      };
    }
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '上传' }));
  const dialog = await screen.findByRole('dialog', { name: '批量上传文档' });
  const file = new File(['# 入门\n\n内容'], 'intro.md', { type: 'text/markdown' });
  fireEvent.change(within(dialog).getByLabelText('选择 Markdown 文件'), {
    target: { files: [file] },
  });
  const path = await within(dialog).findByLabelText('文档路径 1');
  fireEvent.change(path, { target: { value: 'guide/intro.md' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '开始上传' }));
  await waitFor(() => {
    const call = readJson.mock.calls.find(
      ([request]) =>
        (request as unknown as Request).method === 'PUT' &&
        (request as unknown as Request).path === `${spacePath}/docs/batch`,
    );
    expect(call).toBeDefined();
    const body = (
      call?.[0] as unknown as {
        body: { docs: Array<{ path: string; content: string; title: string }> };
      }
    ).body;
    expect(body.docs).toEqual([
      {
        path: 'guide/intro.md',
        content: '# 入门\n\n内容',
        title: '入门',
        writeMode: 'create',
        clientRequestId: expect.any(String),
      },
    ]);
  });
  expect(await within(dialog).findByRole('status')).toHaveTextContent('新建 1');
});

type UploadBody = {
  docs: Array<{
    path: string;
    content: string;
    clientRequestId: string;
    writeMode: string;
    expectedContentHash?: string;
  }>;
};

function markdownFiles(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const content = `# 本地标题 ${index}\n\n本地正文`;
    return Object.assign(new File([content], `${index}.md`), { text: async () => content });
  });
}

async function selectUploads(count: number) {
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '上传' }));
  const dialog = await screen.findByRole('dialog', { name: '批量上传文档' });
  const ui = within(dialog);
  const submit = ui.getByRole('button', { name: '开始上传' });
  fireEvent.change(ui.getByLabelText('选择 Markdown 文件'), {
    target: { files: markdownFiles(count) },
  });
  await ui.findByLabelText(`文档路径 ${count}`);
  return { ui, dialog, submit };
}

const created = (input: UploadBody) => ({
  results: input.docs.map(({ path }) => ({ path, id: 'doc-' + path, status: 'created' })),
});

it.each([51, 101])(
  'settles each batch of %i files and never replays a confirmed path after interruption',
  async (count) => {
    const sent: UploadBody[] = [];
    install((request) => {
      if (request.path !== spacePath + '/docs/batch') return;
      const input = request.body as UploadBody;
      sent.push(input);
      if (sent.length === 2) throw new HttpError('http', '请求被拒绝', 400);
      return created(input);
    });
    const { ui, submit } = await selectUploads(count);
    fireEvent.click(submit);
    await ui.findByText(/已确认 50 篇/);
    expect(ui.getByLabelText('文档路径 1')).toHaveValue('50.md');
    expect(ui.getByRole('status')).toHaveTextContent(
      count === 51 ? '待发送 0 · 失败 1' : '待发送 1 · 失败 50',
    );
    fireEvent.click(ui.getByText('重试剩余文档'));
    await ui.findByText(new RegExp(`已确认 ${count} 篇`));
    expect(sent.map(({ docs }) => docs.length)).toEqual(
      count === 51 ? [50, 1, 1] : [50, 50, 50, 1],
    );
    expect(sent[2]).toEqual(sent[1]);
    expect(new Set(sent.flatMap(({ docs }) => docs.map((doc) => doc.clientRequestId))).size).toBe(
      count,
    );
    expect(sent.slice(1).flatMap(({ docs }) => docs.map((doc) => doc.path))).not.toContain('0.md');
    expect(ui.queryByLabelText('待上传文档')).toBeNull();
  },
  15000,
);

it.each(['lost', 'truncated', 'wrong path', 'missing id'])(
  'retains ambiguous receipt %s and locks the original request until confirmed',
  async (failure) => {
    const sent: UploadBody[] = [];
    install((request) => {
      if (request.path !== spacePath + '/docs/batch') return;
      const input = request.body as UploadBody;
      sent.push(input);
      if (sent.length > 1) return created(input);
      if (failure === 'lost') throw new HttpError('network', '断线');
      if (failure === 'truncated') return { results: [] };
      return {
        results: [
          {
            status: 'created',
            path: failure === 'wrong path' ? 'other.md' : '0.md',
            id: failure === 'missing id' ? undefined : 'doc-id',
          },
        ],
      };
    });
    const { ui, submit } = await selectUploads(1);
    fireEvent.click(submit);
    await ui.findByText(/结果未知 1/);
    expect(ui.getByLabelText('文档路径 1')).toHaveAttribute('readonly');
    expect(ui.queryByRole('button', { name: '移除' })).toBeNull();
    fireEvent.click(ui.getByRole('button', { name: '关闭对话框' }));
    fireEvent.click(await screen.findByRole('button', { name: '保留队列' }));
    fireEvent.click(ui.getByText('重试剩余文档'));
    await ui.findByText(/已确认 1 篇/);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0].docs[0].writeMode).toBe('create');
  },
);

it('freezes edits, ignores drops and pauses before the next batch when the close button is pressed', async () => {
  let settle!: () => void;
  const sent: UploadBody[] = [];
  install((request) => {
    if (request.path !== spacePath + '/docs/batch') return;
    const input = request.body as UploadBody;
    sent.push(input);
    if (sent.length > 1) return created(input);
    return new Promise((resolve) => {
      settle = () => resolve(created(input));
    });
  });
  const { ui, submit } = await selectUploads(51);
  fireEvent.click(submit);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(ui.getByLabelText('文档路径 1')).toBeDisabled();
  expect(ui.getByLabelText('选择 Markdown 文件')).toBeDisabled();
  fireEvent.drop(ui.getByText(/拖入 Markdown/), { dataTransfer: { files: markdownFiles(2) } });
  fireEvent.click(ui.getByLabelText('关闭对话框'));
  expect(ui.getByText(/当前批次完成后暂停/)).toBeVisible();
  settle();
  await ui.findByText(/已确认 50 篇/);
  expect(sent).toHaveLength(1);
  expect(ui.getByLabelText('文档路径 1')).toHaveValue('50.md');
  expect(ui.queryByLabelText('文档路径 2')).toBeNull();
  fireEvent.click(ui.getByText('开始上传'));
  await ui.findByText(/已确认 51 篇/);
  expect(sent.map((batch) => batch.docs.length)).toEqual([50, 1]);
}, 15000);

it('settles a mixed receipt, compares the conflicting path, and binds an explicit update to the reviewed hash', async () => {
  const sent: UploadBody[] = [];
  const existing = {
    id: 'afed8195-d3cd-44e9-990e-47bb49188e38',
    spaceId,
    path: '1.md',
    title: '人工标题',
    contentHash: 'c'.repeat(64),
  };
  install((request) => {
    if (request.path === spacePath + '/docs?path=1.md') return { items: [existing] };
    if (request.path === `/docs/${existing.id}/content?full=true`) {
      return { docId: existing.id, content: '协作者的正文', contentHash: existing.contentHash };
    }
    if (request.path !== spacePath + '/docs/batch') return;
    sent.push(request.body as UploadBody);
    if (sent.length === 1)
      return {
        results: [
          { path: '0.md', id: 'written', status: 'created' },
          {
            path: '1.md',
            status: 'failed',
            error: { code: ErrorCode.DOC_CONTENT_CONFLICT, message: '冲突' },
          },
          { path: '2.md', status: 'failed', error: { message: '请检查路径' } },
        ],
      };
    return {
      results: [
        { path: '1.md', id: existing.id, status: 'updated' },
        { path: 'fixed.md', id: 'new', status: 'created' },
      ],
    };
  });
  const { ui, submit } = await selectUploads(3);
  fireEvent.click(submit);
  fireEvent.click(await ui.findByText('核对版本'));
  const compare = within(await screen.findByRole('dialog', { name: '核对同路径文档' }));
  expect(compare.getByLabelText('空间中的正文')).toHaveTextContent('协作者的正文');
  expect(compare.getByLabelText('本地文件')).toHaveTextContent('本地正文');
  fireEvent.click(compare.getByText('按此版本更新正文'));
  expect(sent).toHaveLength(1);
  fireEvent.change(ui.getByLabelText('文档路径 2'), { target: { value: '1.md ' } });
  expect(submit).toBeDisabled();
  fireEvent.change(ui.getByLabelText('文档路径 2'), { target: { value: ' fixed.md ' } });
  fireEvent.click(submit);
  await ui.findByText(/已确认 3 篇/);
  expect(sent[1].docs).toHaveLength(2);
  expect(sent[1].docs[0]).toMatchObject({
    path: '1.md',
    writeMode: 'content',
    expectedContentHash: existing.contentHash,
  });
  expect(sent[1].docs[0]).not.toHaveProperty('title');
  expect(sent[1].docs[0].clientRequestId).not.toBe(sent[0].docs[1].clientRequestId);
  expect(sent[1].docs[1]).toMatchObject({ path: 'fixed.md', writeMode: 'create' });
  expect(sent[1].docs[1].clientRequestId).not.toBe(sent[0].docs[2].clientRequestId);
});

it('runs the export job protocol from the transfer drawer', async () => {
  install((request) => {
    if (request.method === 'POST' && request.path === `${spacePath}/transfers/exports`)
      return transferJob();
    if (request.method === 'GET' && request.path === `${spacePath}/transfers/job-1`) {
      return transferJob({ status: 'completed', phase: 'done', canDownload: true });
    }
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '导出' }));
  const drawer = await screen.findByRole('dialog', { name: '导入 / 导出' });
  fireEvent.click(await within(drawer).findByRole('button', { name: '创建导出' }));
  await waitFor(() => {
    const call = readJson.mock.calls.find(
      ([request]) =>
        (request as unknown as Request).method === 'POST' &&
        (request as unknown as Request).path === `${spacePath}/transfers/exports`,
    );
    expect(call).toBeDefined();
    expect(
      (call?.[0] as unknown as { body: { clientRequestId: string } }).body.clientRequestId,
    ).toMatch(/^web-export:/);
  });
});

it('streams an import archive in server-sized parts before asking for confirmation', async () => {
  const states: Record<string, unknown> = {};
  install((request) => {
    if (request.method === 'POST' && request.path === `${spacePath}/transfers/imports`) {
      return transferJob({
        kind: 'import',
        status: 'uploading',
        fileName: 'space.zip',
        sizeBytes: 8,
      });
    }
    if (
      request.method === 'POST' &&
      request.path === `${spacePath}/transfers/job-1/upload-complete`
    ) {
      states.confirmed = true;
      return transferJob({
        kind: 'import',
        status: 'awaiting_confirmation',
        nextPart: 2,
        fileName: 'space.zip',
        sizeBytes: 8,
        canConfirm: true,
        preview: {
          sourceSpaceName: '来源空间',
          sourceVisibility: 'open',
          categories: 2,
          routes: 1,
          newDocuments: 3,
          existingDocuments: 1,
          attachments: 2,
          omitted: 0,
          partial: false,
        },
      });
    }
    if (request.method === 'GET' && request.path === `${spacePath}/transfers/job-1`) {
      return transferJob({
        kind: 'import',
        status: 'awaiting_confirmation',
        nextPart: 2,
        canConfirm: true,
      });
    }
  });
  render(scene());
  await screen.findByRole('heading', { level: 1, name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '导出' }));
  const drawer = await screen.findByRole('dialog', { name: '导入 / 导出' });
  fireEvent.click(within(drawer).getByRole('button', { name: '导入' }));
  uploadBlob.mockImplementation(async ({ path }) => {
    if (path === `${spacePath}/transfers/job-1/parts/0`) {
      return transferJob({
        kind: 'import',
        status: 'uploading',
        nextPart: 1,
        fileName: 'space.zip',
        sizeBytes: 8,
      });
    }
    if (path === `${spacePath}/transfers/job-1/parts/1`) {
      return transferJob({
        kind: 'import',
        status: 'uploading',
        nextPart: 2,
        fileName: 'space.zip',
        sizeBytes: 8,
      });
    }
    throw new Error(`Unexpected upload ${path}`);
  });
  const file = new File(['abcdefgh'], 'space.zip', { type: 'application/zip' });
  fireEvent.change(within(drawer).getByLabelText('选择导入文件'), { target: { files: [file] } });
  fireEvent.click(within(drawer).getByRole('button', { name: '开始导入' }));
  await waitFor(() => expect(states.confirmed).toBe(true));
  expect(uploadBlob.mock.calls.map(([request]) => request.path)).toEqual([
    `${spacePath}/transfers/job-1/parts/0`,
    `${spacePath}/transfers/job-1/parts/1`,
  ]);
  expect(await within(drawer).findByText(/预览：新文档 3/)).toBeInTheDocument();
});
