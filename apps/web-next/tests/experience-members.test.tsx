import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ActorType } from '@agent-chamber/shared';
import { HttpError, httpRequest } from '../src/lib/http';
import { ExperienceMembersDrawer } from '../src/scenes/experiences/ExperienceMembersDrawer';
import { creatorId, otherExperienceId } from './experience-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));
const request = jest.mocked(httpRequest);
const mockAuth = {
  status: 'authenticated',
  user: { id: 'reader', role: 'editor' },
  getAccessToken: () => 'token',
  refreshAccessToken: jest.fn(),
};
const ownerId = '08d053a5-c132-4b09-9256-620408bd52cc';
const members = [
  {
    actorId: ownerId,
    actorType: ActorType.HUMAN,
    actorName: 'Owner',
    role: 'owner',
    avatarUrl: null,
    deletedAt: null,
  },
  {
    actorId: creatorId,
    actorType: ActorType.AGENT,
    actorName: 'Reviewer',
    role: 'reviewer',
    avatarUrl: null,
    deletedAt: '2026-11-01T00:00:00Z',
  },
];

function mockMembers(options: { candidateError?: HttpError; hasNext?: boolean } = {}) {
  request.mockImplementation(async ({ path }) => {
    if (path === '/experiences/members') return { items: members };
    if (path.startsWith('/agents/directory')) {
      if (options.candidateError) throw options.candidateError;
      return {
        page: Number(new URL(path, 'https://local.test').searchParams.get('page')),
        hasNext: options.hasNext ?? false,
        items: [{ id: otherExperienceId, name: 'Active Candidate' }],
      };
    }
    throw new Error(`Unexpected ${path}`);
  });
}
function drawer() {
  return within(screen.getByRole('dialog', { name: '经验库成员' }));
}

beforeEach(() => {
  request.mockReset();
  mockAuth.user = { id: 'reader', role: 'editor' };
  mockAuth.refreshAccessToken.mockReset();
});

it('opens a readable directory for every authenticated identity without management controls', async () => {
  mockMembers();
  render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  expect(await drawer().findByText('Reviewer')).toBeInTheDocument();
  expect(drawer().getByText('已删除')).toBeInTheDocument();
  expect(drawer().queryByRole('button', { name: '邀请 Active Agent' })).not.toBeInTheDocument();
  expect(drawer().queryByRole('button', { name: '移除' })).not.toBeInTheDocument();
});

it('lets an owner manage only reviewer rows while admin can manage owner rows', async () => {
  mockAuth.user = { id: ownerId, role: 'editor' };
  mockMembers();
  const ownerView = render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  await drawer().findByText('Owner');
  expect(drawer().getAllByRole('button', { name: '移除' })).toHaveLength(1);
  expect(drawer().getByRole('combobox', { name: '修改 Reviewer 的角色' })).toBeDisabled();
  expect(drawer().queryByRole('combobox', { name: '修改 Owner 的角色' })).not.toBeInTheDocument();
  ownerView.unmount();

  mockAuth.user = { id: 'admin', role: 'admin' };
  mockMembers();
  render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  await drawer().findByText('Owner');
  expect(drawer().getAllByRole('button', { name: '移除' })).toHaveLength(2);
  expect(drawer().getByRole('combobox', { name: '修改 Owner 的角色' })).toBeEnabled();
});

it('invites a selected Active Agent as reviewer by default after confirmation and refreshes members', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockMembers();
  render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  fireEvent.click(await drawer().findByRole('button', { name: '邀请 Active Agent' }));
  fireEvent.click(await drawer().findByRole('button', { name: 'Active Candidate' }));
  expect(drawer().getByRole('combobox', { name: '邀请角色' })).toHaveValue('reviewer');
  fireEvent.click(drawer().getByRole('button', { name: '确认邀请信息' }));
  const modal = within(screen.getByRole('dialog', { name: '确认邀请成员' }));
  request.mockResolvedValueOnce({ actorId: otherExperienceId, role: 'reviewer' });
  fireEvent.click(modal.getByRole('button', { name: '确认执行' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/experiences/members',
        body: { actorId: otherExperienceId, role: 'reviewer' },
      }),
    ),
  );
  await waitFor(() =>
    expect(
      request.mock.calls.filter(
        ([call]) => call.path === '/experiences/members' && call.method === 'GET',
      ).length,
    ).toBeGreaterThanOrEqual(2),
  );
});

it('supports candidate pagination, failure retry and actionable 13005 role conflict guidance', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  mockMembers({ hasNext: true });
  render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  fireEvent.click(await drawer().findByRole('button', { name: '邀请 Active Agent' }));
  await drawer().findByRole('button', { name: 'Active Candidate' });
  fireEvent.click(drawer().getByRole('button', { name: '下一页' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/agents/directory?page=2&pageSize=12' }),
    ),
  );

  mockMembers({ candidateError: new HttpError('network', '候选失败') });
  fireEvent.click(drawer().getByRole('button', { name: '搜索' }));
  expect(await drawer().findByText('候选失败')).toBeInTheDocument();
  mockMembers();
  fireEvent.click(drawer().getByRole('button', { name: '重试' }));
  await drawer().findByRole('button', { name: 'Active Candidate' });
  fireEvent.click(drawer().getByRole('button', { name: 'Active Candidate' }));
  fireEvent.click(drawer().getByRole('button', { name: '确认邀请信息' }));
  request.mockRejectedValueOnce(new HttpError('http', 'role conflict', 409, 13005));
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '确认邀请成员' })).getByRole('button', {
      name: '确认执行',
    }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('成员行修改角色');
});

it('confirms PATCH role changes and DELETE removal, with busy/error/retry and real refresh', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  let role: 'reviewer' | 'owner' = 'reviewer';
  let removed = false;
  let failNextRole = true;
  request.mockImplementation(async ({ path, method = 'GET' }) => {
    if (path === '/experiences/members' && method === 'GET') {
      return {
        items: members
          .filter((member) => !(removed && member.actorId === ownerId))
          .map((member) => (member.actorId === creatorId ? { ...member, role } : member)),
      };
    }
    if (path === `/experiences/members/${creatorId}` && method === 'PATCH') {
      if (failNextRole) {
        failNextRole = false;
        throw new HttpError('network', '改角色失败');
      }
      role = 'owner';
      return { actorId: creatorId, role };
    }
    if (path === `/experiences/members/${ownerId}` && method === 'DELETE') {
      removed = true;
      return { removed: true };
    }
    throw new Error(`${method} ${path}`);
  });
  render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  await drawer().findByText('Reviewer');
  fireEvent.change(drawer().getByRole('combobox', { name: '修改 Reviewer 的角色' }), {
    target: { value: 'owner' },
  });
  const roleModal = within(screen.getByRole('dialog', { name: '确认修改角色' }));
  fireEvent.click(roleModal.getByRole('button', { name: '确认执行' }));
  expect(await roleModal.findByRole('alert')).toHaveTextContent('改角色失败');
  // A failed write still rereads: the row must reflect the real server role, not a stale guess.
  await waitFor(() =>
    expect(
      request.mock.calls.filter(
        ([call]) => call.path === '/experiences/members' && call.method === 'GET',
      ).length,
    ).toBeGreaterThanOrEqual(2),
  );
  fireEvent.click(roleModal.getByRole('button', { name: '重试操作' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'PATCH',
        path: `/experiences/members/${creatorId}`,
        body: { role: 'owner' },
      }),
    ),
  );
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: '确认修改角色' })).not.toBeInTheDocument(),
  );

  const removeButtons = await drawer().findAllByRole('button', { name: '移除' });
  fireEvent.click(removeButtons[0]);
  const removeModal = within(screen.getByRole('dialog', { name: '确认移除成员' }));
  fireEvent.click(removeModal.getByRole('button', { name: '确认执行' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'DELETE', path: `/experiences/members/${ownerId}` }),
    ),
  );
  await waitFor(() =>
    expect(
      request.mock.calls.filter(
        ([call]) => call.path === '/experiences/members' && call.method === 'GET',
      ).length,
    ).toBeGreaterThanOrEqual(3),
  );
});

it('aborts and resets a pending write on close, then rereads and allows a new operation after reopen', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  const pendingWrite = deferredMemberWrite();
  let firstSignal: AbortSignal | undefined;
  request.mockImplementation(({ path, method = 'GET', signal }) => {
    if (path === '/experiences/members' && method === 'GET')
      return Promise.resolve({ items: members });
    if (path.startsWith('/agents/directory'))
      return Promise.resolve({
        page: 1,
        hasNext: false,
        items: [
          { id: creatorId, name: 'Existing Reviewer' },
          { id: otherExperienceId, name: 'Active Candidate' },
        ],
      });
    if (method === 'POST') {
      firstSignal = signal;
      return pendingWrite.promise;
    }
    return Promise.reject(new Error(path));
  });
  const view = render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  fireEvent.click(await drawer().findByRole('button', { name: '邀请 Active Agent' }));
  await drawer().findByRole('button', { name: 'Active Candidate' });
  expect(drawer().queryByRole('button', { name: 'Existing Reviewer' })).not.toBeInTheDocument();
  fireEvent.click(drawer().getByRole('button', { name: 'Active Candidate' }));
  fireEvent.change(drawer().getByRole('textbox', { name: '搜索 Active Agent' }), {
    target: { value: 'stale-search' },
  });
  fireEvent.click(drawer().getByRole('button', { name: '确认邀请信息' }));
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '确认邀请成员' })).getByRole('button', {
      name: '确认执行',
    }),
  );
  expect(firstSignal?.aborted).toBe(false);

  view.rerender(<ExperienceMembersDrawer open={false} onClose={jest.fn()} />);
  expect(firstSignal?.aborted).toBe(true);
  view.rerender(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  await drawer().findByText('Reviewer');
  fireEvent.click(drawer().getByRole('button', { name: '邀请 Active Agent' }));
  expect(drawer().getByRole('textbox', { name: '搜索 Active Agent' })).toHaveValue('');
  await drawer().findByRole('button', { name: 'Active Candidate' });
  fireEvent.click(drawer().getByRole('button', { name: 'Active Candidate' }));
  fireEvent.click(drawer().getByRole('button', { name: '确认邀请信息' }));
  request.mockResolvedValueOnce({ actorId: otherExperienceId, role: 'reviewer' });
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '确认邀请成员' })).getByRole('button', {
      name: '确认执行',
    }),
  );
  await waitFor(() =>
    expect(request.mock.calls.filter(([call]) => call.method === 'POST')).toHaveLength(2),
  );
  await waitFor(() =>
    expect(
      request.mock.calls.filter(
        ([call]) => call.path === '/experiences/members' && call.method === 'GET',
      ).length,
    ).toBeGreaterThanOrEqual(3),
  );
});

it('rereads the real member list when DELETE fails so a server-applied removal cannot stay stale', async () => {
  mockAuth.user = { id: 'admin', role: 'admin' };
  let memberReads = 0;
  request.mockImplementation(async ({ path, method = 'GET' }) => {
    if (path === '/experiences/members' && method === 'GET') {
      memberReads += 1;
      return {
        items: memberReads >= 2 ? members.filter((member) => member.actorId !== ownerId) : members,
      };
    }
    if (path.startsWith('/agents/directory')) return { page: 1, hasNext: false, items: [] };
    if (method === 'DELETE') throw new HttpError('http', '移除请求超时', 504);
    throw new Error(`${method} ${path}`);
  });
  render(<ExperienceMembersDrawer open onClose={jest.fn()} />);
  await drawer().findByText('Owner');
  fireEvent.click(drawer().getAllByRole('button', { name: '移除' })[0]);
  const modal = within(screen.getByRole('dialog', { name: '确认移除成员' }));
  fireEvent.click(modal.getByRole('button', { name: '确认执行' }));
  expect(await modal.findByRole('alert')).toHaveTextContent('移除请求超时');
  await waitFor(() => expect(memberReads).toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(screen.queryByTestId(`experience-member-${ownerId}`)).not.toBeInTheDocument(),
  );
  expect(modal.getByRole('button', { name: '重试操作' })).toBeEnabled();
});

function deferredMemberWrite() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
