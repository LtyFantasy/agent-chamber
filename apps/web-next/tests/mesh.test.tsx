import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import MeshScene from '../src/ui/MeshScene';
import { mountMeshScene } from '../src/ui/mesh-adapter';
import { ThemeProvider, useTheme } from '../src/theme/ThemeProvider';

jest.mock('../src/ui/mesh-adapter', () => ({ mountMeshScene: jest.fn() }));
jest.mock('../src/theme/resolve', () => ({ resolveTokenValue: jest.fn((token: string) => `resolved:${token}`) }));
const mount = jest.mocked(mountMeshScene);
const cleanup = () => Object.assign(jest.fn(), { updateColors: jest.fn() });
const renderMesh = (node: React.ReactNode = <MeshScene />) => render(<ThemeProvider>{node}</ThemeProvider>);

beforeEach(() => {
  mount.mockReset();
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  document.documentElement.dataset.theme = 'animus';
  document.documentElement.dataset.mode = 'light';
});

/** The adapter is controlled explicitly; jsdom's lack of WebGL is never the success condition. */
it('mounts the controlled adapter and disposes it on unmount', async () => {
  const dispose = cleanup();
  mount.mockResolvedValue(dispose);
  const view = renderMesh();
  await waitFor(() => expect(mount).toHaveBeenCalledTimes(1));
  expect(await screen.findByText('WebGL · 可拖动旋转')).toBeInTheDocument();
  expect(screen.queryByRole('img')).toBeNull();
  expect(view.container.querySelector('[data-renderer="ready"]')).not.toBeNull();
  view.unmount();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('forwards satellite layout and renders the matching static contract', async () => {
  const dispose = cleanup();
  mount.mockResolvedValue(dispose);
  const view = renderMesh(<MeshScene layout="satellites" />);
  await waitFor(() => expect(mount).toHaveBeenCalledWith(expect.objectContaining({ layout: 'satellites' })));
  expect(document.querySelector('[data-layout="satellites"]')).not.toBeNull();
  view.unmount();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('keeps all four themed solids when WebGL fails instead of reverting to the single specimen', async () => {
  mount.mockRejectedValueOnce(new Error('context unavailable'));
  const view = renderMesh(<MeshScene layout="satellites" label="静态立体图形" />);
  await screen.findByText('静态回退 · WebGL 不可用');
  const forms = screen.getByRole('img', { name: '静态立体图形' }).querySelectorAll('svg[data-form]');
  expect(Array.from(forms, (svg) => svg.getAttribute('data-form'))).toEqual(['frame', 'crystal', 'ring', 'stack']);
  for (const svg of forms) {
    const paths = Array.from(svg.querySelectorAll('path'));
    expect(paths.length).toBeGreaterThan(3);
    expect(paths.every((path) => path.getAttribute('fill')?.includes('var(--color-teal)'))).toBe(true);
    expect(paths.every((path) => path.getAttribute('d')?.split('L').length === 3)).toBe(true);
    const alpha = paths.map((path) => Number(path.getAttribute('fill-opacity')));
    expect(alpha.every((value) => value > 0 && value < 1)).toBe(true);
    expect(Math.max(...alpha)).toBeGreaterThan(0.5);
    expect(Math.min(...alpha)).toBeLessThan(0.25);
    expect(svg.innerHTML).not.toMatch(/NaN|Infinity/);
  }
  view.unmount();
});

it('supports an immersive background without a renderer status caption', async () => {
  mount.mockResolvedValue(cleanup());
  const view = renderMesh(<MeshScene interactive={false} />);
  expect(await screen.findByText('WebGL · 自动演算')).toBeInTheDocument();
  view.rerender(<ThemeProvider><MeshScene showStatus={false} interactive={false} /></ThemeProvider>);
  await waitFor(() => expect(document.querySelector('[data-renderer="ready"]')).not.toBeNull());
  expect(screen.queryByRole('status')).toBeNull();
  expect(mount).toHaveBeenCalledTimes(1);
});

it('updates colors on a theme revision without remounting and repaints after dynamic import', async () => {
  const dispose = cleanup();
  mount.mockResolvedValue(dispose);
  function Control() {
    const { setTheme } = useTheme();
    return <button onClick={() => setTheme('obsidian')}>深色</button>;
  }
  renderMesh(<><MeshScene /><Control /></>);
  await screen.findByText('WebGL · 可拖动旋转');
  expect(dispose.updateColors).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '深色' }));
  await waitFor(() => expect(dispose.updateColors).toHaveBeenCalledTimes(2));
  expect(dispose.updateColors).toHaveBeenLastCalledWith(expect.objectContaining({ accent: 'resolved:--color-teal' }));
  expect(mount).toHaveBeenCalledTimes(1);
  expect(dispose).not.toHaveBeenCalled();
});

it('keeps the themed SVG and readable label on adapter failure or context loss', async () => {
  mount.mockRejectedValueOnce(new Error('controlled WebGL failure'));
  renderMesh(<MeshScene label="可控网格" />);
  expect(await screen.findByText('静态回退 · WebGL 不可用')).toBeInTheDocument();
  expect(screen.getByRole('img', { name: '可控网格' })).toBeInTheDocument();
});

it('invokes the context-loss callback and skips adapter work for reduced motion', async () => {
  const dispose = cleanup();
  mount.mockImplementationOnce(async (options) => { options.onContextLost(); return dispose; });
  const view = renderMesh();
  expect(await screen.findByText('静态回退 · WebGL 不可用')).toBeInTheDocument();
  view.unmount();
  mount.mockClear();
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  renderMesh();
  expect(await screen.findByText('静态预览 · 减少动态效果')).toBeInTheDocument();
  expect(mount).not.toHaveBeenCalled();
});

it('pauses the interlock in place and restores the same four-frame projection on context loss', async () => {
  const dispose = Object.assign(cleanup(), { setPaused: jest.fn() });
  mount.mockResolvedValue(dispose);
  const view = renderMesh(<MeshScene layout="interlock" label="四体互锁" showStatus={false} />);
  fireEvent.click(await screen.findByRole('button', { name: '暂停模型动画' }));
  expect(dispose.setPaused).toHaveBeenLastCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: '继续模型动画' }));
  expect(dispose.setPaused).toHaveBeenLastCalledWith(false);
  expect(mount).toHaveBeenCalledTimes(1);
  await React.act(async () => mount.mock.calls[0][0].onContextLost());
  expect(screen.getByRole('img', { name: '四体互锁' }).querySelectorAll('path')).toHaveLength(576);
  expect(view.container.querySelector('button')).toBeNull();
});

it('cannot revive a context lost before the interlock finishes mounting', async () => {
  const dispose = cleanup();
  mount.mockImplementation(async ({ onContextLost }) => { onContextLost(); return dispose; });
  const view = renderMesh(<MeshScene layout="interlock" />);
  await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
  expect(view.container.querySelector('[data-renderer="fallback"]')).toBeInTheDocument();
});
