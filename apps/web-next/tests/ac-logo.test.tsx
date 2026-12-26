import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as THREE from 'three';
import { Logo } from '../src/ui';
import { ThemeProvider, useTheme } from '../src/theme/ThemeProvider';
import { TOKENS } from '../src/theme/tokens';
import { mountAcLogo } from '../src/ui/ac-renderer';
import { acProgress, createAcModel } from '../src/ui/ac-model';

const renders = jest.fn();
const release = jest.fn();
const lost = jest.fn();
jest.mock('three', () => ({
  ...jest.requireActual('three'),
  WebGLRenderer: class {
    domElement = document.createElement('canvas');
    setPixelRatio = jest.fn();
    setSize = jest.fn();
    render = renders;
    dispose = release;
    forceContextLoss = lost;
  },
}));

const media = window.matchMedia as jest.Mock;
const originalWebGL = window.WebGL2RenderingContext;
const originalObserver = global.IntersectionObserver;
let visibility: (value: boolean) => void;
beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  Object.defineProperty(window, 'WebGL2RenderingContext', { configurable: true, value: class {} });
  // ThemeProvider resolves the document theme-color even in isolated jsdom.
  document.documentElement.style.setProperty(TOKENS.bg, 'rgb(245,248,250)');
  document.documentElement.style.setProperty(TOKENS.teal, 'rgb(28,198,191)');
  document.documentElement.style.setProperty(TOKENS.meshPoint, 'rgb(69,82,91)');
  media.mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  global.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      visibility = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  global.IntersectionObserver = originalObserver;
  Reflect.deleteProperty(document, 'hidden');
  Object.defineProperty(window, 'WebGL2RenderingContext', { configurable: true, value: originalWebGL });
  for (const token of [TOKENS.bg, TOKENS.teal, TOKENS.meshPoint]) document.documentElement.style.removeProperty(token);
});

function hide(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

function mount() {
  const host = document.createElement('span');
  const handle = mountAcLogo(THREE, host, 38);
  const scene: THREE.Scene = renders.mock.calls[0][0];
  const mesh = scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  return { ...handle, mesh, host, turn: mesh.material.uniforms.turn.value as THREE.Vector4 };
}

it('uses the same 104 faces at both endpoints and fits every angle inside the icon', () => {
  const { mesh, setTurn } = createAcModel(THREE);
  const icon = mount();
  const frame = icon.mesh.material.uniforms.frame.value;
  expect(mesh.geometry.index).toBeNull();
  const vertices = mesh.geometry.getAttribute('position');
  expect(vertices.count).toBe(104 * 3);
  expect(acProgress(0.5)).toBeCloseTo(0.5);
  expect(acProgress(0.4)).toBeLessThan(0.3);
  const turn = mesh.material.uniforms.turn.value as THREE.Vector4;
  let max = 0;
  for (let sample = 0; sample <= 180; sample++) {
    setTurn(acProgress(sample / 180));
    for (let i = 0; i < vertices.count; i++) {
      max = Math.max(max, Math.abs(vertices.getX(i) * turn.y - vertices.getZ(i) * turn.x) * frame.z);
    }
  }
  expect(max).toBeLessThan(1);
  expect(max).toBeGreaterThan(0.95);
  icon.dispose();
  mesh.material.dispose();
  mesh.geometry.dispose();
});

it('sleeps on both letters, repaints once on theme change and returns to A', () => {
  const { turn, updateColors, dispose, mesh } = mount();
  expect(turn.x).toBe(0);
  jest.advanceTimersByTime(5000);
  expect(renders).toHaveBeenCalledTimes(1);
  const accent = mesh.material.uniforms.accent.value;
  document.documentElement.style.setProperty(TOKENS.teal, 'rgb(217,154,61)');
  updateColors();
  expect(renders).toHaveBeenCalledTimes(2);
  expect(accent.r).toBeCloseTo(217 / 255);
  jest.advanceTimersByTime(1350);
  expect(turn.x).toBeCloseTo(Math.SQRT1_2, 1);
  expect(turn.w).toBe(1);
  jest.advanceTimersByTime(1250);
  expect(turn.x).toBeCloseTo(1);
  expect(turn.w).toBe(0);
  renders.mockClear();
  jest.advanceTimersByTime(5000);
  expect(renders).not.toHaveBeenCalled();
  jest.advanceTimersByTime(2600);
  expect(turn.x).toBe(0);
  dispose();
  expect(jest.getTimerCount()).toBe(0);
});

it('pauses active rotation without catching up and cancels timers while offscreen', () => {
  const { turn, updateColors, dispose } = mount();
  jest.advanceTimersByTime(6250);
  const angle = turn.x;
  expect(angle).toBeGreaterThan(0);
  renders.mockClear();
  hide(true);
  updateColors();
  jest.advanceTimersByTime(60000);
  expect(jest.getTimerCount()).toBe(0);
  expect(renders).not.toHaveBeenCalled();
  hide(false);
  expect(turn.x).toBe(angle);
  jest.advanceTimersByTime(1600);
  expect(turn.x).toBeCloseTo(1);
  visibility(false);
  expect(jest.getTimerCount()).toBe(0);
  renders.mockClear();
  jest.advanceTimersByTime(60000);
  expect(renders).not.toHaveBeenCalled();
  visibility(true);
  expect(renders).toHaveBeenCalledTimes(1);
  dispose();
  dispose();
  expect(release).toHaveBeenCalledTimes(1);
  expect(lost).toHaveBeenCalledTimes(1);
});

it('removes a failed canvas and never revives its loop on a late callback', () => {
  const { host, mesh, dispose, updateColors } = mount();
  const geometry = jest.spyOn(mesh.geometry, 'dispose');
  const material = jest.spyOn(mesh.material, 'dispose');
  host.querySelector('canvas')!.dispatchEvent(new Event('webglcontextlost'));
  expect(host.querySelector('canvas')).toBeNull();
  expect(geometry).toHaveBeenCalledTimes(1);
  expect(material).toHaveBeenCalledTimes(1);
  visibility(true);
  updateColors();
  jest.advanceTimersByTime(15000);
  expect(renders).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
  dispose();
});

it('uses the same accessible still for static, reduced motion and unavailable WebGL', async () => {
  const view = render(<Logo label="AC" />);
  expect(screen.getByRole('img', { name: 'AC' }).querySelectorAll('path')).toHaveLength(4);
  media.mockImplementation(() => ({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  await act(async () => view.rerender(<ThemeProvider><Logo animated /></ThemeProvider>));
  expect(view.container.querySelector('svg')).not.toBeNull();
  expect(renders).not.toHaveBeenCalled();
  view.unmount();
  media.mockImplementation(() => ({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }));
  Object.defineProperty(window, 'WebGL2RenderingContext', { configurable: true, value: undefined });
  await act(async () => { render(<ThemeProvider><Logo animated /></ThemeProvider>); });
  expect(renders).not.toHaveBeenCalled();
});

it('retains the same canvas on theme change and cleans it up on unmount', async () => {
  function Switch() {
    const { setTheme } = useTheme();
    return <button onClick={() => setTheme('paper')}>Paper</button>;
  }
  const view = render(<ThemeProvider><Logo animated size={38} /><Switch /></ThemeProvider>);
  await act(async () => {});
  const canvas = view.container.querySelector('canvas');
  expect(canvas).toBeInTheDocument();
  expect(renders).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Paper'));
  expect(view.container.querySelector('canvas')).toBe(canvas);
  expect(renders).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(release).toHaveBeenCalledTimes(1);
});
