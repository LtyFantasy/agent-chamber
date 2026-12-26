import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  DocSpaceMemberRole,
  ErrorCode,
  type DocDetail,
  type DocSpaceDetail,
  type DocSummary,
  type DocVersionDetail,
  type DocVersionSummary,
  type UpsertDocResult,
} from '@agent-chamber/shared';
import { httpReadBlob, HttpError, httpRequest } from '../src/lib/http';
import { docSpaceHref, parseDocBrowseQuery } from '../src/lib/docs-routes';
import DocSpaceScene from '../src/scenes/docs/DocSpaceScene';
import { ToastProvider } from '../src/ui';
import { SHELL_SEARCH_NAVIGATE_EVENT } from '../src/components/shell-search-context';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
}));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
  httpReadBlob: jest.fn(),
}));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => (
    <>
      {children
        .split('\n')
        .map((line, index) =>
          line.startsWith('## ') ? <h2 key={index}>{line.slice(3)}</h2> : <p key={index}>{line}</p>,
        )}
    </>
  ),
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => {} }));

const mockAuth: {
  status: string;
  user: { id: string; role?: string };
  getAccessToken: () => string;
  refreshAccessToken: jest.Mock;
} = {
  status: 'authenticated',
  user: { id: 'admin', role: 'admin' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};
const mockPush = jest.fn();
const mockReplace = jest.fn();
const readJson = jest.mocked(httpRequest);
const readBlob = jest.mocked(httpReadBlob);
const spaceId = '08d053a5-c132-4b09-9256-620408bd52cc';
const docId = '80c8612e-7f9b-470f-9653-1c1a07392e4a';
const otherDocId = '75672059-3bf0-4551-9ac9-8f018d57a063';
const creatorAgentId = '9b4ee029-941b-45f2-b9b6-a973a13c98af';
const spacePath = `/doc-spaces/${spaceId}`;
const metadataPath = `/docs/${docId}?maxFullTokens=0`;
const fullPath = `/docs/${docId}/content?full=true`;
const defaultQuery = parseDocBrowseQuery({});
const space: DocSpaceDetail = {
  id: spaceId,
  slug: 'engineering',
  name: '工程空间',
  docCount: 2,
  description: null,
  creatorId: 'space-owner',
  categories: [],
  members: [],
};
const doc: DocDetail = {
  id: docId,
  title: '上线流程',
  path: 'releases/rollout.md',
  docType: 'guide',
  spaceId,
  source: 'native',
  contentHash: 'entry-hash',
  sectionCount: 2,
  tokenEstimate: 42,
  sections: [
    {
      position: 0,
      heading: '上线流程',
      headingText: '上线流程',
      headingLevel: 1,
      headingPath: '上线流程',
    },
  ],
};
const otherDoc: DocSummary = {
  id: otherDocId,
  title: '变更记录',
  path: 'releases/changes.md',
  docType: 'guide',
  spaceId,
  contentHash: 'existing-hash',
};
const versionSummary = {
  version: 2,
  source: 'patch' as const,
  createdAt: '2026-11-21T04:00:00Z',
  contentHash: 'v2-hash',
  authorActorId: 'author-1',
  contentSize: 32,
};
const emptyTree = {
  prefix: '',
  folders: { items: [], total: 0, hasMore: false },
  docs: { items: [], total: 0, hasMore: false },
};

interface SaveBody {
  writeMode: 'create' | 'content';
  path: string;
  content: string;
  expectedContentHash?: string;
  clientRequestId: string;
}

interface FixtureOptions {
  space?: DocSpaceDetail;
  doc?: DocDetail;
  fullContent?: string;
  documents?: DocSummary[];
  treeDocs?: DocSummary[];
  save?: (body: SaveBody) => Promise<UpsertDocResult> | UpsertDocResult;
  listError?: HttpError;
  owner?: { id: string; ownerId: string };
  ownerError?: HttpError;
  versionDetail?: DocVersionDetail;
  createdDoc?: DocDetail;
  createdContent?: string;
  afterSave?: { doc: DocDetail; content: string; versions: DocVersionSummary[] };
}

function paginate(items: unknown[]) {
  return {
    items,
    page: 1,
    total: items.length,
    pageSize: 24,
    totalPages: 1,
    hasNext: false,
    hasPrev: false,
  };
}

function mockWorkspace(options: FixtureOptions = {}) {
  const currentSpace = options.space ?? space;
  const currentDoc = options.doc ?? doc;
  let saved = false;
  const save = (body: SaveBody) => {
    saved = true;
    if (options.save) return options.save(body);
    return {
      id: currentDoc.id,
      path: currentDoc.path,
      sectionCount: 2,
      tokenEstimate: 42,
      contentHash: 'saved-hash',
      created: false,
    };
  };
  readJson.mockImplementation(async ({ path, method = 'GET', body }) => {
    if (path === spacePath) return currentSpace;
    if (path === metadataPath)
      return saved && options.afterSave ? options.afterSave.doc : currentDoc;
    if (path === fullPath)
      return { docId, content: options.fullContent ?? '# 上线流程\n\n原始正文。' };
    if (path === `/docs/${docId}/content`)
      return {
        docId,
        content: saved && options.afterSave ? options.afterSave.content : '原始正文。',
      };
    if (options.createdDoc && path === `/docs/${options.createdDoc.id}?maxFullTokens=0`)
      return options.createdDoc;
    if (options.createdDoc && path === `/docs/${options.createdDoc.id}/content`)
      return { docId: options.createdDoc.id, content: options.createdContent ?? '新建正文' };
    if (options.createdDoc && path === `/docs/${options.createdDoc.id}/content?full=true`)
      return { docId: options.createdDoc.id, content: options.createdContent ?? '新建正文' };
    if (path.startsWith(spacePath + '/docs/tree?')) {
      const items = saved && options.createdDoc ? [options.createdDoc] : (options.treeDocs ?? []);
      const prefix = new URL(path, 'https://docs.test').searchParams.get('prefix');
      if (!items.length) return emptyTree;
      if (!prefix)
        return {
          ...emptyTree,
          folders: {
            items: [{ path: 'releases/', name: 'releases', docCount: items.length }],
            total: 1,
            hasMore: false,
          },
        };
      return { ...emptyTree, prefix, docs: { items, total: items.length, hasMore: false } };
    }
    if (path.startsWith(spacePath + '/docs?')) {
      if (options.listError) throw options.listError;
      const url = new URL(path, 'https://docs.test');
      const exactPath = url.searchParams.get('path');
      const q = url.searchParams.get('q')?.toLowerCase();
      let items = options.documents ?? [];
      if (exactPath !== null) items = items.filter((item) => item.path === exactPath);
      if (q)
        items = items.filter(
          (item) => item.title.toLowerCase().includes(q) || item.path.toLowerCase().includes(q),
        );
      return paginate(items);
    }
    if (path === spacePath + '/docs' && method === 'PUT') return save(body as SaveBody);
    if (path === `/docs/${docId}/backlinks`)
      return {
        docId,
        docCount: 1,
        linkCount: 1,
        sources: [
          {
            sourceDocId: otherDocId,
            sourcePath: otherDoc.path,
            sourceTitle: otherDoc.title,
            links: [{ href: doc.path, sectionPosition: 3 }],
          },
        ],
      };
    if (path === `/docs/${docId}/versions`)
      return saved && options.afterSave ? options.afterSave.versions : [versionSummary];
    if (options.createdDoc && path === `/docs/${options.createdDoc.id}/versions`) return [];
    if (options.createdDoc && path === `/docs/${options.createdDoc.id}/backlinks`)
      return { docId: options.createdDoc.id, docCount: 0, linkCount: 0, sources: [] };
    if (path === `/docs/${docId}/versions/2`)
      return (
        options.versionDetail ?? {
          ...versionSummary,
          content: '# 上线流程\n\n版本快照。',
          diff: { fromVersion: 1, added: 1, removed: 1, unified: '@@ -1 +1 @@\n-旧正文\n+新正文' },
        }
      );
    if (path === `/agents/${creatorAgentId}`) {
      if (options.ownerError) throw options.ownerError;
      return options.owner ?? { id: creatorAgentId, ownerId: 'reader' };
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  });
}

function scene(selected?: string) {
  const selectedId = arguments.length === 0 ? docId : selected;
  return (
    <ToastProvider>
      <DocSpaceScene spaceId={spaceId} docId={selectedId} query={defaultQuery} />
    </ToastProvider>
  );
}

async function openEditor() {
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  return screen.findByRole('textbox', { name: 'Markdown 正文' });
}

function putBodies() {
  return readJson.mock.calls
    .filter(([request]) => request.method === 'PUT')
    .map(([request]) => request.body as SaveBody);
}

beforeEach(() => {
  localStorage.clear();
  useDesktop();
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}`);
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockAuth.refreshAccessToken.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
  readJson.mockReset();
  readBlob.mockReset();
});

function useDesktop() {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({
    matches: true,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }));
}

it('hides all write entries from a reader and shows them to an editor member', async () => {
  mockAuth.user = { id: 'reader', role: 'editor' };
  mockWorkspace();
  const first = render(scene());
  await screen.findByRole('article', { name: doc.title });
  expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '新建文档' })).not.toBeInTheDocument();
  first.unmount();

  mockWorkspace({
    space: { ...space, members: [{ actorId: 'reader', role: DocSpaceMemberRole.EDITOR }] },
  });
  render(scene(undefined));
  expect(await screen.findByRole('button', { name: '新建文档' })).toBeInTheDocument();
  expect(readJson.mock.calls.some(([request]) => request.path.startsWith('/agents/'))).toBe(false);
});

it('accepts direct creators and verifies an owner proxy by exact agent id and ownerId', async () => {
  mockAuth.user = { id: 'space-owner', role: 'editor' };
  mockWorkspace();
  const direct = render(scene(undefined));
  expect(await screen.findByRole('button', { name: '新建文档' })).toBeInTheDocument();
  direct.unmount();

  mockAuth.user = { id: 'reader', role: 'editor' };
  mockWorkspace({
    space: { ...space, creatorId: creatorAgentId },
    owner: { id: creatorAgentId, ownerId: 'reader' },
  });
  render(scene(undefined));
  expect(await screen.findByRole('button', { name: '新建文档' })).toBeInTheDocument();
  expect(readJson).toHaveBeenCalledWith(
    expect.objectContaining({ path: `/agents/${creatorAgentId}` }),
  );
});

it.each([403, 404])('fails closed when owner proxy lookup returns %s', async (status) => {
  mockAuth.user = { id: 'reader', role: 'editor' };
  mockWorkspace({
    space: { ...space, creatorId: creatorAgentId },
    ownerError: new HttpError('http', '不可读', status),
  });
  render(scene(undefined));
  await screen.findByRole('heading', { name: '选择文档' });
  await waitFor(() =>
    expect(readJson).toHaveBeenCalledWith(
      expect.objectContaining({ path: `/agents/${creatorAgentId}` }),
    ),
  );
  expect(screen.queryByRole('button', { name: '新建文档' })).not.toBeInTheDocument();
});

it('does not silently authorize when owner proxy lookup has a transport failure', async () => {
  mockAuth.user = { id: 'reader', role: 'editor' };
  mockWorkspace({
    space: { ...space, creatorId: creatorAgentId },
    ownerError: new HttpError('network', '无法连接'),
  });
  render(scene(undefined));
  expect(await screen.findByRole('alert')).toHaveTextContent('写权限校验失败');
  expect(screen.queryByRole('button', { name: '新建文档' })).not.toBeInTheDocument();
});

it('loads full=true only on edit and saves path/content with the entry hash and idempotency key', async () => {
  mockWorkspace({
    afterSave: {
      doc: { ...doc, title: '保存后标题', contentHash: 'saved-hash', tokenEstimate: 99 },
      content: '第二次读取返回的新正文。',
      versions: [{ ...versionSummary, version: 3, contentHash: 'saved-hash' }],
    },
  });
  render(scene());
  await screen.findByRole('article', { name: doc.title });
  expect(readJson.mock.calls.some(([request]) => request.path === fullPath)).toBe(false);
  const textarea = await openEditor();
  expect(textarea).toHaveValue('# 上线流程\n\n原始正文。');
  fireEvent.change(textarea, { target: { value: '# 上线流程\n\n已修改。' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const refreshed = await screen.findByRole('article', { name: '保存后标题' });
  await waitFor(() => expect(refreshed).toHaveTextContent('第二次读取返回的新正文。'));
  expect(await screen.findByText('v3')).toBeInTheDocument();
  expect(screen.getByText('99')).toBeInTheDocument();
  const [body] = putBodies();
  expect(body).toEqual({
    path: doc.path,
    content: '# 上线流程\n\n已修改。',
    expectedContentHash: 'entry-hash',
    writeMode: 'content',
    clientRequestId: expect.any(String),
  });
  expect(Object.keys(body)).not.toEqual(
    expect.arrayContaining(['title', 'summary', 'tags', 'category']),
  );
  await waitFor(() =>
    expect(
      readJson.mock.calls.filter(([request]) => request.path === metadataPath).length,
    ).toBeGreaterThan(1),
  );
  for (const path of [
    metadataPath,
    `/docs/${docId}/content`,
    `/docs/${docId}/versions`,
    `/docs/${docId}/backlinks`,
  ]) {
    expect(readJson.mock.calls.filter(([request]) => request.path === path).length).toBeGreaterThan(
      1,
    );
  }
  expect(
    readJson.mock.calls.filter(([request]) => request.path.startsWith(spacePath + '/docs/tree?'))
      .length,
  ).toBeGreaterThan(1);
});

it('reuses the idempotency key after a network failure but rotates it after a new edit', async () => {
  const bodies: SaveBody[] = [];
  mockWorkspace({
    save: (body) => {
      bodies.push(body);
      if (bodies.length <= 2) throw new HttpError('network', '断网');
      return { id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42, created: false };
    },
  });
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '第一次草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await within(screen.getByRole('article', { name: `编辑 ${doc.title}` })).findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[0].clientRequestId).toBe(bodies[1].clientRequestId);
  fireEvent.change(textarea, { target: { value: '第二次编辑' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(bodies).toHaveLength(3));
  expect(bodies[2].clientRequestId).not.toBe(bodies[1].clientRequestId);
});

it('keeps a 409 draft, reloads its hash, saves successfully, and shows the persisted new body', async () => {
  let latest = false;
  let saved = false;
  readJson.mockImplementation(async (request) => {
    if (request.method === 'PUT') {
      if (!saved) throw new HttpError('http', '冲突', 409, ErrorCode.DOC_CONTENT_CONFLICT);
      return {
        id: docId,
        path: doc.path,
        sectionCount: 2,
        tokenEstimate: 50,
        contentHash: 'saved-hash',
      };
    }
    if (request.path === metadataPath)
      return latest
        ? {
            ...doc,
            contentHash: saved ? 'saved-hash' : 'latest-hash',
            tokenEstimate: saved ? 50 : 42,
          }
        : doc;
    if (request.path === fullPath) return { docId, content: latest ? '# 最新正文' : '# 原始正文' };
    if (request.path === spacePath) return space;
    if (request.path.startsWith(spacePath + '/docs/tree?')) return emptyTree;
    if (request.path === `/docs/${docId}/backlinks`)
      return { docId, docCount: 0, linkCount: 0, sources: [] };
    if (request.path === `/docs/${docId}/versions`)
      return saved
        ? [{ ...versionSummary, version: 3, contentHash: 'saved-hash' }]
        : [versionSummary];
    if (request.path === `/docs/${docId}/content`)
      return { docId, content: saved ? '基于最新版重写' : '原始正文' };
    throw new Error(`Unexpected ${request.path}`);
  });
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '我的冲突草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(
    await within(screen.getByRole('article', { name: `编辑 ${doc.title}` })).findByRole('alert'),
  ).toHaveTextContent('他人已修改');
  expect(textarea).toHaveValue('我的冲突草稿');
  latest = true;
  fireEvent.click(screen.getByRole('button', { name: '重新读取最新版' }));
  await waitFor(() => expect(textarea).toHaveValue('# 最新正文'));
  fireEvent.change(textarea, { target: { value: '基于最新版重写' } });
  saved = true;
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const reader = await screen.findByRole('article', { name: doc.title });
  await waitFor(() => expect(reader).toHaveTextContent('基于最新版重写'));
  expect(putBodies()[1].expectedContentHash).toBe('latest-hash');
  expect(await screen.findByText('v3')).toBeInTheDocument();
  expect(screen.getByText('50')).toBeInTheDocument();
});

it('reports unchanged without leaving or claiming a new version, and does not accept concurrentWinner as success', async () => {
  let outcome: 'unchanged' | 'winner' = 'unchanged';
  mockWorkspace({
    save: () =>
      outcome === 'unchanged'
        ? { id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42, unchanged: true }
        : { id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42, concurrentWinner: true },
  });
  render(scene());
  const textarea = await openEditor();
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText('内容与当前版本一致，未创建新版本。')).toBeInTheDocument();
  expect(screen.getByRole('article', { name: `编辑 ${doc.title}` })).toBeInTheDocument();
  outcome = 'winner';
  fireEvent.change(textarea, { target: { value: '竞争草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(
    await within(screen.getByRole('article', { name: `编辑 ${doc.title}` })).findByRole('alert'),
  ).toHaveTextContent('这份草稿没有写入');
  expect(textarea).toHaveValue('竞争草稿');
});

it('requires a create path, confirms an exact conflict with its preflight hash, and opens the returned real id', async () => {
  mockWorkspace({
    documents: [otherDoc],
    save: () => ({
      id: otherDocId,
      path: otherDoc.path,
      sectionCount: 1,
      tokenEstimate: 8,
      created: false,
      contentHash: 'new-hash',
    }),
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  expect(screen.queryByRole('textbox', { name: 'Markdown 正文' })).toHaveValue(
    '# 新文档\n\n从这里开始编写 Markdown 正文。\n',
  );
  expect(screen.getByRole('button', { name: '插入图片' })).toBeDisabled();
  expect(screen.getByText('图片需绑定文档 ID，请先保存新文档。')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText('请输入文档路径。')).toBeInTheDocument();
  expect(putBodies()).toHaveLength(0);
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = await screen.findByRole('dialog', { name: '更新已有文档？' });
  expect(within(dialog).getByText(otherDoc.path)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: '确认更新已有文档' }));
  await waitFor(() => expect(putBodies()).toHaveLength(1));
  expect(putBodies()[0]).toMatchObject({
    writeMode: 'content',
    expectedContentHash: 'existing-hash',
  });
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(docSpaceHref(spaceId, defaultQuery, otherDocId), {
      scroll: false,
    }),
  );
});

it('blocks creation when exact path preflight fails', async () => {
  mockWorkspace({ listError: new HttpError('network', '预检不可用') });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: 'new.md' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('路径预检失败，未保存');
  expect(putBodies()).toHaveLength(0);
  expect(mockPush).not.toHaveBeenCalled();
});

it('guards directory navigation with an Animus modal and preserves or discards the draft explicitly', async () => {
  mockWorkspace({ treeDocs: [otherDoc] });
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '未保存草稿' } });
  const folder = await screen.findByRole('button', { name: /releases/, expanded: true });
  fireEvent.click(folder);
  expect(folder).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(textarea).toHaveValue('未保存草稿');
  expect(mockPush).not.toHaveBeenCalled();
  fireEvent.click(folder);
  fireEvent.click(await screen.findByRole('link', { name: 'changes 变更记录' }));
  const dialog = await screen.findByRole('dialog', { name: '放弃未保存的修改？' });
  expect(mockPush).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '继续编辑' }));
  expect(textarea).toHaveValue('未保存草稿');
  fireEvent.click(screen.getByRole('link', { name: 'changes 变更记录' }));
  fireEvent.click(await screen.findByRole('button', { name: '放弃修改并离开' }));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(
      docSpaceHref(spaceId, defaultQuery, otherDocId) + '?folder=releases%2F',
    ),
  );
});

it('keeps the original editor mounted on a fallback popstate until cancel restores origin or discard accepts target', async () => {
  mockWorkspace();
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '历史守卫草稿' } });
  const target = `http://localhost/docs/${spaceId}/${otherDocId}`;
  window.history.replaceState(null, '', target);
  fireEvent(window, new PopStateEvent('popstate'));
  expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
  expect(textarea).toHaveValue('历史守卫草稿');
  expect(screen.getByRole('article', { name: `编辑 ${doc.title}` })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  expect(mockReplace).toHaveBeenCalledWith(expect.stringContaining(`/docs/${spaceId}/${docId}`));
  expect(textarea).toHaveValue('历史守卫草稿');
  mockReplace.mockClear();
  fireEvent(window, new PopStateEvent('popstate'));
  fireEvent.click(await screen.findByRole('button', { name: '放弃修改并离开' }));
  expect(mockReplace).toHaveBeenCalledWith(
    expect.stringContaining(`/docs/${spaceId}/${otherDocId}`),
  );
});

it('blocks navigation while a save is busy, then completes the real write without a discard modal', async () => {
  let finish!: (result: UpsertDocResult) => void;
  const pending = new Promise<UpsertDocResult>((resolve) => {
    finish = resolve;
  });
  mockWorkspace({ save: () => pending });
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '正在保存的草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  fireEvent.click(screen.getByRole('link', { name: '返回空间' }));
  expect(await screen.findByText('正在保存或上传，完成后才能离开。')).toBeInTheDocument();
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).not.toBeInTheDocument();
  finish({ id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42, created: false });
  expect(await screen.findByRole('article', { name: doc.title })).toBeInTheDocument();
});

it('copies fresh full Markdown only after clipboard success and reports rejection', async () => {
  const writeText = jest
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  mockWorkspace();
  render(scene());
  fireEvent.click(await screen.findByRole('button', { name: '复制 Markdown' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('# 上线流程\n\n原始正文。'));
  expect(await screen.findByText('已复制完整 Markdown 原文。')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '复制 Markdown' }));
  expect(await screen.findByText(/复制 Markdown 失败/)).toBeInTheDocument();
  expect(readJson.mock.calls.filter(([request]) => request.path === fullPath)).toHaveLength(2);
});

it('keeps git mirrors readable/copyable but not editable, and hides both write/copy source actions for diagrams', async () => {
  mockWorkspace({ doc: { ...doc, source: 'git:main' } });
  const mirror = render(scene());
  await screen.findByText(/来源 git:main 的镜像文档只读/);
  expect(screen.getByRole('button', { name: '复制 Markdown' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
  mirror.unmount();

  mockWorkspace({ doc: { ...doc, docType: 'diagram', source: 'native' } });
  readBlob.mockResolvedValue({
    type: 'text/html',
    text: async () => '<html><head></head><body>图</body></html>',
  } as Blob);
  render(scene());
  expect(await screen.findByText(/图文档由 Diagram 工具维护/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '复制 Markdown' })).not.toBeInTheDocument();
});

it('renders unchecked and real broken link health states and copies the actual href', async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  mockWorkspace();
  const first = render(scene());
  expect(await screen.findByText('尚未检查链接健康。')).toBeInTheDocument();
  expect(screen.getByText('native')).toBeInTheDocument();
  expect(screen.getByText('42')).toBeInTheDocument();
  first.unmount();

  mockWorkspace({
    doc: {
      ...doc,
      linkHealth: { total: 2, broken: ['missing/guide.md'], checkedAt: '2026-11-22T00:00:00Z' },
    },
  });
  render(scene());
  fireEvent.click(await screen.findByRole('button', { name: '复制断链 missing/guide.md' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('missing/guide.md'));
  expect(screen.getByText('missing/guide.md')).toBeInTheDocument();
});

it.each([
  { name: 'null diff', diff: null, expected: '这是当前最早保留的版本，没有可对比的前一版本。' },
  {
    name: 'zero diff',
    diff: { fromVersion: 1, added: 0, removed: 0, unified: '' },
    expected: '与前一保留版本相比没有行级差异。',
  },
])('loads version detail on demand and distinguishes $name', async ({ diff, expected }) => {
  mockWorkspace({ versionDetail: { ...versionSummary, content: '# 版本全文', diff } });
  render(scene());
  expect(
    readJson.mock.calls.some(([request]) => request.path === `/docs/${docId}/versions/2`),
  ).toBe(false);
  fireEvent.click(await screen.findByRole('button', { name: /v2/ }));
  const dialog = await screen.findByRole('dialog', { name: '版本 v2' });
  expect(await within(dialog).findByText(expected)).toBeInTheDocument();
  expect(within(dialog).queryByRole('button', { name: /恢复/ })).not.toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('tab', { name: '全文快照' }));
  expect(within(dialog).getByRole('region', { name: '版本全文快照' })).toHaveTextContent(
    '# 版本全文',
  );
  expect(
    readJson.mock.calls.filter(([request]) => request.path === `/docs/${docId}/versions/2`),
  ).toHaveLength(1);
});

it('renders tokenized line additions/removals in a keyboard-reachable local diff viewport', async () => {
  mockWorkspace();
  render(scene());
  fireEvent.click(await screen.findByRole('button', { name: /v2/ }));
  const dialog = await screen.findByRole('dialog', { name: '版本 v2' });
  const diff = await within(dialog).findByRole('region', { name: '统一差异' });
  expect(diff).toHaveAttribute('tabindex', '0');
  expect(diff).toHaveClass('overflow-x-auto');
  expect(diff).toHaveTextContent('-旧正文');
  expect(diff).toHaveTextContent('+新正文');
});

it('inserts a space-root Markdown link at the cursor and returns focus to the draft', async () => {
  mockWorkspace({ documents: [{ ...otherDoc, title: '变更[记录]' }] });
  render(scene());
  const textarea = (await openEditor()) as HTMLTextAreaElement;
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  fireEvent.click(screen.getByRole('button', { name: '插入文档内链' }));
  const dialog = await screen.findByRole('dialog', { name: '选择当前空间文档' });
  fireEvent.click(await within(dialog).findByRole('button', { name: /变更/ }));
  await waitFor(() => expect(textarea.value).toContain('[变更\\[记录\\]](/releases/changes.md)'));
  expect(textarea.value).not.toContain('/docs/');
  await waitFor(() => expect(textarea).toHaveFocus());
});

it('validates image type/size and uploads an existing doc through FormData before inserting its real contentUrl', async () => {
  mockWorkspace();
  render(scene());
  const textarea = await openEditor();
  const input = screen.getByLabelText('选择要上传的图片');
  fireEvent.change(input, {
    target: { files: [new File(['x'], 'bad.txt', { type: 'text/plain' })] },
  });
  expect(await screen.findByText('仅支持 PNG、JPEG、GIF 或 WebP 图片。')).toBeInTheDocument();
  // Override size to exercise the >10MiB gate without allocating a large buffer.
  const large = new File(['x'], 'large.png', { type: 'image/png' });
  Object.defineProperty(large, 'size', { value: 10 * 1024 * 1024 + 1 });
  fireEvent.change(input, { target: { files: [large] } });
  expect(await screen.findByText('图片不能超过 10 MiB。')).toBeInTheDocument();
  expect(readJson.mock.calls.some(([request]) => request.method === 'POST')).toBe(false);

  readJson.mockImplementationOnce(async ({ method, path, body }) => {
    expect(method).toBe('POST');
    expect(path).toBe(`/attachments?docId=${docId}`);
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect(form.get('docId')).toBeNull();
    expect(form.get('file')).toBeInstanceOf(File);
    return { originalName: '图[1].png', contentUrl: '/api/v1/attachments/att-1/content' };
  });
  fireEvent.change(input, {
    target: { files: [new File(['image'], 'image.png', { type: 'image/png' })] },
  });
  await waitFor(() =>
    expect((textarea as HTMLTextAreaElement).value).toContain(
      '![图\\[1\\].png](/api/v1/attachments/att-1/content)',
    ),
  );
});

it('reports attachment quota rejection without inserting an image or claiming success', async () => {
  mockWorkspace();
  render(scene());
  await openEditor();
  const input = screen.getByLabelText('选择要上传的图片');
  readJson.mockImplementationOnce(async () => {
    throw new HttpError('http', '配额不足', 403, ErrorCode.ATTACHMENT_QUOTA_EXCEEDED);
  });
  fireEvent.change(input, {
    target: { files: [new File(['image'], 'quota.png', { type: 'image/png' })] },
  });
  expect(await screen.findByText('附件配额不足，请清理配额后重试。')).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Markdown 正文' })).toHaveValue(
    '# 上线流程\n\n原始正文。',
  );
});

it('freezes draft fields during a deferred PUT and only exits after the real response', async () => {
  let resolve!: (value: UpsertDocResult) => void;
  const pending = new Promise<UpsertDocResult>((done) => {
    resolve = done;
  });
  mockWorkspace({ save: () => pending });
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '提交时快照' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(textarea).toBeDisabled();
  expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '插入图片' })).toBeDisabled();
  expect(mockPush).not.toHaveBeenCalled();
  resolve({ id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42, created: false });
  expect(await screen.findByRole('article', { name: doc.title })).toBeInTheDocument();
});

it('binds deferred preflight and confirmation to the same immutable path/content/hash snapshot', async () => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>((done) => {
    resolve = done;
  });
  readJson.mockImplementation(async ({ path, method }) => {
    if (method === 'PUT')
      return {
        id: otherDocId,
        path: otherDoc.path,
        sectionCount: 1,
        tokenEstimate: 8,
        created: false,
      };
    if (path === spacePath) return space;
    if (path.startsWith(spacePath + '/docs/tree?')) return emptyTree;
    if (path === `${spacePath}/docs?path=${encodeURIComponent(otherDoc.path)}`) return pending;
    throw new Error(`Unexpected ${path}`);
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  const path = screen.getByRole('textbox', { name: '文档路径' });
  const textarea = screen.getByRole('textbox', { name: 'Markdown 正文' });
  fireEvent.change(path, { target: { value: otherDoc.path } });
  fireEvent.change(textarea, { target: { value: '预检快照正文' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(path).toBeDisabled();
  expect(textarea).toBeDisabled();
  resolve(paginate([otherDoc]));
  const dialog = await screen.findByRole('dialog', { name: '更新已有文档？' });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认更新已有文档' }));
  await waitFor(() => expect(putBodies()).toHaveLength(1));
  expect(putBodies()[0]).toMatchObject({
    path: otherDoc.path,
    content: '预检快照正文',
    expectedContentHash: 'existing-hash',
  });
});

it('fails closed when an existing create path has no hash and offers a real route to edit it', async () => {
  mockWorkspace({ documents: [{ ...otherDoc, contentHash: undefined }] });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = await screen.findByRole('dialog', { name: '更新已有文档？' });
  expect(within(dialog).getByRole('alert')).toHaveTextContent('缺少 contentHash');
  expect(
    within(dialog).queryByRole('button', { name: '确认更新已有文档' }),
  ).not.toBeInTheDocument();
  expect(putBodies()).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole('button', { name: '打开已有文档' }));
  fireEvent.click(await screen.findByRole('button', { name: '放弃修改并离开' }));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(docSpaceHref(spaceId, defaultQuery, otherDocId), {
      scroll: false,
    }),
  );
});

it('creates a unique path, follows the returned id, and renders the new body/metadata/directory row', async () => {
  const createdDoc: DocDetail = {
    ...otherDoc,
    title: '真正的新文档',
    contentHash: 'created-hash',
    source: 'native',
    tokenEstimate: 17,
    sectionCount: 1,
    sections: [
      {
        position: 0,
        heading: '真正的新文档',
        headingText: '真正的新文档',
        headingLevel: 1,
        headingPath: '真正的新文档',
      },
    ],
  };
  mockWorkspace({
    createdDoc,
    createdContent: '# 真正的新文档\n\n创建后的真实正文。',
    save: () => ({
      id: otherDocId,
      path: otherDoc.path,
      sectionCount: 1,
      tokenEstimate: 17,
      created: true,
      contentHash: 'created-hash',
    }),
  });
  const view = render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Markdown 正文' }), {
    target: { value: '# 真正的新文档\n\n创建后的真实正文。' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(docSpaceHref(spaceId, defaultQuery, otherDocId), {
      scroll: false,
    }),
  );
  expect(putBodies()[0]).toMatchObject({
    path: otherDoc.path,
    clientRequestId: expect.any(String),
  });
  expect(putBodies()[0].writeMode).toBe('create');
  expect(putBodies()[0]).not.toHaveProperty('expectedContentHash');
  view.rerender(scene(otherDocId));
  const article = await screen.findByRole('article', { name: '真正的新文档' });
  await waitFor(() => expect(article).toHaveTextContent('创建后的真实正文。'));
  expect(screen.getByText('17')).toBeInTheDocument();
  expect(
    await within(screen.getByRole('navigation', { name: '文档目录' })).findByRole('link', {
      name: 'changes 真正的新文档',
    }),
  ).toBeInTheDocument();
});

it('opens the returned id for unchanged create without claiming a new version', async () => {
  mockWorkspace({
    save: () => ({
      id: otherDocId,
      path: otherDoc.path,
      sectionCount: 1,
      tokenEstimate: 8,
      unchanged: true,
    }),
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: 'unique.md' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(docSpaceHref(spaceId, defaultQuery, otherDocId), {
      scroll: false,
    }),
  );
  expect(await screen.findByText(/内容没有变化，未创建新版本/)).toBeInTheDocument();
});

it('turns create concurrentWinner recovery into the winner document editor after an explicit reread', async () => {
  const winnerDoc: DocDetail = {
    ...otherDoc,
    title: '并发胜者',
    source: 'native',
    contentHash: 'winner-hash',
  };
  mockWorkspace({
    createdDoc: winnerDoc,
    createdContent: '# 胜者最新正文',
    save: () => ({
      id: otherDocId,
      path: otherDoc.path,
      sectionCount: 1,
      tokenEstimate: 8,
      concurrentWinner: true,
      contentHash: 'winner-hash',
    }),
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Markdown 正文' }), {
    target: { value: '我的败者草稿' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(
    await within(screen.getByRole('article', { name: '新建文档' })).findByRole('alert'),
  ).toHaveTextContent('没有写入');
  fireEvent.click(screen.getByRole('button', { name: '重新读取最新版' }));
  const textarea = await screen.findByRole('textbox', { name: 'Markdown 正文' });
  await waitFor(() => expect(textarea).toHaveValue('# 胜者最新正文'));
  expect(screen.getByRole('article', { name: '编辑 并发胜者' })).toBeInTheDocument();
});

it('keeps the draft when conflict recovery reading fails', async () => {
  mockWorkspace({
    save: () => ({
      id: otherDocId,
      path: otherDoc.path,
      sectionCount: 1,
      tokenEstimate: 8,
      concurrentWinner: true,
    }),
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Markdown 正文' }), {
    target: { value: '恢复前草稿' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByRole('button', { name: '重新读取最新版' });
  readJson.mockImplementation(async ({ path }) => {
    if (path.startsWith(`/docs/${otherDocId}/`)) throw new HttpError('network', '恢复读取断网');
    throw new Error(`Unexpected ${path}`);
  });
  fireEvent.click(screen.getByRole('button', { name: '重新读取最新版' }));
  const article = await screen.findByRole('article', { name: '新建文档' });
  await waitFor(() => expect(article).toHaveTextContent('重新读取失败，草稿仍保留'));
  expect(screen.getByRole('textbox', { name: 'Markdown 正文' })).toHaveValue('恢复前草稿');
});

it('exits a clean editor on an ordinary link without showing a dirty modal', async () => {
  mockWorkspace({ treeDocs: [otherDoc] });
  render(scene());
  await openEditor();
  fireEvent.click(await screen.findByRole('link', { name: 'changes 变更记录' }));
  await waitFor(() => expect(mockPush).toHaveBeenCalled());
  expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Markdown 正文' })).not.toBeInTheDocument();
});

it('exits a clean editor on history Back and keeps a dirty editor mounted at the same-URL sentinel', async () => {
  mockWorkspace();
  render(scene());
  await openEditor();
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeTruthy());
  // Simulate landing from the sentinel onto the identical origin, as real Back does.
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}`);
  fireEvent(window, new PopStateEvent('popstate'));
  await waitFor(() =>
    expect(screen.queryByRole('textbox', { name: 'Markdown 正文' })).not.toBeInTheDocument(),
  );

  const second = await openEditor();
  fireEvent.change(second, { target: { value: 'sentinel 草稿' } });
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeTruthy());
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}`);
  fireEvent(window, new PopStateEvent('popstate'));
  expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
  expect(second).toHaveValue('sentinel 草稿');
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeTruthy());
  expect(second).toHaveValue('sentinel 草稿');
});

it('applies beforeunload only to dirty or busy drafts', async () => {
  let resolve!: (value: UpsertDocResult) => void;
  const pending = new Promise<UpsertDocResult>((done) => {
    resolve = done;
  });
  mockWorkspace({ save: () => pending });
  render(scene());
  const textarea = await openEditor();
  const clean = new Event('beforeunload', { cancelable: true });
  fireEvent(window, clean);
  expect(clean.defaultPrevented).toBe(false);
  fireEvent.change(textarea, { target: { value: '需要刷新守卫' } });
  const dirty = new Event('beforeunload', { cancelable: true });
  fireEvent(window, dirty);
  expect(dirty.defaultPrevented).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const busy = new Event('beforeunload', { cancelable: true });
  fireEvent(window, busy);
  expect(busy.defaultPrevented).toBe(true);
  resolve({ id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42 });
  await screen.findByRole('article', { name: doc.title });
});

it('guards dirty cancel/new/search and the programmatic Shell logout button', async () => {
  mockWorkspace();
  const logout = jest.fn();
  const button = document.createElement('button');
  button.textContent = 'ログアウト';
  button.setAttribute('data-chamber-logout', '');
  button.addEventListener('click', logout);
  document.body.appendChild(button);
  try {
    render(scene());
    const textarea = await openEditor();
    fireEvent.change(textarea, { target: { value: '全路径守卫草稿' } });
    for (const label of ['取消', '新建文档']) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
      expect(textarea).toHaveValue('全路径守卫草稿');
    }
    const search = screen.getByRole('searchbox', { name: '搜索文档' });
    fireEvent.change(search, { target: { value: '其它文档' } });
    fireEvent.submit(search.closest('form')!);
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    fireEvent.click(button);
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
    expect(logout).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  } finally {
    button.remove();
  }
});

it('does not follow a late create response after the whole workspace has unmounted', async () => {
  let resolve!: (value: UpsertDocResult) => void;
  const pending = new Promise<UpsertDocResult>((done) => {
    resolve = done;
  });
  mockWorkspace({ save: () => pending });
  const view = render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: 'late.md' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  view.unmount();
  resolve({
    id: otherDocId,
    path: otherDoc.path,
    sectionCount: 1,
    tokenEstimate: 8,
    created: true,
  });
  await Promise.resolve();
  expect(mockPush).not.toHaveBeenCalled();
});

it('treats missing source as native and rejects member/non-owner/wrong-agent proxy identities', async () => {
  mockWorkspace({ doc: { ...doc, source: undefined } });
  const native = render(scene());
  expect(await screen.findByRole('button', { name: '编辑' })).toBeInTheDocument();
  native.unmount();

  mockAuth.user = { id: 'reader', role: 'editor' };
  mockWorkspace({
    space: {
      ...space,
      creatorId: creatorAgentId,
      members: [{ actorId: 'reader', role: DocSpaceMemberRole.MEMBER }],
    },
    owner: { id: otherDocId, ownerId: 'someone-else' },
  });
  render(scene(undefined));
  await screen.findByRole('heading', { name: '选择文档' });
  await waitFor(() =>
    expect(readJson).toHaveBeenCalledWith(
      expect.objectContaining({ path: `/agents/${creatorAgentId}` }),
    ),
  );
  expect(screen.queryByRole('button', { name: '新建文档' })).not.toBeInTheDocument();
});

it('shows healthy and empty linkHealth states and reports broken-link clipboard rejection', async () => {
  mockWorkspace({
    doc: { ...doc, linkHealth: { total: 2, broken: [], checkedAt: '2026-11-22T00:00:00Z' } },
  });
  const healthy = render(scene());
  expect(await screen.findByText('所有链接均可达。')).toBeInTheDocument();
  healthy.unmount();
  mockWorkspace({
    doc: { ...doc, linkHealth: { total: 0, broken: [], checkedAt: '2026-11-22T00:00:00Z' } },
  });
  const empty = render(scene());
  expect(await screen.findByText('没有需要检查的平台内链接。')).toBeInTheDocument();
  empty.unmount();

  const writeText = jest.fn().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  mockWorkspace({
    doc: {
      ...doc,
      linkHealth: { total: 0, broken: ['bad.md'], checkedAt: '2026-11-22T00:00:00Z' },
    },
  });
  render(scene());
  fireEvent.click(await screen.findByRole('button', { name: '复制断链 bad.md' }));
  expect(await screen.findByText('复制断链地址失败。')).toBeInTheDocument();
});

it('freezes the draft during deferred image upload and inserts only after the active operation resolves', async () => {
  let resolve!: (value: { originalName: string; contentUrl: string }) => void;
  const pending = new Promise<{ originalName: string; contentUrl: string }>((done) => {
    resolve = done;
  });
  mockWorkspace();
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '上传前最终草稿' } });
  readJson.mockImplementationOnce(async ({ method, path }) => {
    expect(method).toBe('POST');
    expect(path).toBe(`/attachments?docId=${docId}`);
    return pending;
  });
  fireEvent.change(screen.getByLabelText('选择要上传的图片'), {
    target: { files: [new File(['image'], 'pending.png', { type: 'image/png' })] },
  });
  expect(textarea).toBeDisabled();
  expect(screen.getByLabelText('选择要上传的图片')).toBeDisabled();
  expect(textarea).toHaveValue('上传前最终草稿');
  resolve({ originalName: 'pending.png', contentUrl: '/api/v1/attachments/pending/content' });
  await waitFor(() => {
    expect((textarea as HTMLTextAreaElement).value).toContain('上传前最终草稿');
    expect((textarea as HTMLTextAreaElement).value).toContain(
      '![pending.png](/api/v1/attachments/pending/content)',
    );
  });
});

it('rotates the key when a lost create retry adds the preflight hash, then accepts unchanged safely', async () => {
  let preflights = 0;
  const bodies: SaveBody[] = [];
  readJson.mockImplementation(async ({ path, method, body }) => {
    if (path === spacePath) return space;
    if (path.startsWith(spacePath + '/docs/tree?')) return emptyTree;
    if (path === `${spacePath}/docs?path=${encodeURIComponent(otherDoc.path)}`) {
      preflights += 1;
      return paginate(preflights === 1 ? [] : [{ ...otherDoc, contentHash: 'created-hash' }]);
    }
    if (method === 'PUT') {
      bodies.push(body as SaveBody);
      if (bodies.length === 1) throw new HttpError('network', '首次响应丢失');
      return {
        id: otherDocId,
        path: otherDoc.path,
        sectionCount: 1,
        tokenEstimate: 8,
        unchanged: true,
      };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Markdown 正文' }), {
    target: { value: '丢失响应的创建正文' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await within(screen.getByRole('article', { name: '新建文档' })).findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = await screen.findByRole('dialog', { name: '更新已有文档？' });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认更新已有文档' }));
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[0].expectedContentHash).toBeUndefined();
  expect(bodies[1].expectedContentHash).toBe('created-hash');
  expect(bodies[1].clientRequestId).not.toBe(bodies[0].clientRequestId);
  expect(bodies[1].content).toBe(bodies[0].content);
  expect(await screen.findByText(/内容没有变化，未创建新版本/)).toBeInTheDocument();
});

function arrangePreviousAndOrigin(origin = `/docs/${spaceId}/${docId}`) {
  window.history.replaceState(null, '', '/docs');
  window.history.pushState(null, '', origin);
}

async function waitForPath(path: string) {
  await waitFor(() => expect(window.location.pathname).toBe(path));
}

it('consumes the sentinel on same-page cancel so the next Back reaches the real previous route', async () => {
  arrangePreviousAndOrigin();
  mockWorkspace();
  render(scene());
  await openEditor();
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() =>
    expect(screen.queryByRole('textbox', { name: 'Markdown 正文' })).not.toBeInTheDocument(),
  );
  await waitForPath(`/docs/${spaceId}/${docId}`);
  expect(window.history.state?.__docsEditorGuard).toBeUndefined();
  window.history.back();
  await waitForPath('/docs');
});

it('consumes the sentinel after an existing-document save so Back does not stop at a duplicate origin', async () => {
  arrangePreviousAndOrigin();
  mockWorkspace();
  render(scene());
  await openEditor();
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByRole('article', { name: doc.title });
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeUndefined());
  window.history.back();
  await waitForPath('/docs');
});

it('keeps create navigation at O,T so Back returns to the space once without a sentinel duplicate', async () => {
  arrangePreviousAndOrigin(`/docs/${spaceId}`);
  mockPush.mockImplementation((href: string) => {
    window.history.pushState(null, '', href);
  });
  mockWorkspace({
    save: () => ({
      id: otherDocId,
      path: otherDoc.path,
      sectionCount: 1,
      tokenEstimate: 8,
      created: true,
    }),
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: 'unique-history.md' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitForPath(`/docs/${spaceId}/${otherDocId}`);
  window.history.back();
  await waitForPath(`/docs/${spaceId}`);
  expect(window.history.state?.__docsEditorGuard).toBeUndefined();
  window.history.back();
  await waitForPath('/docs');
});

it('consumes S before an ordinary Link push so consecutive Back visits O then P', async () => {
  arrangePreviousAndOrigin();
  mockPush.mockImplementation((href: string) => {
    window.history.pushState(null, '', href);
  });
  mockWorkspace({ treeDocs: [otherDoc] });
  render(scene());
  await openEditor();
  fireEvent.click(await screen.findByRole('link', { name: 'changes 变更记录' }));
  await waitForPath(`/docs/${spaceId}/${otherDocId}`);
  window.history.back();
  await waitForPath(`/docs/${spaceId}/${docId}`);
  expect(window.history.state?.__docsEditorGuard).toBeUndefined();
  window.history.back();
  await waitForPath('/docs');
});

it('uses unified cancel after full-read failure so the next Back reaches the previous page', async () => {
  arrangePreviousAndOrigin();
  mockWorkspace();
  const baseRead = readJson.getMockImplementation()!;
  readJson.mockImplementation((request) =>
    request.path === fullPath
      ? Promise.reject(new HttpError('network', '完整正文不可用'))
      : baseRead(request),
  );
  render(scene());
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  expect(await screen.findByText('完整原文读取失败')).toBeInTheDocument();
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '返回阅读' }));
  await screen.findByRole('article', { name: doc.title });
  await waitFor(() => expect(window.history.state?.__docsEditorGuard).toBeUndefined());
  window.history.back();
  await waitForPath('/docs');
});

it('routes Shell search through the dirty guard and proceeds only after discard', async () => {
  mockWorkspace();
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '快捷键草稿' } });
  const proceed = jest.fn();
  const event = new CustomEvent(SHELL_SEARCH_NAVIGATE_EVENT, {
    cancelable: true,
    detail: { proceed },
  });
  document.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(proceed).not.toHaveBeenCalled();
  expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
  expect(textarea).toHaveValue('快捷键草稿');
  fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
  await waitFor(() => expect(proceed).toHaveBeenCalledTimes(1));
});

it('blocks Shell search while the editor is busy without opening discard', async () => {
  let finish!: (result: UpsertDocResult) => void;
  const pending = new Promise<UpsertDocResult>((resolve) => {
    finish = resolve;
  });
  mockWorkspace({ save: () => pending });
  render(scene());
  const textarea = await openEditor();
  fireEvent.change(textarea, { target: { value: '快捷键保存中' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const proceed = jest.fn();
  const event = new CustomEvent(SHELL_SEARCH_NAVIGATE_EVENT, {
    cancelable: true,
    detail: { proceed },
  });
  document.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(proceed).not.toHaveBeenCalled();
  expect(await screen.findByText('正在保存或上传，完成后才能离开。')).toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).toBeNull();
  finish({ id: docId, path: doc.path, sectionCount: 2, tokenEstimate: 42, created: false });
  await screen.findByRole('article', { name: doc.title });
});

it('rechecks a late create conflict, keeps the draft and waits for explicit confirmation', async () => {
  const documents: DocSummary[] = [];
  const bodies: SaveBody[] = [];
  mockWorkspace({
    documents,
    createdDoc: { ...otherDoc, source: 'native', sections: [] } as DocDetail,
    createdContent: '协作者正文',
    save: (body) => {
      bodies.push(body);
      if (bodies.length === 1) {
        documents.push(otherDoc);
        throw new HttpError('http', '冲突', 409, ErrorCode.DOC_CONTENT_CONFLICT);
      }
      return {
        id: otherDocId,
        path: otherDoc.path,
        sectionCount: 1,
        tokenEstimate: 8,
        contentHash: 'confirmed',
      };
    },
  });
  render(scene(undefined));
  fireEvent.click(await screen.findByRole('button', { name: '新建文档' }));
  fireEvent.change(screen.getByRole('textbox', { name: '文档路径' }), {
    target: { value: otherDoc.path },
  });
  const editor = screen.getByRole('textbox', { name: 'Markdown 正文' });
  fireEvent.change(editor, { target: { value: '本地未提交的内容' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = await screen.findByRole('dialog', { name: '更新已有文档？' });
  expect(within(dialog).getByRole('alert')).toHaveTextContent('你的草稿已保留');
  expect(bodies).toHaveLength(1);
  expect(bodies[0].writeMode).toBe('create');
  expect(editor).toHaveValue('本地未提交的内容');
  fireEvent.click(within(dialog).getByRole('button', { name: '查看当前正文' }));
  expect(await within(dialog).findByText('协作者正文')).toBeInTheDocument();
  expect(editor).toHaveValue('本地未提交的内容');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认更新已有文档' }));
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[1]).toMatchObject({
    writeMode: 'content',
    expectedContentHash: 'existing-hash',
    content: '本地未提交的内容',
  });
  expect(bodies[1].clientRequestId).not.toBe(bodies[0].clientRequestId);
});

it('refuses an existing document save without a usable version', async () => {
  mockWorkspace({ doc: { ...doc, contentHash: null } });
  render(scene());
  const editor = await openEditor();
  fireEvent.change(editor, { target: { value: '保留的修改' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByText(/缺少文档版本信息/)).toBeInTheDocument();
  expect(putBodies()).toHaveLength(0);
  expect(editor).toHaveValue('保留的修改');
});
