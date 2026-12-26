import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Shell from '../src/components/Shell';
import { testUser } from './auth-fixtures';
import { ThemeProvider } from '../src/theme/ThemeProvider';
import { THEME_STORAGE_KEY } from '../src/theme/themes';
import {
  SHELL_SEARCH_NAVIGATE_EVENT, useShellSearchInputRegistration, type ShellSearchNavigateDetail,
} from '../src/components/shell-search-context';

let mockPathname = '/boards/b1';
const replace = jest.fn();
const push = jest.fn();
const logout = jest.fn();
const toast = jest.fn();

jest.mock('next/navigation', () => ({ usePathname: () => mockPathname, useRouter: () => ({ replace, push }) }));
jest.mock('../src/components/auth/AuthProvider', () => ({ useAuth: () => ({ user: testUser, logout }) }));
jest.mock('../src/ui', () => ({ ...jest.requireActual('../src/ui'), useToast: () => ({ toast }) }));
jest.mock('../src/theme/resolve', () => ({ resolveTokenValue: jest.fn(() => 'resolved:bg') }));

function renderShell(children: React.ReactNode = <h1>Board</h1>) {
  return render(<ThemeProvider><Shell>{children}</Shell></ThemeProvider>);
}

it('keeps the remote timeline free of scans and returns footer space to the workspace at every width', () => {
  mockPathname = '/remote';
  renderShell();
  expect(screen.getByRole('main')).not.toHaveClass('scan-overlay');
  expect(screen.queryByRole('contentinfo')).toBeNull();
  expect(screen.queryByText(/业务场景持续迁移/)).toBeNull();
});

function GlobalSearchInput() {
  const register = useShellSearchInputRegistration();
  return <input ref={register} data-global-search-input="true" aria-label="测试全局搜索" defaultValue="port" />;
}

function useDesktopKeyboard() {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
}

beforeEach(() => {
  mockPathname = '/boards/b1';
  localStorage.clear();
  document.documentElement.dataset.theme = 'animus';
  document.documentElement.dataset.mode = 'light';
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  replace.mockClear(); push.mockClear(); logout.mockReset().mockResolvedValue({ remoteRevoked: true }); toast.mockClear();
});
afterEach(() => jest.restoreAllMocks());

/** Semantic mobile navigation trigger replaces the retired business-profile trigger test. */
it('opens the accessible Drawer from its named trigger and restores focus on Esc', async () => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const user = userEvent.setup();
  renderShell(<h1>占位内容</h1>);
  expect(screen.getAllByRole('link', { name: '项目看板' })[0]).toHaveAttribute('aria-current', 'page');
  const trigger = screen.getByRole('button', { name: '打开主导航' });
  trigger.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('dialog', { name: '主导航' })).toBeInTheDocument();
  const menus = screen.getAllByRole('navigation', { name: '主导航' });
  expect(menus).toHaveLength(2);
  for (const menu of menus) {
    const links = Array.from(menu.querySelectorAll(':scope > div > a'));
    expect(links.map((link) => link.getAttribute('href')).filter((href) => href !== '/memory')).toEqual([
      '/', '/topics', '/remote', '/boards', '/docs', '/experiences', '/search', '/ops', '/logs', '/users', '/settings',
    ]);
    expect(links[2]).toHaveTextContent(/^远程会话$/);
  }
  expect(screen.getAllByRole('link', { name: /远程会话/ }).map((link) => link.getAttribute('href'))).toEqual(['/remote', '/remote']);
  expect(screen.queryByRole('link', { name: /组件预览/ })).toBeNull();
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  jest.restoreAllMocks();
});

it('identifies the direct component catalog without a menu link or a navigation number', () => {
  mockPathname = '/ui';
  renderShell();
  expect(screen.getByText('当前页面：组件预览')).toBeInTheDocument();
  expect(screen.queryByRole('contentinfo')).toBeNull();
  expect(screen.queryByText('404 · UNKNOWN')).toBeNull();
  expect(document.querySelector('nav a[href="/ui"]')).toBeNull();
  expect(document.querySelector('nav [aria-current="page"]')).toBeNull();
});

it('announces and displays an unknown pathname instead of falling back to Overview', () => {
  mockPathname = '/definitely-unknown';
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  renderShell(<h1>404 内容</h1>);
  expect(screen.getByText('当前页面：未知页面（404）')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '404 内容' })).toBeInTheDocument();
  expect(screen.queryByText(/Overview · 01/)).toBeNull();
  expect(screen.queryByText('当前页面：数据总览')).toBeNull();
  jest.restoreAllMocks();
});

it('keeps the desktop sidebar scrollable through the final link and reveals deep links without taking focus', () => {
  useDesktopKeyboard();
  mockPathname = '/settings';
  const original = HTMLElement.prototype.scrollIntoView;
  const scroll = jest.fn();
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    renderShell();
    const sidebar = screen.getByRole('complementary', { name: '工作台侧栏' });
    const settings = screen.getByRole('link', { name: /个人设置/ });
    expect(sidebar).toHaveClass('min-h-0', 'overflow-y-auto', 'overscroll-y-contain', 'scroll-py-2');
    expect(sidebar).toContainElement(screen.getByRole('link', { name: /远程会话/ }));
    expect(screen.queryByRole('link', { name: /组件预览/ })).toBeNull();
    expect(sidebar).not.toHaveTextContent(testUser.name);
    expect(sidebar).not.toContainElement(screen.getByRole('main'));
    expect(settings).toHaveAttribute('aria-current', 'page');
    expect(scroll.mock.contexts).toContain(settings);
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    expect(settings).not.toHaveFocus();
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
  }
});

it('remembers the desktop rail without changing the active route, content or drawer', async () => {
  useDesktopKeyboard();
  const user = userEvent.setup();
  const view = renderShell(<input aria-label="草稿" defaultValue="保留我" />);
  const toggle = screen.getByRole('button', { name: '收起主导航' });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(toggle).toHaveAttribute('aria-controls', 'desktop-navigation');
  const main = screen.getByRole('main');
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(toggle).toHaveFocus();
  expect(screen.getByRole('main')).toBe(main);
  expect(screen.getByLabelText('草稿')).toHaveValue('保留我');
  expect(push).not.toHaveBeenCalled();
  view.unmount();

  renderShell();
  const expand = screen.getByRole('button', { name: '展开主导航' });
  const board = screen.getByRole('link', { name: /项目看板/ });
  expect(board).toHaveAttribute('aria-current', 'page');
  expect(board.querySelector('.sr-only')).toHaveTextContent('项目看板');
  // jsdom has no layout. Give the hint a visible row, then scroll it out of view.
  const sidebar = screen.getByRole('complementary', { name: '工作台侧栏' });
  jest.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({ top: 68, bottom: 568 } as DOMRect);
  const row = jest.spyOn(board.parentElement!, 'getBoundingClientRect').mockReturnValue({ top: 200, bottom: 248, height: 48, right: 68 } as DOMRect);
  await user.hover(board);
  expect(screen.getAllByText('项目看板')).toHaveLength(2);
  await user.keyboard('{Escape}');
  expect(screen.getAllByText('项目看板')).toHaveLength(1);
  await user.unhover(board);
  await user.hover(board);
  row.mockReturnValue({ top: 0, bottom: 48 } as DOMRect);
  fireEvent.scroll(sidebar);
  expect(screen.getAllByText('项目看板')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '打开主导航' }));
  const drawer = within(screen.getByRole('dialog', { name: '主导航' }));
  expect(drawer.getByRole('link', { name: /项目看板/ }).querySelector('.sr-only')).toBeNull();
  expect(drawer.queryByRole('button', { name: /展开主导航|收起主导航/ })).toBeNull();
  await user.keyboard('{Escape}');
  await user.click(expand);
  expect(screen.getByRole('button', { name: '收起主导航' })).toHaveAttribute('aria-expanded', 'true');
});

it('keeps navigation usable if the browser blocks saved preferences', () => {
  useDesktopKeyboard();
  renderShell();
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
  fireEvent.click(screen.getByRole('button', { name: '收起主导航' }));
  expect(screen.getByRole('button', { name: '展开主导航' })).toBeEnabled();
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('本次切换仍然有效'), 'warning');
});

it('keeps functional navigation and session copy readable while decoration stays mute', () => {
  renderShell();
  // 导航辨识与会话状态属于功能文字。
  expect(screen.getByRole('link', { name: '项目看板' })).toHaveClass('text-ink');
  expect(screen.getByRole('link', { name: '个人设置' })).toHaveClass('min-h-11', 'text-ink2');
  expect(screen.queryByText(/真实认证已接入|业务场景持续迁移|Authenticated Session/)).toBeNull();
  expect(screen.queryByRole('contentinfo')).toBeNull();
  expect(screen.getAllByText(testUser.name)).toHaveLength(1);
  // No repeated translations or sequence numbers in the visible menu or accessible names.
  expect(screen.queryByText(/Navigation|Boards|SEQUENCE/)).toBeNull();
  expect(screen.queryByText('04')).toBeNull();
  expect(screen.getByText('当前页面：项目看板')).toBeInTheDocument();
});

it('shows the verified user and performs real logout with navigation', async () => {
  renderShell();
  expect(screen.getAllByText(testUser.name).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  expect(replace).toHaveBeenCalledWith('/login');
  expect(toast).not.toHaveBeenCalled();
});

it('warns when local exit succeeded but remote revocation was not confirmed', async () => {
  logout.mockResolvedValue({ remoteRevoked: false, message: '远端撤销未确认' });
  renderShell();
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith('远端撤销未确认', 'warning'));
  expect(replace).toHaveBeenCalledWith('/login');
});

it.each(['/docs', '/docs/s1', '/docs/s1/d1'])('keeps the archive canvas clear of the decorative scan at %s', (pathname) => {
  mockPathname = pathname;
  renderShell(<h1>阅读</h1>);
  expect(screen.getByRole('main')).not.toHaveClass('scan-overlay');
});

it('offers a mobile-visible theme radio group with arrows, Home/End, live preview and Escape focus return', async () => {
  const user = userEvent.setup();
  renderShell();
  const trigger = screen.getByRole('button', { name: '切换界面主题' });
  expect(trigger).not.toHaveClass('hidden');
  await user.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const group = screen.getByRole('radiogroup', { name: '界面主题' });
  expect(group.querySelectorAll('[role="radio"]')).toHaveLength(5);
  const animus = screen.getByRole('radio', { name: /青屿/ });
  animus.focus();
  fireEvent.keyDown(animus, { key: 'End' });
  const iris = screen.getByRole('radio', { name: /紫晶/ });
  expect(iris).toHaveFocus();
  expect(iris).toHaveAttribute('aria-checked', 'true');
  expect(group).toBeInTheDocument();
  expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('iris');
  expect(document.documentElement).toHaveAttribute('data-theme', 'iris');
  fireEvent.keyDown(iris, { key: 'Home' });
  expect(screen.getByRole('radio', { name: /青屿/ })).toHaveAttribute('aria-checked', 'true');
  fireEvent.keyDown(screen.getByRole('radio', { name: /青屿/ }), { key: 'ArrowLeft' });
  expect(screen.getByRole('radio', { name: /紫晶/ })).toHaveAttribute('aria-checked', 'true');
  fireEvent.keyDown(iris, { key: 'Escape' });
  expect(screen.queryByRole('radiogroup')).toBeNull();
  expect(trigger).toHaveFocus();
});

it('focuses the current radio on open and handles immediate document Escape with focus return', async () => {
  const user = userEvent.setup();
  renderShell();
  const trigger = screen.getByRole('button', { name: '切换界面主题' });
  await user.click(trigger);
  expect(screen.getByRole('radio', { name: /青屿/ })).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('radiogroup')).toBeNull();
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('keeps switching and explains session-only behavior when local storage fails', async () => {
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  const user = userEvent.setup();
  renderShell();
  await user.click(screen.getByRole('button', { name: '切换界面主题' }));
  await user.click(screen.getByRole('radio', { name: /黑曜/ }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'obsidian');
  expect(screen.getByRole('radiogroup')).toBeInTheDocument();
  expect(screen.getByText('本地存储不可用，主题仅在本次打开期间有效。')).toBeInTheDocument();
});

it('closes the theme panel on an outside pointer and retains all real Token previews', async () => {
  const user = userEvent.setup();
  renderShell();
  await user.click(screen.getByRole('button', { name: '切换界面主题' }));
  expect(document.querySelectorAll('[data-theme-preview]')).toHaveLength(5);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('radiogroup')).toBeNull();
});

it('keeps the desktop search link visually aligned with the theme button', () => {
  renderShell();
  const search = screen.getByRole('link', { name: '前往全局搜索' });
  const theme = screen.getByRole('button', { name: '切换界面主题' });
  expect(search).toHaveAttribute('href', '/search');
  expect(search).toHaveClass('hidden', 'sm:grid', 'sm:w-8', 'sm:h-8');
  // Search alone hides on small screens. The frame and hover styles should stay identical.
  expect(Array.from(search.classList).filter(c => c !== 'hidden' && c !== 'sm:grid').sort())
    .toEqual(Array.from(theme.classList).filter(c => c !== 'grid').sort());
});

describe('global search keyboard shortcut', () => {
  it('advertises the shortcut and selects the global input without hijacking its editable event', () => {
    useDesktopKeyboard();
    mockPathname = '/search';
    renderShell(<GlobalSearchInput />);
    expect(screen.getByRole('link', { name: '前往全局搜索' })).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
    expect(screen.getByRole('link', { name: '前往全局搜索' })).toHaveAttribute('title', '全局搜索（Ctrl/Cmd+K）');
    const input = screen.getByRole('textbox', { name: '测试全局搜索' }) as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(4);
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    <input key="input" aria-label="普通输入" />,
    <textarea key="textarea" aria-label="普通多行" />,
    <select key="select" aria-label="普通选择" />,
    <div key="editable" contentEditable aria-label="普通富文本" />,
  ])('does not hijack another editable control', (editable) => {
    useDesktopKeyboard();
    renderShell(editable);
    const label = editable.props['aria-label'];
    const control = screen.getByLabelText(label);
    control.focus();
    fireEvent.keyDown(control, { key: 'k', ctrlKey: true });
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    { key: 'k', ctrlKey: true, altKey: true },
    { key: 'k', ctrlKey: true, shiftKey: true },
    { key: 'k', ctrlKey: true, repeat: true },
    { key: 'k', ctrlKey: true, isComposing: true },
    { key: 'k', altKey: false },
  ])('ignores modifier, repeat, IME and unmodified boundary %p', (event) => {
    useDesktopKeyboard();
    renderShell();
    fireEvent.keyDown(document, event);
    expect(push).not.toHaveBeenCalled();
  });

  it('ignores prevented events and any mounted dialog or aria-modal surface', () => {
    useDesktopKeyboard();
    const view = renderShell(<div role="dialog" aria-label="阻断快捷键">Dialog</div>);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(push).not.toHaveBeenCalled();
    view.unmount();
    renderShell();
    const prevented = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    prevented.preventDefault();
    document.dispatchEvent(prevented);
    expect(push).not.toHaveBeenCalled();
  });

  it('pushes once from another route then focuses through the Shell ref after pathname commit', () => {
    useDesktopKeyboard();
    const view = renderShell();
    fireEvent.keyDown(document, { key: 'K', metaKey: true });
    expect(push).toHaveBeenCalledWith('/search');
    mockPathname = '/search';
    view.rerender(<ThemeProvider><Shell><GlobalSearchInput /></Shell></ThemeProvider>);
    const input = screen.getByRole('textbox', { name: '测试全局搜索' });
    expect(input).toHaveFocus();
    (input as HTMLInputElement).blur();
    view.rerender(<ThemeProvider><Shell><GlobalSearchInput /></Shell></ThemeProvider>);
    expect(input).not.toHaveFocus();
  });

  it('keeps mobile navigation but never auto-focuses below sm', () => {
    (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
    const view = renderShell();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(push).toHaveBeenCalledWith('/search');
    mockPathname = '/search';
    view.rerender(<ThemeProvider><Shell><GlobalSearchInput /></Shell></ThemeProvider>);
    expect(screen.getByRole('textbox', { name: '测试全局搜索' })).not.toHaveFocus();
    expect(screen.getAllByRole('link', { name: '全局搜索' }).length).toBeGreaterThan(0);
  });
});


it('defers a prevented search navigation and proceeds only once with focus', () => {
  useDesktopKeyboard();
  let detail: ShellSearchNavigateDetail | undefined;
  const negotiate = (event: Event) => {
    event.preventDefault();
    detail = (event as CustomEvent<ShellSearchNavigateDetail>).detail;
  };
  document.addEventListener(SHELL_SEARCH_NAVIGATE_EVENT, negotiate);
  try {
    const view = renderShell();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(push).not.toHaveBeenCalled();
    expect(detail).toBeDefined();
    detail!.proceed();
    detail!.proceed();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/search');
    mockPathname = '/search';
    view.rerender(<ThemeProvider><Shell><GlobalSearchInput /></Shell></ThemeProvider>);
    expect(screen.getByRole('textbox', { name: '测试全局搜索' })).toHaveFocus();
  } finally {
    document.removeEventListener(SHELL_SEARCH_NAVIGATE_EVENT, negotiate);
  }
});
