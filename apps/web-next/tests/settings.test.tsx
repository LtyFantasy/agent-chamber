import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '../src/ui';
import { HttpError, httpRequest } from '../src/lib/http';
import {
  NOTIFICATION_CATEGORY_KEYS, parseMyProfile, parseNotificationSettings,
  type NotificationSettings,
} from '../src/lib/settings-api';
import {
  NOTIFICATION_GROUPS, channelBadgeState, channelErrorCopy, isValidFeishuOpenId, testFailureText,
} from '../src/lib/notification-display';
import SettingsScene from '../src/scenes/settings/SettingsScene';

const mockUpdateUser = jest.fn();

jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'u1', email: 'ada@example.com', name: 'Ada', role: 'editor', avatar: null },
    getAccessToken: () => 'token',
    refreshAccessToken: jest.fn(),
    updateUser: mockUpdateUser,
  }),
}));

let currentParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));

const request = jest.mocked(httpRequest);
const ISO = '2026-11-25T02:00:00.000Z';

const profilePayload = {
  id: 'u1', email: 'ada@example.com', name: 'Ada', role: 'editor', status: 'active',
  avatar: null, createdAt: ISO, lastLoginAt: ISO, preferences: {},
};

const allCategories = Object.fromEntries(NOTIFICATION_CATEGORY_KEYS.map((key) => [key, key === 'task_done' || key === 'direct'])) as Record<string, boolean>;

function notificationPayload(overrides: Partial<NotificationSettings> = {}): NotificationSettings {
  return {
    channels: [],
    prefs: { categories: allCategories, defaults: ['task_done', 'direct'], relevantScopes: { topics: 0, boards: 1, spaces: 1 } },
    platform: { providers: [{ key: 'feishu', configured: true }], categories: [...NOTIFICATION_CATEGORY_KEYS], webBaseUrl: null },
    ...overrides,
  } as NotificationSettings;
}

const boundChannel = {
  provider: 'feishu', recipientAddress: 'ou_test', enabled: false,
  lastTestStatus: null as null, lastTestAt: null, source: 'user' as const, createdAt: ISO,
};

function routePayload(path: string): unknown {
  if (path === '/users/me') return { ...profilePayload };
  if (path === '/notification-settings/me') return notificationPayload({ channels: [boundChannel] });
  if (path === '/notification-settings/me/prefs') return { ...allCategories, task_done: false };
  throw new Error(`unexpected path ${path}`);
}

function renderScene() {
  return render(<SettingsScene />, { wrapper: ({ children }) => <ToastProvider>{children}</ToastProvider> });
}

beforeEach(() => {
  currentParams = new URLSearchParams();
  request.mockReset();
  mockUpdateUser.mockReset();
  request.mockImplementation(async ({ path }) => routePayload(path));
});

describe('settings contract parsing', () => {
  it('accepts a full profile and rejects a missing name', () => {
    expect(parseMyProfile(profilePayload)).toMatchObject({ id: 'u1', name: 'Ada', role: 'editor', avatar: null });
    const { name: _name, ...withoutName } = profilePayload;
    expect(() => parseMyProfile(withoutName)).toThrow(HttpError);
    expect(() => parseMyProfile({ ...profilePayload, role: 'owner' })).toThrow(/role/);
  });

  it('requires all ten category keys and known channel statuses', () => {
    expect(parseNotificationSettings(notificationPayload()).channels).toEqual([]);
    const incomplete = notificationPayload();
    const { task_done: _removed, ...restCategories } = allCategories;
    expect(() => parseNotificationSettings({
      ...incomplete,
      prefs: { ...incomplete.prefs, categories: restCategories },
    })).toThrow(/task_done/);
    expect(() => parseNotificationSettings({
      ...incomplete,
      channels: [{ ...boundChannel, lastTestStatus: 'maybe' }],
    })).toThrow(/lastTestStatus/);
  });

  it('covers ten categories exactly once across four groups', () => {
    const grouped = NOTIFICATION_GROUPS.flatMap((group) => group.keys);
    expect(grouped.slice().sort()).toEqual([...NOTIFICATION_CATEGORY_KEYS].sort());
    expect(new Set(grouped).size).toBe(NOTIFICATION_CATEGORY_KEYS.length);
  });

  it('derives the five channel badge states without merging seeded and verified', () => {
    expect(channelBadgeState(null)).toBe('unbound');
    expect(channelBadgeState({ ...boundChannel, lastTestStatus: null })).toBe('unverified');
    expect(channelBadgeState({ ...boundChannel, lastTestStatus: 'seeded' })).toBe('seeded');
    expect(channelBadgeState({ ...boundChannel, lastTestStatus: 'ok' })).toBe('verified');
    expect(channelBadgeState({ ...boundChannel, lastTestStatus: 'failed' })).toBe('failed');
  });

  it('prechecks feishu open_id shape and explains degraded test reasons', () => {
    expect(isValidFeishuOpenId('ou_abc123')).toBe(true);
    expect(isValidFeishuOpenId('abc123')).toBe(false);
    expect(testFailureText('notify_disabled')).toContain('关闭');
    expect(testFailureText('something_new')).not.toContain('something_new');
  });

  it('splits the two 409 meanings by backend message', () => {
    const taken = channelErrorCopy(new HttpError('http', 'This Feishu account is already bound to another platform account.', 409, 11000));
    expect(taken.title).toContain('占用');
    const exists = channelErrorCopy(new HttpError('http', 'This channel already has a binding for your account — refresh and try again.', 409, 11000));
    expect(exists.title).toContain('已存在');
  });
});

describe('settings scene', () => {
  it('renders the profile tab with the fetched identity', async () => {
    renderScene();
    expect(screen.getByRole('heading', { name: 'Settings 个人设置' })).toBeInTheDocument();
    await screen.findByText('ada@example.com');
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('编辑者')).toBeInTheDocument();
  });

  it('saves the display name and writes it back to the auth session', async () => {
    renderScene();
    const input = await screen.findByLabelText('显示名');
    fireEvent.change(input, { target: { value: 'Ada Lovelace' } });
    request.mockResolvedValueOnce({ ...profilePayload, name: 'Ada Lovelace' });
    fireEvent.click(screen.getByRole('button', { name: '保存显示名' }));
    await waitFor(() => expect(mockUpdateUser).toHaveBeenCalledWith(expect.objectContaining({ name: 'Ada Lovelace' })));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'PATCH', path: '/users/me', body: { name: 'Ada Lovelace' },
    }));
  });

  it('rejects a short new password before any request is sent', async () => {
    currentParams = new URLSearchParams('tab=security');
    renderScene();
    await screen.findByRole('heading', { name: 'Settings 个人设置' });
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'old-password' } });
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'short' } });
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
    expect(await screen.findByText('新密码至少 8 位。')).toBeInTheDocument();
    expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ path: '/users/me/change-password' }));
  });

  it('disables enabling an unverified channel', async () => {
    currentParams = new URLSearchParams('tab=notifications');
    renderScene();
    const toggle = await screen.findByRole('switch', { name: '开启飞书投递' });
    expect(toggle).toBeDisabled();
    expect(screen.getByText('还差一步：发送测试消息')).toBeInTheDocument();
  });

  it('optimistically updates a category and sends only the changed key', async () => {
    currentParams = new URLSearchParams('tab=notifications');
    renderScene();
    const toggle = await screen.findByRole('switch', { name: '任务完成通知' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'PUT', path: '/notification-settings/me/prefs', body: { notificationCategories: { task_done: false } },
    })));
  });

  it('rolls a category back when the write fails', async () => {
    currentParams = new URLSearchParams('tab=notifications');
    request.mockImplementation(async ({ path }) => {
      if (path === '/notification-settings/me/prefs') throw new HttpError('http', '服务暂时不可用', 500);
      return routePayload(path);
    });
    renderScene();
    const toggle = await screen.findByRole('switch', { name: '任务完成通知' });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });
});
