import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AuthFrame from '../src/components/auth/AuthFrame';
import { useAuth, type AuthStatus, type AnonymousReason } from '../src/components/auth/AuthProvider';

const replace = jest.fn();
const retryRestore = jest.fn();
let pathname = '/topics/t1';
let authState: { status: AuthStatus; anonymousReason: AnonymousReason; recoveryError: string | null; user: unknown };

jest.mock('next/navigation', () => ({ usePathname: () => pathname, useRouter: () => ({ replace }) }));
jest.mock('../src/components/Shell', () => ({ __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div data-testid="shell">{children}</div> }));
jest.mock('../src/components/auth/AuthProvider', () => ({
  useAuth: () => ({ ...authState, retryRestore, login: jest.fn(), logout: jest.fn() }),
}));

beforeEach(() => {
  replace.mockClear(); retryRestore.mockClear();
  pathname = '/topics/t1';
  authState = { status: 'anonymous', anonymousReason: 'initial', recoveryError: null, user: null };
  window.history.replaceState({}, '', '/topics/t1?tab=activity#message-2');
});

it('protects a deep link with the complete path/query/hash in next', async () => {
  render(<AuthFrame><h1>Topic</h1></AuthFrame>);
  await waitFor(() => expect(replace).toHaveBeenCalledWith(`/login?next=${encodeURIComponent('/topics/t1?tab=activity#message-2')}`));
  expect(screen.queryByTestId('shell')).toBeNull();
});

it('returns a signed-out device pairing link to the exact remote request after login', async () => {
  pathname = '/remote';
  const hash = '#connect=854aa051-0e3e-49d0-8abd-e642f0753572';
  const target = pathname + hash;
  window.history.replaceState({}, '', target);
  render(<AuthFrame><h1>Remote</h1></AuthFrame>);
  await waitFor(() => expect(replace).toHaveBeenCalledWith(`/login?next=%2Fremote${hash}`));
  expect(screen.queryByText('Remote')).toBeNull();
});

it('renders Shell only after authentication', () => {
  authState = { status: 'authenticated', anonymousReason: 'initial', recoveryError: null, user: { id: 'u1' } };
  render(<AuthFrame><h1>Overview</h1></AuthFrame>);
  expect(screen.getByTestId('shell')).toHaveTextContent('Overview');
  expect(replace).not.toHaveBeenCalled();
});

it('shows a real recovery retry on transient restoration failure', () => {
  authState = { status: 'recovery-error', anonymousReason: 'initial', recoveryError: '网络中断', user: null };
  render(<AuthFrame><h1>Hidden</h1></AuthFrame>);
  fireEvent.click(screen.getByRole('button', { name: '重新验证会话' }));
  expect(retryRestore).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Hidden')).toBeNull();
  expect(screen.getByText(/本地凭据已保留/)).toHaveClass('text-mute-strong');
});

it('logout and cross-tab exit return to plain /login without preserving a deep link', async () => {
  authState = { status: 'anonymous', anonymousReason: 'logout', recoveryError: null, user: null };
  const view = render(<AuthFrame><h1>Hidden</h1></AuthFrame>);
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'));
  authState.anonymousReason = 'external';
  view.rerender(<AuthFrame><h1>Hidden</h1></AuthFrame>);
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(2));
});

it('login remains public and its success timeline is not redirected by AuthFrame', () => {
  pathname = '/login';
  window.history.replaceState({}, '', '/login');
  authState = { status: 'authenticated', anonymousReason: 'initial', recoveryError: null, user: { id: 'u1' } };
  render(<AuthFrame><h1>Login scene owns navigation</h1></AuthFrame>);
  expect(screen.getByRole('heading', { name: 'Login scene owns navigation' })).toBeInTheDocument();
  expect(replace).not.toHaveBeenCalled();
});

it('preserves a dirty workspace across profile sync and retry, but isolates roles and subjects', () => {
  authState = { status: 'authenticated', anonymousReason: 'initial', recoveryError: null, user: { id: 'a', role: 'admin' } };
  const scene = () => <AuthFrame><textarea aria-label="草稿" /></AuthFrame>;
  const view = render(scene());
  const draft = screen.getByLabelText('草稿');
  fireEvent.change(draft, { target: { value: '未保存' } });
  authState = { ...authState, recoveryError: '离线' };
  view.rerender(scene());
  fireEvent.click(screen.getByRole('button', { name: '重新验证会话' }));
  expect(retryRestore).toHaveBeenCalledTimes(1);
  authState = { ...authState, recoveryError: null, user: { id: 'a', name: '新名字', role: 'admin' } };
  view.rerender(scene());
  expect(screen.getByLabelText('草稿')).toBe(draft);
  expect(draft).toHaveValue('未保存');
  authState.user = { id: 'a', role: 'editor' };
  view.rerender(scene());
  expect(screen.getByLabelText('草稿')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('草稿'), { target: { value: '编辑者草稿' } });
  authState.user = { id: 'b', role: 'editor' };
  view.rerender(scene());
  expect(screen.getByLabelText('草稿')).toHaveValue('');
});
