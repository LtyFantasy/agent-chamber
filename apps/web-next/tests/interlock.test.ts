/** Real frame transforms and indexed geometry, replacing only the WebGL driver. */
import type { Mesh, BufferGeometry, ShaderMaterial, Scene } from 'three';
import { interlockPose, stillInterlock } from '../src/ui/interlock-model';
import { mountMeshScene, type MeshColors, type MeshCalloutTarget } from '../src/ui/mesh-adapter';

const draw = jest.fn();
const release = jest.fn();
jest.mock('three', () => ({
  ...jest.requireActual('three'),
  WebGLRenderer: class {
    domElement = document.createElement('canvas');
    setPixelRatio() {}
    getPixelRatio() { return 2; }
    setSize() {}
    render = draw;
    dispose = release;
  },
}));

const palette: MeshColors = {
  accent: 'teal', light: 'white', edge: 'slategray', point: 'navy', shard: 'cyan', shardNeutral: 'silver', line: 'gray',
};
const oldIntersection = global.IntersectionObserver;
const oldResize = global.ResizeObserver;
let visible: (shown: boolean) => void;
let tick: FrameRequestCallback;
let now = 0;
const hidden = (value: boolean) => {
  Object.defineProperty(document, 'hidden', { value, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};
beforeEach(() => {
  draw.mockClear();
  release.mockClear();
  now = 0;
  hidden(false);
  jest.spyOn(performance, 'now').mockImplementation(() => now);
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { tick = callback; return 42; });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  global.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
  global.IntersectionObserver = class {
    constructor(callback: IntersectionObserverCallback) {
      visible = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});
afterEach(() => {
  jest.restoreAllMocks();
  global.IntersectionObserver = oldIntersection;
  global.ResizeObserver = oldResize;
  Reflect.deleteProperty(document, 'hidden');
});

it('turns assembled for 10s after each rejoin, keeping the 8.25s demonstration intact', () => {
  expect(stillInterlock()).toHaveLength(576);
  for (const t of [0, 5, 9.999, 10, 18.25, 19, 28.249, 28.25]) {
    expect(interlockPose(t)).toMatchObject({ spread: 0, half: 0.5, sweep: 0 });
  }
  expect(interlockPose(5).yaw).toBeCloseTo(Math.PI);
  expect(interlockPose(11.7).half).toBeCloseTo(0.154);
  expect(interlockPose(14)).toMatchObject({ spread: 1, half: 0.5, unfold: 1 });
  expect(interlockPose(17.8).spread).toBe(0);
  expect(interlockPose(17.8).sweep).toBeGreaterThan(0.5);
  expect(interlockPose(18.25).yaw).toBe(0);
  expect(interlockPose(32.25).spread).toBe(1);
});

it('uses a single mesh, tracks four separate anchors and freezes the cycle offscreen, hidden and paused', async () => {
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 800 }, clientHeight: { value: 460 } });
  const callouts = [[-1, 1], [-1, -1], [1, 1], [1, -1]].map(([x, y]): MeshCalloutTarget => ({
    anchor: [x, y, 0], side: x < 0 ? 'left' : 'right', dy: 0,
    label: document.createElement('div'), line: document.createElementNS('http://www.w3.org/2000/svg', 'polyline'),
    mark: document.createElementNS('http://www.w3.org/2000/svg', 'rect'),
  }));
  const onContextLost = jest.fn();
  const handle = await mountMeshScene({ layout: 'interlock', container, colors: palette, onContextLost, callouts,
    seed: 1, stretch: 1, detail: 1, interactive: true, reducedMotion: false });
  try {
    const scene = draw.mock.calls[0][0] as Scene;
    expect(scene.children).toHaveLength(1);
    const mesh = scene.children[0] as Mesh<BufferGeometry, ShaderMaterial>;
    const { geometry, material } = mesh;
    const markers = () => callouts.map(c => c.line!.getAttribute('points')!.split(' ')[0]);
    expect(new Set(markers()).size).toBe(4);
    expect(geometry.drawRange.count).toBe(576 * 3);
    now = 12000;
    tick(now);
    expect(geometry.drawRange.count).toBe(624 * 3);
    const before = markers();
    handle.setPaused!(true);
    const original = material.uniforms.mint.value.clone();
    now += 60000;
    handle.updateColors({ ...palette, shard: 'purple' });
    expect(material.uniforms.mint.value.equals(original)).toBe(false);
    expect(markers()).toEqual(before);
    handle.setPaused!(false);
    hidden(true); now += 60000; hidden(false);
    visible(false); now += 60000; visible(true);
    expect(markers()).toEqual(before);
    now += 2000;
    tick(now);
    expect(material.uniforms.elapsed.value).toBe(14);
    expect(geometry.drawRange.count).toBe(576 * 3);
    expect(scene.children[0]).toBe(mesh);
    expect(container.querySelectorAll('canvas')).toHaveLength(1);
    const quadrants = markers().map(pair => {
      const [x, y] = pair.split(',').map(Number);
      return [x < 400, y < 230];
    });
    expect(quadrants).toEqual([[true, true], [true, false], [false, true], [false, false]]);
    const free = jest.spyOn(geometry, 'dispose');
    container.querySelector('canvas')!.dispatchEvent(new Event('webglcontextlost'));
    expect(onContextLost).toHaveBeenCalledTimes(1);
    expect(container.querySelector('canvas')).toBeNull();
    expect(free).toHaveBeenCalledTimes(1);
  } finally {
    handle();
    expect(release).toHaveBeenCalledTimes(1);
  }
});

it('brings narrow-screen leaders vertically out of the middle of the facing card edges', async () => {
  const container = document.createElement('div');
  const area = document.createElement('div');
  area.dataset.interlockFrame = '';
  container.appendChild(area);
  Object.defineProperties(container, { clientWidth: { value: 300 }, clientHeight: { value: 500 } });
  Object.defineProperties(area, { offsetTop: { value: 144 }, clientHeight: { value: 228 }, clientWidth: { value: 276 }, offsetLeft: { value: 12 } });
  const callouts = [64, 382].map((top, i): MeshCalloutTarget => {
    const label = document.createElement('div');
    Object.defineProperties(label, { offsetTop: { value: top }, offsetLeft: { value: 8 }, offsetWidth: { value: 138 }, offsetHeight: { value: 70 } });
    return { label, side: 'left', dy: 0, anchor: [-1, i ? -1 : 1, 0], mark: null,
      line: document.createElementNS('http://www.w3.org/2000/svg', 'polyline') };
  });
  const handle = await mountMeshScene({ layout: 'interlock', container, colors: palette, onContextLost: jest.fn(), callouts,
    seed: 1, stretch: 1, detail: 1, interactive: true, reducedMotion: false });
  try {
    for (const instant of [0, 5000, 10000, 12000, 14000, 18000, 18250]) {
      now = instant;
      tick(now);
      callouts.forEach(({ line }, i) => {
        const [tip, elbow, end] = line!.getAttribute('points')!.split(' ').map(pair => pair.split(',').map(Number));
        expect(end).toEqual([77, i ? 382 : 134]);
        expect(elbow[0]).toBe(77);
        expect(Math.sign(elbow[1] - end[1])).toBe(i ? -1 : 1);
        expect(tip[1]).toBeGreaterThan(134);
        expect(tip[1]).toBeLessThan(382);
      });
    }
  } finally { handle(); }
});
