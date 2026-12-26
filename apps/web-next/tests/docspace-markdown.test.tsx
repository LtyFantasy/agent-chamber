import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DocDetail, DocSpaceDetail } from '@agent-chamber/shared';
import { DocEditor, type EditorExitState } from '../src/scenes/docs/DocEditor';
import { DocMarkdown } from '../src/scenes/docs/DocMarkdown';
import { httpRequest } from '../src/lib/http';
import { parseDocBrowseQuery } from '../src/lib/docs-routes';
import { ToastProvider } from '../src/ui';

jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'admin', role: 'admin' },
    getAccessToken: () => 'access',
    refreshAccessToken: jest.fn(),
  }),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush, replace: jest.fn() }) }));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
  httpReadBlob: jest.fn(),
}));

const mockPush = jest.fn();
const readJson = jest.mocked(httpRequest);
const spaceId = '08d053a5-c132-4b09-9256-620408bd52cc';
const docId = '80c8612e-7f9b-470f-9653-1c1a07392e4a';
const targetId = '75672059-3bf0-4551-9ac9-8f018d57a063';
const space: DocSpaceDetail = {
  id: spaceId,
  slug: 'engineering',
  name: '工程空间',
  description: null,
  categories: [],
  members: [],
};
const doc: DocDetail = {
  id: docId,
  spaceId,
  title: '当前文档',
  path: 'releases/current.md',
  source: 'native',
  contentHash: 'entry-hash',
  sections: [],
};
const markdown =
  '# 真实标题\n\n[变更记录](changes.md)\n\n| 列 A | 列 B |\n| --- | --- |\n| 一 | 二 |';
const fullPath = `/docs/${docId}/content?full=true`;
const targetPath = `/doc-spaces/${spaceId}/docs?path=${encodeURIComponent('releases/changes.md')}`;

function previewEditor() {
  const exitState = { current: 'clean' as EditorExitState };
  return render(
    <ToastProvider>
      <DocEditor
        space={space}
        doc={doc}
        query={parseDocBrowseQuery({})}
        exitState={exitState}
        guard={jest.fn()}
        onSaved={jest.fn()}
        onCancel={jest.fn()}
      />
    </ToastProvider>,
  );
}

function markdownReader(guard: jest.Mock) {
  return render(
    <ToastProvider>
      <DocMarkdown content={markdown} doc={doc} query={parseDocBrowseQuery({})} guard={guard} />
    </ToastProvider>,
  );
}

beforeEach(() => {
  readJson.mockReset();
  mockPush.mockReset();
  readJson.mockImplementation(async ({ path }) => {
    if (path === fullPath) return { docId, content: markdown };
    if (path === targetPath)
      return { items: [{ id: targetId, spaceId, path: 'releases/changes.md', title: '变更记录' }] };
    throw new Error(`Unexpected ${path}`);
  });
});

it('uses real ReactMarkdown and GFM for editor preview headings, links and tables', async () => {
  previewEditor();
  await screen.findByRole('textbox', { name: 'Markdown 正文' });
  fireEvent.click(screen.getByRole('tab', { name: '预览' }));
  expect(await screen.findByRole('heading', { name: '真实标题', level: 1 })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '变更记录' })).toHaveAttribute('href', 'changes.md');
  const table = screen.getByRole('region', { name: '表格' });
  expect(table).toHaveTextContent('列 A');
  expect(table).toHaveTextContent('二');
});

it('resolves a real relative link before guarding the final navigation and allows a later explicit navigation', async () => {
  const guard = jest.fn((proceed: () => void) => {
    void proceed;
    return false;
  });
  markdownReader(guard);
  fireEvent.click(await screen.findByRole('link', { name: '变更记录' }), { button: 0 });
  await waitFor(() => expect(guard).toHaveBeenCalled());
  const targetCall = readJson.mock.calls.findIndex(([request]) => request.path === targetPath);
  expect(targetCall).toBeGreaterThanOrEqual(0);
  expect(readJson.mock.invocationCallOrder[targetCall]).toBeLessThan(
    guard.mock.invocationCallOrder[0],
  );
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: '变更记录' })).toBeInTheDocument();

  guard.mockImplementation((proceed: () => void) => {
    proceed();
    return true;
  });
  fireEvent.click(screen.getByRole('link', { name: '变更记录' }), { button: 0 });
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(`/docs/${spaceId}/${targetId}`, { scroll: false }),
  );
});

it('keeps a real relative-link preview mounted and reports not-found without calling the guard', async () => {
  readJson.mockImplementation(async ({ path }) => {
    if (path === targetPath) return { items: [] };
    throw new Error(`Unexpected ${path}`);
  });
  const guard = jest.fn();
  markdownReader(guard);
  fireEvent.click(await screen.findByRole('link', { name: '变更记录' }), { button: 0 });
  expect(await screen.findByText('未找到链接指向的文档。')).toBeInTheDocument();
  expect(guard).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: '变更记录' })).toBeInTheDocument();
});

it('retains Docs external images with no-referrer while removing dangerous link hrefs', () => {
  render(
    <ToastProvider>
      <DocMarkdown
        content={'![外部图](https://example.com/image.png)\n\n[危险](javascript:alert(1))'}
        doc={doc}
        query={parseDocBrowseQuery({})}
      />
    </ToastProvider>,
  );
  expect(screen.getByRole('img', { name: '外部图' })).toHaveAttribute(
    'referrerpolicy',
    'no-referrer',
  );
  expect(screen.getByText('危险').closest('a')).toBeNull();
});
