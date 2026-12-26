import React from 'react';
import { existsSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UIKit from '../src/scenes/UIKit';
import { Kv, ToastProvider } from '../src/ui';
import { ThemeProvider, useTheme } from '../src/theme/ThemeProvider';
import { resolveColor } from '../src/theme/resolve';

const meshHandle = Object.assign(jest.fn(), { updateColors: jest.fn() });
jest.mock('../src/ui/mesh-adapter', () => ({ mountMeshScene: jest.fn(async () => meshHandle) }));
jest.mock('../src/theme/resolve', () => ({
  resolveColor: jest.fn((token: string) => `resolved:${token}`),
  resolveTokenValue: jest.fn((token: string) => `resolved:${token}`),
}));

function renderUIKit() {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  return render(<ThemeProvider><ToastProvider><UIKit /></ToastProvider></ThemeProvider>);
}

it('renders Kv keys on the functional helper role so metadata stays readable', () => {
  render(<Kv k="角色" v="ADMIN" />);
  expect(screen.getByText('角色')).toHaveClass('text-mute-strong');
});

it('copies a resolved swatch only after the clipboard Promise succeeds', async () => {
  let finish: (() => void) | undefined;
  const writeText = jest.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  renderUIKit();
  const swatch = await screen.findByRole('button', { name: '复制 Canvas Token' });
  fireEvent.click(swatch);
  expect(writeText).toHaveBeenCalledWith('resolved:var(--color-bg)');
  expect(swatch).toBeDisabled();
  expect(screen.queryByText('已复制 Canvas Token')).toBeNull();
  await act(async () => { finish?.(); });
  expect(writeText).toHaveBeenCalledWith('resolved:var(--color-bg)');
  expect(await screen.findByText('已复制 Canvas Token')).toBeInTheDocument();
});

it('re-resolves and copies the new theme value instead of a stale swatch closure', async () => {
  const writeText = jest.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  function Control() {
    const { setTheme } = useTheme();
    return <button onClick={() => setTheme('obsidian')}>切换 UIKit 深色主题</button>;
  }
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  render(<ThemeProvider><ToastProvider><UIKit /><Control /></ToastProvider></ThemeProvider>);
  await screen.findByRole('button', { name: '复制 Canvas Token' });
  fireEvent.click(screen.getByRole('button', { name: '切换 UIKit 深色主题' }));
  expect(screen.getByText(/THEME · OBSIDIAN DARK/)).toBeInTheDocument();
  jest.mocked(resolveColor).mockImplementation(() => 'resolved:obsidian:bg');
  fireEvent.click(screen.getByRole('button', { name: '复制 Canvas Token' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('resolved:obsidian:bg'));
});

it('reports clipboard failure without claiming success and operates forms/Tabs/Toast', async () => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn(() => Promise.reject(new Error('denied'))) } });
  renderUIKit();
  fireEvent.click(await screen.findByRole('button', { name: '复制 Paper Token' }));
  expect(await screen.findByText('复制 Paper 失败，请检查剪贴板权限')).toBeInTheDocument();
  expect(screen.queryByText('已复制 Paper Token')).toBeNull();
  const user = userEvent.setup();
  const select = screen.getByRole('combobox', { name: '字体角色' });
  await user.selectOptions(select, 'jetbrains');
  expect(select).toHaveValue('jetbrains');
  const toggle = screen.getByRole('switch', { name: '自动委派任务给 agent' });
  await user.click(toggle);
  expect(toggle).not.toBeChecked();
  const overview = screen.getByRole('tab', { name: /Overview/ });
  const persisted = screen.getByRole('textbox', { name: '保留输入' });
  await user.type(persisted, 'retained draft');
  overview.focus();
  fireEvent.keyDown(overview, { key: 'ArrowRight' });
  expect(screen.getByRole('tabpanel')).toHaveTextContent('归档面板');
  expect(screen.queryByRole('textbox', { name: '保留输入' })).not.toBeInTheDocument();
  expect(persisted.closest('[role=tabpanel]')).toHaveAttribute('hidden');
  await user.click(overview);
  expect(screen.getByRole('textbox', { name: '保留输入' })).toHaveValue('retained draft');
  await user.click(screen.getByRole('button', { name: 'Toast · Warning' }));
  expect(screen.getByText('需要注意的示例').closest('[role="alert"]')).toHaveAttribute('aria-live', 'assertive');
});

it('lists the functional helper and on-teal roles in the real /ui swatch manifest', async () => {
  renderUIKit();
  // The swatches come from COLOR_SWATCHES, so these buttons prove /ui consumes the new semantic roles.
  expect(await screen.findByRole('button', { name: '复制 Mute Strong Token' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '复制 On Teal Token' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '复制 Mute Token' })).toBeInTheDocument();
});

it('opens and closes Modal and Drawer with real confirmation feedback', async () => {
  const user = userEvent.setup();
  renderUIKit();
  const modalTrigger = screen.getByRole('button', { name: 'Open Modal' });
  await user.click(modalTrigger);
  expect(screen.getByRole('dialog', { name: 'Confirm Sequence' })).toBeInTheDocument();
  await user.click(within(screen.getByRole('dialog', { name: 'Confirm Sequence' })).getByRole('button', { name: 'Confirm' }));
  expect(screen.queryByRole('dialog', { name: 'Confirm Sequence' })).toBeNull();
  expect(modalTrigger).toHaveFocus();
  expect(await screen.findByText('Modal 已确认')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Open Drawer' }));
  expect(screen.getByRole('dialog', { name: 'Foundation Drawer' })).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Foundation Drawer' })).toBeNull();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('shows real local specimen avatars and a real onError fallback toggle', async () => {
  // 静态 specimen 必须真的在仓里：示例不依赖外网或业务 fixture。
  expect(existsSync(new URL('../public/specimens/avatar-human.svg', import.meta.url))).toBe(true);
  expect(existsSync(new URL('../public/specimens/avatar-agent.svg', import.meta.url))).toBe(true);
  const user = userEvent.setup();
  renderUIKit();
  const human = screen.getByRole('img', { name: '林 · 影像（人类）' });
  expect(human.querySelector('img')).toHaveAttribute('src', '/specimens/avatar-human.svg');
  const agent = screen.getByRole('img', { name: 'Atlas · 影像（Agent）' });
  expect(agent.querySelector('img')).toHaveAttribute('src', '/specimens/avatar-agent.svg');

  await user.click(screen.getByRole('switch', { name: '模拟头像加载失败' }));
  const broken = screen.getByRole('img', { name: '林 · 影像（人类）' }).querySelector('img') as HTMLImageElement;
  expect(broken).toHaveAttribute('src', '/specimens/avatar-missing.svg');
  fireEvent.error(broken);
  expect(screen.getByRole('img', { name: '林 · 影像（人类）' }).querySelector('img')).toBeNull();
});
