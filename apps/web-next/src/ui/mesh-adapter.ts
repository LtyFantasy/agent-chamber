/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Three 主题热更新与资源生命周期。
 * [代码职责] 返回可调用销毁句柄及 updateColors，在原地更新共享材质和逐帧颜色。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — DOM、SVG、Canvas、Three 与字体。
 * [关键不变量] updateColors 不销毁几何/材质、不重置动画；dispose 后调用安全无操作。
 * [关联代码] mesh-satellites.ts — 登录造型；mesh-interlock.ts — Overview 四体投影；src/ui/MeshScene.tsx — revision 与导入竞态；tests/mesh-adapter.test.ts — 全材质及销毁后回归。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import type * as THREE from 'three';
import { createInterlock } from './mesh-interlock';
import { loginFlights } from './login-flight';
import { AC_TRAVEL_SECONDS, acProgress, createAcModel, smooth } from './ac-model';
import { satelliteFacets, satellites, type Satellite } from './mesh-satellites';

export interface MeshColors {
  accent: string;
  light: string;
  edge: string;
  point: string;
  shard: string;
  shardNeutral: string;
  line: string;
}

/**
 * Screen-space sync target for one geometry-anchored callout.
 * The adapter owns the projection; the DOM nodes stay owned by React.
 */
export interface MeshCalloutTarget {
  /**
   * Local-space direction resolved once at mount to the nearest real vertex.
   * Preferred over `vertex`: quadrants stay meaningful across geometry tweaks,
   * while buffer fractions silently land wherever the tessellation happens to sit.
   */
  anchor?: readonly [number, number, number];
  /** Vertex index (or, in (0,1), a buffer fraction) used when `anchor` is absent. */
  vertex?: number;
  /** Which way the elbow runs away from the projected vertex. */
  side: 'left' | 'right';
  /** Vertical offset in px applied after projection. */
  dy: number;
  /** Labelled block that receives the translate transform. */
  label: HTMLElement | null;
  /** Three-point leader polyline (vertex → elbow → horizontal run). */
  line: SVGPolylineElement | null;
  /** Marker square seated exactly on the projected vertex. */
  mark: SVGRectElement | null;
}

export interface MeshAdapterOptions {
  container: HTMLDivElement;
  seed: number;
  stretch: number;
  detail: number;
  interactive: boolean;
  reducedMotion: boolean;
  colors: MeshColors;
  layout?: 'single' | 'satellites' | 'interlock';
  onContextLost: () => void;
  /** Single and interlock support annotated vertices. Satellites pass none. */
  callouts?: readonly MeshCalloutTarget[];
}

/** Callable disposal plus in-place palette updates; tests replace this adapter rather than jsdom WebGL. */
export type MeshCleanup = (() => void) & {
  /** Repaint existing materials and per-frame colors; disposed handles become safe no-ops. */
  updateColors: (next: MeshColors) => void;
  /** Freeze the interlock playhead without disposing the canvas. */
  setPaused?: (paused: boolean) => void;
};

type ThreeModule = typeof import('three');

function seeded(seed: number): () => number {
  let value = seed >>> 0;
  return () => { value = (value * 1664525 + 1013904223) >>> 0; return value / 4294967296; };
}

/** Deterministic value noise keeps every silhouette reproducible from the scene seed. */
type Noise = (x: number, y: number, z: number) => number;

interface BuiltForm {
  geometry: THREE.BufferGeometry;
  /** Deduplicated vertex cloud; index-free primitives repeat corners, which would double every sprite. */
  points: THREE.BufferGeometry;
  /** Half-width, used to normalise the scanning band per silhouette. */
  extentX: number;
}

function collect(THREE_MODULE: ThreeModule, geometry: THREE.BufferGeometry): BuiltForm {
  geometry.computeVertexNormals();
  const position = geometry.attributes.position as THREE.BufferAttribute;
  const unique: number[] = [];
  const seen = new Set<string>();
  let extentX = 0;
  for (let index = 0; index < position.count; index += 1) {
    const x = position.getX(index);
    const y = position.getY(index);
    const z = position.getZ(index);
    extentX = Math.max(extentX, Math.abs(x));
    const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(x, y, z);
    }
  }
  const points = new THREE_MODULE.BufferGeometry();
  points.setAttribute('position', new THREE_MODULE.Float32BufferAttribute(unique, 3));
  return { geometry, points, extentX: Math.max(0.2, extentX) };
}

/** Unshared vertices let adjacent triangles change colour independently.
 * The outline includes coplanar diagonals, which EdgesGeometry deliberately omits. */
function buildSatellite(three: ThreeModule, piece: Satellite, seed: number) {
  const faces = satelliteFacets(piece.form);
  const vertices = faces.flatMap(({ points }) => points.flat());
  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(vertices, 3));
  // Only broad strips carry lines. A temporary position buffer lets Three deduplicate
  // shared edges, including the diagonals of coplanar triangles, once per mount.
  const strips = new three.BufferGeometry();
  const grid = faces.flatMap(({ points, wire }) => wire ? points.flat() : []);
  strips.setAttribute('position', new three.Float32BufferAttribute(grid, 3));
  const outline = new three.WireframeGeometry(strips);
  strips.dispose();
  const random = seeded(Math.round(seed * 977 + piece.period * 1000));
  const pulses = faces.map(({ tint, points, wire }) => ({
    tint: tint * 0.13,
    peak: wire ? 0.98 : 0.32,
    center: (points[0][0] + points[1][0] + points[2][0]) / 3,
    phase: random() * Math.PI * 2,
    rate: 0.65 + random() * 0.65,
  }));
  return { ...collect(three, geometry), pulses, outline };
}

function buildSpecimen(THREE_MODULE: ThreeModule, stretch: number, detail: number, seed: number, noise: Noise): BuiltForm {
  const vertex = new THREE_MODULE.Vector3();
  // Anchored shard: elongated, tapered and rippled along X; the Overview specimen and demo reference.
  const geometry = new THREE_MODULE.IcosahedronGeometry(1, detail);
  const position = geometry.attributes.position as THREE.BufferAttribute;
  for (let index = 0; index < position.count; index += 1) {
    vertex.fromBufferAttribute(position, index);
    const scale = 1 + noise(vertex.x, vertex.y, vertex.z) * 0.38;
    const taper = 1 - Math.abs(vertex.x) * 0.25 + (vertex.x > 0 ? 0.12 : 0);
    position.setXYZ(index, vertex.x * stretch * scale, vertex.y * 0.85 * scale * taper + Math.sin(vertex.x * 2.4 + seed) * 0.25, vertex.z * 0.8 * scale * taper);
  }
  return collect(THREE_MODULE, geometry);
}

interface FloatingShard {
  mesh: THREE.Mesh;
  outline: THREE.LineLoop;
  /** Preserve which palette role this fragment uses when the theme changes. */
  accent: boolean;
  /** Resting position; offsets are absolute so long sessions never accumulate drift. */
  base: THREE.Vector3;
  drift: THREE.Vector3;
  phase: number;
  amplitude: number;
}

/** Dynamically load Three only for this local scene and dispose every owned GPU/DOM resource. */
export async function mountMeshScene(options: MeshAdapterOptions): Promise<MeshCleanup> {
  const THREE_MODULE = await import('three');
  const { container, seed, stretch, detail, interactive, reducedMotion, colors, onContextLost, callouts = [] } = options;
  const layout = options.layout ?? 'single';
  let width = Math.max(1, container.clientWidth);
  let height = Math.max(1, container.clientHeight);
  /** Reused every frame; per-frame allocation here would churn the GC at 60fps. */
  const calloutProjection = new THREE_MODULE.Vector3();
  /** Cached label boxes, keyed by callout order; measuring every frame would force layout. */
  const labelWidths = new Map<number, number>();
  const labelHeights = new Map<number, number>();
  let renderer: THREE.WebGLRenderer | undefined;
  let scene: THREE.Scene | undefined;
  let observer: ResizeObserver | undefined;
  let intersection: IntersectionObserver | null = null;
  let raf = 0;
  let lost = false;
  let visible = true;
  let disposed = false;
  /** Camera distance without the slow breathing offset; anchors are laid out against this value. */
  let baseCameraZ = 9;
  const listenerCleanups: (() => void)[] = [];
  const listen = (target: EventTarget, type: string, listener: EventListener) => {
    target.addEventListener(type, listener);
    listenerCleanups.push(() => target.removeEventListener(type, listener));
  };
  /** Shared geometries/materials are deduplicated before disposal across all satellites. */
  const dispose: MeshCleanup = Object.assign(() => {
    if (disposed) return;
    disposed = true;
    lost = true;
    cancelAnimationFrame(raf);
    observer?.disconnect();
    intersection?.disconnect();
    listenerCleanups.splice(0).reverse().forEach((remove) => remove());
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    scene?.traverse((object) => {
      const drawable = object as THREE.Mesh;
      if (drawable.geometry) geometries.add(drawable.geometry);
      const owned = Array.isArray(drawable.material) ? drawable.material : drawable.material ? [drawable.material] : [];
      owned.forEach((material) => materials.add(material));
    });
    geometries.forEach((geometry) => geometry.dispose());
    materials.forEach((material) => material.dispose());
    renderer?.dispose();
    renderer?.domElement.remove();
  }, { updateColors() { /* Assigned by the selected scene before first paint. */ } });
  const fail = () => {
    if (disposed) return;
    dispose();
    onContextLost();
  };
  const contextLost: EventListener = (event) => {
    event.preventDefault();
    fail();
  };

  try {
    renderer = new THREE_MODULE.WebGLRenderer({ antialias: true, alpha: true });
    const density = window.devicePixelRatio || 1;
    renderer.setPixelRatio(layout === 'interlock' ? Math.max(1.5, Math.min(2, density)) : Math.min(window.innerWidth < 768 ? 1.5 : 2, density));
    renderer.setSize(width, height);
    renderer.domElement.setAttribute('aria-hidden', 'true');
    renderer.domElement.style.position = 'absolute';
    renderer.domElement.style.inset = '0';
    container.appendChild(renderer.domElement);
    scene = new THREE_MODULE.Scene();
    // A hidden or paused scene must not skip ahead on return.
    let paused = false;
    let repaint: (() => void) | undefined;
    const canvas = renderer.domElement;
    const activate = (render: (elapsed: number) => void) => {
      let previous = 0, elapsed = 0;
      const active = () => !disposed && !lost && !document.hidden && visible;
      const paint = () => {
        if (!active()) return;
        try { render(elapsed); } catch { fail(); }
      };
      repaint = paint;
      const tick = () => {
        if (!active() || paused) return;
        const now = performance.now();
        elapsed += Math.max(0, now - previous) / 1000;
        previous = now;
        paint();
        if (active() && !paused) raf = requestAnimationFrame(tick);
      };
      const sync = () => {
        cancelAnimationFrame(raf);
        if (!active()) return;
        previous = performance.now();
        render(elapsed);
        if (!reducedMotion && !paused && active()) raf = requestAnimationFrame(tick);
      };
      const syncSafely = () => {
        try { sync(); } catch { fail(); }
      };
      if (layout === 'interlock') dispose.setPaused = (next: boolean) => {
        if (disposed || paused === next) return;
        paused = next;
        syncSafely();
      };
      listen(canvas, 'webglcontextlost', contextLost);
      listen(document, 'visibilitychange', syncSafely);
      intersection = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
        if (!entry || visible === entry.isIntersecting) return;
        visible = entry.isIntersecting;
        syncSafely();
      });
      intersection?.observe(container);
      sync();
    };
    const mouse = { x: 0, y: 0, targetX: 0, targetY: 0, down: false, last: 0, lastY: 0, drag: 0, pitch: 0 };
    const onMove = (event: PointerEvent) => {
      const bounds = container.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      mouse.targetX = ((event.clientX - bounds.left) / bounds.width - 0.5) * 2;
      mouse.targetY = ((event.clientY - bounds.top) / bounds.height - 0.5) * 2;
      if (mouse.down) {
        mouse.drag += (event.clientX - mouse.last) * 0.008;
        mouse.pitch += (event.clientY - mouse.lastY) * 0.008;
        mouse.last = event.clientX;
        mouse.lastY = event.clientY;
        if (paused) repaint?.();
      }
    };
    const onDown = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest?.('button')) return;
      mouse.down = true;
      mouse.last = event.clientX;
      mouse.lastY = event.clientY;
    };
    const onUp = () => { mouse.down = false; };
    if (interactive) {
      listen(container, 'pointermove', (event) => onMove(event as PointerEvent));
      listen(container, 'pointerdown', (event) => onDown(event as PointerEvent));
      listen(window, 'pointerup', onUp);
      listen(window, 'pointercancel', onUp);
    }
    if (layout === 'interlock') {
      const model = createInterlock(THREE_MODULE, scene, renderer, options);
      const resize = () => {
        if (disposed || !container.clientWidth || !container.clientHeight) return;
        try {
          renderer?.setSize(container.clientWidth, container.clientHeight);
          model.resize();
          if (paused || reducedMotion) repaint?.();
        } catch { fail(); }
      };
      observer = new ResizeObserver(resize);
      observer.observe(container);
      if (model.area !== container) observer.observe(model.area);
      for (const { label } of callouts) if (label) observer.observe(label);
      model.resize();
      model.updateColors(colors);
      dispose.updateColors = (next: MeshColors) => {
        if (disposed) return;
        model.updateColors(next);
        if (paused || reducedMotion) repaint?.();
      };
      activate((time) => model.render(time, mouse.drag, mouse.pitch));
      return dispose;
    }
    const camera = new THREE_MODULE.PerspectiveCamera(32, width / height, 0.1, 100);
    camera.position.set(0, 0, baseCameraZ);
    const noise = (x: number, y: number, z: number) => Math.sin(x * 2.1 + seed) * Math.cos(y * 3.3 - seed * 0.7) * 0.5 + Math.sin(z * 2.7 + x * 1.3 + seed * 1.9) * 0.35 + Math.cos(x * 4.7 + y * 1.1) * 0.15;
    const random = seeded(Math.round(seed * 1000));

    const field = layout === 'satellites';
    // Only the login header opts in. The UI kit also demonstrates satellites.
    const anchor = field && !reducedMotion
      ? container.closest('[data-login-phase]')?.querySelector<SVGSVGElement>('[data-login-mark] svg')
      : null;
    const mark = anchor ? loginMark(THREE_MODULE, anchor, container) : null;
    if (mark) {
      scene.add(mark.mesh);
      mark.updateColors(colors);
      listen(window, 'scroll', mark.align);
    }
    // The Overview and Login use the same two-sided, translucent per-triangle colour buffer.
    const faceMaterial = new THREE_MODULE.MeshBasicMaterial({
      vertexColors: true, transparent: true, side: THREE_MODULE.DoubleSide, depthWrite: false,
    });
    const edgeMaterial = new THREE_MODULE.LineBasicMaterial({ color: colors.edge, transparent: true, depthWrite: !field, opacity: field ? 0.31 : 0.45 });
    const pointMaterial = new THREE_MODULE.PointsMaterial({ color: colors.point, size: field ? 0.024 : 0.045, sizeAttenuation: true, transparent: field, opacity: field ? 0.2 : 1 });

    const placements: readonly (Satellite | undefined)[] = field ? satellites : [undefined];
    const holograms = placements.map((piece) => {
      const satellite = piece ? buildSatellite(THREE_MODULE, piece, seed) : undefined;
      const built = satellite ?? buildSpecimen(THREE_MODULE, stretch, detail, seed, noise);
      const position = built.geometry.attributes.position as THREE.BufferAttribute;
      const faceCount = Math.floor(position.count / 3);
      const spark = seeded(Math.round(seed * 977));
      built.geometry.setAttribute('color', new THREE_MODULE.BufferAttribute(new Float32Array(position.count * 4), 4));
      const activation = new Float32Array(faceCount);
      const baseAlpha = new Float32Array(faceCount);
      for (let face = 0; face < faceCount; face += 1) {
        baseAlpha[face] = 0.08 + spark() * 0.22;
        if (!piece && spark() < 0.12) activation[face] = 0.4 + spark() * 0.6;
      }
      const group = new THREE_MODULE.Group();
      // The form is part of the node contract: a future refactor back to clone() would be testable.
      group.userData.form = piece?.form ?? 'shard';
      group.add(new THREE_MODULE.Mesh(built.geometry, faceMaterial));
      group.add(new THREE_MODULE.LineSegments(satellite?.outline ?? new THREE_MODULE.EdgesGeometry(built.geometry, 1), edgeMaterial));
      group.add(new THREE_MODULE.Points(built.points, pointMaterial));
      scene!.add(group);
      return {
        group, geometry: built.geometry, activation, baseAlpha, faceCount, extentX: built.extentX,
        piece, pulses: satellite?.pulses, scale: 1, anchorX: 0, anchorY: 0,
      };
    });

    /**
     * Direction anchors are resolved once, against the rest-pose buffer: the specimen's
     * rotation must never re-pick a callout's vertex mid-turn (leader lines would jump),
     * and the buffer repeats coordinates across faces, so an index fraction is no anchor
     * at all — two fractions can share one point. -1 means "use `vertex` verbatim".
     */
    const anchorIndices = callouts.map((callout) => {
      if (!callout.anchor || holograms.length === 0) return -1;
      const [dx, dy, dz] = callout.anchor;
      const target = Math.hypot(dx, dy, dz) || 1;
      const position = holograms[0].geometry.attributes.position as THREE.BufferAttribute;
      let best = 0;
      let bestDot = -Infinity;
      for (let index = 0; index < position.count; index += 1) {
        const length = Math.hypot(position.getX(index), position.getY(index), position.getZ(index)) || 1;
        const dot = (position.getX(index) * dx + position.getY(index) * dy + position.getZ(index) * dz) / (length * target);
        if (dot > bestDot) { bestDot = dot; best = index; }
      }
      return best;
    });
    /** Scratch buffers and side groups are fixed for the mount; the render loop runs at 60fps. */
    const calloutX = new Float64Array(callouts.length);
    const calloutY = new Float64Array(callouts.length);
    const calloutRun = new Float64Array(callouts.length);
    const calloutWidth = new Float64Array(callouts.length);
    const calloutHeight = new Float64Array(callouts.length);
    const leftOrders = callouts.flatMap((callout, order) => (callout.side === 'left' ? [order] : []));
    const rightOrders = callouts.flatMap((callout, order) => (callout.side === 'right' ? [order] : []));

    const shards = new THREE_MODULE.Group();
    scene.add(shards);
    const shardData: FloatingShard[] = [];
    // The Overview field is wider than the login field: a sparse ring hugging the specimen
    // leaves the stage edges empty, and immersion comes from fragments reaching the frame.
    const shardCount = layout === 'single' ? 34 : 12;
    const shardReach = layout === 'single' ? 1.12 : 1;
    for (let index = 0; index < shardCount; index += 1) {
      const size = (0.08 + random() * 0.28) * (field ? 0.36 : 1);
      const geometry = new THREE_MODULE.BufferGeometry().setFromPoints([new THREE_MODULE.Vector3(0, size, 0), new THREE_MODULE.Vector3(-size * 0.9, -size * 0.5, 0), new THREE_MODULE.Vector3(size * 0.7, -size * 0.7, 0)]);
      const teal = random() < 0.55;
      const mesh = new THREE_MODULE.Mesh(geometry, new THREE_MODULE.MeshBasicMaterial({ color: teal ? colors.shard : colors.shardNeutral, transparent: true, opacity: field ? 0.24 : teal ? 0.35 : 0.3, side: THREE_MODULE.DoubleSide, depthWrite: false }));
      const outline = new THREE_MODULE.LineLoop(geometry, new THREE_MODULE.LineBasicMaterial({ color: colors.line, transparent: true, opacity: field ? 0.25 : 0.5 }));
      const angle = random() * Math.PI * 2;
      const radius = (1.6 + random() * 1.6) * shardReach;
      mesh.position.set(Math.cos(angle) * radius * stretch * 0.75, Math.sin(angle) * radius * 0.75, (random() - 0.5) * 2);
      mesh.rotation.set(random() * 6, random() * 6, random() * 6);
      outline.position.copy(mesh.position);
      outline.rotation.copy(mesh.rotation);
      shards.add(mesh, outline);
      shardData.push({
        mesh, outline, accent: teal,
        base: new THREE_MODULE.Vector3().copy(mesh.position),
        drift: new THREE_MODULE.Vector3(random() - 0.5, random() - 0.5, random() - 0.5).multiplyScalar(0.01),
        phase: random() * 6,
        amplitude: 0.12 + random() * 0.22,
      });
    }
    let scan: THREE.Mesh | undefined;
    let scanMaterial: THREE.MeshBasicMaterial | undefined;
    if (layout === 'single') {
      scanMaterial = new THREE_MODULE.MeshBasicMaterial({ color: colors.accent, transparent: true, opacity: 0.35, depthWrite: false });
      scan = new THREE_MODULE.Mesh(new THREE_MODULE.PlaneGeometry(0.02, 3.2), scanMaterial);
      scene.add(scan);
    }
    /** Resolve radius in screen space first. Perspective depth must not move a piece into the form. */
    const layoutHolograms = () => {
      const halfTan = Math.tan((camera.fov * Math.PI) / 360);
      const compact = width < 740;
      const radius = compact ? Math.min(width * 0.082, height * 0.054)
        : Math.min(height * 0.16, width * 0.1, (width / 2 - 224) * 0.33);
      holograms.forEach((node) => {
        const piece = node.piece;
        if (!piece) return;
        const unit = 2 * halfTan * (baseCameraZ - piece.z) / height;
        // Reserve the max-w-md panel (28 rem) and clearance for bevels and the full orbit.
        const maxInset = (width / 2 - 224) * 0.65 / width;
        const left = compact ? piece.compactX
          : piece.x < 0.5 ? Math.min(piece.x, maxInset) : Math.max(piece.x, 1 - maxInset);
        // Leave the first 72px clear of the upper pair in compact login windows.
        const upper = mark ? Math.max(0.15, (72 + 1.2 * radius) / height) : 0.15;
        const top = compact ? (piece.y < 0.5 ? upper : 0.943) : piece.y;
        node.anchorX = (left - 0.5) * width * unit;
        node.anchorY = (0.5 - top) * height * unit;
        node.scale = radius * unit * piece.size;
      });
    };
    const resize = () => {
      if (disposed) return;
      try {
        const nextWidth = container.clientWidth;
        const nextHeight = container.clientHeight;
        if (nextWidth <= 0 || nextHeight <= 0) return;
        width = nextWidth;
        height = nextHeight;
        renderer?.setSize(width, height);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        baseCameraZ = Math.max(9, 9 * (1.6 / (width / height)));
        camera.position.z = baseCameraZ;
        layoutHolograms();
        mark?.align();
      } catch {
        fail();
      }
    };
    observer = new ResizeObserver(resize);
    observer.observe(container);
    if (anchor) observer.observe(anchor);
    for (const word of mark?.words ?? []) {
      if (word) observer.observe(word);
    }
    resize();
    const started = performance.now();
    const neutral = new THREE_MODULE.Color(colors.light);
    const accent = new THREE_MODULE.Color(colors.accent);
    const faceColor = new THREE_MODULE.Color();
    const updateColors = (next: MeshColors) => {
      if (disposed) return;
      edgeMaterial.color.set(next.edge);
      pointMaterial.color.set(next.point);
      scanMaterial?.color.set(next.accent);
      for (const shard of shardData) {
        (shard.mesh.material as THREE.MeshBasicMaterial).color.set(shard.accent ? next.shard : next.shardNeutral);
        (shard.outline.material as THREE.LineBasicMaterial).color.set(next.line);
      }
      neutral.set(next.light);
      accent.set(next.accent);
      mark?.updateColors(next);
    };
    dispose.updateColors = updateColors;
    const render = () => {
      if (disposed || !renderer || !scene) return;
      const time = (performance.now() - started) / 1000;
      const fieldLight = mark?.update(time) ?? 1;
      mouse.x += (mouse.targetX - mouse.x) * 0.05;
      mouse.y += (mouse.targetY - mouse.y) * 0.05;
      // The memory field itself drifts: a fixed camera over fixed props reads as a still frame.
      if (field) {
        camera.position.x = Math.sin(time * 0.045) * 0.065;
        camera.position.y = Math.sin(time * 0.033 + 1.7) * 0.06;
        camera.position.z = baseCameraZ + Math.sin(time * 0.027 + 0.6) * 0.11;
      }
      holograms.forEach((node, index) => {
        // Staggered entrance: four shapes popping on the same frame is the tell of a generated scene.
        const entrance = reducedMotion ? 1 : Math.min(1, Math.max(0, (time - index * 0.16) / 1.5));
        const eased = 1 - Math.pow(1 - entrance, 3);
        if (node.piece) {
          const piece = node.piece;
          const phase = index * 1.9;
          const orbit = time * Math.PI * 2 / piece.period + phase;
          const spin = time * (index % 2 === 0 ? 0.11 : -0.14);
          const { position, rotation, scale } = node.group;
          position.x = node.anchorX + Math.cos(orbit) * node.scale * 0.09;
          position.y = node.anchorY + Math.sin(orbit) * node.scale * 0.12;
          position.z = piece.z + Math.sin(orbit * 0.6 + 1.1) * 0.14;
          // Only spin on a symmetry axis. A full yaw would turn the open shapes into slivers.
          const upright = piece.form === 'crystal' || piece.form === 'stack';
          rotation.order = 'ZXY';
          rotation.x = piece.pitch + Math.sin(orbit * 0.8) * 0.11 + mouse.y * 0.2;
          rotation.y = piece.yaw + (upright ? spin : Math.sin(orbit * 0.72) * 0.19) + mouse.x * 0.35 + mouse.drag;
          rotation.z = piece.roll + (piece.form === 'ring' ? spin : Math.sin(orbit * 0.54) * 0.1);
          scale.setScalar(node.scale * (0.94 + 0.06 * eased));
        } else {
          node.group.rotation.y = Math.sin(time * 0.15) * 0.45 + mouse.x * 0.35 + mouse.drag;
          node.group.rotation.x = Math.sin(time * 0.21) * 0.12 + mouse.y * 0.2;
          node.group.rotation.z = Math.sin(time * 0.09) * 0.12;
          node.group.scale.setScalar(0.85 + 0.15 * eased);
          if (random() < 0.08) node.activation[Math.floor(random() * node.faceCount)] = 1;
        }
        const scanX = ((time * 0.35) % 1) * node.extentX * 2 - node.extentX;
        const band = node.extentX * 0.45;
        const nodePosition = node.geometry.attributes.position as THREE.BufferAttribute;
        const nodeColors = (node.geometry.attributes.color as THREE.BufferAttribute).array as Float32Array;
        for (let face = 0; face < node.faceCount; face += 1) {
          const pulse = node.pulses?.[face];
          const x = pulse ? pulse.center : nodePosition.getX(face * 3);
          const near = Math.max(0, 1 - Math.abs(x - scanX) / band) * (pulse ? 0.13 : 0.25);
          // A narrow crest lights a scattered subset. Absolute time keeps the same
          // fade at 30 or 120 Hz, with no timers or per-frame allocations.
          if (pulse) {
            const crest = Math.max(0, (Math.sin(time * pulse.rate + pulse.phase) - 0.8) * 5);
            node.activation[face] = pulse.tint + crest * crest * pulse.peak;
          } else {
            node.activation[face] *= 0.992;
          }
          const energy = Math.min(1, node.activation[face] + near);
          faceColor.copy(neutral).lerp(accent, energy);
          const alpha = (node.baseAlpha[face] + energy * 0.5) * eased * fieldLight;
          for (let corner = 0; corner < 3; corner += 1) {
            const offset = (face * 3 + corner) * 4;
            nodeColors[offset] = faceColor.r;
            nodeColors[offset + 1] = faceColor.g;
            nodeColors[offset + 2] = faceColor.b;
            nodeColors[offset + 3] = alpha;
          }
        }
        node.geometry.attributes.color.needsUpdate = true;
      });
      if (scan && scanMaterial) {
        const sweep = holograms[0].extentX;
        scan.position.x = ((time * 0.35) % 1) * sweep * 2 - sweep;
        scanMaterial.opacity = 0.25 * (1 - Math.pow(1 - Math.min(1, time / 1.6), 3));
      }
      if (mark) pointMaterial.opacity = 0.2 * fieldLight;
      edgeMaterial.opacity = fieldLight * (field ? 0.27 : 0.45) * (1 - Math.pow(1 - Math.min(1, time / 1.6), 3));
      // The fragment cloud turns on its own in the login field; the Overview specimen keeps its old coupling.
      shards.rotation.y = field ? time * 0.012 : holograms[0].group.rotation.y * 0.6;
      for (const shard of shardData) {
        shard.mesh.rotation.x += shard.drift.x;
        shard.mesh.rotation.y += shard.drift.y;
        shard.mesh.position.x = shard.base.x + Math.sin(time * 0.23 + shard.phase) * shard.amplitude;
        shard.mesh.position.y = shard.base.y + Math.cos(time * 0.19 + shard.phase * 1.3) * shard.amplitude;
        shard.outline.rotation.copy(shard.mesh.rotation);
        shard.outline.position.copy(shard.mesh.position);
      }
      renderer.render(scene, camera);
      // Geometry-anchored callouts: project a real vertex, never a screen-space guess.
      // The polyline is (vertex → elbow → horizontal run) so the run stays level while the
      // anchor follows the shape's rotation; a straight ray would cut through the specimen.
      if (callouts.length > 0 && holograms.length > 0) {
        const specimen = holograms[0];
        const vertices = specimen.geometry.attributes.position as THREE.BufferAttribute;
        const lastIndex = vertices.count - 1;
        for (const [order, callout] of callouts.entries()) {
          // A value in (0,1) addresses a fraction of the buffer so anchors survive detail changes;
          // an integer addresses an exact vertex; a direction anchor wins over both.
          const resolved = anchorIndices[order];
          const declared = callout.vertex ?? 0;
          const raw = resolved >= 0 ? resolved : declared > 0 && declared < 1 ? Math.round(declared * lastIndex) : Math.trunc(declared);
          const index = Math.min(Math.max(0, raw), lastIndex);
          calloutProjection.fromBufferAttribute(vertices, index).applyMatrix4(specimen.group.matrixWorld).project(camera);
          // Measure once: `offsetWidth`/`offsetHeight` force layout, and four per frame is waste.
          if (!labelWidths.has(order) || labelWidths.get(order) === 0) labelWidths.set(order, callout.label?.offsetWidth ?? 0);
          if (!labelHeights.has(order) || labelHeights.get(order) === 0) labelHeights.set(order, callout.label?.offsetHeight ?? 0);
          calloutX[order] = (calloutProjection.x * 0.5 + 0.5) * width;
          calloutY[order] = (-calloutProjection.y * 0.5 + 0.5) * height;
          calloutWidth[order] = labelWidths.get(order) ?? 0;
          calloutHeight[order] = labelHeights.get(order) ?? 0;
          calloutRun[order] = calloutY[order] + callout.dy;
        }
        /**
         * Same-side stacks keep a readable gap and then shift as one block: two vertices
         * can project within a few pixels of each other as the specimen turns, and a
         * stacked pair of panels is unreadable even when each one is individually in bounds.
         */
        const spread = (members: readonly number[]) => {
          if (members.length === 0) return;
          const sorted = [...members].sort((a, b) => calloutRun[a] - calloutRun[b]);
          for (let k = 1; k < sorted.length; k += 1) {
            const previous = sorted[k - 1];
            const current = sorted[k];
            const floor = calloutRun[previous] + (calloutHeight[previous] + calloutHeight[current]) / 2 + 26;
            if (calloutRun[current] < floor) calloutRun[current] = floor;
          }
          const top = sorted[0];
          const bottom = sorted[sorted.length - 1];
          const overflow = calloutRun[bottom] + calloutHeight[bottom] / 2 + 10 - height;
          const underflow = 10 + calloutHeight[top] / 2 - calloutRun[top];
          const shift = overflow > 0 ? -overflow : underflow > 0 ? underflow : 0;
          if (shift !== 0) for (const order of sorted) calloutRun[order] += shift;
          // A stack taller than the stage cannot honour both edges; keep every label inside.
          for (const order of sorted) {
            const limit = Math.max(calloutHeight[order] / 2 + 10, height - calloutHeight[order] / 2 - 10);
            calloutRun[order] = Math.min(Math.max(calloutHeight[order] / 2 + 10, calloutRun[order]), limit);
          }
        };
        spread(leftOrders);
        spread(rightOrders);
        for (const [order, callout] of callouts.entries()) {
          const ax = calloutX[order];
          const ay = calloutY[order];
          const run = calloutRun[order];
          const direction = callout.side === 'left' ? -1 : 1;
          const elbowX = ax + direction * 34;
          const boxWidth = calloutWidth[order];
          const reach = ax + direction * 142;
          // Keep the block inside the stage; a clipped panel is worse than a shorter leader.
          const boxLeft = boxWidth > 0
            ? Math.min(Math.max(8, direction < 0 ? reach - boxWidth : reach), Math.max(8, width - boxWidth - 8))
            : reach;
          const boxEdge = direction < 0 ? boxLeft + boxWidth : boxLeft;
          callout.line?.setAttribute('points', `${ax.toFixed(1)},${ay.toFixed(1)} ${elbowX.toFixed(1)},${run.toFixed(1)} ${boxEdge.toFixed(1)},${run.toFixed(1)}`);
          callout.mark?.setAttribute('x', (ax - 5).toFixed(1));
          callout.mark?.setAttribute('y', (ay - 5).toFixed(1));
          if (callout.label) callout.label.style.transform = `translate(${boxLeft.toFixed(1)}px, ${run.toFixed(1)}px) translateY(-50%)`;
        }
      }
    };
    activate(render);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Only Login attaches DOM lettering and the halo to the shared model. */
function loginMark(three: ThreeModule, anchor: SVGSVGElement, container: HTMLElement) {
  const model = createAcModel(three);
  const { mesh, frame } = model;
  const heading = anchor.closest('h1');
  const halo = heading?.querySelector<HTMLElement>('[data-login-halo]');
  let haloLevel = -1;
  function updateColors(colors: MeshColors) {
    const body = model.updateColors(colors);
    // A 4em × 1.25em field of facets, clipped to the live Jost glyphs in CSS.
    // Leave some faces unpainted so the underlying gradient remains visible.
    // Generate only on palette changes, never during the rotation.
    const shadow = body.clone().multiplyScalar(0.72).convertSRGBToLinear().getStyle();
    const glint = new three.Color(colors.accent).lerp(new three.Color(colors.light), 0.12).getStyle();
    const facets = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 208 65" preserveAspectRatio="none">
      <g fill="${shadow}">
        <path opacity=".58" d="M1 6 16 22 7 31Z M28 15 45 30 33 38Z M53 20 72 27 60 39Z M87 9 100 25 89 34Z M100 25 113 17 105 38Z M128 12 144 26 136 39Z M154 19 169 27 160 38Z M183 9 201 27 190 36Z"/>
        <path opacity=".68" d="M7 31 24 42 12 55Z M33 38 45 30 49 48Z M60 39 78 34 71 55Z M89 34 105 38 98 56Z M105 38 127 29 122 49Z M136 39 154 32 146 54Z M160 38 175 33 164 53Z M190 36 206 48 187 55Z"/>
        <path opacity=".46" d="M2 38 7 31 9 46Z M16 28 24 42 21 30Z M37 24 43 32 46 28Z M50 37 54 46 42 39Z M56 26 63 30 60 39Z M75 26 82 37 78 34Z M89 34 95 39 96 28Z M104 12 111 27 105 23Z M123 31 130 34 121 41Z M139 29 146 34 152 26Z M154 29 163 30 160 38Z"/>
      </g>
      <g fill="${glint}">
        <path opacity=".54" d="M7 31 16 22 24 42Z M24 42 33 38 28 58Z M45 30 53 20 60 39Z M60 39 72 27 78 34Z M89 34 100 25 105 38Z M105 38 117 30 127 29Z M136 39 144 26 154 32Z M160 38 169 27 175 33Z M175 33 190 36 187 55Z"/>
        <path opacity=".32" d="M0 41 7 31 12 55Z M12 55 24 42 28 58Z M33 38 49 48 43 59Z M60 39 71 55 54 49Z M78 34 89 34 79 52Z M98 56 105 38 111 55Z M122 49 136 39 128 54Z M146 54 160 38 164 53Z M164 53 175 33 187 55Z"/>
        <path opacity=".65" d="M4 33 10 22 7 31Z M18 32 27 27 24 42Z M30 36 36 29 33 38Z M45 30 54 34 51 38Z M60 39 65 42 60 48Z M72 27 78 34 81 29Z M83 35 91 28 89 34Z M105 23 111 27 105 38Z M122 35 128 39 122 46Z M132 32 139 29 136 39Z M146 34 155 38 152 32Z M160 38 165 39 160 49Z"/>
      </g>
    </svg>`;
    heading?.style.setProperty('--login-facets', `url("data:image/svg+xml,${encodeURIComponent(facets)}")`);
  }
  // Cache both endpoints on layout changes only. Measuring the actual inline
  // boxes keeps the mesh on the type baseline even after a font swap or zoom.
  const word = (name: string) => {
    const element = heading?.querySelector<HTMLElement>(`[data-login-word="${name}"]`);
    const initial = element?.querySelector<HTMLElement>('[data-login-initial]');
    const suffix = element?.querySelector<HTMLElement>('[data-login-suffix]');
    const endpoint = new three.Vector4();
    let opacity = -1;
    const reveal = (amount: number) => {
      const next = amount * amount;
      if (!suffix || next === opacity) return;
      opacity = next;
      suffix.style.opacity = String(next);
      const fading = next > 0 && next < 1;
      suffix.style.transform = fading ? `translateY(${(1 - next) * 0.08}em)` : '';
      suffix.style.filter = fading ? `blur(${(1 - next) * 0.055}em)` : '';
    };
    const measure = (field: DOMRect) => {
      const rect = (initial ?? anchor).getBoundingClientRect();
      // The sculpted glyph spans one model unit vertically. Clip space spans two.
      const scale = initial ? 2 * rect.height : Math.min(rect.width, rect.height) / 0.6;
      endpoint.set(
        (rect.left + rect.right - 2 * field.left) / field.width - 1,
        1 - (rect.top + rect.bottom - 2 * field.top) / field.height,
        scale / field.width, scale / field.height,
      );
      return rect.bottom > field.top && rect.top < field.bottom;
    };
    return { element, endpoint, measure, reveal };
  };
  const agent = word('agent'), chamber = word('chamber');
  const page = anchor.closest('[data-login-phase]');
  let width = 0, height = 0;
  const align = () => {
    const field = container.getBoundingClientRect();
    if (!field.width || !field.height) { mesh.visible = false; return; }
    width = field.width;
    height = field.height;
    const aVisible = agent.measure(field), cVisible = chamber.measure(field);
    mesh.visible = aVisible || cVisible;
  };
  const travel = AC_TRAVEL_SECONDS, hold = 0.86, leg = travel + hold;
  let elapsed = 0, previous = 0;
  const update = (time: number) => {
    const flight = page && loginFlights.get(page);
    // Freeze the precise idle pose, including a turn in progress. Recompute its
    // anchor from the measured endpoints so resize/scroll still work mid-flight.
    if (!flight) elapsed += Math.min(0.05, time - previous);
    previous = time;
    const u = Math.max(0, (elapsed % leg - hold) / travel);
    const progress = acProgress(u);
    const returning = Math.floor(elapsed / leg) % 2 === 1;
    const fraction = returning ? 1 - progress : progress;
    // Travel directly between the two initial slots around peak rotation.
    // Neither the first reveal nor fading out a suffix moves the anchors.
    const position = returning ? 1 - u : u;
    const glide = smooth(three.MathUtils.clamp((position - 0.32) / 0.36, 0, 1));
    frame.lerpVectors(agent.endpoint, chamber.endpoint, glide);
    if (flight && width && height) {
      const { travel, away, back, surge, scale, sweep, dim } = flight;
      // Match the responsive SVG viewBox in LoginSuccess, in clip space.
      const unit = Math.min(width / (width < 640 ? 566 : 710), height / 770) * scale;
      const size = 2 * 149 * unit * (1 + 0.038 * surge);
      mesh.visible = true;
      frame.x *= 1 - travel;
      frame.y += (0.038 + 10 * unit / height - frame.y) * travel;
      frame.z += (size / width - frame.z) * travel;
      frame.w += (size / height - frame.w) * travel;
      const start = fraction < 0.5 ? 0 : 1;
      model.setTurn(fraction + (1 - start - fraction) * away + (2 * start - 1) * back);
      if (sweep > 0 && sweep < 1) {
        const light = mesh.material.uniforms.turn.value;
        light.z = -0.85 + 1.83 * sweep;
        light.w = Math.sin(Math.PI * sweep);
      }
      return dim;
    }
    const visibility = smooth(three.MathUtils.clamp((Math.abs(position - 0.5) - 0.025) / 0.30, 0, 1))
      * smooth(Math.min(elapsed / 0.6, 1));
    agent.reveal(position < 0.5 ? visibility : 0);
    chamber.reveal(position < 0.5 ? 0 : visibility);
    // A soft, stationary pool of light peaks at the half-turn. Quantize the
    // opacity so resting frames and tiny changes do not invalidate styles.
    const level = Math.round(35 + 50 * (4 * fraction * (1 - fraction)));
    if (halo && level !== haloLevel) {
      halo.style.opacity = String(level / 100);
      haloLevel = level;
    }
    model.setTurn(fraction);
  };
  return { mesh, align, update, updateColors, words: [agent.element, chamber.element] };
}
