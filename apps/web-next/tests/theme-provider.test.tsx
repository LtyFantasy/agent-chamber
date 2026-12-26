import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server.node';
import { ThemeProvider, useTheme } from '../src/theme/ThemeProvider';
import { THEME_STORAGE_KEY, type ThemeId } from '../src/theme/themes';

jest.mock('../src/theme/resolve', () => ({ resolveTokenValue: jest.fn(() => 'resolved:bg') }));

function Probe() {
  const { theme, themeRevision, setTheme, storageAvailable } = useTheme();
  return <div>
    <output aria-label="当前主题">{theme}:{themeRevision}</output>
    <output aria-label="存储状态">{String(storageAvailable)}</output>
    {(['animus', 'obsidian', 'paper', 'iris'] as ThemeId[]).map((id) => <button key={id} onClick={() => setTheme(id)}>{id}</button>)}
  </div>;
}

const renderTheme = () => render(<ThemeProvider><Probe /></ThemeProvider>);

beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.theme = 'animus';
  document.documentElement.dataset.mode = 'light';
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove());
});
afterEach(() => jest.restoreAllMocks());

it('hydrates with the server default before reconciling a bootstrap/storage dark theme', async () => {
  const element = <ThemeProvider><Probe /></ThemeProvider>;
  const serverHtml = renderToString(element);
  const container = document.createElement('div');
  container.innerHTML = serverHtml;
  expect(container.querySelector('[aria-label="当前主题"]')).toHaveTextContent('animus:0');
  document.body.append(container);
  localStorage.setItem(THEME_STORAGE_KEY, 'obsidian');
  document.documentElement.dataset.theme = 'obsidian';
  document.documentElement.dataset.mode = 'dark';
  expect(container.textContent).toContain('animus:0');
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  let root: ReturnType<typeof hydrateRoot>;
  await act(async () => { root = hydrateRoot(container, element); });
  expect(errors).not.toHaveBeenCalled();
  expect(container.textContent).toContain('obsidian:1');
  expect(document.documentElement).toHaveAttribute('data-theme', 'obsidian');
  await act(async () => { root!.unmount(); });
  container.remove();
});

it('switches, persists and updates meta without incrementing revision for the same theme', async () => {
  renderTheme();
  await waitFor(() => expect(screen.getByLabelText('当前主题')).toHaveTextContent('animus:0'));
  fireEvent.click(screen.getByRole('button', { name: 'obsidian' }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'obsidian');
  expect(document.documentElement).toHaveAttribute('data-mode', 'dark');
  expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('obsidian');
  expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute('content', 'resolved:bg');
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('obsidian:1');
  fireEvent.click(screen.getByRole('button', { name: 'obsidian' }));
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('obsidian:1');
});

it('recovers valid storage on mount when bootstrap did not run and rejects invalid external values', async () => {
  localStorage.setItem(THEME_STORAGE_KEY, 'iris');
  document.documentElement.removeAttribute('data-theme');
  renderTheme();
  await waitFor(() => expect(screen.getByLabelText('当前主题')).toHaveTextContent('iris:1'));
  fireEvent(window, new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'invalid' }));
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('animus:2');
  fireEvent(window, new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'obsidian' }));
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('obsidian:3');
  fireEvent(window, new StorageEvent('storage', { key: null, newValue: null }));
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('animus:4');
});

it('keeps the current switch when storage writes fail and exposes session-only status', () => {
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  renderTheme();
  fireEvent.click(screen.getByRole('button', { name: 'paper' }));
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('paper:1');
  expect(screen.getByLabelText('存储状态')).toHaveTextContent('false');
  expect(document.documentElement).toHaveAttribute('data-theme', 'paper');
});

it('preserves a session-only theme across resume and persists again after writes recover', () => {
  const writes = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  renderTheme();
  fireEvent.click(screen.getByRole('button', { name: 'paper' }));
  expect(screen.getByLabelText('存储状态')).toHaveTextContent('false');
  fireEvent(window, new Event('pageshow'));
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('paper:1');
  expect(document.documentElement).toHaveAttribute('data-theme', 'paper');
  writes.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'iris' }));
  expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('iris');
  expect(screen.getByLabelText('当前主题')).toHaveTextContent('iris:2');
  expect(screen.getByLabelText('存储状态')).toHaveTextContent('true');
  expect(document.documentElement).toHaveAttribute('data-theme', 'iris');
});

it('reconciles pageshow and visible-page changes', async () => {
  renderTheme();
  localStorage.setItem(THEME_STORAGE_KEY, 'obsidian');
  fireEvent(window, new Event('pageshow'));
  await waitFor(() => expect(screen.getByLabelText('当前主题')).toHaveTextContent('obsidian:1'));
  localStorage.setItem(THEME_STORAGE_KEY, 'paper');
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(screen.getByLabelText('当前主题')).toHaveTextContent('paper:2'));
});
