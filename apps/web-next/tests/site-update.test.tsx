import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SiteUpdate } from '@agent-chamber/shared';
import Shell from '../src/components/Shell';
import { SiteUpdateProvider } from '../src/components/SiteUpdateProvider';
import { LanguageProvider } from '../src/i18n/client';
import en from '../src/i18n/messages/en.json';
import zhCN from '../src/i18n/messages/zh-CN.json';
import ja from '../src/i18n/messages/ja.json';
import ko from '../src/i18n/messages/ko.json';
import { HttpError, httpRequest } from '../src/lib/http';
import { parseSiteUpdate } from '../src/lib/ops-api';
import SiteUpdateControls from '../src/scenes/ops/SiteUpdateControls';
import { ThemeProvider } from '../src/theme/ThemeProvider';
import { ToastProvider } from '../src/ui';
import { deferred } from './auth-fixtures';

jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => mockAuth }));
jest.mock('../src/lib/http', () => ({
  ...jest.requireActual('../src/lib/http'),
  httpRequest: jest.fn(),
}));
jest.mock('../src/components/ExperienceReviewBadge', () => ({ ExperienceReviewBadge: () => null }));
jest.mock('../src/theme/resolve', () => ({ resolveTokenValue: () => 'resolved:bg' }));
jest.mock('next/navigation', () => ({ usePathname: () => mockPathname, useRouter: () => ({}) }));

const request = jest.mocked(httpRequest);
const mockAuth = {
  status: 'authenticated',
  user: { id: 'a1', name: 'Admin', role: 'admin' },
  getAccessToken: () => 'token',
  refreshAccessToken: jest.fn(),
};
let mockPathname = '/';
const version = '2.0.3';
const notes = '<img src=x onerror=alert(1)> **Fix** #123';
const release = {
  version,
  notes,
  url: 'https://github.com/LtyFantasy/agent-chamber/releases/tag/v2.0.3',
};
const update: SiteUpdate = {
  currentVersion: '2.0.2',
  checkedAt: '2026-12-27T02:00:00.000Z',
  comparison: 'newer',
  release,
  host: { state: 'idle', version: null },
};
const texts = zhCN.siteUpdate;
const controls = (
  <SiteUpdateProvider>
    <SiteUpdateControls />
  </SiteUpdateProvider>
);
const shell = () => (
  <ThemeProvider>
    <ToastProvider>
      <Shell>{mockPathname === '/ops' && <SiteUpdateControls />}</Shell>
    </ToastProvider>
  </ThemeProvider>
);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const advance = async (ms = 3_000) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
};

beforeEach(() => {
  localStorage.clear();
  mockAuth.user = { id: 'a1', name: 'Admin', role: 'admin' };
  mockPathname = '/';
  request.mockReset().mockResolvedValue(update);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('shares one authenticated read across navigation modes and defers only this user and version', async () => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const view = render(shell());
  const reminder = /运维监控.*新版本 v2\.0\.3/;
  expect(await screen.findByRole('link', { name: reminder })).toHaveAttribute('href', '/ops');
  click('收起主导航');
  expect(screen.getByRole('link', { name: reminder })).toBeInTheDocument();
  click('打开主导航');
  expect(
    within(screen.getByRole('dialog')).getByRole('link', { name: reminder }),
  ).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  mockPathname = '/ops';
  view.rerender(shell());
  click(texts.review);
  click(texts.later);
  expect(screen.queryByRole('link', { name: reminder })).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ accessToken: 'token', path: '/system/update', method: 'GET' }),
  );
  view.unmount();

  const again = render(shell());
  await screen.findByRole('button', { name: texts.review });
  expect(screen.queryByRole('link', { name: reminder })).toBeNull();
  request.mockResolvedValueOnce({
    ...update,
    release: { ...release, version: '2.0.4', url: release.url.replace('2.0.3', '2.0.4') },
  });
  click(texts.check);
  expect(await screen.findByRole('link', { name: /新版本 v2\.0\.4/ })).toBeInTheDocument();
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: '/system/update/check', method: 'POST' }),
  );
  again.unmount();
  mockAuth.user.id = 'a2';
  render(shell());
  expect(await screen.findByRole('link', { name: reminder })).toBeInTheDocument();
});

it('keeps non-admin sessions out of the update flow', async () => {
  mockAuth.user.role = 'editor';
  render(controls);
  await act(async () => {});
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each(['unknown', 'ahead', 'current'])(
  'allows reading notes but never installs when %s',
  async (comparison) => {
    request.mockResolvedValueOnce({ ...update, comparison });
    render(controls);
    fireEvent.click(await screen.findByRole('button', { name: texts.details }));
    expect(screen.getByText(notes)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /确认升级/ })).toBeNull();
    expect(screen.queryByText(texts.later)).toBeNull();
    expect(screen.queryByText(texts.guide)).toBeNull();
  },
);

it('preserves release text and manual guidance as the language changes without another request', async () => {
  request.mockResolvedValueOnce({ ...update, currentVersion: '2.0.2-dev', host: null });
  const catalogs = { 'zh-CN': zhCN, en, ja, ko };
  const scene = (locale: keyof typeof catalogs) => (
    <LanguageProvider locale={locale} messages={catalogs[locale]}>
      {controls}
    </LanguageProvider>
  );
  const view = render(scene('zh-CN'));
  fireEvent.click(await screen.findByRole('button', { name: texts.details }));
  for (const language of ['zh-CN', 'en', 'ja', 'ko'] as const) {
    const t = catalogs[language].siteUpdate;
    view.rerender(scene(language));
    expect(screen.getByText(notes)).toBeInTheDocument();
    expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
    expect(screen.getByText(t.manual)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: t.release })).toHaveAttribute('href', release.url);
    expect(screen.getByRole('link', { name: t.guide })).toHaveAttribute(
      'href',
      'https://github.com/LtyFantasy/agent-chamber#quick-start-docker-compose',
    );
  }
  expect(request).toHaveBeenCalledTimes(1);
});

it('surfaces GitHub and transport failures separately and retries with a read', async () => {
  request
    .mockResolvedValueOnce({ ...update, comparison: 'unavailable', release: null })
    .mockRejectedValueOnce(new HttpError('network', 'offline'));
  render(controls);
  expect(await screen.findByText(texts.unavailable)).toBeInTheDocument();
  click(texts.check);
  expect(await screen.findByText(texts.readFailed)).toBeInTheDocument();
  click('重试');
  expect(await screen.findByRole('button', { name: texts.review })).toBeEnabled();
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'GET' }));
});

it('locks the reviewed version, ignores duplicate clicks, and polls through restarts without replaying the write', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const start = deferred<SiteUpdate>();
  request
    .mockResolvedValueOnce(update)
    .mockReturnValueOnce(start.promise)
    .mockRejectedValueOnce(new HttpError('network', 'offline'))
    .mockResolvedValueOnce({ ...update, host: null })
    .mockResolvedValueOnce({ ...update, host: { state: 'verifying', version } })
    .mockResolvedValueOnce({ ...update, host: { state: 'failed', version } });
  render(controls);
  await advance(0);
  click(texts.review);
  click('取消');
  expect(request).toHaveBeenCalledTimes(1);
  click(texts.review);
  const button = screen.getByRole('button', { name: '确认升级至 v2.0.3' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: 'POST', body: { version }, path: '/system/update' }),
  );
  await act(async () => {
    start.resolve({ ...update, host: { state: 'backup', version } });
  });
  expect(screen.getByText(/备份数据/)).toBeInTheDocument();
  await advance();
  expect(screen.getByText(texts.reconnecting)).toBeInTheDocument();
  await advance();
  expect(screen.getByText(texts.reconnecting)).toBeInTheDocument();
  expect(screen.queryByText(texts.review)).toBeNull();
  await advance();
  expect(screen.getByText(/检查 v2.0.3 服务状态/)).toBeInTheDocument();
  await advance();
  expect(screen.getByText(/上次升级至 v2.0.3 失败/)).toBeInTheDocument();
  expect(screen.getByText(texts.guide)).toBeInTheDocument();
  await advance();
  expect(request.mock.calls.map(([call]) => call.method)).toEqual([
    'GET',
    'POST',
    'GET',
    'GET',
    'GET',
    'GET',
  ]);
});

it('reconciles a stale confirmation with GET and requires a fresh check', async () => {
  request
    .mockResolvedValueOnce(update)
    .mockRejectedValueOnce(new HttpError('http', 'conflict', 409));
  render(controls);
  fireEvent.click(await screen.findByRole('button', { name: texts.review }));
  click('确认升级至 v2.0.3');
  expect(await screen.findByText(texts.conflict)).toBeInTheDocument();
  expect(screen.queryByText(texts.review)).toBeNull();
  expect(request.mock.calls.map(([call]) => call.method)).toEqual(['GET', 'POST', 'GET']);
});

it('stops uncertain submissions after a bounded wait and offers a read-only retry', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  request.mockResolvedValueOnce(update).mockRejectedValue(new HttpError('http', 'offline', 503));
  render(controls);
  await advance(0);
  click(texts.review);
  click('确认升级至 v2.0.3');
  await advance(0);
  expect(screen.getByText(texts.reconnecting)).toBeInTheDocument();
  await advance(90_000);
  expect(screen.getByText(texts.unconfirmed)).toBeInTheDocument();
  request.mockResolvedValueOnce({
    ...update,
    currentVersion: version,
    comparison: 'current',
    host: { state: 'succeeded', version },
  });
  click('重试');
  await advance(0);
  expect(screen.getByText('已成功升级至 v2.0.3')).toBeInTheDocument();
  expect(request.mock.calls.map(([call]) => call.method)).toEqual(['GET', 'POST', 'GET', 'GET']);
});

it('rejects malformed versions, states, dates and untrusted release links', () => {
  for (const invalid of [
    { checkedAt: 'bad' },
    { comparison: 'older' },
    { release: null },
    { release: { ...release, url: 'javascript:alert(1)' } },
    { release: { ...release, version: '2.0.3-rc', url: release.url + '-rc' } },
    { host: { state: 'building', version: null } },
    { host: { state: 'other', version } },
  ]) {
    expect(() => parseSiteUpdate({ ...update, ...invalid })).toThrow(HttpError);
  }
});
