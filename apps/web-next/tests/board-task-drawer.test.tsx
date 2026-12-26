// jsdom 不会执行 Next 的启动入口。使用真实 popstate 协商，覆盖任务和预览的请求中止。
import '../src/instrumentation-client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { httpRequest, HttpError } from '../src/lib/http';
import BoardScene from '../src/scenes/boards/BoardScene';
import { BoardTaskDrawer } from '../src/scenes/boards/BoardTaskDrawer';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const mockAuth = {
  status: 'authenticated',
  user: { id: 'reader', role: 'editor' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};

const request = jest.mocked(httpRequest);
const boardId = '75672059-3bf0-4551-9ac9-8f018d57a063';
const taskId = '0ee92739-e50d-4560-8fa5-dff1962091d8';
const relatedId = '264756d0-6ed3-4bb1-8493-0eefe783f161';
const topicId = 'b047ea52-381a-46a6-bd2b-af525d9cbccf';
const docId = 'cf090506-9e81-4ca9-952b-aa18aac38b73';
const deniedDocId = 'cf090506-9e81-4ca9-952b-aa18aac38b74';
const mismatchedDocId = 'cf090506-9e81-4ca9-952b-aa18aac38b75';
const boardPath = `/boards/${boardId}`;
const taskPath = `/tasks/${taskId}`;
const relatedPath = `/tasks/${relatedId}`;
const taskDetail = `${taskPath}?includeEditPermission=true`;
const relatedDetail = `${relatedPath}?includeEditPermission=true`;
const topicPath = `/topics/${topicId}`;
const docPath = `/docs/${docId}?maxFullTokens=0`;
const previewPath = `/docs/${docId}?maxFullTokens=1200`;
const createdAt = '2026-11-18T09:25:00.000Z';
const date = '2026-11-19T13:40:00.000Z';
const completedAt = '2026-11-19T13:45:00.000Z';
const task = {
  id: taskId,
  boardId,
  title: '验证归档流程',
  description: '按实际运行记录核对归档结果。',
  descriptionFormat: 'text',
  status: 'review',
  priority: 'p0',
  labels: ['发布', '', '发布', '归档'],
  listId: 'review',
  assigneeId: 'reviewer',
  assigneeName: '陈晨',
  assigneeDeletedAt: date,
  dueDate: date,
  createdAt,
  updatedAt: date,
  milestoneId: 'milestone',
  milestone: { id: 'milestone', boardId, name: '版本验收' },
};
const related = {
  ...task,
  id: relatedId,
  title: '补齐相关任务记录',
  description: null,
};
const board = {
  id: boardId,
  name: '发布看板',
  taskCount: 1,
  completedTaskCount: 0,
  taskLabels: ['发布', '归档'],
  lists: [
    {
      id: 'review',
      boardId,
      name: '验收列',
      position: 0,
      mappedStatus: null,
      taskCount: 1,
    },
  ],
  members: [],
};

function scene(initialTaskId: string | null = taskId) {
  return (
    <BoardScene
      boardId={boardId}
      directoryPage={1}
      initialFilter={{ q: '', status: 'all' }}
      initialTaskId={initialTaskId}
    />
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function tasksRequested() {
  return request.mock.calls
    .map(([options]) => options.path)
    .filter((path) => path.startsWith('/tasks/') && !path.startsWith('/tasks/milestones?'));
}

function relatedLookupPath(id: string) {
  return `/tasks?boardId=${boardId}&q=${id}&status=all&page=1&pageSize=1`;
}

function resourceRequests() {
  return request.mock.calls
    .map(([options]) => options.path)
    .filter(
      (path) =>
        path.startsWith('/topics/') || path.startsWith('/docs/') || path.startsWith('/tasks?'),
    );
}

function deepLink(id: string) {
  window.history.replaceState(null, '', `${boardPath}?test=1&taskId=${id}#board`);
  fireEvent(window, new PopStateEvent('popstate'));
}

function dialog() {
  return screen.getByRole('dialog', { name: '任务详情' });
}

function findDrawer() {
  return screen.findByRole('dialog', { name: '任务详情' });
}

async function openTab(label: string) {
  const panel = within(await findDrawer());
  const tab = await panel.findByRole('tab', { name: label });
  fireEvent.click(tab);
  return panel.getByRole('tabpanel', { name: label });
}

function mountResponses(read: (path: string) => Promise<unknown>, cards: unknown[] = []) {
  request.mockImplementation(({ path, method }) => {
    expect(method).toBe('GET');
    if (path === boardPath) return Promise.resolve(board);
    if (path.startsWith('/tasks/milestones?')) {
      return Promise.resolve({ items: [], page: 1, total: 0, hasNext: false });
    }
    if (path.startsWith(`${boardPath}/lists/`)) {
      return Promise.resolve({ items: cards, page: 1, total: cards.length, hasNext: false });
    }
    return read(path);
  });
}

beforeEach(() => {
  request.mockReset();
  mockAuth.user.id = 'reader';
  window.history.replaceState(null, '', `${boardPath}?test=1&taskId=${taskId}#board`);
});

it('reads a deep-linked task only after the parent Board is authorized and renders the actual overview', async () => {
  const gate = deferred<typeof board>();
  mountResponses(async (path) => {
    if (path === taskDetail) return task;
    throw new Error(path);
  });
  const normalResponse = request.getMockImplementation()!;
  request.mockImplementation((options) =>
    options.path === boardPath ? gate.promise : normalResponse(options),
  );
  render(scene());
  expect(tasksRequested()).toEqual([]);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

  await act(async () => gate.resolve(board));
  expect(await within(dialog()).findByRole('heading', { name: task.title })).toBeVisible();
  const overview = within(dialog()).getByRole('tabpanel', { name: '概览' });
  const properties = within(overview).getByLabelText('任务属性');
  const description = within(overview).getByRole('region', { name: '任务说明' });
  const record = within(overview).getByLabelText('任务记录');
  expect(properties.compareDocumentPosition(description)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(description.compareDocumentPosition(record)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(description).toHaveTextContent(task.description);
  expect(properties).toHaveTextContent('陈晨（已删除）');
  expect(properties).toHaveTextContent(task.milestone.name);
  expect(properties.querySelector(`time[datetime="${date}"]`)).toBeInTheDocument();
  expect(record).toHaveTextContent(board.name);
  expect(record).toHaveTextContent(board.lists[0].name);
  expect(record.querySelector(`time[datetime="${date}"]`)).toBeInTheDocument();
  expect(
    within(overview).getByText('创建时间').nextElementSibling?.querySelector('time'),
  ).toHaveAttribute('datetime', createdAt);
  expect(within(overview).queryByText('完成时间')).not.toBeInTheDocument();
  expect(dialog()).toHaveTextContent('P0');
  expect(dialog()).toHaveTextContent('评审中');
  expect(within(dialog()).getAllByText('#发布')).toHaveLength(1);
  expect(tasksRequested()).toEqual([taskDetail]);
});

it('copies the full task ID, reflects the clipboard result, and renders server completion time when present', async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const pending = deferred<void>();
  const writeText = jest
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  try {
    mountResponses(async () => ({ ...task, status: 'done', completedAt }));
    render(scene());
    const button = await within(await findDrawer()).findByRole('button', { name: /^复制任务 ID/u });
    expect(button).toHaveTextContent(taskId.slice(0, 8));
    expect(button).not.toHaveTextContent(taskId);
    expect(
      within(dialog()).getByText('完成时间').nextElementSibling?.querySelector('time'),
    ).toHaveAttribute('datetime', completedAt);
    fireEvent.click(button);
    expect(writeText).toHaveBeenCalledWith(taskId);
    expect(within(dialog()).queryByText('已复制任务 ID')).not.toBeInTheDocument();
    await act(async () => pending.resolve());
    expect(within(dialog()).getByRole('status')).toHaveTextContent('已复制任务 ID');
    fireEvent.click(button);
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('复制任务 ID 失败');
    expect(within(dialog()).queryByText('已复制任务 ID')).not.toBeInTheDocument();
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('does not infer a completion date for a historical completed task', async () => {
  mountResponses(async () => ({ ...task, status: 'done', completedAt: null }));
  render(scene());
  expect(
    await within(await findDrawer()).findByRole('heading', { name: task.title }),
  ).toBeVisible();
  expect(within(dialog()).queryByText('完成时间')).not.toBeInTheDocument();
});

it('reads authoritative topic and document metadata, opening a bounded outline preview only on demand', async () => {
  const doc = { id: docId, title: '验收记录', path: 'release/live.md' };
  let previewReads = 0;
  mountResponses(async (path) => {
    if (path === taskDetail)
      return {
        ...task,
        topicId,
        topic: { title: '未经校验的话题' },
        docs: [
          { docId, path: 'bad.md', title: '未经校验的文档' },
          { docId },
          { docId: deniedDocId, title: '无权查看的标题' },
          { docId: mismatchedDocId, title: '错误文档引用' },
          { docId: 'not-a-uuid', title: '无效文档引用' },
        ],
      };
    if (path === topicPath) return { id: topicId, title: '归档讨论' };
    if (path === docPath) return { ...doc, mode: 'outline' };
    if (path === `/docs/${deniedDocId}?maxFullTokens=0`)
      throw new HttpError('http', '私有文档标题', 404);
    if (path === `/docs/${mismatchedDocId}?maxFullTokens=0`)
      return { ...doc, title: '错误文档标题' };
    if (path === previewPath) {
      if (++previewReads === 1) throw new HttpError('http', '暂时失败的后端消息', 503);
      return {
        ...doc,
        mode: 'outline',
        summary: '本节汇总归档结果。',
        sections: [
          { position: 1, heading: '结果' },
          { position: 2, heading: '后续处理' },
        ],
      };
    }
    throw new Error(path);
  });
  render(scene());
  const existingDrawer = await findDrawer();
  const panel = within(existingDrawer);
  expect(await panel.findByRole('link', { name: '归档讨论' })).toHaveAttribute('href', topicPath);
  const documentButton = await panel.findByRole('button', { name: /验收记录/u });
  expect(documentButton).toHaveTextContent(doc.path);
  const overview = within(panel.getByRole('tabpanel', { name: '概览' }));
  const description = overview.getByRole('region', { name: '任务说明' });
  const linkedTopic = overview.getByRole('region', { name: '关联话题' });
  const linkedDocs = overview.getByRole('region', { name: '关联文档' });
  const record = overview.getByLabelText('任务记录');
  expect(description.compareDocumentPosition(linkedTopic)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(linkedTopic.compareDocumentPosition(linkedDocs)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(linkedDocs.compareDocumentPosition(record)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(panel.getAllByText('此文档无法查看')).toHaveLength(2);
  expect(
    panel.queryByText(/未经校验|私有文档标题|错误文档标题|无权查看的标题/u),
  ).not.toBeInTheDocument();
  expect(resourceRequests()).toEqual([
    topicPath,
    docPath,
    `/docs/${deniedDocId}?maxFullTokens=0`,
    `/docs/${mismatchedDocId}?maxFullTokens=0`,
  ]);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      path: docPath,
      accessToken: 'access',
      signal: expect.any(AbortSignal),
    }),
  );

  documentButton.focus();
  fireEvent.click(documentButton);
  const preview = within(screen.getByRole('dialog', { name: '文档预览' }));
  const alert = await preview.findByRole('alert');
  expect(alert).not.toHaveTextContent('暂时失败的后端消息');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  expect(await preview.findByRole('heading', { name: doc.title })).toBeVisible();
  expect(preview.getByText(doc.path)).toBeVisible();
  expect(preview.getByText('本节汇总归档结果。')).toBeVisible();
  expect(preview.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    '结果',
    '后续处理',
  ]);
  expect(resourceRequests().slice(-2)).toEqual([previewPath, previewPath]);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '文档预览' })).not.toBeInTheDocument();
  expect(dialog()).toBe(existingDrawer);
  await waitFor(() => expect(documentButton).toHaveFocus());
});

it('keeps independent topic failures local and rechecks identity before showing a title', async () => {
  let topicReads = 0;
  mountResponses(async (path) => {
    if (path === taskDetail) return { ...task, topicId };
    if (path === topicPath) {
      if (++topicReads === 1) throw new HttpError('http', '暂时失败的后端消息', 503);
      return { id: relatedId, title: '错误话题标题' };
    }
    throw new Error(path);
  });
  render(scene());
  const section = within(
    await within(await findDrawer()).findByRole('region', { name: '关联话题' }),
  );
  const alert = await section.findByRole('alert');
  expect(alert).not.toHaveTextContent('暂时失败的后端消息');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  expect(await section.findByText('此话题无法查看。')).toBeVisible();
  expect(section.queryByRole('link')).not.toBeInTheDocument();
  expect(within(dialog()).getByText(task.description)).toBeVisible();
});

it.each([400, 403, 404, 'different task', 'different Board', 'invalid selection'])(
  'shows the same unavailable state for %s',
  async (failure) => {
    const invalid = failure === 'invalid selection';
    mountResponses(async () => {
      if (typeof failure === 'number') {
        throw new HttpError('http', '不应展示的后端信息', failure);
      }
      return {
        ...task,
        id: failure === 'different task' ? relatedId : taskId,
        boardId: failure === 'different Board' ? relatedId : boardId,
      };
    });
    // 首次深链的地址栏与服务端初始参数必须来自同一个请求。
    if (invalid) window.history.replaceState(null, '', `${boardPath}?test=1&taskId=invalid#board`);
    render(scene(invalid ? 'invalid' : taskId));
    const panel = within(await screen.findByRole('dialog', { name: '任务详情' }));
    expect(await panel.findByText('无法在此看板查看该任务。')).toBeVisible();
    expect(within(dialog()).queryByText(task.title)).not.toBeInTheDocument();
    expect(within(dialog()).queryByText('不应展示的后端信息')).not.toBeInTheDocument();
    expect(within(dialog()).queryByRole('tab')).not.toBeInTheDocument();
    expect(tasksRequested()).toEqual(invalid ? [] : [taskDetail]);
  },
);

it('reads the current history selection before requesting details from a reused Board page', async () => {
  window.history.replaceState(null, '', `${boardPath}?taskId=${relatedId}#board`);
  mountResponses(async (path) => {
    if (path === relatedDetail) return related;
    throw new Error(path);
  });

  render(scene(taskId));
  const panel = within(await findDrawer());
  expect(await panel.findByRole('heading', { name: related.title })).toBeVisible();
  expect(panel.queryByText(task.title)).not.toBeInTheDocument();
  expect(tasksRequested()).toEqual([relatedDetail]);
});

it('loads tabs on first activation, retries a failed tab, and preserves server order and plain text', async () => {
  const commentsPath = `${taskPath}/comments?limit=50`;
  const activityPath = `${taskPath}/activities?limit=50`;
  let commentAttempts = 0;
  mountResponses(async (path) => {
    if (path === taskDetail) return task;
    if (path === commentsPath) {
      if (++commentAttempts === 1) throw new HttpError('http', '后端内部说明', 503);
      return [
        { id: 'new', taskId, content: '<b>后端新评论</b>', authorName: null, createdAt: date },
        { id: 'old', taskId, content: '后端旧评论', authorName: '李峰', createdAt: date },
        ...Array.from({ length: 48 }, (_, index) => ({
          id: `older-${index}`,
          taskId,
          content: `更早评论 ${index + 1}`,
          authorName: null,
          createdAt: date,
        })),
      ];
    }
    if (path === activityPath) {
      return [
        {
          id: 'recent',
          taskId,
          action: 'moved',
          details: '移动到验收列',
          actorName: '助手',
          actorDeletedAt: date,
          createdAt: date,
        },
        {
          id: 'earlier',
          taskId,
          action: 'created',
          details: null,
          actorName: null,
          createdAt: date,
        },
      ];
    }
    throw new Error(path);
  });

  render(scene());
  const comments = await openTab('评论');
  const alert = await within(comments).findByRole('alert');
  expect(alert).toHaveTextContent('评论暂不可用');
  expect(alert).not.toHaveTextContent('后端内部说明');
  expect(tasksRequested()).toEqual([taskDetail, commentsPath]);
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  const commentList = await within(comments).findByRole('list', { name: '评论列表' });
  expect(within(comments).getByText('显示最近 50 条评论。')).toBeVisible();
  const commentItems = within(commentList).getAllByRole('listitem');
  expect(commentItems[0]).toHaveTextContent('未知作者');
  expect(commentItems[0]).toHaveTextContent('<b>后端新评论</b>');
  expect(commentItems[0].querySelector('b')).not.toBeInTheDocument();
  expect(commentItems[1]).toHaveTextContent('李峰');
  expect(commentItems[1]).toHaveTextContent('后端旧评论');

  const activities = await openTab('活动');
  const activityList = await within(activities).findByRole('list', { name: '活动列表' });
  const activityItems = within(activityList).getAllByRole('listitem');
  expect(activityItems[0]).toHaveTextContent('助手（已删除）');
  expect(activityItems[0]).toHaveTextContent('移动到验收列');
  expect(activityItems[1]).toHaveTextContent('创建了任务');
  expect(activityItems[1]).toHaveTextContent('未知执行者');

  expect(await openTab('概览')).toHaveTextContent(task.description);
  expect(await openTab('评论')).toHaveTextContent('后端旧评论');
  expect(tasksRequested()).toEqual([taskDetail, commentsPath, commentsPath, activityPath]);
});

it.each(['same Board', 'other Board', 'other ID', 'missing', 'forbidden'])(
  'independently resolves the title once across relation groups and keeps %s in the same Drawer',
  async (outcome) => {
    const edge = {
      id: 'edge-id',
      taskId,
      dependsOnTaskId: relatedId,
      type: 'blocks',
      dependsOnTask: { id: relatedId, title: '尚未校验的目标标题', status: 'blocked' },
    };
    const dependencies = deferred<(typeof edge)[]>();
    mountResponses(async (path) => {
      if (path === taskDetail) return task;
      if (path === relatedDetail) return related;
      if (path === relatedLookupPath(relatedId)) {
        if (outcome === 'forbidden') throw new HttpError('http', '私有目标标题', 403);
        if (outcome === 'missing') return { page: 1, items: [] };
        return {
          page: 1,
          items: [
            {
              ...related,
              id: outcome === 'other ID' ? taskId : relatedId,
              boardId: outcome === 'other Board' ? relatedId : boardId,
              status: 'blocked',
            },
          ],
        };
      }
      if (path === `${taskPath}/dependencies`) return dependencies.promise;
      if (path === `${taskPath}/blockers`) return [edge];
      throw new Error(path);
    });
    render(scene());
    const openDrawer = await screen.findByRole('dialog', { name: '任务详情' });
    await within(openDrawer).findByRole('heading', { name: task.title });
    expect(resourceRequests()).toEqual([]);
    const relations = await openTab('依赖');
    await waitFor(() =>
      expect(tasksRequested()).toEqual([
        taskDetail,
        `${taskPath}/dependencies`,
        `${taskPath}/blockers`,
      ]),
    );
    expect(resourceRequests()).toEqual([]);
    await act(async () => dependencies.resolve([edge]));
    expect(within(relations).queryByText('尚未校验的目标标题')).not.toBeInTheDocument();
    expect(resourceRequests()).toEqual([relatedLookupPath(relatedId)]);
    if (outcome !== 'same Board') {
      expect(await within(relations).findAllByText('此任务无法查看')).toHaveLength(2);
      expect(within(relations).queryByRole('button')).not.toBeInTheDocument();
      expect(
        within(relations).queryByText(/私有目标标题|补齐相关任务记录/u),
      ).not.toBeInTheDocument();
      expect(new URLSearchParams(window.location.search).get('taskId')).toBe(taskId);
      expect(tasksRequested()).not.toContain(relatedDetail);
      return;
    }
    expect(within(relations).getAllByText('已阻塞')).toHaveLength(2);
    await openTab('概览');
    const dependencyPanel = await openTab('依赖');
    const targets = within(dependencyPanel).getAllByRole('button', { name: related.title });
    expect(targets).toHaveLength(2);
    expect(resourceRequests()).toEqual([relatedLookupPath(relatedId)]);
    fireEvent.click(targets[0]);
    expect(await within(openDrawer).findByRole('heading', { name: related.title })).toBeVisible();
    expect(dialog()).toBe(openDrawer);
    expect(tasksRequested().at(-1)).toBe(relatedDetail);
    expect(new URLSearchParams(window.location.search).get('taskId')).toBe(relatedId);
    fireEvent.click(within(openDrawer).getByRole('button', { name: `返回 ${task.title}` }));
    expect(await within(openDrawer).findByRole('heading', { name: task.title })).toBeVisible();
    expect(within(openDrawer).getByRole('tab', { name: '概览' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(new URLSearchParams(window.location.search).get('taskId')).toBe(taskId);
  },
);

it('bounds relation target lookups and preserves readable rows when a target fails', async () => {
  const targetIds = Array.from(
    { length: 10 },
    (_, index) => `deadbeef-0000-4000-8000-${String(index).padStart(12, '0')}`,
  );
  let failedAttempts = 0;
  mountResponses(async (path) => {
    if (path === taskDetail) return task;
    if (path === `${taskPath}/blockers`) return [];
    if (path === `${taskPath}/dependencies`)
      return targetIds.map((id) => ({
        id,
        taskId,
        dependsOnTaskId: id,
        type: 'relates_to',
      }));
    const index = targetIds.findIndex((id) => relatedLookupPath(id) === path);
    if (index < 0) throw new Error(path);
    if (index === 0 && ++failedAttempts === 1)
      throw new HttpError('http', '后端返回的内部错误', 503);
    return {
      page: 1,
      items: [{ id: targetIds[index], boardId, title: `相关任务 ${index}`, status: 'done' }],
    };
  });
  render(scene());
  const relations = await openTab('依赖');
  expect(await within(relations).findByRole('button', { name: '相关任务 1' })).toBeVisible();
  expect(within(relations).getByText('读取关联任务失败')).toBeVisible();
  expect(resourceRequests()).toEqual(targetIds.slice(0, 8).map(relatedLookupPath));
  const alert = within(relations).getByRole('alert');
  expect(alert).not.toHaveTextContent('后端返回的内部错误');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  expect(await within(relations).findByRole('button', { name: '相关任务 0' })).toBeVisible();
  fireEvent.click(within(relations).getByRole('button', { name: '下一组' }));
  expect(await within(relations).findByRole('button', { name: '相关任务 9' })).toBeVisible();
  expect(resourceRequests().slice(-2)).toEqual(targetIds.slice(8).map(relatedLookupPath));
  expect(within(relations).queryByRole('button', { name: '相关任务 1' })).not.toBeInTheDocument();
});

it('discards late detail and tab responses, even if a transport ignored abort', async () => {
  const firstTask = deferred<typeof task>();
  const lateComments = deferred<unknown[]>();
  let detailReads = 0;
  mountResponses(async (path) => {
    if (path === taskDetail) return ++detailReads === 1 ? firstTask.promise : task;
    if (path === relatedDetail) return related;
    if (path === `${taskPath}/comments?limit=50`) return lateComments.promise;
    if (path === `${relatedPath}/comments?limit=50`) return [];
    throw new Error(path);
  });

  render(scene());
  const originalDialog = await screen.findByRole('dialog', { name: '任务详情' });
  await waitFor(() => expect(tasksRequested()).toContain(taskDetail));
  const firstRead = request.mock.calls.find(([options]) => options.path === taskDetail)?.[0];
  deepLink(relatedId);
  expect(await within(originalDialog).findByRole('heading', { name: related.title })).toBeVisible();
  expect(firstRead?.signal?.aborted).toBe(true);
  await act(async () => firstTask.resolve(task));
  expect(within(originalDialog).queryByText(task.title)).not.toBeInTheDocument();

  deepLink(taskId);
  await openTab('评论');
  await waitFor(() => expect(tasksRequested()).toContain(`${taskPath}/comments?limit=50`));
  const commentRead = request.mock.calls.find(
    ([options]) => options.path === `${taskPath}/comments?limit=50`,
  )?.[0];
  deepLink(relatedId);
  expect(await within(originalDialog).findByRole('heading', { name: related.title })).toBeVisible();
  expect(commentRead?.signal?.aborted).toBe(true);
  expect(tasksRequested()).not.toContain(`${relatedPath}/comments?limit=50`);
  const comments = await openTab('评论');
  expect(await within(comments).findByText('暂无评论。')).toBeVisible();
  await act(async () =>
    lateComments.resolve([
      { id: 'late', taskId, content: '旧任务的评论', authorName: null, createdAt: date },
    ]),
  );
  expect(within(originalDialog).queryByText('旧任务的评论')).not.toBeInTheDocument();
});

it('closes a preview on task navigation and discards its late response', async () => {
  const preview = deferred<unknown>();
  const doc = { id: docId, title: '验收记录', path: 'release/live.md' };
  mountResponses(async (path) => {
    if (path === taskDetail) return { ...task, docs: [{ docId }] };
    if (path === docPath) return doc;
    if (path === previewPath) return preview.promise;
    if (path === relatedDetail) return related;
    throw new Error(path);
  });
  render(scene());
  const openDrawer = await findDrawer();
  fireEvent.click(await within(openDrawer).findByRole('button', { name: /验收记录/u }));
  await waitFor(() => expect(resourceRequests()).toContain(previewPath));
  const reader = request.mock.calls.find(([options]) => options.path === previewPath)?.[0];
  deepLink(relatedId);
  expect(await within(openDrawer).findByRole('heading', { name: related.title })).toBeVisible();
  expect(reader?.signal?.aborted).toBe(true);
  expect(screen.queryByRole('dialog', { name: '文档预览' })).not.toBeInTheDocument();
  await act(async () =>
    preview.resolve({ ...doc, mode: 'outline', sections: [], summary: '旧文档正文' }),
  );
  expect(screen.queryByText('旧文档正文')).not.toBeInTheDocument();
});

it('clears previous task titles from the navigation trail when the authenticated actor changes', async () => {
  mountResponses(async (path) => {
    if (path === taskDetail) return task;
    if (path === `${taskPath}/dependencies`)
      return [
        {
          id: 'edge',
          taskId,
          dependsOnTaskId: relatedId,
          type: 'relates_to',
        },
      ];
    if (path === `${taskPath}/blockers`) return [];
    if (path === relatedLookupPath(relatedId)) return { page: 1, items: [related] };
    if (path === relatedDetail) return related;
    throw new Error(path);
  });
  const select = jest.fn();
  const drawer = (id: string) => <BoardTaskDrawer board={board} taskId={id} onSelect={select} />;
  const view = render(drawer(taskId));
  const dependencies = await openTab('依赖');
  fireEvent.click(await within(dependencies).findByRole('button', { name: related.title }));
  expect(select).toHaveBeenCalledWith(relatedId);
  view.rerender(drawer(relatedId));
  expect(await within(dialog()).findByRole('heading', { name: related.title })).toBeVisible();
  expect(within(dialog()).getByRole('button', { name: `返回 ${task.title}` })).toBeVisible();

  mockAuth.user.id = 'different-reader';
  view.rerender(drawer(relatedId));
  expect(await screen.findByRole('heading', { name: related.title })).toBeVisible();
  expect(screen.queryByRole('button', { name: `返回 ${task.title}` })).not.toBeInTheDocument();
});

it('closes with Escape and restores the task card focus and shallow Board URL', async () => {
  window.history.replaceState(null, '', `${boardPath}?test=1#board`);
  mountResponses(async () => task, [{ ...task, hasBlockers: false }]);
  render(scene(null));

  const opener = await screen.findByRole('button', { name: task.title });
  opener.focus();
  fireEvent.click(opener);
  expect(await within(dialog()).findByRole('heading', { name: task.title })).toBeVisible();
  expect(window.location.search).toContain(`taskId=${taskId}`);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await waitFor(() => expect(opener).toHaveFocus());
  expect(window.location.href.endsWith(`${boardPath}?test=1#board`)).toBe(true);
});
