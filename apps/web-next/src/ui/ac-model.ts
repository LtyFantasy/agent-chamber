/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §3、§6
 * One AC sculpture and sweep for Login and the workbench. Callers own the
 * renderer, projection, clock and disposal. Keep the non-indexed face order
 * for the fragment shader's per-triangle highlights.
 */
type ThreeModule = typeof import('three');

/** Duration of a quarter-turn, excluding the surface-specific hold. */
export const AC_TRAVEL_SECONDS = 2.3;

export function smooth(t: number) {
  return t * t * t * (10 + t * (6 * t - 15));
}

/** Input is normalized elapsed time. The inner ramp accelerates the middle only. */
export function acProgress(t: number) {
  const middle = Math.max(0, Math.min(1, 0.5 + (t - 0.5) / 0.44));
  return 0.58 * smooth(t) + 0.42 * smooth(middle);
}

/** XY is the uninterrupted A, and -ZY the open C.
 * The 52 shared vertices are expanded once into 104 flat-shaded triangles. */
export function createAcModel(three: ThreeModule) {
  const vertices = [
    [0, 0.5, 0.205], [-0.1344, 0.26, 0.402], [0, 0.26, 0.484],
    [0, 0.26, 0.102], [-0.1344, 0.26, 0.262], [0, 0.5, -0.205],
    [0.1344, 0.26, 0.484], [0.1344, 0.26, 0.262], [0.081, 0.26, -0.473],
    [0.094, 0.26, -0.115], [0.112, 0.167, -0.294], [0.049, 0.26, -0.115],
    [-0.061202, 0.118, 0.484], [-0.061202, 0.118, 0.262], [-0.13792, -0.06, 0.484],
    [-0.13792, -0.06, 0.262], [-0.3136, -0.06, 0.377], [-0.3136, -0.06, 0.275],
    [0.061202, 0.118, 0.457], [0.061202, 0.118, 0.262], [0.13792, -0.06, 0.484],
    [0.13792, -0.06, 0.272], [0.3136, -0.06, 0.484], [0.3136, -0.06, 0.277],
    [-0.40432, -0.222, 0.392], [-0.40432, -0.222, 0.262], [-0.191, -0.118, 0.484],
    [-0.207742, -0.222, 0.46], [-0.207742, -0.222, 0.262], [-0.191, -0.118, 0.262],
    [-0.27, -0.26, 0.484], [-0.27, -0.26, 0.102], [0.207742, -0.222, 0.445],
    [0.207742, -0.222, 0.262], [0.40432, -0.222, 0.452], [0.40432, -0.222, 0.262],
    [0.271, -0.26, 0.46], [0.4256, -0.26, 0.328], [0.4256, -0.26, 0.102],
    [0.271, -0.26, 0.102], [-0.56, -0.5, 0.205], [-0.56, -0.5, 0.162],
    [-0.32756, -0.5, 0.181], [-0.32756, -0.5, -0.035], [0.32756, -0.5, 0.18],
    [0.32756, -0.5, -0.023], [0.56, -0.5, 0.205], [0.56, -0.5, -0.205],
    [0.298, -0.26, -0.473], [0.298, -0.26, -0.115], [0.247, -0.167, -0.294],
    [0.356, -0.26, -0.115],
  ];
  const positions: number[] = [], pigments: number[] = [];
  // Positive tint weights shade the body, negative weights use the theme accent.
  function faces(tint: number, indices: number[]) {
    for (const index of indices) {
      positions.push(...vertices[index]);
      pigments.push(tint);
    }
  }
  faces(1, [
    0, 1, 2,  3, 4, 5,  8, 9, 10,  11, 8, 10,  13, 4, 3,  15, 4, 13,  1, 16, 14,
    15, 17, 4,  7, 19, 3,  7, 21, 19,  23, 21, 7,  16, 24, 14,  15, 25, 17,  26, 27, 14,
    15, 28, 29,  30, 27, 26,  29, 28, 31,  24, 26, 14,  15, 29, 25,  29, 31, 25,  27, 32, 14,
    15, 33, 28,  15, 21, 33,  20, 32, 34,  35, 33, 21,  23, 35, 21,  35, 38, 39,  31, 41, 25,
    31, 43, 41,  31, 28, 43,  39, 45, 33,  35, 39, 33,  44, 46, 36,  39, 47, 45,  38, 47, 48,
    48, 49, 50,  38, 48, 51,  51, 48, 50,  39, 51, 49,  49, 51, 50,  1, 0, 5,  1, 5, 4,
    2, 12, 13,  2, 13, 3,  12, 14, 15,  12, 15, 13,  16, 1, 4,  16, 4, 17,  18, 2, 3,
    18, 3, 19,  20, 18, 19,  20, 19, 21,  24, 16, 17,  24, 17, 25,
    32, 27, 28,  32, 28, 33,  14, 20, 21,  14, 21, 15,  22, 34, 35,  22, 35, 23,  34, 37, 38,
    34, 38, 35,  40, 24, 25,  40, 25, 41,  42, 40, 41,  42, 41, 43,  27, 42, 43,  27, 43, 28,
    44, 32, 33,  44, 33, 45,  46, 44, 45,  46, 45, 47,  37, 46, 47,  37, 47, 38,
  ]);
  faces(1.23, [
    3, 5, 8,  3, 8, 11,  7, 11, 9,  9, 11, 10,  24, 30, 26,  32, 20, 14,  20, 34, 22,
    24, 40, 30,  47, 39, 48,  48, 39, 49,  39, 38, 51,
  ]);
  faces(0.53, [
    2, 1, 12,  12, 1, 14,  36, 37, 34,  40, 42, 30,  42, 27, 30,  32, 44, 36,  32, 36, 34,
    36, 46, 37,
  ]);
  faces(-1, [
    0, 2, 6,  5, 7, 8,  8, 7, 9,  7, 3, 11,  6, 20, 22,  0, 6, 7,
    // Wrap the upper A stroke around to the spine of the C.
    6, 22, 23,  6, 23, 7,
  ]);
  faces(-0.73, [
    2, 18, 6,  18, 20, 6,  0, 7, 5,
  ]);
  const geometry = new three.BufferGeometry();
  geometry.setAttribute('position', new three.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('tint', new three.Float32BufferAttribute(pigments, 1));
  geometry.translate(0, 0, -0.0055);
  geometry.computeVertexNormals();
  const frame = new three.Vector4(), turn = new three.Vector4();
  const body = new three.Color(), accent = new three.Color();

  /** Lighting and reflection weights were authored in display space. Convert once per theme. */
  function updateColors(colors: { accent: string; point: string }) {
    accent.set(colors.accent).convertLinearToSRGB();
    body.set(colors.point).convertLinearToSRGB();
    if (body.g > 0.55) body.lerp(accent, 0.08);
    else body.multiplyScalar(0.49).lerp(accent, 0.12);
    return body;
  }

  function setTurn(fraction: number) {
    const angle = fraction * Math.PI / 2;
    const phase = 0.5 + Math.asin(three.MathUtils.clamp(2 * fraction - 1, -1, 1)) / Math.PI;
    const energy = three.MathUtils.smoothstep(Math.min(fraction, 1 - fraction) * 90, 0, 6.5);
    turn.set(Math.sin(angle), Math.cos(angle), -0.665 + 1.505 * phase, energy);
  }

  // The vertex shader projects into the caller’s clip-space frame.
  const material = new three.ShaderMaterial({
    uniforms: { frame: { value: frame }, turn: { value: turn }, body: { value: body }, accent: { value: accent } },
    vertexShader: `
      attribute float tint;
      uniform vec4 frame, turn;
      uniform vec3 body, accent;
      varying vec3 shade, corner;
      varying vec2 facet;
      void main() {
        vec3 eye = vec3(turn.x, 0., turn.y);
        vec3 axis = vec3(turn.y, 0., -turn.x);
        vec3 p = vec3(dot(position, axis), position.y, dot(position, eye));
        vec3 light = normalize(vec3(-.44,.74,.75));
        float facing = abs(dot(normal, eye));
        float rim = pow(max(0.,1.-facing),3.);
        float spec = pow(max(0.,dot(normal,normalize(eye+light))),15.);
        float l = p.x-.27*p.y+.07+.12*eye.x;
        float band = exp(-10.*l*l);
        float g = .48*p.x+p.y+.14-.12*eye.x;
        float glint = exp(-22.*g*g)*band;
        float k = .78+.24*dot(normal,light)+.08*facing+.19*p.z+.16*p.y+.15*band-.08*p.x;
        vec3 pigment = tint < 0. ? accent : body;
        float sheen = (tint < 0. ? .46 : 1.)*(.76*spec+.56*rim+.47*glint+.08*band);
        shade = clamp(pigment*abs(tint)*k + mix(body,accent,.36)*(.55*sheen),0.,1.);
        float slope = .86*dot(normal,axis)+.51*normal.y;
        facet.x = dot(p,vec3(.54,-.84,.12))+.064*slope;
        facet.y = clamp(.76+.30*slope+.12*rim+.12*spec,.45,1.);
        int i = gl_VertexID%3;
        corner = i==0 ? vec3(1.,0.,0.) : (i==1 ? vec3(0.,1.,0.) : vec3(0.,0.,1.));
        gl_Position = vec4(frame.xy + p.xy*frame.zw, -.9-.06*p.z, 1.);
      }
    `,
    fragmentShader: `
      varying vec3 shade, corner;
      varying vec2 facet;
      uniform vec4 turn;
      uniform vec3 accent;
      void main() {
        // The three lobes follow the cut surface. Only the illuminated edges glint.
        float d = facet.x-turn.z;
        float halo = exp(-34.*d*d), beam = exp(-175.*d*d), core = exp(-1600.*d*d);
        vec3 dist = corner/max(fwidth(corner),vec3(.00001));
        float edge = 1.-smoothstep(.15,1.75,min(dist.x,min(dist.y,dist.z)));
        float gain = turn.w*facet.y;
        vec3 color = mix(shade,accent,(.26*halo+.40*beam)*gain);
        color += (1.-color)*accent*(.28*halo+.40*beam)*gain;
        float shine = gain*(.12*beam+.69*core+.35*edge*halo);
        gl_FragColor = vec4(mix(color,vec3(1.),min(shine,.94)),1.);
      }
    `,
  });
  const mesh = new three.Mesh(geometry, material);
  mesh.frustumCulled = false;
  return { mesh, frame, setTurn, updateColors };
}
