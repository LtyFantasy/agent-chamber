/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Overview §2
 * The static SVG and the lazy WebGL renderer share the exact same folded mesh.
 * Coordinates are numeric here so SSR never has to import Three.
 */
type Point = readonly [number, number, number];
type Corner = { origin: Point; end: Point; fraction: number };
type Facet = { part: number; corners: [Corner, Corner, Corner]; shade: number; tint: number; cap: boolean };

const unit = ([x, y, z]: Point): Point => {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
};
function cross([x, y, z]: Point, [a, b, c]: Point): Point {
  return [y * c - z * b, z * a - x * c, x * b - y * a];
}
const normals: Point[] = [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]];
const tips: Point[] = [[1, 0, -1], [0, 1, -1], [-1, 0, 1], [0, 1, 1]];

/** Local XY frames in four tetrahedral planes. Their twelve tips form a cuboctahedron. */
export const interlockFrames = normals.map((normal, i) => {
  const n = unit(normal), u = unit(tips[i]);
  return { u, v: cross(n, u), n };
});

// Starting view of study 03, rows of its orthonormal world-to-view basis.
export const interlockView: Point[] = [
  [0.62669, -0.73522, 0.25828], [0.59461, 0.23694, -0.76831], [0.50368, 0.63507, 0.58566],
];

/** Each half-edge retracts into its own corner before the four closed frames separate. */
export function interlockFacets() {
  const faces: Facet[] = [];
  let seed = 7369;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  // Diamond section with raised ridges. The two half-edges share the same miter.
  const profile = [[1.204, 0], [0.987, 0.091], [0.796, 0], [1.017, -0.091]];
  const corners = [0, 1, 2].map((i) => profile.map(([r, z]): Point =>
    [r * Math.cos(i * Math.PI * 2 / 3), r * Math.sin(i * Math.PI * 2 / 3), z]));
  for (let part = 0; part < interlockFrames.length; part++) {
    for (let k = 0; k < 3; k++) for (const direction of [1, -1]) {
      const a = corners[k], b = corners[(k + direction + 3) % 3];
      const ring = (row: number) => a.map((origin, j) => ({
        origin, end: b[j], fraction: row === 0 ? 0 : row === 3 ? 1 : (row + (random() - 0.5) * 0.51) / 3,
      }));
      const face = (p: Corner, q: Corner, r: Corner, bright: boolean, cap = false) => {
        const v = random(), w = random();
        const tint = cap ? 0.9 : bright ? 0.94 : v < 0.088 ? 0.6 + 0.4 * w : v < 0.225 ? 0.29 + 0.17 * w : 0.014 + w * 0.07;
        faces.push({ part, corners: [p, q, r], shade: 0.16 + random() * 0.84, tint, cap });
      };
      let first = ring(0);
      for (let row = 0; row < 3; row++) {
        const next = ring(row + 1);
        for (let j = 0; j < 4; j++) {
          const other = (j + 1) % 4;
          const p = first[j], q = first[other], r = next[other], s = next[j];
          const lit = k === part % 3 && row === 0 && j === 0 && direction > 0;
          if (random() < 0.48) { face(p, q, r, lit); face(r, s, p, lit); }
          else { face(q, r, s, lit); face(s, p, q, lit); }
        }
        first = next;
      }
      face(first[0], first[1], first[2], false, true);
      face(first[2], first[3], first[0], false, true);
    }
  }
  return faces;
}

/** Painter's order for the non-WebGL path. Quantization keeps SSR hydration stable. */
export function stillInterlock() {
  return interlockFacets().filter((face) => !face.cap).map(({ part, corners, tint, shade }) => {
    const { u, v, n } = interlockFrames[part];
    const points = corners.map(({ origin, end, fraction }) => {
      const [x, y, z] = origin.map((o, j) => o + (end[j] - o) * fraction * 0.5);
      const [a, b, c] = u.map((m, j) => m * x + v[j] * y + n[j] * z);
      return interlockView.map(([dx, dy, dz]) => dx * a + dy * b + dz * c);
    });
    const path = 'M' + points.map(([x, y]) => Math.round(x * 100) + ' ' + Math.round(-y * 100)).join('L') + 'Z';
    const depth = points.reduce((sum, p) => sum + p[2], 0) / 3;
    return { path, depth, tint, shade };
  }).sort((a, b) => a.depth - b.depth);
}

function ease(from: number, to: number, value: number) {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * t * (10 - 15 * t + 6 * t * t);
}
function travel(a: number, b: number, t: number) {
  return 0.63 * Math.min(1, Math.max(0, (t - a) / (b - a))) + 0.37 * ease(a, b, t);
}

/** Time is visible, unpaused seconds. The turn ends at the exact starting attitude. */
export function interlockPose(seconds: number) {
  // Restart the assembled interval after the closing sweep, never mid-unfold.
  const rotation = 10, demonstration = 8.25;
  const t = seconds % (rotation + demonstration);
  const phase = Math.max(0, (t - rotation) / demonstration);
  const spread = travel(0.055, 0.407, phase) - travel(0.60, 0.94, phase);
  const turn = Math.min(1, t / rotation) * 2 * Math.PI;
  return {
    spread,
    yaw: turn - 0.22 * Math.sin(turn) + 0.29 * Math.sin(ease(0.06, 0.93, phase) * Math.PI * 2),
    half: 0.5 - 0.346 * (ease(0, 0.185, spread) - ease(0.48, 0.7, spread)),
    distance: 0.78 * ease(0.16, 0.55, spread) + 1.45 * ease(0.48, 0.87, spread)
      + 0.005 * Math.sin(seconds * 1.54) * (1 - ease(0, 0.1, spread)),
    unfold: ease(0.805, 1, spread),
    align: ease(0.165, 0.8, spread),
    radius: 1.245 + 1.92 * ease(0.16, 0.9, spread),
    sweep: Math.max(0, Math.min(1, (phase - 0.88) / 0.12)),
  };
}
