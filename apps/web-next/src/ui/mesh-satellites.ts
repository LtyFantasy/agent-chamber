/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Login：真实认证与空间接入
 * One set of triangulated profiles feeds mesh-adapter.ts (WebGL) and MeshScene.tsx (static).
 * Keep this file independent of Three so SSR and reduced motion never need the renderer.
 */
export type SatelliteForm = 'frame' | 'crystal' | 'ring' | 'stack';
type Point = readonly [number, number, number];
/** Radius, axial position, base tint and optional wire grid for the outgoing strip.
 * Bevels still carry colour, but stroking them obscures the principal triangles. */
type Profile = readonly [number, number, number, boolean?];
type Facet = { points: Point[]; tint: number; normal: Point; layer: number; wire: boolean };

const turn = Math.PI * 2;

/** Screen anchors are fractions of the viewport. Angles use ZXY, with roll applied last. */
export const satellites = [
  { form: 'frame', compactX: 0.108, x: 0.18, y: 0.31, z: -1.0, size: 1, pitch: 0.33, yaw: -0.12, roll: -0.27, period: 17 },
  { form: 'crystal', compactX: 0.9, x: 0.79, y: 0.26, z: -3.1, size: 0.81, pitch: -0.16, yaw: 0.23, roll: -0.35, period: 23 },
  { form: 'ring', compactX: 0.245, x: 0.215, y: 0.76, z: -0.4, size: 0.73, pitch: -0.39, yaw: 0.54, roll: 0.42, period: 29 },
  { form: 'stack', compactX: 0.755, x: 0.837, y: 0.69, z: -1.9, size: 0.83, pitch: 0.42, yaw: -0.25, roll: -0.13, period: 37 },
] as const;

export type Satellite = typeof satellites[number];

/** Both the bevels and the cut ends need outward normals for the static projection. */
function normalOf([a, b, c]: Point[]): Point {
  const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2];
  const u = c[0] - a[0], v = c[1] - a[1], w = c[2] - a[2];
  const nx = y * w - z * v, ny = z * u - x * w, nz = x * v - y * u;
  const length = Math.hypot(nx, ny, nz);
  return [nx / length, ny / length, nz / length];
}

/** Revolve a bevel profile about Z for open frames, or Y for the upright solids.
 * Radius zero denotes a tip or a cap. Remove duplicate tip vertices before triangulation.
 */
export function satelliteFacets(form: SatelliteForm): Facet[] {
  const facets: Facet[] = [];
  /** Keep the exact section planes. Split the frame's long rails along their length
   * so each pulse occupies a small triangle, never an entire side of the frame. */
  function face(points: Point[], tint: number, layer = 0, wire = false) {
    function triangle(a: Point, b: Point, c: Point) {
      const corners = [a, b, c];
      facets.push({ points: corners, tint, normal: normalOf(corners), layer, wire });
    }
    if (form === 'frame' && points.length === 4) {
      const [a, b, c, d] = points;
      const mix = (p: Point, q: Point, t: number): Point => [
        p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t,
      ];
      let outer = a, inner = d;
      for (let i = 1; i <= 4; i += 1) {
        const nextOuter = i === 4 ? b : mix(a, b, i / 4);
        const nextInner = i === 4 ? c : mix(d, c, i / 4);
        if (i % 2) {
          triangle(outer, nextOuter, nextInner);
          triangle(outer, nextInner, inner);
        } else {
          triangle(outer, nextOuter, inner);
          triangle(nextOuter, nextInner, inner);
        }
        outer = nextOuter;
        inner = nextInner;
      }
      return;
    }
    for (let i = 1; i < points.length - 1; i += 1) triangle(points[0], points[i], points[i + 1]);
  }
  function sweep(profile: Profile[], sides: number, start: number, arc = turn, vertical = false, layer = 0) {
    function section(angle: number): Point[] {
      const c = Math.cos(angle), s = Math.sin(angle);
      return profile.map(([radius, depth]) => vertical
        ? [radius * c, depth, -radius * s] : [radius * c, radius * s, depth]);
    }
    const first = section(start);
    let from = first;
    for (let i = 1; i <= sides; i += 1) {
      const to = i === sides && arc === turn ? first : section(start + arc * i / sides);
      profile.forEach(([radius, , tint, wire], j) => {
        const k = (j + 1) % profile.length;
        if (!radius && !profile[k][0]) return;
        const corners = [from[j]];
        if (radius) corners.push(to[j]);
        if (profile[k][0]) corners.push(to[k]);
        corners.push(from[k]);
        face(corners, tint, layer, wire);
      });
      from = to;
    }
    if (arc < turn) {
      face(first, 0.94);
      face(from.reverse(), 0.94);
    }
  }

  if (form === 'frame') {
    // A deep triangular aperture echoes the mark in the header. The inner wall carries its own grid.
    sweep([[1.02, -0.19, 0.18], [1.1, -0.14, 0.03, true], [1.1, 0.09, 0.12], [1.01, 0.16, 0.025, true],
      [0.75, 0.16, 0.24], [0.68, 0.1, 0.93, true], [0.68, -0.14, 0.48], [0.75, -0.19, 0.06]], 3, turn / 4);
    sweep([[0, -0.17, 0.98, true], [0.157, 0.03, 0.66, true], [0, 0.24, 0]], 4, 0.4, turn, true);
  } else if (form === 'crystal') {
    // Floating crown and pavilion, separated by a short brilliant girdle.
    sweep([[0, 0.22, 0.8], [0.53, 0.22, 0.2], [0.54, 0.29, 0.05, true], [0, 1.18, 0]], 6, 0, turn, true);
    sweep([[0, -0.1, 0.52], [0.48, -0.1, 0.85, true], [0.54, 0, 0.56, true], [0.49, 0.1, 0.92], [0, 0.1, 0]], 6, 0, turn, true);
    sweep([[0, -1.14, 0.12, true], [0.53, -0.29, 0.36], [0.52, -0.22, 0.94], [0, -0.22, 0]], 6, 0, turn, true);
  } else if (form === 'ring') {
    // Two solid arcs with real end faces. The opening remains legible as the ring turns.
    sweep([[0.93, -0.18, 0.2], [1, -0.11, 0.06, true], [1, 0.09, 0.12], [0.93, 0.17, 0.04, true],
      [0.76, 0.17, 0.25], [0.69, 0.09, 0.76, true], [0.69, -0.13, 0.44], [0.76, -0.18, 0.12]], 24, 1.04, 4.88);
    sweep([[0.96, -0.12, 0.89, true], [0.96, 0.08, 0.44], [0.9, 0.14, 0.78, true], [0.74, 0.14, 0.96, true],
      [0.74, -0.12, 0.7]], 4, -0.15, 0.78);
  } else {
    // Three separated, chamfered plates. The central layer is visible even in near profile.
    for (const level of [-1, 0, 1]) {
      const y = level * 0.48;
      const r = level === 0 ? 0.88 : 1;
      const tint = level === 0 ? 0.86 : 0.025;
      // Subdivide the lid itself for the inlay. An overlay flickers in 3D and sorts behind the SVG lid.
      const lid: Profile[] = level === 1 ? [[0.57, y + 0.09, 0.72], [0.51, y + 0.09, tint, true]] : [];
      sweep([[0, y - 0.09, 0.19], [r - 0.07, y - 0.09, 0.3], [r, y - 0.035, tint, true],
        [r, y + 0.035, tint + 0.1], [r - 0.07, y + 0.09, tint, true], ...lid, [0, y + 0.09, 0]], 6, 0, turn, true, level);
    }
  }
  return facets;
}

/** Same rotation order as the WebGL group, for the server-rendered rest pose. */
export function restProjection([x, y, z]: Point, { pitch, yaw, roll }: Satellite): Point {
  const a = x * Math.cos(yaw) + z * Math.sin(yaw);
  const b = z * Math.cos(yaw) - x * Math.sin(yaw);
  const c = y * Math.cos(pitch) - b * Math.sin(pitch);
  return [a * Math.cos(roll) - c * Math.sin(roll), a * Math.sin(roll) + c * Math.cos(roll),
    y * Math.sin(pitch) + b * Math.cos(pitch)];
}
