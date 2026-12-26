import * as THREE from 'three';
import { satelliteFacets, satellites } from '../src/ui/mesh-satellites';
import { mountMeshScene, type MeshAdapterOptions } from '../src/ui/mesh-adapter';

interface RendererDouble {
  domElement: HTMLCanvasElement;
  setPixelRatio: jest.Mock;
  setSize: jest.Mock;
  render: jest.Mock;
  dispose: jest.Mock;
}
interface ResizeDouble {
  callback: ResizeObserverCallback;
  observe: jest.Mock;
  disconnect: jest.Mock;
}
const mockRenderers: RendererDouble[] = [];
const mockResizeObservers: ResizeDouble[] = [];
const mockColors: mockColor[] = [];
let mockFailRender = false;
let mockFailObserve = false;

class mockAttribute {
  values: number[];
  count: number;
  needsUpdate = false;
  get array() { return this.values; }
  constructor(values: ArrayLike<number> = [], public itemSize = 3) { this.values = Array.from(values); this.count = this.values.length / itemSize; }
  getX(index: number) { return this.values[index * this.itemSize] ?? 0; }
  getY(index: number) { return this.values[index * this.itemSize + 1] ?? 0; }
  getZ(index: number) { return this.values[index * this.itemSize + 2] ?? 0; }
  setXYZ(index: number, x: number, y: number, z: number) { this.values[index * this.itemSize] = x; this.values[index * this.itemSize + 1] = y; this.values[index * this.itemSize + 2] = z; }
  clone() { return new mockAttribute([...this.values], this.itemSize); }
}
class mockGeometry {
  attributes: Record<string, mockAttribute> = { position: new mockAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0]) };
  dispose() {}
  computeVertexNormals() {}
  setAttribute(name: string, value: mockAttribute) { this.attributes[name] = value; return this; }
  setFromPoints(points: mockVector3[]) { this.attributes.position = new mockAttribute(points.flatMap((point) => [point.x, point.y, point.z])); return this; }
  clone() { const copy = new mockGeometry(); Object.entries(this.attributes).forEach(([name, attribute]) => copy.setAttribute(name, attribute.clone())); return copy; }
}
class mockMaterial {
  color: mockColor;
  constructor(options: object = {}) { this.color = new mockColor((options as { color?: string }).color); }
  dispose() {}
}
class mockVector3 {
  constructor(public x = 0, public y = 0, public z = 0) {}
  set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; return this; }
  setScalar(value: number) { this.x = value; this.y = value; this.z = value; return this; }
  copy(source: mockVector3) { this.x = source.x; this.y = source.y; this.z = source.z; return this; }
  multiplyScalar(value: number) { this.x *= value; this.y *= value; this.z *= value; return this; }
  fromBufferAttribute(attribute: mockAttribute, index: number) { this.x = attribute.getX(index); this.y = attribute.getY(index); this.z = attribute.getZ(index); return this; }
}
class mockColor {
  r = 1;
  g = 1;
  b = 1;
  value?: string;
  constructor(value?: string) { this.value = value; if (value === '#000000') this.r = this.g = this.b = 0; mockColors.push(this); }
  set(value: string) { this.value = value; return this; }
  copy(source: mockColor) { this.r = source.r; this.g = source.g; this.b = source.b; this.value = source.value; return this; }
  lerp(target: mockColor, alpha: number) {
    this.r += (target.r - this.r) * alpha;
    this.g += (target.g - this.g) * alpha;
    this.b += (target.b - this.b) * alpha;
    return this;
  }
}
class mockObject3D {
  children: mockObject3D[] = [];
  position = new mockVector3();
  rotation = new mockVector3();
  scale = new mockVector3(1, 1, 1);
  userData: Record<string, unknown> = {};
  constructor(public geometry?: mockGeometry, public material?: mockMaterial) {}
  add(...objects: mockObject3D[]) { this.children.push(...objects); return this; }
  traverse(callback: (object: mockObject3D) => void) { callback(this); this.children.forEach((child) => child.traverse(callback)); }
}
class mockPerspectiveCamera extends mockObject3D {
  constructor(public fov: number, public aspect: number, _near: number, _far: number) { super(); }
  updateProjectionMatrix() {}
}

jest.mock('three', () => ({
  WebGLRenderer: jest.fn(() => {
    const renderer: RendererDouble = {
      domElement: document.createElement('canvas'), setPixelRatio: jest.fn(), setSize: jest.fn(),
      render: jest.fn(() => { if (mockFailRender) throw new Error('controlled render failure'); }), dispose: jest.fn(),
    };
    mockRenderers.push(renderer);
    return renderer;
  }),
  get Scene() { return class extends mockObject3D {}; }, get Group() { return class extends mockObject3D {}; },
  get PerspectiveCamera() { return mockPerspectiveCamera; },
  get IcosahedronGeometry() { return class extends mockGeometry { constructor(_radius: number, _detail: number) { super(); } }; },
  get WireframeGeometry() { return class extends mockGeometry { constructor(_geometry: mockGeometry) { super(); } }; },
  get EdgesGeometry() { return class extends mockGeometry { constructor(_geometry: mockGeometry, _threshold: number) { super(); } }; },
  get BufferGeometry() { return mockGeometry; }, get BufferAttribute() { return mockAttribute; }, get Float32BufferAttribute() { return mockAttribute; },
  get PlaneGeometry() { return class extends mockGeometry { constructor(_width: number, _height: number) { super(); } }; },
  get Material() { return mockMaterial; },
  get MeshBasicMaterial() { return class extends mockMaterial {}; }, get LineBasicMaterial() { return class extends mockMaterial {}; }, get PointsMaterial() { return class extends mockMaterial {}; },
  get Mesh() { return class extends mockObject3D {}; }, get LineSegments() { return class extends mockObject3D {}; }, get LineLoop() { return class extends mockObject3D {}; }, get Points() { return class extends mockObject3D {}; },
  get Vector3() { return mockVector3; }, get Color() { return mockColor; }, DoubleSide: 2,
}));

function options(container: HTMLDivElement): MeshAdapterOptions {
  return {
    container, seed: 1, stretch: 2.6, detail: 1, interactive: true, reducedMotion: false,
    colors: { accent: '#ffffff', light: '#ffffff', edge: '#ffffff', point: '#ffffff', shard: '#ffffff', shardNeutral: '#ffffff', line: '#ffffff' },
    onContextLost: jest.fn(),
  };
}

function listenerRegistrations(spy: jest.SpyInstance) {
  const ownedTypes = new Set(['pointermove', 'pointerdown', 'pointerup', 'webglcontextlost', 'visibilitychange']);
  return spy.mock.calls.map((call, index) => [spy.mock.contexts[index], ...call]).filter((call) => ownedTypes.has(String(call[1])));
}

describe('real Mesh adapter with a controlled Three renderer', () => {
  beforeEach(() => {
    mockRenderers.length = 0;
    mockResizeObservers.length = 0;
    mockColors.length = 0;
    mockFailRender = false;
    mockFailObserve = false;
    global.ResizeObserver = class {
      callback: ResizeObserverCallback;
      observe = jest.fn(() => { if (mockFailObserve) throw new Error('controlled observe failure'); });
      disconnect = jest.fn();
      constructor(callback: ResizeObserverCallback) { this.callback = callback; mockResizeObservers.push(this); }
    } as unknown as typeof ResizeObserver;
    (window.requestAnimationFrame as jest.Mock).mockClear();
    (window.cancelAnimationFrame as jest.Mock).mockClear();
  });
  afterEach(() => {
    document.body.innerHTML = '';
    jest.restoreAllMocks();
  });

  it('disposes normal resources once and removes every registered listener symmetrically', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const geometryDispose = jest.spyOn(THREE.BufferGeometry.prototype, 'dispose');
    const materialDispose = jest.spyOn(THREE.Material.prototype, 'dispose');
    const add = jest.spyOn(EventTarget.prototype, 'addEventListener');
    const remove = jest.spyOn(EventTarget.prototype, 'removeEventListener');
    const cleanup = await mountMeshScene(options(container));
    expect(container.querySelector('canvas')).toBe(mockRenderers[0].domElement);
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
    cleanup();
    cleanup();
    expect(container.querySelector('canvas')).toBeNull();
    expect(mockRenderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(mockResizeObservers[0].disconnect).toHaveBeenCalledTimes(1);
    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(1);
    expect(geometryDispose.mock.calls.length).toBeGreaterThan(0);
    expect(materialDispose.mock.calls.length).toBeGreaterThan(0);
    expect(listenerRegistrations(remove)).toEqual(expect.arrayContaining(listenerRegistrations(add)));
  });

  it('cleans Canvas, RAF, observers, listeners and GPU resources when first render throws', async () => {
    mockFailRender = true;
    const container = document.createElement('div');
    document.body.append(container);
    const geometryDispose = jest.spyOn(THREE.BufferGeometry.prototype, 'dispose');
    const materialDispose = jest.spyOn(THREE.Material.prototype, 'dispose');
    const add = jest.spyOn(EventTarget.prototype, 'addEventListener');
    const remove = jest.spyOn(EventTarget.prototype, 'removeEventListener');
    await expect(mountMeshScene(options(container))).rejects.toThrow('controlled render failure');
    expect(container.querySelector('canvas')).toBeNull();
    expect(mockRenderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(mockResizeObservers[0].disconnect).toHaveBeenCalledTimes(1);
    expect(window.cancelAnimationFrame).toHaveBeenCalled();
    expect(geometryDispose.mock.calls.length).toBeGreaterThan(0);
    expect(materialDispose.mock.calls.length).toBeGreaterThan(0);
    expect(listenerRegistrations(remove)).toEqual(expect.arrayContaining(listenerRegistrations(add)));
  });

  it('safely cleans partial initialization when ResizeObserver.observe throws before sync exists', async () => {
    mockFailObserve = true;
    const container = document.createElement('div');
    const add = jest.spyOn(EventTarget.prototype, 'addEventListener');
    const remove = jest.spyOn(EventTarget.prototype, 'removeEventListener');
    await expect(mountMeshScene(options(container))).rejects.toThrow('controlled observe failure');
    expect(container.querySelector('canvas')).toBeNull();
    expect(mockResizeObservers[0].disconnect).toHaveBeenCalledTimes(1);
    expect(mockRenderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(listenerRegistrations(remove)).toEqual(expect.arrayContaining(listenerRegistrations(add)));
  });

  it('disposes and reports a post-mount resize failure without double cleanup', async () => {
    const container = document.createElement('div');
    Object.defineProperties(container, { clientWidth: { value: 640 }, clientHeight: { value: 320 } });
    const config = options(container);
    const cleanup = await mountMeshScene(config);
    mockRenderers[0].setSize.mockImplementation(() => { throw new Error('controlled resize failure'); });
    mockResizeObservers[0].callback([], mockResizeObservers[0] as unknown as ResizeObserver);
    expect(config.onContextLost).toHaveBeenCalledTimes(1);
    expect(mockRenderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('canvas')).toBeNull();
    cleanup();
    expect(mockRenderers[0].dispose).toHaveBeenCalledTimes(1);
  });

  it('repaints every material and per-frame neutral/accent in place, then no-ops after disposal', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const geometryDispose = jest.spyOn(THREE.BufferGeometry.prototype, 'dispose');
    const materialDispose = jest.spyOn(THREE.Material.prototype, 'dispose');
    const handle = await mountMeshScene(options(container));
    const next = { accent: '#010101', light: '#020202', edge: '#030303', point: '#040404', shard: '#050505', shardNeutral: '#060606', line: '#070707' };
    handle.updateColors(next);
    expect(mockColors.some((color) => color.value === next.light)).toBe(true);
    expect(mockColors.some((color) => color.value === next.accent)).toBe(true);
    const scene = mockRenderers[0].render.mock.calls[0][0] as mockObject3D;
    const materials: mockMaterial[] = [];
    scene.traverse((object) => { if (object.material) materials.push(object.material); });
    for (const value of [next.edge, next.point, next.shard, next.shardNeutral, next.line, next.accent]) {
      expect(materials.some((material) => material.color.value === value)).toBe(true);
    }
    expect(geometryDispose).not.toHaveBeenCalled();
    expect(materialDispose).not.toHaveBeenCalled();
    handle();
    expect(() => handle.updateColors(next)).not.toThrow();
    expect(materialDispose).toHaveBeenCalled();
  });

  it('distributes four differently sized holograms around the center in one renderer', async () => {
    const container = document.createElement('div');
    Object.defineProperties(container, { clientWidth: { value: 1440 }, clientHeight: { value: 900 } });
    const cleanup = await mountMeshScene({ ...options(container), layout: 'satellites' });
    expect(mockRenderers).toHaveLength(1);
    const scene = mockRenderers[0].render.mock.calls[0][0] as mockObject3D;
    const nodes = scene.children.filter((child) => child.children.length === 3);
    expect(nodes).toHaveLength(4);
    expect(new Set(nodes.map((node) => node.position.x)).size).toBe(4);
    expect(new Set(nodes.map((node) => node.scale.x)).size).toBe(4);
    expect(nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    cleanup();
    expect(container.querySelector('canvas')).toBeNull();
  });

  it('rebuilds four different silhouettes instead of cloning one geometry', async () => {
    const container = document.createElement('div');
    Object.defineProperties(container, { clientWidth: { value: 1440 }, clientHeight: { value: 900 } });
    const cleanup = await mountMeshScene({ ...options(container), layout: 'satellites' });
    const scene = mockRenderers[0].render.mock.calls[0][0] as mockObject3D;
    const nodes = scene.children.filter((child) => child.children.length === 3);
    expect(nodes).toHaveLength(4);
    // The guard against the refactor that started this: copying one geometry into four nodes.
    expect(new Set(nodes.map((node) => node.userData.form)).size).toBe(4);
    expect(new Set(nodes.map((node) => node.children[0].geometry)).size).toBe(4);
    // Depth is part of the composition; flat nodes would fall back to four pins on a plane.
    expect(new Set(nodes.map((node) => Math.round(node.position.z * 100))).size).toBeGreaterThan(1);
    cleanup();
  });

  it('pulses a subset of translucent triangles per form without interpolating across a face', async () => {
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const config = options(document.createElement('div'));
    config.colors.accent = '#000000';
    const cleanup = await mountMeshScene({ ...config, layout: 'satellites' });
    const scene = mockRenderers[0].render.mock.calls[0][0] as mockObject3D;
    const nodes = scene.children.filter((node) => node.userData.form);
    const raf = window.requestAnimationFrame as jest.Mock;
    const at = (ms: number) => {
      clock.mockReturnValue(ms);
      raf.mock.calls[raf.mock.calls.length - 1][0]();
      return nodes.map((node) => {
        const { color, position } = node.children[0].geometry!.attributes;
        expect(color.itemSize).toBe(4);
        expect(color.count).toBe(position.count);
        expect(color.array.every((v, i, data) => i % 12 < 4 || v === data[i - 4])).toBe(true);
        const alpha = color.array.filter((_, i) => i % 12 === 3);
        expect(alpha.every((a) => a > 0 && a < 1)).toBe(true);
        const tones = color.array.filter((_, i) => i % 12 === 0);
        const highlighted = tones.filter((r) => r < 0.5).length;
        expect(highlighted).toBeGreaterThan(0);
        expect(highlighted).toBeLessThan(tones.length / 2);
        return tones;
      });
    };
    expect(nodes).toHaveLength(4);
    const first = at(3000);
    at(5000).forEach((tones, i) => expect(tones).not.toEqual(first[i]));
    cleanup();
  });

  it('keeps bevels and cut ends watertight, without zero-area tips or missing reverse edges', () => {
    for (const { form } of satellites) {
      const edges = new Map<string, number>();
      const facets = satelliteFacets(form);
      expect(facets.some((face) => face.wire)).toBe(true);
      expect(facets.some((face) => !face.wire)).toBe(true);
      for (const { normal, points } of facets) {
        expect(points).toHaveLength(3);
        expect(Math.hypot(...normal)).toBeCloseTo(1);
        points.forEach((point, i) => {
          const next = points[(i + 1) % points.length];
          const key = point.join(',') + '>' + next.join(',');
          edges.set(key, (edges.get(key) ?? 0) + 1);
        });
      }
      const invalid = Array.from(edges).filter(([key, count]) =>
        count !== 1 || !edges.has(key.split('>').reverse().join('>')));
      expect(invalid).toEqual([]);
    }
  });

  it('keeps the apertures facing the camera and the narrow layout clear of the centre during motion', async () => {
    const container = document.createElement('div');
    let width = 1280;
    Object.defineProperties(container, { clientWidth: { get: () => width }, clientHeight: { value: 844 } });
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const cleanup = await mountMeshScene({ ...options(container), interactive: false, layout: 'satellites' });
    const scene = mockRenderers[0].render.mock.calls[0][0] as mockObject3D;
    const nodes = scene.children.filter((node) => node.userData.form);
    const buffers = nodes.map((node) => node.children[0].geometry!.attributes.color);
    const idle = nodes.map((node) => node.position.y);
    width = 390;
    mockResizeObservers[0].callback([], mockResizeObservers[0] as unknown as ResizeObserver);
    const raf = window.requestAnimationFrame as jest.Mock;
    for (let t = 0; t < 120; t += 2) {
      clock.mockReturnValue(t * 1000);
      raf.mock.calls[raf.mock.calls.length - 1][0]();
      for (const node of nodes) {
        if (node.userData.form === 'frame' || node.userData.form === 'ring') {
          // With ZXY rotation the normal's Z component is independent of the roll.
          expect(Math.cos(node.rotation.x) * Math.cos(node.rotation.y)).toBeGreaterThan(0.6);
        }
        expect(Math.abs(node.position.y)).toBeGreaterThan(4 * node.scale.y);
      }
    }
    expect(nodes.map((node) => node.position.y)).not.toEqual(idle);
    expect(mockRenderers).toHaveLength(1);
    buffers.forEach((buffer, i) => {
      expect(nodes[i].children[0].geometry!.attributes.color).toBe(buffer);
      expect(buffer.array.every(Number.isFinite)).toBe(true);
    });
    cleanup();
  });
});
