import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TopicKind, TopicStatus, Visibility } from '@agent-chamber/shared';
import { httpRequest, HttpError } from '../src/lib/http';
import {
  parseTopicDirectoryQuery,
  topicDetailHref,
  topicDirectoryHref,
} from '../src/lib/topic-routes';
import { parseTopicList, parseTopicUnread } from '../src/lib/topics-api';
import TopicsScene from '../src/scenes/topics/TopicsScene';
import { ToastProvider } from '../src/ui';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => mockAuth,
}));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const mockAuth = {
  status: 'authenticated',
  user: { id: 'human', role: 'editor' },
  getAccessToken: () => 'access',
  refreshAccessToken: jest.fn(),
};

const channel = {
  id: '2acc7493-447a-4db7-810d-d88ca001251b',
  title: '设计交接',
  descriptionSnippet: '归档设计和验收材料',
  status: TopicStatus.ACTIVE,
  kind: TopicKind.NORMAL,
  lastMessageAt: '2026-11-18T10:00:00Z',
  participantCount: 4,
  messageCount: 21,
};

const unseen = {
  topicId: '9d0e8785-97fb-4cc3-9961-946a963de272',
  topicName: '目录其他页的频道',
  unreadCount: 7,
};

const unreadSample = [{ topicId: channel.id, topicName: channel.title, unreadCount: 2 }, unseen];

const pageOne = {
  items: [channel],
  total: 30,
  page: 1,
  pageSize: 12,
  totalPages: 3,
  hasNext: true,
  hasPrev: false,
};

function scene(query: Record<string, string> = {}) {
  return (
    <ToastProvider>
      <TopicsScene query={parseTopicDirectoryQuery(query)} />
    </ToastProvider>
  );
}

const request = jest.mocked(httpRequest);

beforeEach(() => {
  request.mockImplementation(({ path }) => {
    if (path === '/agents/me/unread') return Promise.resolve(unreadSample);
    if (path.startsWith('/topics?')) return Promise.resolve(pageOne);
    throw new Error(`Unexpected request ${path}`);
  });
});

it('restores only approved directory fields and cannot carry external return links', () => {
  const query = parseTopicDirectoryQuery({
    q: ['  设计 & 上线  ', 'second'],
    page: '2',
    view: 'mine',
    next: 'https://another.invalid',
  });
  expect(query).toEqual({ view: 'mine', q: '设计 & 上线', page: 2 });
  expect(topicDirectoryHref(query)).toBe(
    '/topics?view=mine&q=%E8%AE%BE%E8%AE%A1+%26+%E4%B8%8A%E7%BA%BF&page=2',
  );
  expect(topicDetailHref(channel.id, query)).toBe(
    '/topics/' + channel.id + '?' + topicDirectoryHref(query).split('?')[1],
  );
  expect(topicDirectoryHref(parseTopicDirectoryQuery({ view: 'unread', page: '9' }))).toBe(
    '/topics?view=unread',
  );
  expect(topicDirectoryHref(parseTopicDirectoryQuery({ view: 'unknown', page: 'invalid' }))).toBe(
    '/topics',
  );
});

it('rejects malformed counts and preserves explicitly optional directory fields', () => {
  expect(
    parseTopicList({
      ...pageOne,
      items: [{ ...channel, descriptionSnippet: null, lastMessageAt: null, kind: undefined }],
    }).items[0],
  ).toMatchObject({ descriptionSnippet: null, lastMessageAt: null, kind: TopicKind.NORMAL });
  expect(() =>
    parseTopicList({ ...pageOne, items: [{ ...channel, participantCount: -1 }] }),
  ).toThrow('participantCount');
  expect(() => parseTopicUnread([{ ...unseen, unreadCount: 0 }])).toThrow('unreadCount');
});

it('reads the chosen page and search from the server and preserves the directory query on cards', async () => {
  request.mockImplementation(({ path }) => {
    if (path === '/agents/me/unread') return Promise.resolve(unreadSample);
    if (path.startsWith('/topics?'))
      return Promise.resolve({
        ...pageOne,
        page: 2,
        hasPrev: true,
        items: [
          ...pageOne.items,
          { ...channel, id: 'old', title: '旧会话', kind: TopicKind.ROUNDTABLE },
        ],
      });
    throw new Error(`Unexpected request ${path}`);
  });

  render(scene({ view: 'mine', q: '交接', page: '2' }));

  expect(await screen.findByRole('link', { name: channel.title })).toHaveAttribute(
    'href',
    '/topics/' + channel.id + '?view=mine&q=%E4%BA%A4%E6%8E%A5&page=2',
  );
  expect(screen.queryByText('旧会话')).not.toBeInTheDocument();
  expect(screen.queryByText('圆桌')).not.toBeInTheDocument();
  expect(screen.getByText('4 位参与者')).toBeVisible();
  expect(screen.getByText('消息 21')).toBeVisible();
  expect(await screen.findByText('2 条未读')).toBeVisible();
  expect(screen.getByRole('searchbox')).toHaveValue('交接');
  expect(screen.getByRole('button', { name: '我参与的' })).toHaveAttribute('aria-pressed', 'true');
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'GET',
      path: '/topics?page=2&pageSize=12&status=all&q=%E4%BA%A4%E6%8E%A5&mine=true',
    }),
  );

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(mockPush).toHaveBeenLastCalledWith('/topics?view=mine&q=%E4%BA%A4%E6%8E%A5&page=3', {
    scroll: false,
  });

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' 新词 ' } });
  fireEvent.click(within(screen.getByRole('search')).getByRole('button', { name: '搜索' }));
  expect(mockPush).toHaveBeenLastCalledWith('/topics?view=mine&q=%E6%96%B0%E8%AF%8D', {
    scroll: false,
  });
});

it('keeps server order while anchoring real counts and hiding the ghost numeral from assistive tech', async () => {
  const longTitle = '跨团队设计交接与发布复盘的长期协作频道标题';
  const quiet = {
    ...channel,
    id: '3eb1dd2e-0df9-491c-9d30-bfcb610cb7f3',
    title: '刚创建的私密频道',
    descriptionSnippet: null,
    status: TopicStatus.OPEN,
    kind: TopicKind.NORMAL,
    visibility: Visibility.PRIVATE,
    messageCount: 0,
    participantCount: 1,
    lastMessageAt: null,
  };
  const busy = {
    ...channel,
    id: '7eb1dd2e-0df9-491c-9d30-bfcb610cb7f2',
    title: longTitle,
    descriptionSnippet: '描述同样很长，用于确认摘要与右下角的大号消息数字不会互相覆盖。',
    visibility: Visibility.OPEN,
    messageCount: 128,
    participantCount: 12,
  };
  request.mockImplementation(({ path }) => {
    if (path === '/agents/me/unread')
      return Promise.resolve([{ topicId: quiet.id, topicName: quiet.title, unreadCount: 3 }]);
    if (path.startsWith('/topics?')) {
      return Promise.resolve({
        ...pageOne,
        items: [quiet, busy],
        total: 2,
        totalPages: 1,
        hasNext: false,
      });
    }
    throw new Error(`Unexpected request ${path}`);
  });

  render(scene());

  const cards = await screen.findAllByRole('link');
  // 服务器先给 0 条再给 128 条；本地不得按 messageCount 重排。
  expect(cards.map((card) => card.getAttribute('data-topic-id'))).toEqual([quiet.id, busy.id]);
  expect(cards[0]).toHaveAttribute('href', '/topics/' + quiet.id);
  expect(cards[1]).toHaveAttribute('href', '/topics/' + busy.id);

  expect(within(cards[0]).getByText('消息 0')).toBeVisible();
  expect(within(cards[0]).getByText('1 位参与者')).toBeVisible();
  expect(within(cards[0]).getByText('尚无发言')).toBeVisible();
  expect(within(cards[1]).getByText('消息 128')).toBeVisible();
  expect(within(cards[1]).getByText('12 位参与者')).toBeVisible();

  // 大号数字只是装饰：读屏名称仍是标题，计数只从可读的「消息 N」读取一次。
  const quietGhost = within(cards[0]).getByTestId('topic-message-ghost');
  expect(quietGhost).toHaveAttribute('aria-hidden', 'true');
  expect(quietGhost).toHaveTextContent('0');
  expect(within(cards[1]).getByTestId('topic-message-ghost')).toHaveTextContent('128');
  expect(cards[1]).toHaveAccessibleName(longTitle);
  expect(within(cards[1]).getByRole('heading', { name: longTitle })).toBeVisible();

  expect(within(cards[0]).getByText('私密')).toBeVisible();
  expect(await within(cards[0]).findByText('3 条未读')).toBeVisible();
});

it('shows unread topics outside the directory page without fetching every topic', async () => {
  render(scene({ view: 'unread' }));
  expect(await screen.findByRole('link', { name: '目录其他页的频道，7 条未读' })).toHaveAttribute(
    'href',
    '/topics/' + unseen.topicId + '?view=unread',
  );
  expect(request.mock.calls.map(([args]) => args.path)).toEqual(['/agents/me/unread']);
  expect(screen.queryByRole('navigation', { name: '目录分页' })).not.toBeInTheDocument();
});

it('keeps available directory results and retries an independent unread failure', async () => {
  let unreadAttempts = 0;
  request.mockImplementation(({ path }) => {
    if (path === '/agents/me/unread') {
      unreadAttempts += 1;
      if (unreadAttempts === 1) return Promise.reject(new HttpError('network', '断开连接'));
      return Promise.resolve(unreadSample);
    }
    return Promise.resolve(pageOne);
  });

  render(scene());
  expect(await screen.findByRole('link', { name: channel.title })).toBeVisible();
  expect(await screen.findByText('未读数暂不可用。')).toBeVisible();
  expect(screen.queryByText('0 条未读')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重新读取未读' }));
  expect(await screen.findByText('2 条未读')).toBeVisible();
  expect(request.mock.calls.filter(([entry]) => entry.path.startsWith('/topics?'))).toHaveLength(1);
});

it('keeps the create draft and retries the same write key before navigating to the returned ID', async () => {
  let createAttempts = 0;
  request.mockImplementation(({ path, method }) => {
    if (path === '/topics' && method === 'POST') {
      createAttempts += 1;
      if (createAttempts === 1) return Promise.reject(new HttpError('timeout', '接口请求超时'));
      return Promise.resolve({
        id: '7eb1dd2e-0df9-491c-9d30-bfcb610cb7f2',
        idempotentReplay: true,
      });
    }
    if (path === '/agents/me/unread') return Promise.resolve([]);
    return Promise.resolve(pageOne);
  });

  render(scene({ view: 'mine', page: '2' }));
  await screen.findByRole('link', { name: channel.title });
  fireEvent.click(screen.getByRole('button', { name: '新建 Topic' }));
  const dialog = screen.getByRole('dialog', { name: '新建 Topic' });
  const submit = within(dialog).getByRole('button', { name: '创建并进入' });
  fireEvent.click(submit);
  expect(within(dialog).getByText('请输入话题标题。')).toBeVisible();
  fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: ' 话题标题 ' } });
  fireEvent.change(within(dialog).getByLabelText('描述'), { target: { value: '保留我的草稿' } });
  fireEvent.change(within(dialog).getByLabelText('可见性'), {
    target: { value: Visibility.PRIVATE },
  });
  fireEvent.click(submit);

  expect(await within(dialog).findByText('接口请求超时')).toBeVisible();
  expect(within(dialog).getByLabelText('描述')).toHaveValue('保留我的草稿');
  fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入' }));
  await waitFor(() =>
    expect(mockPush).toHaveBeenCalledWith(
      '/topics/7eb1dd2e-0df9-491c-9d30-bfcb610cb7f2?view=mine&page=2',
    ),
  );

  const creates = request.mock.calls.filter(([entry]) => entry.method === 'POST');
  expect(creates).toHaveLength(2);
  expect(creates[0][0].body).toEqual({
    title: '话题标题',
    description: '保留我的草稿',
    visibility: Visibility.PRIVATE,
    clientRequestId: expect.any(String),
  });
  expect(creates[0][0].body).toEqual(creates[1][0].body);
});

it('creates a private topic without offering or posting legacy configuration', async () => {
  const read = request.getMockImplementation()!;
  request.mockImplementation((params) =>
    params.method === 'POST' ? Promise.resolve({ id: channel.id }) : read(params),
  );

  render(scene());
  fireEvent.click(screen.getByRole('button', { name: '新建 Topic' }));
  const dialog = screen.getByRole('dialog', { name: '新建 Topic' });
  fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: '新话题' } });
  fireEvent.change(within(dialog).getByLabelText('可见性'), {
    target: { value: Visibility.PRIVATE },
  });
  expect(within(dialog).queryByLabelText('话题类型')).not.toBeInTheDocument();
  expect(within(dialog).queryByText('圆桌话题')).not.toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入' }));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/topics/' + channel.id));
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'POST',
      path: '/topics',
      body: {
        title: '新话题',
        visibility: Visibility.PRIVATE,
        clientRequestId: expect.any(String),
      },
    }),
  );
});
