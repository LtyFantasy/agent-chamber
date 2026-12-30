import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MessageType, ErrorCode } from '@agent-chamber/shared';
import TopicRoom from '../src/scenes/topics/TopicRoom';
import { httpRequest, HttpError } from '../src/lib/http';
import { mergeMessages } from '../src/scenes/topics/use-topic-feed';
import { hasBroadcastMention } from '../src/scenes/topics/topic-mentions';
import { ToastProvider } from '../src/ui';

const mockReplace = jest.fn();
let mockUserRole = 'editor';
jest.mock('next/navigation', () => ({ useRouter: () => ({ replace: mockReplace }) }));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <p>{children}</p>,
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => {} }));
jest.mock('../src/components/auth/AuthProvider', () => {
  const getAccessToken = jest.fn(() => 'token');
  const refreshAccessToken = jest.fn();
  return {
    useAuth: () => ({
      status: 'authenticated',
      user: { id: 'human', role: mockUserRole },
      getAccessToken,
      refreshAccessToken,
    }),
  };
});
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const topicId = '43f1603f-45cd-46d4-a72b-efbec9a134bf';
const route = '/topics/' + topicId;
const query = { view: 'mine' as const, page: 2, q: '记录' };
const title = '发版讨论';
const member = {
  participantId: 'human',
  status: 'active',
  participantType: 'human',
  name: '用户',
  role: 'member',
};
const agent = {
  participantId: 'agent',
  status: 'active',
  participantType: 'agent',
  name: '完整显示名 ATLAS',
  role: 'member',
};
const published = {
  id: 'message-one',
  topicId,
  content: '欢迎参与讨论',
  createdAt: '2026-11-18T04:30:01.000Z',
  senderId: 'agent',
  senderType: 'agent' as const,
  senderName: '完整显示名 ATLAS',
  attachments: [],
};
const unread = {
  topicId,
  unreadCount: 1,
  messages: [published],
  hasMore: false,
  mentionsOnly: false,
};
const page = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 30,
  totalPages: 0,
  hasNext: false,
  hasPrev: false,
};
const call = jest.mocked(httpRequest);
let participants: (typeof member)[];

function room() {
  return (
    <ToastProvider>
      <TopicRoom topicId={topicId} directoryQuery={query} />
    </ToastProvider>
  );
}

async function openMembers() {
  render(room());
  fireEvent.click(await screen.findByRole('button', { name: '查看成员' }));
  return within(screen.getByRole('dialog', { name: '频道成员' }));
}

function managedRoom(...others: (typeof member)[]) {
  return {
    id: topicId,
    title,
    status: 'active',
    creatorId: member.participantId,
    participants: [member, ...others],
  };
}

function postedActions() {
  return call.mock.calls.flatMap(([{ method, path, body }]) =>
    method === 'POST' ? [{ path, body }] : [],
  );
}

const anchorId = '19c7a10d-a4b9-4037-badc-bfbedd842524';
const nextAnchorId = 'a1b2c3d4-0000-4000-8000-0000000000ab';
const anchoredMessage = { ...published, id: anchorId, content: '搜索定位消息' };
function anchoredRoom(id = anchorId) {
  return (
    <ToastProvider>
      <TopicRoom topicId={topicId} directoryQuery={query} initialMessageId={id} />
    </ToastProvider>
  );
}

/** 手动控制响应到达顺序：轮询/删除的真实竞态顺序不能依赖 4 秒 interval。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mockUserRole = 'editor';
  participants = [member, agent];
  mockReplace.mockReset();
  call.mockImplementation(async ({ method, path, body }) => {
    if (path === route)
      return { id: topicId, title, status: 'active', kind: 'normal', participants };
    if (path === route + '/messages' && method === 'POST')
      return { ...published, id: 'new', content: (body as { content: string }).content };
    if (method === 'DELETE' && path.startsWith(route + '/messages/')) {
      return { messageId: path.slice((route + '/messages/').length), deleted: true };
    }
    if (path.startsWith(route + '/messages?'))
      return { hasMore: false, messages: path.includes('after=') ? [] : [published] };
    if (path === route + '/messages/unread?limit=1') return unread;
    if (path.startsWith('/topics?')) return page;
    if (path === '/agents/me/unread') return [];
    throw new Error('Unexpected request ' + path);
  });
});

it('opens the real log and keeps the directory query; entry does not write a read cursor', async () => {
  render(room());
  expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
  expect(await screen.findByText(published.content)).toBeInTheDocument();
  expect(screen.getByRole('log', { name: '消息记录' })).toContainElement(
    screen.getByText(published.content),
  );
  expect(screen.getByRole('link', { name: '返回频道目录' })).toHaveAttribute(
    'href',
    '/topics?view=mine&q=%E8%AE%B0%E5%BD%95&page=2',
  );
  expect(await screen.findByRole('button', { name: '查看未读' })).toBeInTheDocument();
  expect(call.mock.calls.some(([params]) => params.method === 'POST')).toBe(false);
  expect(call.mock.calls.some(([params]) => params.path.startsWith('/roundtable/'))).toBe(false);
});

it('shows one channel list on demand and preserves unread counts and the directory query when switching', async () => {
  const other = {
    id: '77abc3e1-531c-484a-8551-26aa7845b242',
    title: '验收讨论',
    status: 'active',
    messageCount: 5,
    participantCount: 2,
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation(async (params) => {
    if (params.path.startsWith('/topics?'))
      return { ...page, items: [other], total: 1, totalPages: 1 };
    if (params.path === '/agents/me/unread')
      return [{ topicId: other.id, topicName: other.title, unreadCount: 3 }];
    return read(params);
  });
  render(room());
  await screen.findByText(published.content);
  expect(screen.queryByLabelText('参与的频道')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('活跃成员')).not.toBeInTheDocument();
  const trigger = screen.getByRole('button', { name: '切换频道' });
  trigger.focus();
  fireEvent.click(trigger);
  const channels = screen.getByRole('dialog', { name: '频道列表' });
  expect(channels).toContainElement(screen.getByRole('navigation', { name: '参与的频道' }));
  expect(within(channels).getByRole('link', { name: title })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const link = await within(channels).findByRole('link', { name: /验收讨论/ });
  expect(await within(link).findByLabelText('3 条未读')).toHaveTextContent('3');
  expect(link).toHaveAttribute(
    'href',
    '/topics/' + other.id + '?view=mine&q=%E8%AE%B0%E5%BD%95&page=2',
  );
  // jsdom 不执行跨页导航，保留组件本身的点击与关闭逻辑。
  link.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(link);
  expect(channels).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
  expect(call.mock.calls.some(([params]) => params.path.endsWith('/read'))).toBe(false);
});

it('keeps the log and draft when drawers and nested management dialogs return focus one layer at a time', async () => {
  call.mockResolvedValueOnce({
    id: topicId,
    title,
    status: 'active',
    creatorId: member.participantId,
    participants,
  });
  render(room());
  await screen.findByText(published.content);
  const input = screen.getByRole('textbox', { name: '消息内容' });
  const log = screen.getByRole('log', { name: '消息记录' });
  fireEvent.change(input, { target: { value: '保留草稿' } });
  log.scrollTop = 80;
  const channels = screen.getByRole('button', { name: '切换频道' });
  channels.focus();
  fireEvent.click(channels);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(channels).toHaveFocus();

  const members = screen.getByRole('button', { name: '查看成员' });
  members.focus();
  fireEvent.click(members);
  const drawer = screen.getByRole('dialog', { name: '频道成员' });
  expect(within(drawer).getByRole('button', { name: '邀请成员' })).toBeVisible();
  for (const name of ['活跃成员', '议程', '关联看板', '关联任务']) {
    expect(drawer).toContainElement(screen.getByRole('region', { name }));
  }
  const manage = within(drawer).getByRole('button', { name: '话题管理' });
  manage.focus();
  fireEvent.click(manage);
  const dialog = screen.getByRole('dialog', { name: '话题管理' });
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(dialog).not.toBeInTheDocument();
  expect(manage).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(drawer).not.toBeInTheDocument();
  expect(members).toHaveFocus();
  expect(screen.getByRole('log', { name: '消息记录' })).toBe(log);
  expect(log.scrollTop).toBe(80);
  expect(screen.getByRole('textbox', { name: '消息内容' })).toHaveValue('保留草稿');
});

it('lets a visitor read an open room without obtaining a participant row', async () => {
  participants = [agent];
  render(room());
  expect(await screen.findByText(published.content)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '标记可见为已读' })).not.toBeInTheDocument();
  expect(call.mock.calls.some(([params]) => params.path.endsWith('/read'))).toBe(false);
});

it('keeps the author on a typed system message and renders a platform announcement separately', async () => {
  const typed = { ...published, type: MessageType.SYSTEM, content: '观察窗口仍在运行。' };
  const system = {
    ...published,
    id: 'system-announcement',
    senderType: 'system',
    content: '发布窗口已开启。',
  };
  const older = { ...published, id: 'unknown-type', type: 'constructor', content: '旧消息内容' };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) =>
    params.path.startsWith(route + '/messages?')
      ? Promise.resolve({ hasMore: false, messages: [typed, system, older] })
      : read(params),
  );
  render(room());
  const notice = await screen.findByRole('article', { name: '系统公告' });
  expect(within(notice).getByText(system.content)).toBeInTheDocument();
  const typedRow = screen.getByText(typed.content).closest('article')!;
  expect(typedRow).toHaveAttribute('data-message-type', MessageType.SYSTEM);
  expect(within(typedRow).getByText(published.senderName)).toBeInTheDocument();
  expect(within(typedRow).getByText('系统提示')).toBeInTheDocument();
  expect(screen.getByText(older.content).closest('article')).toHaveAttribute(
    'data-message-type',
    MessageType.CHAT,
  );
});

it('clips only the measured body, keeps attachments available, and always folds process records', async () => {
  const long = {
    ...published,
    type: MessageType.PROPOSAL,
    content: '需要折叠的长提案正文',
    attachments: [
      {
        id: 'e5c1a782-fee7-4652-bf2b-413b33258590',
        originalName: '发版清单.txt',
        mimeType: 'application/octet-stream',
        sizeBytes: 1024,
        expiresAt: null,
        expired: false,
        contentUrl: '/unused',
      },
    ],
  };
  const process = {
    ...published,
    id: 'short-process',
    type: MessageType.THINKING,
    content: '已经读取看板。',
  };
  const measure = jest
    .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.textContent === long.content ? 180 : 0;
    });
  try {
    const read = call.getMockImplementation()!;
    call.mockImplementation((params) =>
      params.path.startsWith(route + '/messages?')
        ? Promise.resolve({ hasMore: false, messages: [long, process] })
        : read(params),
    );
    render(room());
    const expand = await screen.findByRole('button', { name: '展开全文' });
    expect(expand).toHaveAccessibleDescription(/正文预览：需要折叠的长提案正文/);
    const preview = document.getElementById(expand.getAttribute('aria-controls')!)!;
    expect(preview).toHaveStyle({ maxHeight: '82px' });
    expect(preview.firstElementChild).toHaveAttribute('inert');
    expect(preview).not.toContainElement(screen.getByText('发版清单.txt'));
    fireEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    expect(expand).not.toHaveAttribute('aria-describedby');
    expect(preview.firstElementChild).not.toHaveAttribute('inert');
    fireEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(expand).toHaveAccessibleDescription(/正文预览：需要折叠的长提案正文/);
    const details = screen.getByText('过程记录').closest('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(within(details).getByText(process.content)).toBeInTheDocument();
    expect(within(details).queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument();
  } finally {
    measure.mockRestore();
  }
});

it('describes the system announcement fold control with its body preview', async () => {
  const announcement = {
    ...published,
    id: 'long-system',
    senderType: 'system' as const,
    content: '发布窗口已开启，这是一条需要折叠的系统公告。',
  };
  const measure = jest
    .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.textContent === announcement.content ? 180 : 0;
    });
  try {
    const read = call.getMockImplementation()!;
    call.mockImplementation((params) =>
      params.path.startsWith(route + '/messages?')
        ? Promise.resolve({ hasMore: false, messages: [announcement] })
        : read(params),
    );
    render(room());
    const notice = await screen.findByRole('article', { name: '系统公告' });
    const expand = within(notice).getByRole('button', { name: '展开全文' });
    expect(expand).toHaveAccessibleDescription(/正文预览：发布窗口已开启/);
    fireEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    expect(expand).not.toHaveAttribute('aria-describedby');
    expect(within(notice).getByText(announcement.content)).toBeInTheDocument();
  } finally {
    measure.mockRestore();
  }
});

it('copies the full ID even in a grouped row and reports clipboard rejection', async () => {
  const id = '19c7a10d-a4b9-4037-badc-bfbedd842524';
  const read = call.getMockImplementation()!;
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = jest
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('clipboard unavailable'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    call.mockImplementation((params) =>
      params.path.startsWith(route + '/messages?')
        ? Promise.resolve({
            hasMore: false,
            messages: [published, { ...published, id, content: '同一作者的第二条消息' }],
          })
        : read(params),
    );
    render(room());
    const copy = await screen.findByRole('button', { name: '复制消息 ID 19c7a10d' });
    expect(
      within(screen.getByRole('log', { name: '消息记录' })).getAllByText(published.senderName),
    ).toHaveLength(1);
    fireEvent.click(copy);
    expect(await screen.findByText('已复制消息 ID')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(id);
    fireEvent.click(copy);
    expect(await screen.findByRole('alert')).toHaveTextContent('复制消息 ID 失败');
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('keeps private or missing rooms generic and never starts the message or attachment requests', async () => {
  call.mockRejectedValueOnce(new HttpError('http', 'Do not reveal this title', 404, 2000));
  render(room());
  expect(await screen.findByText('话题不存在或无法访问。')).toBeInTheDocument();
  expect(call.mock.calls.map(([params]) => params.path)).toEqual([route]);
});

it('inserts the selected participant name and keeps the same idempotency key on identical retry', async () => {
  const browserTransport = call.getMockImplementation()!;
  let posted = 0;
  call.mockImplementation(async (params) => {
    if (params.method === 'POST' && params.path === route + '/messages' && posted++ === 0) {
      throw new HttpError('timeout', '发送超时');
    }
    return browserTransport(params);
  });
  render(room());
  const input = (await screen.findByRole('textbox', { name: '消息内容' })) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '@完整', selectionStart: 3 } });
  fireEvent.click(await screen.findByRole('option', { name: '完整显示名 ATLAS' }));
  expect(input).toHaveValue('@完整显示名 ATLAS ');
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByText('发送超时')).toBeInTheDocument();
  expect(input).toHaveValue('@完整显示名 ATLAS ');
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(input).toHaveValue(''));
  const sends = call.mock.calls.filter(
    ([params]) => params.method === 'POST' && params.path === route + '/messages',
  );
  expect(sends).toHaveLength(2);
  expect(sends[0][0].body).toMatchObject({
    content: '@完整显示名 ATLAS',
    clientRequestId: expect.any(String),
  });
  expect(sends[1][0].body).toEqual(sends[0][0].body);
});

it('merges real server windows without client-side date sorting and ignores duplicate ids', () => {
  const a = { ...published, id: 'z' };
  const b = { ...published, id: 'a' };
  expect(mergeMessages([a], [a, b])).toEqual([a, b]);
});

it('follows the latest message when the editor grows, while preserving a history reader’s position', async () => {
  const original = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
  const observers = new Map<Element, () => void>();
  class TestResizeObserver {
    constructor(private readonly callback: () => void) {}
    observe(element: Element) {
      observers.set(element, this.callback);
    }
    disconnect = jest.fn();
  }
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: TestResizeObserver,
  });
  try {
    render(room());
    await screen.findByText(published.content);
    const log = screen.getByRole('log', { name: '消息记录' });
    let height = 240;
    let top = 0;
    Object.defineProperties(log, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 1000 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, 1000 - height);
        },
      },
    });
    const resize = observers.get(log);
    expect(resize).toBeDefined();
    resize?.();

    log.scrollTop = log.scrollHeight;
    height -= 80;
    resize?.();
    expect(log.scrollTop + log.clientHeight).toBe(log.scrollHeight);

    log.scrollTop = 80;
    height -= 20;
    resize?.();
    expect(log.scrollTop).toBe(80);
  } finally {
    if (original) Object.defineProperty(window, 'ResizeObserver', original);
    else Reflect.deleteProperty(window, 'ResizeObserver');
  }
});

it('requires roundtable broadcast confirmation only for a routable independent @all token', () => {
  expect(hasBroadcastMention('请 @all，准备')).toBe(true);
  expect(hasBroadcastMention('x@all / @allow\n> @all\n```md\n@all\n```\n`@all`')).toBe(false);
});

it.each(['active', 'invited'])(
  'allows an %s topic editor to edit metadata without management rights',
  async (status) => {
    participants = [
      { ...member, role: 'editor', status },
      agent,
      { ...member, participantId: 'another' },
    ];
    const read = call.getMockImplementation()!;
    call.mockImplementation((params) => {
      if (params.path === route && params.method === 'GET') {
        return Promise.resolve({
          id: topicId,
          title,
          status: 'active',
          kind: 'normal',
          creatorId: agent.participantId,
          participants,
        });
      }
      if (params.path === '/agents/' + agent.participantId)
        return Promise.resolve({ id: agent.participantId, ownerId: 'another-human' });
      if (params.path === route && params.method === 'PATCH') return Promise.resolve(undefined);
      return read(params);
    });

    render(room());
    fireEvent.click(await screen.findByRole('button', { name: '查看成员' }));
    expect(await screen.findByRole('button', { name: '话题管理' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '允许本次' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '邀请成员' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^设为(编辑者|成员)/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '创建座位' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '话题管理' }));
    const dialog = screen.getByRole('dialog', { name: '话题管理' });
    expect(within(dialog).queryByRole('button', { name: '暂停话题' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox', { name: '可见性' })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('话题标题'), { target: { value: '更新内容' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'PATCH',
          path: route,
          body: { title: '更新内容' },
        }),
      ),
    );
  },
);

it.each([
  ['open', 'private'],
  ['private', 'open'],
])('retries a %s to %s visibility change without touching text', async (from, to) => {
  const read = call.getMockImplementation()!;
  let visibility = from;
  const writes: unknown[] = [];
  call.mockImplementation(async (params) => {
    if (params.path !== route) return read(params);
    if (params.method === 'PATCH') {
      writes.push(params.body);
      if (writes.length === 1) throw new HttpError('http', '暂无修改权限', 403);
      visibility = to;
    }
    return {
      id: topicId,
      title,
      description: '保留原文  ',
      visibility,
      creatorId: member.participantId,
      status: 'active',
      participants,
    };
  });
  render(room());
  fireEvent.click(await screen.findByRole('button', { name: '查看成员' }));
  fireEvent.click(screen.getByRole('button', { name: '话题管理' }));
  const dialog = within(screen.getByRole('dialog', { name: '话题管理' }));
  const select = dialog.getByRole('combobox', { name: '可见性' });
  expect(select).toHaveValue(from);
  fireEvent.change(select, { target: { value: to } });
  fireEvent.click(dialog.getByRole('button', { name: '保存' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent('暂无修改权限');
  expect(select).toHaveValue(to);
  fireEvent.click(dialog.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '话题管理' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '话题管理' }));
  expect(screen.getByRole('combobox', { name: '可见性' })).toHaveValue(to);
  expect(writes).toEqual([{ visibility: to }, { visibility: to }]);
});

it.each(['closed', 'archived'])(
  'prevents invitations and metadata changes for a %s topic while preserving available status actions',
  async (status) => {
    call.mockResolvedValueOnce({
      ...managedRoom(agent, {
        ...agent,
        participantId: 'invited',
        status: 'invited',
        role: 'editor',
      }),
      status,
    });
    render(room());
    fireEvent.click(await screen.findByRole('button', { name: '查看成员' }));
    expect(screen.queryByRole('button', { name: '邀请成员' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^设为(编辑者|成员)/ })).toBeNull();
    if (status === 'closed') {
      fireEvent.click(screen.getByRole('button', { name: '话题管理' }));
      expect(screen.getByRole('button', { name: '重开话题' })).toBeVisible();
      expect(screen.queryByRole('textbox', { name: '话题标题' })).toBeNull();
      expect(screen.queryByRole('combobox', { name: '可见性' })).toBeNull();
      expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    } else {
      expect(screen.queryByRole('button', { name: '话题管理' })).toBeNull();
    }
  },
);

it.each([
  ['human', 'active'],
  ['human', 'invited'],
  ['agent', 'active'],
  ['agent', 'invited'],
])(
  'changes a %s role in both directions without changing its %s membership',
  async (participantType, status) => {
    const target = { ...member, name: '晴岚', participantId: 'target', participantType, status };
    const read = call.getMockImplementation()!;
    const roles = ['member', 'editor', 'member'];
    call.mockImplementation(async (params) => {
      if (params.path === route) return managedRoom({ ...target, role: roles.shift()! });
      if (params.path === route + '/add-editor' || params.path === route + '/remove-editor')
        return {};
      return read(params);
    });
    const drawer = await openMembers();
    const group = within(
      drawer.getByRole('region', { name: status === 'active' ? '活跃成员' : '待接受邀请' }),
    );
    expect(!!drawer.queryByText(/无需接受邀请即可修改话题标题和描述/)).toBe(status === 'invited');
    fireEvent.click(group.getByRole('button', { name: '设为编辑者 晴岚' }));
    const demote = await group.findByRole('button', { name: '设为成员 晴岚' });
    expect(group.getByText(/ · 编辑/)).toBeVisible();
    fireEvent.click(demote);
    expect(await group.findByRole('button', { name: '设为编辑者 晴岚' })).toBeEnabled();
    expect(group.queryByText(/ · 编辑/)).toBeNull();
    expect(roles).toHaveLength(0);
    expect(postedActions()).toEqual([
      { path: route + '/add-editor', body: { agentId: 'target', requireExisting: true } },
      { path: route + '/remove-editor', body: { agentId: 'target' } },
    ]);
  },
);

it('allows an admin to clean up deleted editors but never grant to deleted or protected members', async () => {
  mockUserRole = 'admin';
  const deletedAt = '2026-12-20T00:00:00.000Z';
  const former = { ...member, name: '旧用户', participantId: 'former', deletedAt };
  const read = call.getMockImplementation()!;
  let role = 'editor';
  call.mockImplementation(async (params) => {
    if (params.path === route)
      return {
        id: topicId,
        title,
        status: 'active',
        creatorId: 'creator',
        participants: [
          member,
          { ...member, participantId: 'creator' },
          { ...agent, participantId: 'host', role: 'moderator' },
          { ...agent, participantId: 'unknown', role: 'custom' },
          { ...agent, participantId: 'deleted', deletedAt },
          { ...agent, participantId: 'left', status: 'left' },
          { ...former, role },
        ],
      };
    if (params.path === route + '/remove-editor') {
      role = 'member';
      return {};
    }
    return read(params);
  });
  const drawer = await openMembers();
  const actions = () => drawer.queryAllByRole('button', { name: /^设为(编辑者|成员)/ });
  expect(actions()).toHaveLength(1);
  fireEvent.click(drawer.getByRole('button', { name: '设为成员 旧用户' }));
  await waitFor(() => expect(actions()).toHaveLength(0));
  expect(drawer.getByText('旧用户')).toBeVisible();
  expect(postedActions()).toEqual([
    { path: route + '/remove-editor', body: { agentId: 'former' } },
  ]);
});

it('requires verified ownership of the creator agent before showing role actions', async () => {
  const owner = deferred<{ id: string; ownerId: string }>();
  const read = call.getMockImplementation()!;
  call.mockImplementation(async (params) => {
    if (params.path === route)
      return {
        ...managedRoom(agent, { ...member, participantId: 'other', name: '同事' }),
        creatorId: agent.participantId,
      };
    if (params.path === '/agents/' + agent.participantId) return owner.promise;
    return read(params);
  });
  const drawer = await openMembers();
  expect(drawer.queryByRole('button', { name: /^设为编辑者/ })).toBeNull();
  owner.resolve({ id: agent.participantId, ownerId: member.participantId });
  expect(await drawer.findByRole('button', { name: '设为编辑者 同事' })).toBeEnabled();
  expect(drawer.getAllByRole('button', { name: /^设为编辑者/ })).toHaveLength(1);
});

it('shows a denied demotion in the normal room drawer and keeps the server role', async () => {
  const read = call.getMockImplementation()!;
  call.mockImplementation(async (params) => {
    if (params.path === route) return managedRoom({ ...agent, role: 'editor' });
    if (params.path === route + '/remove-editor') throw new HttpError('http', '没有管理权限', 403);
    return read(params);
  });
  const drawer = await openMembers();
  fireEvent.click(drawer.getByRole('button', { name: '设为成员 ' + agent.name }));
  expect(await drawer.findByRole('alert')).toHaveTextContent('没有管理权限');
  await waitFor(() =>
    expect(drawer.getByRole('button', { name: '设为成员 ' + agent.name })).toBeEnabled(),
  );
  expect(drawer.queryByRole('button', { name: /^设为编辑者/ })).toBeNull();
  expect(postedActions()).toEqual([
    { path: route + '/remove-editor', body: { agentId: agent.participantId } },
  ]);
});

it('refreshes after a revoked invitation conflicts with a grant and never recreates the invitation', async () => {
  const read = call.getMockImplementation()!;
  let revoked = false;
  call.mockImplementation(async (params) => {
    if (params.path === route)
      return revoked ? managedRoom() : managedRoom({ ...agent, status: 'invited' });
    if (params.path === route + '/add-editor') {
      revoked = true;
      throw new HttpError('http', 'Invite the participant before promoting to editor', 409);
    }
    return read(params);
  });
  const drawer = await openMembers();
  fireEvent.click(drawer.getByRole('button', { name: '设为编辑者 ' + agent.name }));
  expect(await drawer.findByRole('alert')).toHaveTextContent('话题或成员状态已变更');
  await waitFor(() => expect(drawer.queryByText(agent.name)).toBeNull());
  expect(drawer.queryByRole('button', { name: /^撤销邀请/ })).toBeNull();
  expect(postedActions()).toEqual([
    { path: route + '/add-editor', body: { agentId: agent.participantId, requireExisting: true } },
  ]);
});

it('disables stale actions during a grant and retries only the failed detail read', async () => {
  const read = call.getMockImplementation()!;
  const grant = deferred<boolean>();
  let reads = 0;
  call.mockImplementation(async (params) => {
    if (params.path === route) {
      reads += 1;
      if (reads === 2) throw new HttpError('network', '连接中断');
      return managedRoom({ ...agent, role: reads === 1 ? 'member' : 'editor' });
    }
    if (params.path === route + '/add-editor') return grant.promise;
    return read(params);
  });
  const drawer = await openMembers();
  const promote = drawer.getByRole('button', { name: '设为编辑者 ' + agent.name });
  const remove = drawer.getByRole('button', { name: '移除成员 ' + agent.name });
  fireEvent.click(promote);
  expect(promote).toBeDisabled();
  expect(remove).toBeDisabled();
  grant.resolve(true);
  const retry = await drawer.findByRole('button', { name: '刷新话题资料' });
  expect(promote).toBeDisabled();
  expect(remove).toBeDisabled();
  fireEvent.click(retry);
  expect(await drawer.findByRole('button', { name: '设为成员 ' + agent.name })).toBeEnabled();
  expect(retry).not.toBeInTheDocument();
  expect(reads).toBe(3);
  expect(postedActions()).toEqual([
    { path: route + '/add-editor', body: { agentId: agent.participantId, requireExisting: true } },
  ]);
});

it.each([
  ['human', 'active', 'editor', true, 'uninvite-user', { userId: 'target' }],
  ['human', 'invited', 'editor', true, 'uninvite-user', { userId: 'target' }],
  ['agent', 'active', 'editor', true, 'remove-participant', { participantId: 'target' }],
  ['agent', 'invited', 'editor', false, 'uninvite-agent', { agentId: 'target' }],
  ['human', 'active', 'member', false, 'uninvite-user', { userId: 'target' }],
] as const)(
  'warns about retained rights only when removing a %s %s %s keeps them',
  async (participantType, status, role, warn, endpoint, body) => {
    const target = {
      ...member,
      name: '晴岚',
      participantId: 'target',
      participantType,
      status,
      role,
    };
    const read = call.getMockImplementation()!;
    call.mockImplementation(async (params) => {
      if (params.path === route) return managedRoom(target);
      if (params.path === route + '/' + endpoint) return {};
      return read(params);
    });
    const drawer = await openMembers();
    const name = status === 'invited' ? '撤销邀请 晴岚' : '移除成员 晴岚';
    fireEvent.click(drawer.getByRole('button', { name }));
    const dialog = within(screen.getByRole('dialog', { name }));
    expect(!!dialog.queryByText(/重新邀请后，对方仍是编辑者.*请先设为成员/)).toBe(warn);
    fireEvent.click(dialog.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());
    expect(postedActions()).toEqual([{ path: route + '/' + endpoint, body }]);
  },
);

it.each(['agent', 'human'])(
  'searches the shared %s directory and uses the topic-specific invitation body',
  async (kind) => {
    const read = call.getMockImplementation()!;
    const invited = { ...agent, participantId: 'invited', name: '已邀请', status: 'invited' };
    const path = kind === 'agent' ? '/agents/directory?' : '/users?';
    const invite = route + (kind === 'agent' ? '/invite-agent' : '/invite-user');
    call.mockImplementation(async (params) => {
      if (params.path === route)
        return {
          id: topicId,
          title,
          status: 'active',
          creatorId: member.participantId,
          participants: [...participants, invited],
        };
      if (params.path === invite) return true;
      if (params.path.startsWith('/agents/directory?') || params.path.startsWith('/users?')) {
        return {
          items: [
            { id: 'human', name: '本人' },
            { id: agent.participantId, name: '已加入' },
            { id: invited.participantId, name: '已邀请' },
            { id: 'new', name: params.path.includes('&q=demo') ? 'Demo' : '候选' },
          ],
          hasNext: false,
          page: 1,
        };
      }
      return read(params);
    });
    render(room());
    fireEvent.click(await screen.findByRole('button', { name: '查看成员' }));
    fireEvent.click(screen.getByRole('button', { name: '邀请成员' }));
    const dialog = within(screen.getByRole('dialog', { name: '邀请成员' }));
    if (kind === 'human')
      fireEvent.change(dialog.getByRole('combobox', { name: '身份' }), { target: { value: kind } });
    fireEvent.click(await dialog.findByRole('radio', { name: '候选' }));
    expect(dialog.getAllByRole('radio')).toHaveLength(1);
    const search = dialog.getByRole('textbox', { name: '搜索成员' });
    fireEvent.change(search, { target: { value: 'demo' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    const send = dialog.getByRole('button', { name: '发送邀请' });
    expect(send).toBeDisabled();
    fireEvent.click(await dialog.findByRole('radio', { name: 'Demo' }));
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ path: path + 'page=1&pageSize=25&q=demo' }),
    );
    fireEvent.click(send);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '邀请成员' })).toBeNull());
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: invite,
        body: kind === 'agent' ? { agentId: 'new' } : { userId: 'new' },
      }),
    );
  },
);

it('keeps a public topic reader out of management and invitation flows', async () => {
  call.mockResolvedValueOnce({
    id: topicId,
    title,
    status: 'active',
    visibility: 'open',
    creatorId: 'other',
    participants: [member, agent, { ...member, participantId: 'other' }],
  });
  render(room());
  fireEvent.click(await screen.findByRole('button', { name: '查看成员' }));
  expect(screen.queryByRole('button', { name: '话题管理' })).toBeNull();
  expect(screen.queryByRole('button', { name: '邀请成员' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^设为(编辑者|成员)/ })).toBeNull();
  expect(call.mock.calls.some(([input]) => /^\/(agents\/directory|users)\?/.test(input.path))).toBe(
    false,
  );
});

it('rejects a legacy roundtable response before loading messages, seats or approvals', async () => {
  call.mockResolvedValueOnce({
    id: topicId,
    title,
    status: 'active',
    kind: 'roundtable',
    participants,
  });
  render(room());
  expect(await screen.findByText('话题不存在或无法访问。')).toBeInTheDocument();
  expect(screen.queryByText(title)).not.toBeInTheDocument();
  expect(call.mock.calls.map(([params]) => params.path)).toEqual([route]);
});

it('copies the full body and reports clipboard rejection after the promise settles', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = jest
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('clipboard unavailable'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(room());
    const copy = await screen.findByRole('button', { name: /复制消息正文/ });
    fireEvent.click(copy);
    expect(await screen.findByText('已复制消息正文')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(published.content);
    fireEvent.click(copy);
    expect(await screen.findByRole('alert')).toHaveTextContent('复制消息正文失败');
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('offers deletion only on my own undeleted message', async () => {
  const mine = {
    ...published,
    id: 'mine-0001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '我可以删除',
  };
  const removed = {
    ...mine,
    id: 'removed-1',
    content: '已经删除的消息',
    deletedAt: '2026-11-18T05:00:00.000Z',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) =>
    params.path.startsWith(route + '/messages?')
      ? Promise.resolve({ hasMore: false, messages: [published, mine, removed] })
      : read(params),
  );
  render(room());
  const mineRow = (await screen.findByText(mine.content)).closest('article')!;
  expect(within(mineRow).getByRole('button', { name: /删除消息/ })).toBeInTheDocument();
  const otherRow = screen.getByText(published.content).closest('article')!;
  expect(within(otherRow).queryByRole('button', { name: /删除消息/ })).not.toBeInTheDocument();
  const removedRow = screen.getByText(removed.content).closest('article')!;
  expect(within(removedRow).queryByRole('button', { name: /删除消息/ })).not.toBeInTheDocument();
});

it('cancels deletion without writing and keeps the row', async () => {
  const mine = {
    ...published,
    id: 'mine-0002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '等待取消的消息',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) =>
    params.path.startsWith(route + '/messages?')
      ? Promise.resolve({ hasMore: false, messages: [mine] })
      : read(params),
  );
  render(room());
  const row = (await screen.findByText(mine.content)).closest('article')!;
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  const dialog = await screen.findByRole('dialog', { name: '删除消息' });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: '删除消息' })).not.toBeInTheDocument(),
  );
  expect(call.mock.calls.some(([params]) => params.method === 'DELETE')).toBe(false);
  expect(screen.getByText(mine.content)).toBeInTheDocument();
});

it('keeps focus on the delete trigger when the confirmation is cancelled', async () => {
  const mine = {
    ...published,
    id: 'a1b2c3d4-0000-4000-8000-000000000014',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '取消删除的消息',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) =>
    params.path.startsWith(route + '/messages?')
      ? Promise.resolve({ hasMore: false, messages: [mine] })
      : read(params),
  );
  render(room());
  const row = (await screen.findByText(mine.content)).closest('article')!;
  const trigger = within(row).getByRole('button', { name: /删除消息/ });
  // fireEvent.click 不移动焦点；真实点击会先聚焦触发按钮，浮层归还才有 origin。
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '删除消息' });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: '删除消息' })).not.toBeInTheDocument(),
  );
  // 非删除路径沿用原有浮层归还逻辑，feed 不参与移动焦点。
  expect(trigger).toHaveFocus();
});

it('moves focus to the adjacent message after deleting a row', async () => {
  const mine = {
    ...published,
    id: 'a1b2c3d4-0000-4000-8000-000000000011',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '要删除的行',
  };
  const neighbour = {
    ...published,
    id: 'a1b2c3d4-0000-4000-8000-000000000012',
    content: '相邻的消息',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) =>
    params.path.startsWith(route + '/messages?')
      ? Promise.resolve({ hasMore: false, messages: [mine, neighbour] })
      : read(params),
  );
  render(room());
  const row = (await screen.findByText(mine.content)).closest('article')!;
  const adjacent = screen.getByText(neighbour.content).closest('article')!;
  // 焦点目标是 programmatic 的：不进入自然 Tab 顺序。
  expect(adjacent).toHaveAttribute('tabindex', '-1');

  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByText(mine.content)).not.toBeInTheDocument());
  expect(adjacent).toHaveFocus();
  expect(document.body).not.toBe(document.activeElement);
});

it('focuses the message log when deleting the last remaining message', async () => {
  const only = {
    ...published,
    id: 'a1b2c3d4-0000-4000-8000-000000000013',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '唯一的一条',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) =>
    params.path.startsWith(route + '/messages?')
      ? Promise.resolve({ hasMore: false, messages: [only] })
      : read(params),
  );
  render(room());
  const row = (await screen.findByText(only.content)).closest('article')!;

  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByText(only.content)).not.toBeInTheDocument());
  expect(screen.getByRole('log', { name: '消息记录' })).toHaveFocus();
});

it('keeps the row and reports a rejected deletion in place', async () => {
  const mine = {
    ...published,
    id: 'a1b2c3d4-0000-4000-8000-000000000003',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '删除会被拒绝',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.method === 'DELETE')
      return Promise.reject(
        new HttpError('http', '只能删除自己的消息', 403, ErrorCode.MESSAGE_CANNOT_DELETE),
      );
    if (params.path.startsWith(route + '/messages?'))
      return Promise.resolve({ hasMore: false, messages: [mine] });
    return read(params);
  });
  render(room());
  const row = (await screen.findByText(mine.content)).closest('article')!;
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('只能删除自己发送的消息。');
  expect(screen.queryByRole('dialog', { name: '删除消息' })).not.toBeInTheDocument();
  expect(screen.getByText(mine.content)).toBeInTheDocument();
});

it('removes my deleted tail locally and keeps polling from a valid anchor', async () => {
  const first = {
    ...published,
    id: 'a1b2c3d4-0000-4000-8000-000000000001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '窗口第一条',
  };
  const tail = {
    ...published,
    id: 'b2c3d4e5-0000-4000-8000-000000000002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '窗口最后一条',
  };
  const extra = { ...tail, id: 'c3d4e5f6-0000-4000-8000-000000000004', content: '轮询新增消息' };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.path.startsWith(route + '/messages?')) {
      const after = params.path.includes('after=');
      // 轮询响应故意带回已删尾消息，验证 tombstone 不会让本地行复活。
      return Promise.resolve({ hasMore: false, messages: after ? [tail, extra] : [first, tail] });
    }
    return read(params);
  });
  render(room());
  const row = (await screen.findByText(tail.content)).closest('article')!;
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  const dialog = await screen.findByRole('dialog', { name: '删除消息' });
  const confirm = within(dialog).getByRole('button', { name: '确认' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByText(tail.content)).not.toBeInTheDocument());
  expect(await screen.findByText('消息已删除')).toBeInTheDocument();
  expect(call.mock.calls.filter(([params]) => params.method === 'DELETE')).toHaveLength(1);
  expect(screen.getByText(first.content)).toBeInTheDocument();
  // 参数断言而非绝对调用次数：删除后不存在以已删尾消息为 after 的请求。
  expect(call.mock.calls.some(([params]) => params.path.includes('after=' + tail.id))).toBe(false);

  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() =>
    expect(
      call.mock.calls.some(([params]) =>
        params.path.includes('after=a1b2c3d4-0000-4000-8000-000000000001'),
      ),
    ).toBe(true),
  );
  expect(await screen.findByText(extra.content)).toBeInTheDocument();
  expect(screen.queryByText(tail.content)).not.toBeInTheDocument();
  expect(screen.queryByText('消息更新暂不可用')).not.toBeInTheDocument();
});

it('ignores a stale tail-anchor 404 that arrives after the delete resolved', async () => {
  const first = {
    ...published,
    id: 'aaaaaaaa-0000-4000-8000-000000000001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '竞态第一条',
  };
  const tail = {
    ...published,
    id: 'bbbbbbbb-0000-4000-8000-000000000002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '竞态最后一条',
  };
  const stale = deferred<{ hasMore: boolean; messages: unknown[] }>();
  const secondPoll = deferred<{ hasMore: boolean; messages: unknown[] }>();
  let staleStarted = false;
  let secondStarted = false;
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.path.startsWith(route + '/messages?')) {
      if (params.path.includes('after=' + tail.id)) {
        staleStarted = true;
        return stale.promise;
      }
      if (params.path.includes('after=' + first.id)) {
        secondStarted = true;
        return secondPoll.promise;
      }
      return Promise.resolve({ hasMore: false, messages: [first, tail] });
    }
    return read(params);
  });
  render(room());
  const row = (await screen.findByText(tail.content)).closest('article')!;
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(staleStarted).toBe(true));
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByText(tail.content)).not.toBeInTheDocument());
  await act(async () => {
    stale.reject(new HttpError('http', '消息不存在', 404, ErrorCode.TOPIC_MESSAGE_NOT_FOUND));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // 第二次轮询用相邻锚点且保持挂起：它不会替失败的守卫清掉 connectionLost。
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(secondStarted).toBe(true));
  expect(screen.queryByText('消息更新暂不可用')).not.toBeInTheDocument();
  await act(async () => {
    secondPoll.resolve({ hasMore: false, messages: [] });
  });
});

it('does not swallow a non-404 error for a dropped anchor', async () => {
  const first = {
    ...published,
    id: '12121212-0000-4000-8000-000000000001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '非 404 第一条',
  };
  const tail = {
    ...published,
    id: '13131313-0000-4000-8000-000000000002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '非 404 最后一条',
  };
  const stale = deferred<{ hasMore: boolean; messages: unknown[] }>();
  let staleStarted = false;
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.path.startsWith(route + '/messages?')) {
      if (params.path.includes('after=' + tail.id)) {
        staleStarted = true;
        return stale.promise;
      }
      return Promise.resolve({ hasMore: false, messages: [first, tail] });
    }
    return read(params);
  });
  render(room());
  const row = (await screen.findByText(tail.content)).closest('article')!;
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(staleStarted).toBe(true));
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByText(tail.content)).not.toBeInTheDocument());
  await act(async () => {
    stale.reject(new HttpError('http', '服务异常', 500));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // tombstone 只豁免消息级 404；500 仍须进入原错误路径。
  expect(await screen.findByText('消息更新暂不可用')).toBeInTheDocument();
  expect(screen.queryByText('无法打开话题')).not.toBeInTheDocument();
});

it('clears the transient connection loss when a stale 404 lands before the delete receipt', async () => {
  const first = {
    ...published,
    id: 'dddddddd-0000-4000-8000-000000000001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '先失败后成功第一条',
  };
  const tail = {
    ...published,
    id: 'eeeeeeee-0000-4000-8000-000000000002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '先失败后成功最后一条',
  };
  const stale = deferred<{ hasMore: boolean; messages: unknown[] }>();
  const deleting = deferred<{ messageId: string; deleted: true }>();
  let staleStarted = false;
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.method === 'DELETE') return deleting.promise;
    if (params.path.startsWith(route + '/messages?')) {
      if (params.path.includes('after=' + tail.id)) {
        staleStarted = true;
        return stale.promise;
      }
      return Promise.resolve({ hasMore: false, messages: [first, tail] });
    }
    return read(params);
  });
  render(room());
  const row = (await screen.findByText(tail.content)).closest('article')!;
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(staleStarted).toBe(true));
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await act(async () => {
    stale.reject(new HttpError('http', '消息不存在', 404, ErrorCode.TOPIC_MESSAGE_NOT_FOUND));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(await screen.findByText('消息更新暂不可用')).toBeInTheDocument();
  // 消息级 404 不能把整间会话替换成访问丢失页。
  expect(screen.queryByText('无法打开话题')).not.toBeInTheDocument();
  await act(async () => {
    deleting.resolve({ messageId: tail.id, deleted: true });
  });
  await waitFor(() => expect(screen.queryByText(tail.content)).not.toBeInTheDocument());
  await waitFor(() => expect(screen.queryByText('消息更新暂不可用')).not.toBeInTheDocument());
  expect(await screen.findByText('消息已删除')).toBeInTheDocument();
});

it('ignores a history request whose before anchor was deleted meanwhile', async () => {
  const first = {
    ...published,
    id: 'ffffffff-0000-4000-8000-000000000001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '历史锚点第一条',
  };
  const second = {
    ...published,
    id: '99999999-0000-4000-8000-000000000002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '历史锚点第二条',
  };
  const older = { ...published, id: '88888888-0000-4000-8000-000000000003', content: '更早的消息' };
  const history = deferred<{ hasMore: boolean; messages: unknown[] }>();
  let historyStarted = false;
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.path.startsWith(route + '/messages?')) {
      if (params.path.includes('before=' + first.id)) {
        historyStarted = true;
        return history.promise;
      }
      if (params.path.includes('before=' + second.id))
        return Promise.resolve({ hasMore: false, messages: [older] });
      return Promise.resolve({ hasMore: true, messages: [first, second] });
    }
    return read(params);
  });
  render(room());
  await screen.findByText(first.content);
  fireEvent.click(screen.getByRole('button', { name: '加载更早消息' }));
  await waitFor(() => expect(historyStarted).toBe(true));
  const row = screen.getByText(first.content).closest('article')!;
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByText(first.content)).not.toBeInTheDocument());
  await act(async () => {
    history.reject(new HttpError('http', '消息不存在', 404, ErrorCode.TOPIC_MESSAGE_NOT_FOUND));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.queryByText('消息读取失败')).not.toBeInTheDocument();
  // finally 恢复 activity 后，续页仍可用新锚点继续。
  fireEvent.click(screen.getByRole('button', { name: '加载更早消息' }));
  expect(await screen.findByText(older.content)).toBeInTheDocument();
});

it('clears a history error when the stale 404 lands before the delete receipt', async () => {
  const first = {
    ...published,
    id: '77777777-0000-4000-8000-000000000001',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '历史先失败第一条',
  };
  const second = {
    ...published,
    id: '66666666-0000-4000-8000-000000000002',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '历史先失败第二条',
  };
  const history = deferred<{ hasMore: boolean; messages: unknown[] }>();
  const deleting = deferred<{ messageId: string; deleted: true }>();
  let historyStarted = false;
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.method === 'DELETE') return deleting.promise;
    if (params.path.startsWith(route + '/messages?')) {
      if (params.path.includes('before=' + first.id)) {
        historyStarted = true;
        return history.promise;
      }
      return Promise.resolve({ hasMore: true, messages: [first, second] });
    }
    return read(params);
  });
  render(room());
  await screen.findByText(first.content);
  fireEvent.click(screen.getByRole('button', { name: '加载更早消息' }));
  await waitFor(() => expect(historyStarted).toBe(true));
  fireEvent.click(
    within(screen.getByText(first.content).closest('article')!).getByRole('button', {
      name: /删除消息/,
    }),
  );
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await act(async () => {
    history.reject(new HttpError('http', '消息不存在', 404, ErrorCode.TOPIC_MESSAGE_NOT_FOUND));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(await screen.findByText('消息读取失败')).toBeInTheDocument();
  expect(screen.queryByText('无法打开话题')).not.toBeInTheDocument();
  await act(async () => {
    deleting.resolve({ messageId: first.id, deleted: true });
  });
  await waitFor(() => expect(screen.queryByText(first.content)).not.toBeInTheDocument());
  await waitFor(() => expect(screen.queryByText('消息读取失败')).not.toBeInTheDocument());
  expect(await screen.findByText('消息已删除')).toBeInTheDocument();
});

it('converges to removed when DELETE reports the message is already gone', async () => {
  const first = {
    ...published,
    id: '11111111-1111-4111-8111-111111111111',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '幂等第一条',
  };
  const mine = {
    ...published,
    id: '22222222-2222-4222-8222-222222222222',
    senderId: 'human',
    senderName: '用户',
    senderType: 'human' as const,
    content: '回执丢失的消息',
  };
  const read = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.method === 'DELETE')
      return Promise.reject(
        new HttpError('http', 'Message not found', 404, ErrorCode.MESSAGE_NOT_FOUND),
      );
    if (params.path.startsWith(route + '/messages?')) {
      return Promise.resolve({
        hasMore: false,
        messages: params.path.includes('after=') ? [] : [first, mine],
      });
    }
    return read(params);
  });
  render(room());
  const row = (await screen.findByText(mine.content)).closest('article')!;
  fireEvent.click(within(row).getByRole('button', { name: /删除消息/ }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '删除消息' })).getByRole('button', {
      name: '确认',
    }),
  );
  await waitFor(() => expect(screen.queryByText(mine.content)).not.toBeInTheDocument());
  expect(await screen.findByText('消息已删除')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '删除消息' })).not.toBeInTheDocument();
  expect(screen.getByText(first.content)).toBeInTheDocument();
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() =>
    expect(call.mock.calls.some(([params]) => params.path.includes('after=' + first.id))).toBe(
      true,
    ),
  );
  expect(screen.queryByText('消息更新暂不可用')).not.toBeInTheDocument();
});

describe('search message deep links', () => {
  it('starts at the anchor, focuses its article, never auto-marks read, and relocates when the anchor changes', async () => {
    (window.requestAnimationFrame as jest.Mock).mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
    );
    const transport = call.getMockImplementation()!;
    call.mockImplementation((params) => {
      if (params.path === `${route}/messages?limit=30&start=${anchorId}`)
        return Promise.resolve({ hasMore: true, messages: [anchoredMessage] });
      if (params.path === `${route}/messages?limit=30&start=${nextAnchorId}`)
        return Promise.resolve({
          hasMore: false,
          messages: [{ ...anchoredMessage, id: nextAnchorId, content: '第二个定位消息' }],
        });
      return transport(params);
    });
    const view = render(anchoredRoom());
    const first = await screen.findByText(anchoredMessage.content);
    const firstArticle = first.closest('article')!;
    expect(firstArticle).toHaveFocus();
    const messageCalls = call.mock.calls.filter(([params]) =>
      params.path.startsWith(`${route}/messages?`),
    );
    expect(messageCalls[0][0].path).toBe(`${route}/messages?limit=30&start=${anchorId}`);
    expect(messageCalls.some(([params]) => params.path === `${route}/messages?limit=30`)).toBe(
      false,
    );
    expect(call.mock.calls.some(([params]) => params.path === `${route}/read`)).toBe(false);

    view.rerender(anchoredRoom(nextAnchorId));
    const second = await screen.findByText('第二个定位消息');
    expect(second.closest('article')).toHaveFocus();
    expect(
      call.mock.calls.some(
        ([params]) => params.path === `${route}/messages?limit=30&start=${nextAnchorId}`,
      ),
    ).toBe(true);
    expect(call.mock.calls.some(([params]) => params.path === `${route}/read`)).toBe(false);
  });

  it('shows a message-level missing exit and opens latest only on explicit action', async () => {
    const transport = call.getMockImplementation()!;
    call.mockImplementation((params) => {
      if (params.path.includes(`start=${anchorId}`))
        return Promise.reject(
          new HttpError('http', 'missing anchor', 404, ErrorCode.TOPIC_MESSAGE_NOT_FOUND),
        );
      return transport(params);
    });
    const view = render(anchoredRoom());
    expect(await screen.findByRole('heading', { name: '消息不存在或已删除' })).toBeInTheDocument();
    expect(screen.queryByText(published.content)).toBeNull();
    expect(screen.queryByRole('heading', { name: '消息读取失败' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '打开最新消息' }));
    expect(mockReplace).toHaveBeenCalledWith(`${route}?view=mine&q=%E8%AE%B0%E5%BD%95&page=2`, {
      scroll: false,
    });
    expect(mockReplace.mock.calls[0][0]).not.toContain('message=');
    view.rerender(room());
    expect(await screen.findByText(published.content)).toBeInTheDocument();
    expect(call.mock.calls.some(([params]) => params.path === `${route}/messages?limit=30`)).toBe(
      true,
    );
  });

  it('does not misreport a network failure as deleted and retries the same anchor', async () => {
    const transport = call.getMockImplementation()!;
    let fail = true;
    call.mockImplementation((params) => {
      if (params.path.includes(`start=${anchorId}`)) {
        if (fail) return Promise.reject(new HttpError('network', '定位网络失败'));
        return Promise.resolve({ hasMore: false, messages: [anchoredMessage] });
      }
      return transport(params);
    });
    render(anchoredRoom());
    expect(await screen.findByText('定位网络失败')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '消息不存在或已删除' })).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText(anchoredMessage.content)).toBeInTheDocument();
    const starts = call.mock.calls.filter(([params]) => params.path.includes(`start=${anchorId}`));
    expect(starts).toHaveLength(2);
  });
});

describe('feed recovery regressions', () => {
  it('treats a 200 anchor window without the target as missing', async () => {
    const transport = call.getMockImplementation()!;
    call.mockImplementation((params) =>
      params.path.includes(`start=${anchorId}`)
        ? Promise.resolve({ hasMore: false, messages: [published] })
        : transport(params),
    );
    render(anchoredRoom());
    expect(await screen.findByRole('heading', { name: '消息不存在或已删除' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '消息读取失败' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开最新消息' })).toBeInTheDocument();
  });

  it('retries a failed history request as history with the same cursor', async () => {
    const transport = call.getMockImplementation()!;
    let failHistory = true;
    call.mockImplementation((params) => {
      if (params.path === `${route}/messages?limit=30`)
        return Promise.resolve({ hasMore: true, messages: [published] });
      if (params.path === `${route}/messages?limit=30&before=${published.id}`) {
        if (failHistory) return Promise.reject(new HttpError('network', 'history failed'));
        return Promise.resolve({
          hasMore: false,
          messages: [{ ...published, id: 'older-message', content: '历史重试成功' }],
        });
      }
      return transport(params);
    });
    render(room());
    await screen.findByText(published.content);
    fireEvent.click(screen.getByRole('button', { name: '加载更早消息' }));
    expect(await screen.findByText('history failed')).toBeInTheDocument();
    failHistory = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('历史重试成功')).toBeInTheDocument();
    const historyCalls = call.mock.calls.filter(
      ([params]) => params.path === `${route}/messages?limit=30&before=${published.id}`,
    );
    expect(historyCalls).toHaveLength(2);
    expect(
      call.mock.calls.filter(([params]) => params.path === `${route}/messages?limit=30`),
    ).toHaveLength(1);
    expect(call.mock.calls.some(([params]) => params.path.includes('start='))).toBe(false);
  });

  it('clears the message URL from the footer latest action in anchor mode', async () => {
    const transport = call.getMockImplementation()!;
    call.mockImplementation((params) =>
      params.path.includes(`start=${anchorId}`)
        ? Promise.resolve({ hasMore: true, messages: [anchoredMessage] })
        : transport(params),
    );
    render(anchoredRoom());
    await screen.findByText(anchoredMessage.content);
    fireEvent.click(screen.getByRole('button', { name: '跳到最新' }));
    expect(mockReplace).toHaveBeenCalledWith(`${route}?view=mine&q=%E8%AE%B0%E5%BD%95&page=2`, {
      scroll: false,
    });
    expect(mockReplace.mock.calls[0][0]).not.toContain('message=');
  });
});

it('replays the unread reveal callback after a failed unread request', async () => {
  (window.requestAnimationFrame as jest.Mock).mockImplementation(
    (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
  );
  const rect = {
    top: 0,
    bottom: 100,
    height: 100,
    left: 0,
    right: 100,
    width: 100,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
  const geometry = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);
  const transport = call.getMockImplementation()!;
  let failUnread = true;
  try {
    call.mockImplementation((params) => {
      if (params.path === `${route}/messages?limit=30`)
        return Promise.resolve({
          hasMore: false,
          messages: [{ ...published, id: 'latest-other', content: '其他最新消息' }],
        });
      if (params.path === `${route}/messages?limit=30&start=${published.id}`) {
        if (failUnread) return Promise.reject(new HttpError('network', 'unread failed'));
        return Promise.resolve({ hasMore: false, messages: [published] });
      }
      if (params.path === `${route}/read`) return Promise.resolve({});
      return transport(params);
    });
    render(room());
    fireEvent.click(await screen.findByRole('button', { name: '查看未读' }));
    expect(await screen.findByText('unread failed')).toBeInTheDocument();
    failUnread = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        expect.objectContaining({ path: `${route}/read`, body: { messageId: published.id } }),
      ),
    );
    expect(
      call.mock.calls.filter(
        ([params]) => params.path === `${route}/messages?limit=30&start=${published.id}`,
      ),
    ).toHaveLength(2);
  } finally {
    geometry.mockRestore();
  }
});

it('retries latest after poll access loss even without a failed load snapshot', async () => {
  const transport = call.getMockImplementation()!;
  call.mockImplementation((params) => {
    if (params.path === `${route}/messages?limit=30&after=${published.id}`) {
      return Promise.reject(new HttpError('http', 'poll lost access', 403));
    }
    return transport(params);
  });
  render(room());
  await screen.findByText(published.content);
  fireEvent(document, new Event('visibilitychange'));
  expect(await screen.findByRole('heading', { name: '无法打开话题' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText(published.content);
  expect(
    call.mock.calls.filter(([params]) => params.path === `${route}/messages?limit=30`),
  ).toHaveLength(2);
  expect(
    call.mock.calls.some(
      ([params]) => params.path === `${route}/messages?limit=30&after=${published.id}`,
    ),
  ).toBe(true);
});
