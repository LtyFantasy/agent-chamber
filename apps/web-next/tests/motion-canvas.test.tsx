import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server.node';
import { Background, Counter, Decrypt } from '../src/ui';
import { ThemeProvider, useTheme } from '../src/theme/ThemeProvider';

function controlledRaf() {
  let sequence = 0;
  const pending = new Map<number, FrameRequestCallback>();
  const request = (window.requestAnimationFrame as jest.Mock).mockImplementation((callback: FrameRequestCallback) => { const id = ++sequence; pending.set(id, callback); return id; });
  const cancel = (window.cancelAnimationFrame as jest.Mock).mockImplementation((id: number) => { pending.delete(id); });
  const runNext = () => {
    const entry = pending.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (!entry) return;
    pending.delete(entry[0]);
    act(() => entry[1](performance.now()));
  };
  return { pending, request, cancel, runNext };
}

it('keeps final Counter/Decrypt text in SSR instead of starting at zero/blank', () => {
  const html = renderToString(<><Counter value={42} suffix="%" /><Decrypt text="最终标题" /></>);
  expect(html).toContain('42%');
  expect(html).toContain('最终标题');
  expect(html).not.toContain('>0%<');
});

it('keeps exactly one accessible final value through hydration and marks only visual overlays hidden', () => {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  const element = <><Counter value={42} suffix="%" /><Decrypt text="最终标题" /></>;
  const container = document.createElement('div');
  container.innerHTML = renderToString(element);
  document.body.append(container);
  const view = render(element, { container, hydrate: true });
  const accessibleCounters = screen.getAllByText('42%').filter((node) => !node.closest('[aria-hidden="true"]'));
  const accessibleTitles = screen.getAllByText('最终标题').filter((node) => !node.closest('[aria-hidden="true"]'));
  expect(accessibleCounters).toHaveLength(1);
  expect(accessibleTitles).toHaveLength(1);
  expect(accessibleCounters[0]).not.toHaveAttribute('aria-hidden');
  expect(accessibleTitles[0]).not.toHaveAttribute('aria-hidden');
  expect(container.querySelectorAll('span[aria-hidden="true"]').length).toBe(2);
  view.unmount();
  container.remove();
});

it('stops requesting RAF and removes the animation overlay when reduced motion becomes active', () => {
  let matches = false;
  const listeners = new Set<() => void>();
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ get matches() { return matches; }, addEventListener: (_name: string, fn: () => void) => listeners.add(fn), removeEventListener: (_name: string, fn: () => void) => listeners.delete(fn) }));
  const raf = controlledRaf();
  const view = render(<Counter value={42} />);
  expect(raf.pending.size).toBe(1);
  const requestsBefore = raf.request.mock.calls.length;
  act(() => { matches = true; listeners.forEach((fn) => fn()); });
  expect(raf.request).toHaveBeenCalledTimes(requestsBefore);
  expect(raf.pending.size).toBe(0);
  expect(view.container.querySelector('[aria-hidden="true"]')).toBeNull();
  expect(screen.getByText('42')).not.toHaveAttribute('aria-hidden');
  view.unmount();
  expect(listeners.size).toBe(0);
});

it('shows the static role=img fallback on controlled 2D null and cleans global listeners', () => {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const add = jest.spyOn(window, 'addEventListener');
  const remove = jest.spyOn(window, 'removeEventListener');
  document.documentElement.style.setProperty('--color-bg', '#f2f4f5');
  const view = render(<ThemeProvider><Background /></ThemeProvider>);
  const fallback = screen.getByRole('img', { name: 'Animus 静态碎片与连接网格背景' });
  expect(fallback).toBeInTheDocument();
  expect(fallback.querySelector('g[stroke="var(--color-grid)"]')).toHaveAttribute('fill', 'none');
  expect(add).not.toHaveBeenCalledWith('resize', expect.any(Function));
  view.unmount();
  expect(remove).not.toHaveBeenCalledWith('resize', expect.any(Function));
  expect(remove).not.toHaveBeenCalledWith('mousemove', expect.any(Function));
  jest.restoreAllMocks();
});

it('invalidates Canvas paints on theme change without restarting its RAF loop', () => {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  const raf = controlledRaf();
  const stops: string[] = [];
  const gradient = { addColorStop: jest.fn((_offset: number, color: string) => { stops.push(color); }) };
  const context = {
    clearRect: jest.fn(), createRadialGradient: jest.fn(() => gradient), createLinearGradient: jest.fn(() => gradient),
    fillRect: jest.fn(), beginPath: jest.fn(), moveTo: jest.fn(), lineTo: jest.fn(), closePath: jest.fn(), fill: jest.fn(),
    stroke: jest.fn(), arc: jest.fn(), setTransform: jest.fn(), fillStyle: '', strokeStyle: '', lineWidth: 1,
  };
  const getContext = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  for (const [name, value] of Object.entries({ bg: '#f2f4f5', 'background-glow': '#ffffff', vignette: '#e8edef', teal: '#1cc6bf', ink: '#1c2329' })) {
    document.documentElement.style.setProperty(`--color-${name}`, value);
  }
  function Control() {
    const { setTheme } = useTheme();
    return <button onClick={() => setTheme('obsidian')}>切换深色背景</button>;
  }
  render(<ThemeProvider><Background /><Control /></ThemeProvider>);
  expect(raf.pending.size).toBe(1);
  raf.runNext();
  const requests = raf.request.mock.calls.length;
  expect(stops).toContain('rgba(255, 255, 255, 0.9)');
  document.documentElement.style.setProperty('--color-background-glow', '#182126');
  fireEvent.click(screen.getByRole('button', { name: '切换深色背景' }));
  expect(raf.request).toHaveBeenCalledTimes(requests);
  expect(raf.pending.size).toBe(1);
  expect(getContext).toHaveBeenCalledTimes(1);
  raf.runNext();
  expect(stops).toContain('rgba(24, 33, 38, 0.9)');
  expect(getContext).toHaveBeenCalledTimes(1);
});

it('pauses while hidden and resumes with exactly one RAF loop without duplication', () => {
  (window.matchMedia as jest.Mock).mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  const raf = controlledRaf();
  const view = render(<Counter value={99} duration={1000} />);
  expect(raf.pending.size).toBe(1);
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  fireEvent(document, new Event('visibilitychange'));
  expect(raf.pending.size).toBe(0);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  fireEvent(document, new Event('visibilitychange'));
  expect(raf.pending.size).toBe(1);
  const requestsAfterResume = raf.request.mock.calls.length;
  raf.runNext();
  expect(raf.pending.size).toBe(1);
  expect(raf.request.mock.calls.length).toBe(requestsAfterResume + 1);
  view.unmount();
  expect(raf.pending.size).toBe(0);
});
