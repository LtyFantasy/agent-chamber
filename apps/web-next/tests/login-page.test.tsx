import React from 'react';
import { act, fireEvent, render as renderPage, screen } from '@testing-library/react';
import { ToastProvider } from '../src/ui';
import { LanguageProvider } from '../src/i18n/client';
import english from '../src/i18n/messages/en.json';
import chinese from '../src/i18n/messages/zh-CN.json';
import { loginFlights } from '../src/ui/login-flight';
import LoginPage from '../src/scenes/LoginPage';
import { AuthApiError } from '../src/lib/auth-api';
import { authResponse, deferred, testUser } from './auth-fixtures';

const render = (page: React.ReactElement) => renderPage(page, { wrapper: ToastProvider });
const replace = jest.fn();
const router = { replace };
const login = jest.fn();
let reduced = true;
let authenticated = false;

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({ status: authenticated ? 'authenticated' : 'anonymous', user: authenticated ? testUser : null, login }),
}));
jest.mock('../src/ui/Background', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/ui/MeshScene', () => ({ __esModule: true, default: () => <div data-testid="space-layer" /> }));
jest.mock('../src/theme/resolve', () => ({
  // Real computed styles normalize these declarations to seconds; keep the regression input visible.
  resolveDuration: jest.fn((token: string) => {
    const value = ({
      '--duration-login-intro': '1.5s', '--duration-login-error': '.28s', '--duration-login-success': '1.2s',
      '--duration-login-boot': '1s', '--duration-login-exit': '.3s', '--duration-login-reduced': '.5s',
    })[token] ?? '1ms';
    return Number.parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
  }),
}));

function fill(email = testUser.email, password = 'secret') {
  fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: password } });
}
function submit() { fireEvent.click(screen.getByRole('button', { name: '登录' })); }

beforeEach(() => {
  jest.useFakeTimers();
  replace.mockClear(); login.mockReset();
  reduced = true; authenticated = false;
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: reduced, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  Object.defineProperty(window, 'requestAnimationFrame', { writable: true, value: jest.fn(() => 1) });
  Object.defineProperty(window, 'cancelAnimationFrame', { writable: true, value: jest.fn() });
});
afterEach(() => jest.useRealTimers());

it('shows the spatial field and keeps the glass form usable from the first intro frame', () => {
  reduced = false;
  render(<LoginPage next={null} />);
  expect(screen.getByTestId('space-layer')).toBeInTheDocument();
  expect(screen.getByLabelText('邮箱')).toBeEnabled();
  expect(screen.getByLabelText('密码')).toBeEnabled();
  expect(screen.queryByRole('button', { name: '跳过入场动画' })).toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it('centers one product heading and keeps account guidance legible without demo copy', () => {
  render(<LoginPage next={null} />);
  const brand = screen.getByRole('heading', { level: 1, name: 'Agent Chamber' });
  const header = brand.closest('header');
  expect(header).toHaveClass('items-center', 'text-center');
  expect(header?.querySelector('[data-login-mark]')).toHaveAttribute('aria-hidden', 'true');
  expect(document.querySelectorAll('[data-login-mark]')).toHaveLength(1);
  expect(screen.queryByText(/接入协作现场|人类是导演|REAL AUTH|ACCESS.NODE|AUTHENTICATED BY PLATFORM/)).toBeNull();
  const form = screen.getByRole('button', { name: '登录' }).closest('form');
  expect(form).toHaveClass('[&_input]:scroll-my-4', '[&_button]:scroll-my-4', '[&_label]:text-ink2');
  expect(screen.getByText(/如需开通账号，请联系管理员/)).toHaveClass('text-ink2');
});

it('sweeps only the focused field during a typing burst and clears it on blur', () => {
  reduced = false;
  render(<LoginPage next={null} />);
  const email = screen.getByLabelText('邮箱');
  const password = screen.getByLabelText('密码');
  const frame = email.closest('.login-entry');
  expect(document.querySelector('.login-feedback')).toHaveAttribute('aria-hidden', 'true');
  expect(email).toHaveAttribute('autocomplete', 'username');
  expect(password).toHaveAttribute('autocomplete', 'current-password');
  email.focus();
  fireEvent.input(email, { target: { value: 'a' } });
  fireEvent.input(email, { target: { value: 'ab' } });
  expect(frame).toHaveAttribute('data-writing', '');
  expect(password.closest('.login-entry')).not.toHaveAttribute('data-writing');
  password.focus();
  expect(frame).not.toHaveAttribute('data-writing');
  expect(screen.getByRole('button', { name: '登录' })).toBeEnabled();
  expect(login).not.toHaveBeenCalled();
});

it('does not arm the input animation with reduced motion', () => {
  render(<LoginPage next={null} />);
  const email = screen.getByLabelText('邮箱');
  email.focus();
  fireEvent.input(email, { target: { value: 'a' } });
  expect(email.closest('.login-entry')).not.toHaveAttribute('data-writing');
});

it('uses native email/required validation and toggles password visibility without submitting', () => {
  render(<LoginPage next={null} />);
  fill('not-an-email', 'secret');
  submit();
  expect(login).not.toHaveBeenCalled();
  const password = screen.getByLabelText('密码');
  fireEvent.click(screen.getByRole('button', { name: '显示密码' }));
  expect(password).toHaveAttribute('type', 'text');
  fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }));
  expect(password).toHaveAttribute('type', 'password');
  expect(login).not.toHaveBeenCalled();
});

it.each([
  [new AuthApiError('http', 'bad', 401, 1008), '邮箱或密码不正确'],
  [new AuthApiError('http', 'disabled', 401, 1001), '账号已停用'],
  [new AuthApiError('http', 'limited', 429, 429), '一分钟后重试'],
  [new AuthApiError('network', 'offline'), '无法连接'],
  [new AuthApiError('http', 'down', 500), '暂时不可用'],
  [new AuthApiError('invalid-response', 'bad payload'), '无法识别'],
])('real failure shows and focuses $kind guidance without success or navigation', async (failure, message) => {
  login.mockRejectedValue(failure);
  render(<LoginPage next="/boards" />);
  fill();
  await act(async () => { submit(); await Promise.resolve(); });
  const alert = screen.getByRole('alert');
  expect(document.querySelector('.login-feedback path')).toBeNull();
  expect(alert).toHaveTextContent(message as string);
  expect(alert).toHaveFocus();
  expect(screen.getByLabelText('邮箱')).toHaveValue(testUser.email);
  expect(screen.getByLabelText('密码')).toHaveValue('secret');
  expect(screen.queryByText(/登录成功，正在进入工作台/)).toBeNull();
  expect(document.querySelector('[data-login-orbit]')).toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it('updates an existing failure without losing a draft or retrying the request', async () => {
  login.mockRejectedValue(new AuthApiError('http', 'denied', 401));
  const view = render(<LanguageProvider locale="zh-CN" messages={chinese}><LoginPage next="/boards" /></LanguageProvider>);
  fill();
  await act(async () => { submit(); await Promise.resolve(); });
  expect(screen.getByRole('alert')).toHaveTextContent(chinese.api.invalidCredentials);
  view.rerender(<LanguageProvider locale="en" messages={english}><LoginPage next="/boards" /></LanguageProvider>);
  expect(screen.getByRole('alert')).toHaveTextContent(english.api.invalidCredentials);
  expect(screen.getByLabelText(english.common.email)).toHaveValue(testUser.email);
  expect(screen.getByLabelText(english.login.password)).toHaveValue('secret');
  expect(login).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
});

it('de-duplicates submission and does not show success until a deferred valid response arrives', async () => {
  const pending = deferred<{ response: ReturnType<typeof authResponse>; persisted: boolean }>();
  login.mockReturnValue(pending.promise);
  render(<LoginPage next="/boards/b1?tab=tasks#top" />);
  fill();
  submit();
  fireEvent.submit(document.querySelector('form')!);
  expect(login).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status')).toHaveTextContent('正在向 Chamber 验证凭据');
  expect(document.querySelectorAll('.login-feedback path')).toHaveLength(2);
  expect(screen.queryByText(/登录成功，正在进入工作台/)).toBeNull();
  expect(document.querySelector('[data-login-orbit]')).toBeNull();
  expect(replace).not.toHaveBeenCalled();
  await act(async () => { pending.resolve({ response: authResponse(), persisted: true }); await pending.promise; });
  expect(screen.getByRole('status')).toHaveTextContent('登录成功，正在进入工作台');
  expect(document.querySelector('.login-feedback')).toBeNull();
  expect(screen.queryByLabelText('邮箱')).toBeNull();
  expect(document.querySelector('[data-login-orbit]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '跳过成功动画' }));
  fireEvent.click(screen.getByRole('button', { name: '跳过成功动画' }));
  expect(replace).toHaveBeenCalledTimes(1);
  expect(replace).toHaveBeenCalledWith('/boards/b1?tab=tasks#top');
});

it('a deferred login resolved after unmount cannot show success or navigate', async () => {
  const pending = deferred<{ response: ReturnType<typeof authResponse>; persisted: boolean }>();
  login.mockReturnValue(pending.promise);
  const view = render(<LoginPage next="/" />);
  fill(); submit();
  view.unmount();
  await act(async () => { pending.resolve({ response: authResponse(), persisted: true }); await pending.promise; });
  expect(replace).not.toHaveBeenCalled();
});

it('only resumes a pairing fragment on the remote route', () => {
  const hash = '#connect=854aa051-0e3e-49d0-8abd-e642f0753572';
  window.history.replaceState({}, '', '/login?next=%2Fremote' + hash);
  authenticated = true;
  try {
    render(<LoginPage next="/remote" />);
    expect(replace).toHaveBeenCalledWith('/remote' + hash);
  } finally {
    window.history.replaceState({}, '', '/');
  }
});

it('an already authenticated visitor goes directly to a safe next without replaying intro', () => {
  authenticated = true;
  render(<LoginPage next="//evil.example" />);
  expect(replace).toHaveBeenCalledWith('/');
  expect(screen.queryByRole('button', { name: '跳过入场动画' })).toBeNull();
});

it('success keeps one clock and one status for the two-sided orbit, turn and exit', async () => {
  reduced = false;
  let frame: ((time: number) => void) | undefined;
  (window.requestAnimationFrame as jest.Mock).mockImplementation((callback) => { frame = callback; return 1; });
  login.mockResolvedValue({ response: authResponse(), persisted: true });
  render(<LoginPage next={null} />);
  fill();
  await act(async () => { submit(); await Promise.resolve(); });
  expect(screen.getByRole('status')).toHaveTextContent('登录成功，正在进入工作台');
  const page = document.querySelector('main')!;
  const mesh = screen.getByTestId('space-layer');
  expect(mesh.previousElementSibling).toHaveAttribute('data-login-orbit', 'back');
  expect(document.querySelector('[data-login-orbit="front"]')).toHaveAttribute('aria-hidden', 'true');
  expect(document.querySelector('[data-login-static-mark]')).toBeInTheDocument();
  expect(page.querySelector('form')).toHaveAttribute('inert');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(loginFlights.get(page)?.travel).toBe(0);
  await act(async () => { jest.advanceTimersByTime(1200); frame?.(performance.now()); });
  expect(page).toHaveAttribute('data-login-phase', 'boot');
  expect(page.querySelector('form')).toBeNull();
  expect(loginFlights.get(page)?.travel).toBe(1);
  expect(loginFlights.get(page)?.away).toBe(1);
  expect(screen.queryByText('CORE INTERFACE')).toBeNull();
  expect(page.style.getPropertyValue('--login-letter-6')).toBe('1.0000');
  expect(replace).not.toHaveBeenCalled();
  await act(async () => { jest.advanceTimersByTime(1000); frame?.(performance.now()); });
  expect(page).toHaveAttribute('data-login-phase', 'exit');
  expect(loginFlights.get(page)?.back).toBe(1);
  expect(screen.getAllByRole('status')).toHaveLength(1);
  expect(screen.getByTestId('space-layer')).toBe(mesh);
  expect(replace).not.toHaveBeenCalled();
  await act(async () => { jest.advanceTimersByTime(300); frame?.(performance.now()); });
  expect(replace).toHaveBeenCalledWith('/');
});

it('reports storage denial without erasing a real successful login', async () => {
  login.mockResolvedValue({ response: authResponse(), persisted: false });
  render(<LoginPage next={null} />);
  fill();
  await act(async () => { submit(); await Promise.resolve(); });
  expect(screen.getByRole('status')).toHaveTextContent('登录成功，正在进入工作台');
  expect(screen.getByRole('alert')).toHaveTextContent('浏览器无法保存会话');
});
