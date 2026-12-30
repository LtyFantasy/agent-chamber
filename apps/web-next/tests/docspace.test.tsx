import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { httpReadBlob, HttpError, httpRequest } from '../src/lib/http';
import { docSpaceHref, parseDocBrowseQuery, resolveMarkdownDocPath } from '../src/lib/docs-routes';
import DocsDirectory from '../src/scenes/docs/DocsDirectory';
import DocSpaceScene from '../src/scenes/docs/DocSpaceScene';
import { ToastProvider } from '../src/ui';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn(), httpReadBlob: jest.fn() }));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <>{children.split('\n').map((line, index) =>
    line.startsWith('## ') ? <h2 key={index}>{line.slice(3)}</h2> : <p key={index}>{line}</p>)}</>,
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => {} }));

const mockAuth = {
  status: 'authenticated',
  user: { id: 'reader' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};
const mockPush = jest.fn();
const readJson = jest.mocked(httpRequest);
const readBlob = jest.mocked(httpReadBlob);
const spaceId = '08d053a5-c132-4b09-9256-620408bd52cc';
const otherSpaceId = 'adcf8e2b-4f48-47d3-af69-303e89f18987';
const docId = '80c8612e-7f9b-470f-9653-1c1a07392e4a';
const otherDocId = '75672059-3bf0-4551-9ac9-8f018d57a063';
const spacePath = `/doc-spaces/${spaceId}`;
const metadataPath = `/docs/${docId}?maxFullTokens=0`;
const space = { id: spaceId, slug: 'engineering', name: '工程空间', docCount: 25, description: null, categories: [] };
const outline = [
  { position: 0, heading: '上线流程', headingText: '上线流程', headingLevel: 1, headingPath: '上线流程' },
  { position: 1, heading: '审批流程', headingText: '审批流程', headingLevel: 2, headingPath: '上线流程 § 审批流程' },
];
const doc = { id: docId, title: '上线流程', path: 'releases/rollout.md', docType: 'guide', spaceId, sections: outline };
const defaultQuery = parseDocBrowseQuery({});

const paginate = (items: unknown[], page = 1, total = items.length) => ({
  items, page, total, pageSize: 12, totalPages: Math.ceil(total / 12), hasNext: page * 12 < total, hasPrev: page > 1,
});

function scene(selected?: string, query = defaultQuery) {
  return <ToastProvider><DocSpaceScene spaceId={spaceId} docId={selected} query={query} /></ToastProvider>;
}

function requested(path: string) {
  return readJson.mock.calls.some(([request]) => request.path === path);
}

function useDesktop() {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
}

const emptyTree = { prefix: '', folders: { items: [], total: 0, hasMore: false }, docs: { items: [], total: 0, hasMore: false } };

function readSpaceFixture(path: string, currentDoc = doc) {
  if (path === spacePath) return space;
  if (path === metadataPath) return currentDoc;
  if (path.startsWith(spacePath + '/docs/tree?')) return emptyTree;
  if (path.endsWith('/backlinks')) return { docId, docCount: 1, linkCount: 1, sources: [
    { sourceDocId: otherDocId, sourcePath: 'changes.md', sourceTitle: '变更记录', links: [{ href: 'releases/rollout.md', sectionPosition: 3 }] },
  ] };
  if (path.endsWith('/versions')) return [{ version: 2, source: 'patch', createdAt: '2026-11-21T04:00:00Z' }];
  if (path.endsWith('/content')) return { docId, content: '## 审批流程\n审批完成后继续。' };
  throw new Error(`Unexpected request ${path}`);
}

beforeEach(() => {
  localStorage.clear();
  mockPush.mockReset();
  window.history.replaceState(null, '', '/');
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  readJson.mockReset();
  readBlob.mockReset();
});

it('renders only the returned spaces and carries its page into space navigation', async () => {
  readJson.mockResolvedValue(paginate([space], 2, 30));
  render(<DocsDirectory page={2} />);
  const card = await screen.findByRole('link', { name: space.name });
  expect(card).toHaveAttribute('href', `/docs/${spaceId}?spacePage=2`);
  expect(within(card).getByLabelText('25 篇文档')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '上一页' })).toHaveAttribute('href', '/docs');
  expect(screen.getByRole('link', { name: '下一页' })).toHaveAttribute('href', '/docs?page=3');
  expect(readJson).toHaveBeenCalledWith(expect.objectContaining({ path: '/doc-spaces?page=2&pageSize=12', accessToken: 'access' }));
});

it('opens read-only space details on demand without probing every card or surfacing administrative actions', async () => {
  const second = { ...space, id: otherSpaceId, name: '其他空间' };
  readJson.mockResolvedValueOnce(paginate([space, second], 2, 30))
    .mockResolvedValueOnce({ ...space, visibility: 'open', members: [{ actorId: mockAuth.user.id, actorType: 'human', role: 'member' }] });
  render(<DocsDirectory page={2} />);
  const button = await screen.findByRole('button', { name: '查看「工程空间」详情' });
  expect(button.closest('a')).toBeNull();
  expect(readJson).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  await screen.findByText('只读');
  expect(screen.queryByRole('button', { name: /设置|删除空间/ })).toBeNull();
  expect(readJson.mock.calls.map(([r]) => r.path)).toEqual(['/doc-spaces?page=2&pageSize=12', spacePath]);
});

it('can create an independent space from the first empty page even after a candidate read fails', async () => {
  readJson.mockResolvedValueOnce(paginate([]))
    .mockRejectedValueOnce(new HttpError('http', '不可用', 503))
    .mockResolvedValueOnce({ id: spaceId });
  render(<ToastProvider><DocsDirectory page={1} /></ToastProvider>);
  await screen.findByRole('heading', { name: '暂无可浏览的文档空间' });
  const create = screen.getAllByRole('button', { name: '新建文档空间' });
  expect(create).toHaveLength(2);
  fireEvent.click(create[1]);
  const form = within(screen.getByRole('dialog', { name: '新建文档空间' }));
  const target = form.getByLabelText('绑定对象');
  expect(target).toHaveValue('none');
  expect(readJson).toHaveBeenCalledTimes(1);
  fireEvent.change(form.getByLabelText('空间名称'), { target: { value: '  工程  ' } });
  fireEvent.change(target, { target: { value: 'topic' } });
  expect(await form.findByRole('alert')).toHaveTextContent('绑定选项读取失败');
  const submit = form.getByRole('button', { name: '创建并进入' });
  expect(submit).toBeDisabled();
  fireEvent.change(target, { target: { value: 'none' } });
  fireEvent.click(submit);
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/docs/${spaceId}`));
  expect(readJson.mock.calls[2][0].body).toStrictEqual({ name: '工程', visibility: 'open' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it.each(['board', 'topic'])('pages through %s candidates, drops the old selection, and submits exactly one binding', async (kind) => {
  const other = kind === 'board' ? 'topic' : 'board';
  const label = kind === 'board' ? '看板' : '话题';
  const listPath = kind === 'board' ? '/boards?pageSize=100' : '/topics?pageSize=100&status=all';
  const candidate = (id: string, title: string) => kind === 'board' ? { id, name: title } : { id, title };
  readJson.mockResolvedValueOnce(paginate([space], 2, 30))
    .mockResolvedValueOnce(paginate([{ id: docId, title: '旧选项' }]))
    .mockResolvedValueOnce({ items: [candidate(docId, '首页')], page: 1, hasNext: true })
    .mockResolvedValueOnce({ items: [candidate(otherDocId, '下一页选项')], page: 2, hasNext: false })
    .mockResolvedValueOnce({ id: otherSpaceId });
  render(<ToastProvider><DocsDirectory page={2} /></ToastProvider>);
  await screen.findByRole('link', { name: space.name });
  fireEvent.click(screen.getByRole('button', { name: '新建文档空间' }));
  const form = within(screen.getByRole('dialog'));
  const target = form.getByLabelText('绑定对象');
  const submit = form.getByRole('button', { name: '创建并进入' });
  fireEvent.change(form.getByLabelText('空间名称'), { target: { value: '项目' } });
  fireEvent.change(form.getByLabelText('空间说明'), { target: { value: '  文档  ' } });
  fireEvent.change(form.getByLabelText('可见性'), { target: { value: 'private' } });
  fireEvent.change(target, { target: { value: other } });
  fireEvent.change(await form.findByLabelText(other === 'board' ? '看板' : '话题'), { target: { value: docId } });
  expect(submit).toBeEnabled();
  fireEvent.change(target, { target: { value: kind } });
  expect(submit).toBeDisabled();
  const picker = await form.findByLabelText(label);
  expect(picker).toHaveValue('');
  fireEvent.change(picker, { target: { value: docId } });
  fireEvent.click(form.getByRole('button', { name: '下一页' }));
  expect(submit).toBeDisabled();
  expect(await form.findByRole('option', { name: '下一页选项' })).toHaveValue(otherDocId);
  expect(requested(listPath + '&page=2')).toBe(true);
  fireEvent.change(form.getByLabelText(label), { target: { value: otherDocId } });
  fireEvent.click(submit);
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/docs/${otherSpaceId}`));
  const writes = readJson.mock.calls.filter(([input]) => input.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toMatchObject({ path: '/doc-spaces', accessToken: 'access' });
  expect(writes[0][0].body).toStrictEqual({ name: '项目', description: '文档', visibility: 'private', [kind + 'Id']: otherDocId });
});

it('keeps the empty-page recovery link and refuses to navigate on an invalid creation receipt', async () => {
  readJson.mockResolvedValueOnce(paginate([], 5, 2)).mockResolvedValueOnce({ id: '../wrong' });
  render(<ToastProvider><DocsDirectory page={5} /></ToastProvider>);
  expect(await screen.findByRole('link', { name: '返回第一页' })).toHaveAttribute('href', '/docs');
  fireEvent.click(screen.getByRole('button', { name: '新建文档空间' }));
  const name = screen.getByLabelText('空间名称');
  fireEvent.change(name, { target: { value: '草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '创建并进入' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('无法确认创建结果');
  expect(name).toHaveValue('草稿');
  expect(mockPush).not.toHaveBeenCalled();
  expect(readJson).toHaveBeenCalledTimes(2);
});

it('does not request document metadata or related resources before the space authorizes the selected route', async () => {
  useDesktop();
  readJson.mockRejectedValue(new HttpError('http', '没有空间读取权限', 403));
  render(scene(docId));
  expect(await screen.findByText('没有空间读取权限')).toBeInTheDocument();
  expect(readJson.mock.calls.map(([request]) => request.path)).toEqual([spacePath]);
  expect(readBlob).not.toHaveBeenCalled();
});

it('does not expose metadata or issue related requests for a document from a different space', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path, { ...doc, spaceId: otherSpaceId }));
  render(scene(docId));
  expect(await screen.findByText('文档不存在、无法访问或不在此空间中。')).toBeInTheDocument();
  expect(requested(metadataPath)).toBe(true);
  expect(screen.queryByRole('heading', { name: doc.title })).not.toBeInTheDocument();
  expect(readJson.mock.calls.map(([request]) => request.path)).not.toEqual(expect.arrayContaining([expect.stringMatching(/\/(content|versions|backlinks)$/)]));
  expect(readBlob).not.toHaveBeenCalled();
});

it('selects no document automatically and keeps the browse context in the return link', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path));
  const { rerender } = render(scene(undefined, parseDocBrowseQuery({ spacePage: '2', folder: 'releases/' })));
  expect(await screen.findByRole('heading', { name: '选择文档' })).toBeInTheDocument();
  expect(requested(metadataPath)).toBe(false);
  rerender(scene(docId, parseDocBrowseQuery({ spacePage: '2', folder: 'releases/' })));
  expect(await screen.findByRole('article', { name: doc.title })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回空间' })).toHaveAttribute('href', `/docs/${spaceId}?spacePage=2&folder=releases%2F`);
  expect(screen.queryByRole('link', { name: '返回文档空间列表' })).not.toBeInTheDocument();
});

it('loads the body, jumps to its real outline position, and uses real read-only backlinks and version metadata', async () => {
  useDesktop();
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}#section-1`);
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path));
  render(scene(docId));
  const article = await screen.findByRole('article', { name: doc.title });
  const heading = await within(article).findByRole('heading', { name: '审批流程' });
  expect(heading).toHaveAttribute('id', 'section-1');
  expect(heading).toHaveFocus();
  expect(await screen.findByRole('link', { name: '变更记录' })).toHaveAttribute('href', `/docs/${spaceId}/${otherDocId}#section-3`);
  expect(await screen.findByText('v2')).toBeInTheDocument();
  expect(readBlob).not.toHaveBeenCalled();
  expect(readJson.mock.calls.some(([request]) => request.path.includes('/sections?'))).toBe(false);
});

it('focuses the document title and explains a stale section hash instead of leaving focus on body', async () => {
  useDesktop();
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}#section-99`);
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path));
  render(scene(docId));
  const article = await screen.findByRole('article', { name: doc.title });
  expect(await screen.findByText('该段落可能已更新，已打开文档')).toBeInTheDocument();
  const title = within(article).getByRole('heading', { name: doc.title, level: 2 });
  expect(title).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent('该段落可能已更新，已打开文档');
  expect(document.body).not.toHaveFocus();

  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}`);
  fireEvent(window, new Event('hashchange'));
  expect(screen.queryByText('该段落可能已更新，已打开文档')).toBeNull();

  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}#section-99`);
  fireEvent(window, new Event('hashchange'));
  expect(screen.getByText('该段落可能已更新，已打开文档')).toBeInTheDocument();
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}#section-1`);
  fireEvent(window, new Event('hashchange'));
  expect(screen.queryByText('该段落可能已更新，已打开文档')).toBeNull();
  expect(within(article).getByRole('heading', { name: '审批流程' })).toHaveFocus();
});

it('falls back to the document title when a valid section maps to the body container', async () => {
  useDesktop();
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}#section-0`);
  const containerDoc = { ...doc, sections: [{ position: 0, heading: '', headingText: '', headingLevel: 0, headingPath: '' }] };
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path, containerDoc));
  render(scene(docId));
  const article = await screen.findByRole('article', { name: doc.title });
  await screen.findByText('审批完成后继续。');
  expect(within(article).getByRole('heading', { name: doc.title, level: 2 })).toHaveFocus();
  expect(document.body).not.toHaveFocus();
});

it('links consecutive same-name headings to their real positions even when the first has a continuation', async () => {
  useDesktop();
  window.history.replaceState(null, '', `/docs/${spaceId}/${docId}#section-3`);
  readJson.mockImplementation(async ({ path }) => {
    if (path.endsWith('/content')) return { docId, content: '## 审批流程\n第一次及其续段。\n## 审批流程\n第二次。' };
    if (path.endsWith('/sections?positions=2,3')) return { docId, sections: [
      { position: 2, isContinuation: true }, { position: 3, isContinuation: false },
    ], missing: [] };
    return readSpaceFixture(path, { ...doc, sections: [...outline, { ...outline[1], position: 2 }, { ...outline[1], position: 3 }] });
  });
  render(scene(docId));
  const landmarks = await screen.findByRole('navigation', { name: '章节大纲' });
  const links = within(landmarks).getAllByRole('link', { name: '审批流程' });
  expect(links.map((link) => link.getAttribute('href'))).toEqual(['#section-1', '#section-3']);
  expect(screen.getByRole('article').querySelector('#section-3')).toHaveFocus();
});

it('renders authorized diagrams in an isolated iframe via the raw HTML endpoint', async () => {
  const snapshot = '<!doctype html><html><head></head><body>Diagram</body></html>';
  readBlob.mockResolvedValue({ type: 'text/html; charset=utf-8', text: async () => snapshot } as Blob);
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path, { ...doc, docType: 'diagram' }));
  render(scene(docId));
  const iframe = await screen.findByTitle(doc.title);
  expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-downloads');
  expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(iframe).toHaveAttribute('srcdoc', expect.stringContaining('Content-Security-Policy'));
  expect(iframe).not.toHaveAttribute('src');
  expect(readBlob).toHaveBeenCalledWith(expect.objectContaining({ path: `/docs/${docId}/diagram.html?lang=zh-CN`, accessToken: 'access' }));
  expect(requested(`/docs/${docId}/content`)).toBe(false);
});

it('keeps title and body search independent and retains the search in a section link', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => {
    if (path.startsWith(spacePath + '/docs?')) return paginate([doc]);
    if (path.startsWith(spacePath + '/search?')) return {
      hits: [{ docId: otherDocId, docTitle: '正文匹配', headingPath: '群组 § 正文小节', position: 7, snippet: '正文片段' }],
    };
    return readSpaceFixture(path);
  });
  render(scene(undefined, parseDocBrowseQuery({ q: '审批流程', view: 'category', category: 'releases' })));
  const input = await screen.findByRole('searchbox', { name: '搜索文档' });
  expect(input).toHaveValue('审批流程');
  expect(await within(screen.getByRole('region', { name: '标题与路径' })).findByRole('link', { name: '上线流程' })).toBeInTheDocument();
  expect(await screen.findByRole('link', { name: /正文匹配/ })).toHaveAttribute('href',
    docSpaceHref(spaceId, parseDocBrowseQuery({ q: '审批流程', view: 'category', category: 'releases' }), otherDocId, '#section-7'));
  expect(readJson.mock.calls.map(([request]) => request.path)).toEqual(expect.arrayContaining([
    expect.stringMatching(/\/docs\?page=1&pageSize=24&q=/), expect.stringMatching(/\/search\?q=/),
  ]));
});

it('exposes independent mobile directory and document information dialogs', async () => {
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path));
  render(scene(docId));
  await screen.findByRole('article', { name: doc.title });
  fireEvent.click(screen.getByRole('button', { name: '文档目录' }));
  const directory = await screen.findByRole('dialog', { name: '文档目录' });
  expect(within(directory).getByRole('searchbox', { name: '搜索文档' })).toBeInTheDocument();
  fireEvent.click(within(directory).getByRole('button', { name: '关闭对话框' }));
  fireEvent.click(screen.getByRole('button', { name: '文档信息' }));
  const info = await screen.findByRole('dialog', { name: '文档信息' });
  await waitFor(() => expect(within(info).getByRole('link', { name: '审批流程' })).toHaveAttribute('href', '#section-1'));
  expect(within(info).queryByRole('searchbox')).not.toBeInTheDocument();
});

it('normalizes Markdown paths relative to the containing document and blocks paths escaping the space root', () => {
  expect(resolveMarkdownDocPath('../reference/a.md#details', 'docs/guide/index.md')).toBe('docs/reference/a.md');
  expect(resolveMarkdownDocPath('/reference/a.md', 'docs/guide/index.md')).toBe('reference/a.md');
  expect(resolveMarkdownDocPath('../../a.md', 'docs/index.md')).toBeNull();
  expect(resolveMarkdownDocPath('#details', 'docs/index.md')).toBeUndefined();
});

const treePath = (prefix: string, foldersOffset = 0, docsOffset = foldersOffset) =>
  `${spacePath}/docs/tree?prefix=${encodeURIComponent(prefix)}&sort=recent`
  + `&foldersLimit=24&foldersOffset=${foldersOffset}&docsLimit=24&docsOffset=${docsOffset}`;

const folder = (path: string, docCount = 1) => ({ path, name: path.split('/').at(-2), docCount });
const sibling = { ...doc, id: otherDocId, title: '变更记录', path: 'releases/changes.md' };
const root = [folder('releases/', 2), folder('reference/')];
const treePage = (items: unknown[], hasMore = false) => ({ items, total: items.length + Number(hasMore), hasMore });

function readTree(path: string) {
  if (path === treePath('')) return { ...emptyTree, folders: treePage(root) };
  if (path === treePath('releases/')) return { ...emptyTree, prefix: 'releases/', docs: treePage([doc, sibling]) };
  if (path === treePath('reference/')) return { ...emptyTree, prefix: 'reference/', folders: treePage([folder('reference/api/')]) };
  if (path === treePath('reference/api/')) return { ...emptyTree, prefix: 'reference/api/',
    docs: treePage([{ id: 'intro', path: 'reference/api/README.MD', title: 'Readme.md' }]) };
  return readSpaceFixture(path);
}

const findDirectoryNav = () => screen.findByRole('navigation', { name: '文档目录' });

it('replaces the large space heading with a labelled compact header on narrow reading screens', async () => {
  readJson.mockImplementation(async ({ path }) => (
    path === spacePath ? { ...space, description: '空间说明正文' } : readSpaceFixture(path)
  ));
  render(scene(docId));
  await screen.findByRole('article', { name: doc.title });
  const heading = await screen.findByRole('heading', { level: 1, name: space.name });
  expect(within(heading).getByRole('link', { name: space.name })).toHaveAttribute('href', `/docs/${spaceId}`);
  expect(screen.queryByText('SEQUENCE 05')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回空间' })).toHaveAttribute('href', `/docs/${spaceId}`);
  expect(screen.getAllByText(doc.path).length).toBeGreaterThan(0);
  for (const label of ['文档目录', '文档信息', '空间说明']) {
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
  }
});

it('keeps one inline back control in the desktop header and points it one level up', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => (
    path === spacePath ? { ...space, description: '空间说明正文' } : readSpaceFixture(path)
  ));
  render(scene(docId));
  await screen.findByRole('article', { name: doc.title });
  expect(screen.getByRole('link', { name: '返回空间' })).toHaveAttribute('href', `/docs/${spaceId}`);
  expect(screen.queryByRole('link', { name: '返回文档空间列表' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回空间' })).toHaveClass('size-11');
});

it('expands the verified path, highlights just one file and keeps sibling routes and backlinks independent', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => readTree(path));
  render(scene(docId, parseDocBrowseQuery({ folder: 'releases/', spacePage: '2' })));
  const nav = await findDirectoryNav();
  const row = await within(nav).findByTitle('releases/changes.md — 变更记录');
  expect(row).toHaveAccessibleName('changes 变更记录');
  expect(row).toHaveAttribute('href', `/docs/${spaceId}/${otherDocId}?spacePage=2&folder=releases%2F`);
  expect(within(nav).getByRole('link', { name: 'rollout 上线流程' })).toHaveAttribute('aria-current', 'page');
  expect(nav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  expect(screen.queryByRole('region', { name: '当前文档' })).not.toBeInTheDocument();
  expect(await screen.findByRole('link', { name: '变更记录' })).toHaveAttribute('href', `/docs/${spaceId}/${otherDocId}?spacePage=2#section-3`);
  expect(requested(treePath('reference/'))).toBe(false);
});

it('reveals the selected row inside the visible viewport even when the sidebar extends below it', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => readTree(path));
  const view = render(scene());
  const nav = await findDirectoryNav();
  fireEvent.click(await within(nav).findByRole('button', { name: 'releases 2' }));
  const row = await within(nav).findByRole('link', { name: 'rollout 上线流程' });
  const sidebar = nav.parentElement!;
  Object.defineProperty(sidebar, 'clientHeight', { value: window.innerHeight });
  jest.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({ top: 200, bottom: window.innerHeight + 200 } as DOMRect);
  jest.spyOn(row, 'getBoundingClientRect').mockReturnValue({ top: window.innerHeight + 8, bottom: window.innerHeight + 40 } as DOMRect);
  view.rerender(scene(docId));
  await waitFor(() => expect(row).toHaveAttribute('aria-current', 'page'));
  expect(sidebar.scrollTop).toBe(40);
  expect(row).not.toHaveFocus();
});

it('opens independent branches in place and restores nested choices only in their own space', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => {
    if (path === '/doc-spaces/' + otherSpaceId) return { ...space, id: otherSpaceId };
    return readTree(path.replace(otherSpaceId, spaceId));
  });
  const first = render(scene(docId));
  const nav = await findDirectoryNav();
  const release = await within(nav).findByRole('button', { name: 'releases 2', expanded: true });
  const reference = within(nav).getByRole('button', { name: 'reference 1', expanded: false });
  expect(requested(treePath('reference/'))).toBe(false);
  fireEvent.click(reference);
  const api = await within(nav).findByRole('button', { name: 'api 1', expanded: false });
  expect(requested(treePath('reference/api/'))).toBe(false);
  fireEvent.click(api);
  expect(await within(nav).findByRole('link', { name: 'README' })).toHaveAttribute('title', 'reference/api/README.MD — Readme.md');
  expect(release).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(release);
  first.rerender(scene(docId));
  expect(release).toHaveAttribute('aria-expanded', 'false');
  expect(reference).toHaveAttribute('aria-expanded', 'true');
  const pinned = within(await screen.findByRole('region', { name: '当前文档' })).getByRole('link', { name: 'rollout 上线流程' });
  expect(pinned).toHaveAttribute('aria-current', 'page');
  expect(pinned).toHaveAttribute('href', `/docs/${spaceId}/${docId}?folder=releases%2F`);
  expect(await screen.findByRole('article', { name: doc.title })).toBeInTheDocument();
  expect(mockPush).not.toHaveBeenCalled();
  first.unmount();

  const second = render(scene());
  await screen.findByRole('link', { name: 'README' });
  expect(screen.getByRole('button', { name: 'releases 2' })).toHaveAttribute('aria-expanded', 'false');
  second.rerender(<ToastProvider><DocSpaceScene spaceId={otherSpaceId} query={defaultQuery} /></ToastProvider>);
  await screen.findByRole('button', { name: 'reference 1', expanded: false });
  expect(screen.queryByRole('link', { name: 'README' })).not.toBeInTheDocument();
});

it.each(['/', 'reference/'])('respects explicit folder %s across remounts and pins an unlisted document', async (path) => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => readTree(path));
  for (let pass = 0; pass < 2; pass++) {
    const mounted = render(scene(docId, parseDocBrowseQuery({ folder: path })));
    await screen.findByRole('article', { name: doc.title });
    await screen.findByRole('button', { name: 'reference 1', expanded: path !== '/' });
    if (path !== '/') await screen.findByRole('button', { name: 'api 1' });
    expect(requested(treePath('releases/'))).toBe(false);
    expect(within(await screen.findByRole('region', { name: '当前文档' })).getByRole('link')).toHaveAttribute('aria-current', 'page');
    mounted.unmount();
  }
});

it('requests old paged offsets only at the linked level and lets the reader return to its first page', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => {
    if (path === treePath('reference/', 24, 48)) return { ...emptyTree, docs: treePage([{ id: 'late', path: 'reference/late.md', title: 'Late page' }]) };
    return readTree(path);
  });
  render(scene(undefined, parseDocBrowseQuery({ folder: 'reference/', foldersPage: '2', docsPage: '3' })));
  const link = await screen.findByRole('link', { name: 'late Late page' });
  expect(link).toHaveAttribute('href', `/docs/${spaceId}/late?folder=reference%2F&foldersPage=2&docsPage=3`);
  expect(requested(treePath('reference/'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '从头查看' }));
  expect(await screen.findByRole('button', { name: 'api 1' })).toBeInTheDocument();
  expect(mockPush).not.toHaveBeenCalled();
});

it('derives no folder for root documents and for the plain space route', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => readSpaceFixture(path, { ...doc, path: 'index.md' }));
  const { unmount } = render(scene(docId));
  await screen.findByRole('article', { name: doc.title });
  await waitFor(() => expect(requested(treePath(''))).toBe(true));
  expect(requested(treePath('releases/'))).toBe(false);
  unmount();

  readJson.mockClear();
  render(scene(undefined));
  await screen.findByRole('heading', { name: '选择文档' });
  await waitFor(() => expect(requested(treePath(''))).toBe(true));
});

it('follows only the needed pages for a deep link, keeps earlier rows and stops when the document is found', async () => {
  useDesktop();
  readJson.mockImplementation(async ({ path }) => {
    if (path === treePath('')) return { ...emptyTree, folders: treePage([folder('reference/')], true) };
    if (path === treePath('', 24)) return { ...emptyTree, folders: treePage(root), docs: treePage([], true) };
    if (path === treePath('releases/')) return { ...emptyTree, docs: treePage([sibling], true) };
    if (path === treePath('releases/', 24)) return { ...emptyTree, docs: treePage([doc], true) };
    return readSpaceFixture(path);
  });
  render(scene(docId));
  const nav = await findDirectoryNav();
  await waitFor(() => expect(requested(treePath('releases/', 24))).toBe(true));
  expect(await within(nav).findByRole('link', { name: 'changes 变更记录' })).toBeInTheDocument();
  await waitFor(() => expect(within(nav).queryByRole('region', { name: '当前文档' })).not.toBeInTheDocument());
  expect(within(nav).getByRole('link', { name: 'rollout 上线流程' })).toHaveAttribute('aria-current', 'page');
  expect(within(nav).getAllByRole('button', { name: 'reference 1' })).toHaveLength(1);
  expect(requested(treePath('reference/'))).toBe(false);
  expect(requested(treePath('', 48))).toBe(false);
  expect(requested(treePath('releases/', 48))).toBe(false);
});

it('limits automatic paging, preserves the pin and earlier results on error and retries only on request', async () => {
  useDesktop();
  let attempts = 0;
  readJson.mockImplementation(async ({ path }) => {
    if (path === treePath('releases/', 240)) {
      if (++attempts === 1) throw new HttpError('http', '本页读取失败', 503);
      return { ...emptyTree, docs: treePage([doc]) };
    }
    if (path.startsWith(spacePath + '/docs/tree?prefix=releases')) return { ...emptyTree, docs: treePage([sibling], true) };
    return readTree(path);
  });
  render(scene(docId));
  const nav = await findDirectoryNav();
  const more = await within(nav).findByRole('button', { name: '加载更多' });
  expect(requested(treePath('releases/', 216))).toBe(true);
  expect(attempts).toBe(0);
  expect(within(nav).getAllByRole('link', { name: 'changes 变更记录' })).toHaveLength(1);
  fireEvent.click(more);
  const alert = await within(nav).findByRole('alert');
  expect(alert).toHaveTextContent('本页读取失败');
  expect(within(nav).getByRole('region', { name: '当前文档' })).toBeInTheDocument();
  expect(within(nav).getByRole('link', { name: 'changes 变更记录' })).toBeInTheDocument();
  expect(attempts).toBe(1);
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await waitFor(() => expect(within(nav).queryByRole('region', { name: '当前文档' })).not.toBeInTheDocument());
  expect(attempts).toBe(2);
  expect(nav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
});

it('remains usable with malformed legacy storage and cancels an in-flight branch on collapse', async () => {
  useDesktop();
  localStorage.setItem('docs:expanded-folders:' + spaceId, '{bad');
  let signal: AbortSignal | undefined;
  readJson.mockImplementation(async (request) => {
    if (request.path === treePath('reference/')) {
      signal = request.signal;
      return new Promise(() => {});
    }
    return readTree(request.path);
  });
  render(scene());
  const trigger = await screen.findByRole('button', { name: 'reference 1', expanded: false });
  fireEvent.click(trigger);
  await waitFor(() => expect(signal?.aborted).toBe(false));
  fireEvent.click(trigger);
  expect(signal?.aborted).toBe(true);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('region', { name: '当前文档' })).not.toBeInTheDocument();
});
