/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Overview §2
 * Owns study 03's geometry, material and projection. The shared adapter owns
 * the single canvas, visibility clock, pointer events and disposal.
 */
import type * as THREE from 'three';
import { interlockFacets, interlockFrames, interlockPose, interlockView } from './interlock-model';
import type { MeshAdapterOptions, MeshColors } from './mesh-adapter';

const vertexShader = `
attribute vec3 bary;
attribute vec3 detail;
uniform vec4 frame;
varying vec3 bc;
varying vec3 vView;
varying vec3 vInfo;

void main(){
  bc=bary;
  vInfo=detail;

  vec4 p=modelViewMatrix*vec4(position,1.);
  vView=p.xyz;
  gl_Position=vec4(p.xy * frame.xy + frame.zw,0.,1.);
}`;
const fragmentShader = `
varying vec3 bc;
varying vec3 vView;
varying vec3 vInfo;

uniform float elapsed, sweep, px, span, glow;
uniform vec3 ink, fog, edge, mint, sea, glint;
void main(){
  vec3 norm=normalize(cross(dFdx(vView),dFdy(vView)));
  float facing=abs(norm.z);
  float li=dot(norm,normalize(vec3(-.47,.83,.67)))*.5+.5;
  float key=vInfo.y;
  float id=vInfo.z;
  float depth=clamp(.5+vView.z/(1.96*span),0.,1.);
  float shade=clamp(.58*li+.23*key+.25*depth,0.,1.);
  float crystal=sin(id*1.63+elapsed*.94+key*163.);
  float loc=dot(vView.xy,vec2(.73,-.60))/span;
  float head=1.52*(sweep*2.-1.);
  float strip=exp(-abs(head-loc)*8.);
  float flash=exp(-abs(head-loc)*53.);
  float flicker=smoothstep(.92,1.,crystal)*.39*smoothstep(.78,.96,key);
  float tint=clamp(vInfo.x*(.84+.16*crystal)+flicker+.36*strip,0.,1.);
  vec3 base=mix(ink,fog,smoothstep(.20,.89,shade));
  base=mix(base,glint,.14*pow(facing,3.));
  vec3 hue=mix(sea,mint,smoothstep(.22,.95,shade));
  vec3 face=mix(base,hue,tint);
  // Stronger facets toward the viewer allow the eye to follow one rail
  // across an overlap, even when the other three are visible behind it.
  float shadow=pow(1.-li,2.)*.45+.22*(1.-key);
  face=mix(face,ink,shadow*.40);
  face+=.035*glint*pow(shade,4.);
  vec3 line=smoothstep(vec3(.0),max(fwidth(bc),vec3(0.00005))*px*.82,bc);
  float outline=1.-min(line.x,min(line.y,line.z));
  vec3 stroke=mix(edge,sea,tint*.68);
  float hollow=smoothstep(.03,.89,depth);
  float opacity=mix(.34,.79,hollow)+.19*tint;
  float width=mix(.31,.76,hollow)*outline;
  vec3 col=mix(face,stroke,width);
  float spec=pow(clamp(dot(norm,normalize(vec3(-.15,.29,1.))),0.,1.),14.);
  col+=glint*(.064*spec+.10*strip);
  col=mix(col,mint,glow*.35);
  col=mix(col,glint,clamp(.80*flash+.25*strip*outline+glow*.1,0.,1.));
  gl_FragColor=vec4(col,clamp(opacity+.18*width+.16*strip,.0,.98));
}`;

/** A frame stays attached to the same metric through both motion phases. */
function frameIndex(x: number, y: number) {
  return x < 0 ? (y > 0 ? 1 : 2) : (y > 0 ? 3 : 0);
}

export function createInterlock(
  three: typeof THREE, scene: THREE.Scene, renderer: THREE.WebGLRenderer, options: MeshAdapterOptions,
) {
  const { container, callouts = [] } = options;
  const area = container.querySelector<HTMLElement>('[data-interlock-frame]') ?? container;
  const camera = new three.Camera();
  const faces = interlockFacets();
  const count = faces.length;
  const geometry = new three.BufferGeometry();
  const positions = new three.BufferAttribute(new Float32Array(9 * count), 3).setUsage(three.DynamicDrawUsage);
  const detail = new three.BufferAttribute(new Float32Array(9 * count), 3);
  const bary = new three.BufferAttribute(new Float32Array(9 * count), 3);
  const indices = new three.BufferAttribute(new Uint16Array(3 * count), 1).setUsage(three.DynamicDrawUsage);
  const depth = new Float32Array(count);
  const order = faces.map((_, i) => i);
  const bases = new Float32Array(count * 9), offsets = new Float32Array(count * 9);
  faces.forEach((face, i) => face.corners.forEach(({ origin, end, fraction }, j) => {
    const vertex = 3 * i + j;
    bases.set(origin, vertex * 3);
    for (let axis = 0; axis < 3; axis++) offsets[vertex * 3 + axis] = (end[axis] - origin[axis]) * fraction;
    bary.setXYZ(vertex, Number(j === 0), Number(j === 1), Number(j === 2));
    detail.setXYZ(vertex, face.tint, face.shade, face.part);
  }));
  geometry.setAttribute('position', positions).setAttribute('bary', bary).setAttribute('detail', detail);
  geometry.setIndex(indices);

  const color = () => ({ value: new three.Color() });
  const uniforms = {
    frame: { value: new three.Vector4() },
    elapsed: { value: 0 }, sweep: { value: 0 }, glow: { value: 0 }, span: { value: 1 }, px: { value: 1 },
    ink: color(), fog: color(), edge: color(), mint: color(), sea: color(), glint: color(),
  };
  const material = new three.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false, side: three.DoubleSide, forceSinglePass: true,
    uniforms, vertexShader, fragmentShader,
  });
  const mesh = new three.Mesh(geometry, material);
  mesh.frustumCulled = false;
  scene.add(mesh);

  // The shader mixes in display space, just like the themed static SVG.
  function updateColors(colors: MeshColors) {
    const edge = uniforms.edge.value.set(colors.point).convertLinearToSRGB();
    const light = uniforms.fog.value.set(colors.light).convertLinearToSRGB();
    const mint = uniforms.mint.value.set(colors.shard).convertLinearToSRGB();
    uniforms.ink.value.set(colors.edge).convertLinearToSRGB().lerp(edge, 0.16);
    uniforms.glint.value.copy(light).lerp(mint, 0.12);
    uniforms.sea.value.set(colors.accent).convertLinearToSRGB().lerp(edge, 0.48);
    if (light.g < edge.g) {
      uniforms.ink.value.copy(light);
      light.copy(edge).lerp(mint, 0.14);
      uniforms.glint.value.copy(edge);
    }
  }

  const basis = new three.Matrix4();
  const [x, y, z] = interlockView;
  const hero = new three.Quaternion().setFromRotationMatrix(basis.set(...x, 0, ...y, 0, ...z, 0, 0, 0, 0, 1)).normalize();
  // Align the tetrahedron to the four fixed metric quadrants as it unfolds.
  const flat = new three.Quaternion().setFromRotationMatrix(basis.set(
    0, 0, 1, 0,  0, -1, 0, 0,  1, 0, 0, 0,  0, 0, 0, 1,
  ));
  const frames = interlockFrames.map(({ u, v, n }, i) => {
    const normal = new three.Vector3(...n);
    const assembled = new three.Quaternion().setFromRotationMatrix(basis.makeBasis(new three.Vector3(...u), new three.Vector3(...v), normal));
    const tilt = Math.sign(n[2]) * 0.14;
    const forward = Math.PI / 2 + (i === 3 ? 2 * Math.PI / 3 : i === 2 ? -2 * Math.PI / 3 : 0);
    const shown = new three.Quaternion().setFromEuler(new three.Euler(0.23 * Math.sign(n[1]), 0.25 * Math.sign(n[2]), forward - tilt));
    const displayed = flat.clone().invert().multiply(shown);
    return { normal, assembled, displayed, matrix: new three.Matrix4() };
  });
  const direction = new three.Vector3(), point = new three.Vector3();
  const rotation = new three.Quaternion(), angles = new three.Euler();
  const center = new three.Vector3();
  let cx = 0, cy = 0, diameter = 0, width = 1, height = 1;
  const labels = callouts.map((item) => {
    const [dx, dy, dz] = item.anchor ?? [item.side === 'left' ? -1 : 1, -item.dy, 0];
    const part = frameIndex(dx, dy);
    // Resolve a real, non-retracting corner in this frame once. Depth sorting
    // only permutes the index buffer, never the vertex addresses used here.
    direction.set(dx, dy, dz).normalize().applyQuaternion(hero.clone().invert()).applyQuaternion(frames[part].assembled.clone().invert());
    let vertex = 0, best = -Infinity;
    faces.forEach((face, f) => {
      if (face.part !== part) return;
      face.corners.forEach(({ origin, fraction }, j) => {
        if (fraction !== 0) return;
        const score = point.set(...origin).dot(direction);
        if (score > best) { best = score; vertex = f * 3 + j; }
      });
    });
    return { item, vertex, x: 0, y: 0, vertical: 0, side: item.side === 'left' ? -1 : 1 };
  });

  // Geometry and SVG leaders share one viewport. Read layout only on resize.
  function resize() {
    width = Math.max(1, container.clientWidth);
    height = Math.max(1, container.clientHeight);
    const innerWidth = area.clientWidth || width, innerHeight = area.clientHeight || height;
    cx = (area === container ? 0 : area.offsetLeft) + innerWidth / 2;
    cy = (area === container ? 0 : area.offsetTop) + innerHeight / 2;
    diameter = Math.min(innerWidth, innerHeight);
    for (const entry of labels) {
      const { label } = entry.item;
      if (!label) continue;
      // Narrow screens place the cards above and below the model. Connect
      // to the nearest edge, never through the translucent body of a card.
      const bottom = label.offsetTop + label.offsetHeight;
      entry.vertical = bottom <= area.offsetTop ? 1 : label.offsetTop >= area.offsetTop + innerHeight ? -1 : 0;
      entry.x = label.offsetLeft + (entry.vertical ? label.offsetWidth / 2 : entry.side < 0 ? label.offsetWidth : 0);
      entry.y = entry.vertical > 0 ? bottom : entry.vertical < 0 ? label.offsetTop : label.offsetTop + label.offsetHeight / 2;
    }
  }

  const sortDepth = (a: number, b: number) => depth[a] - depth[b];
  function render(time: number, drag: number, pitch: number) {
    const pose = interlockPose(time);
    const scale = diameter / (2 * pose.radius);
    uniforms.frame.value.set(2 * scale / width, 2 * scale / height, 2 * cx / width - 1, 1 - 2 * cy / height);
    uniforms.elapsed.value = time;
    uniforms.sweep.value = pose.sweep;
    uniforms.px.value = renderer.getPixelRatio();
    uniforms.span.value = pose.radius;
    uniforms.glow.value = Math.sin(Math.PI * pose.sweep) ** 2;
    mesh.quaternion.copy(hero).slerp(flat, pose.align);
    mesh.quaternion.premultiply(rotation.setFromEuler(angles.set(pitch, pose.yaw + drag, 0, 'XYZ')));
    mesh.updateMatrix();
    for (const frame of frames) {
      rotation.copy(frame.assembled).slerp(frame.displayed, pose.unfold);
      center.copy(frame.normal).multiplyScalar(pose.distance);
      center.x *= 1 - 0.65 * pose.unfold;
      frame.matrix.makeRotationFromQuaternion(rotation).setPosition(center);
    }
    // Sorting transparent objects leaves holes at overlaps. Reorder individual
    // triangles back to front in a single draw, preserving the four link IDs.
    const p = positions.array, view = mesh.matrix.elements;
    for (let i = 0; i < count; i++) {
      const m = frames[faces[i].part].matrix.elements;
      let zSum = 0;
      for (let k = i * 9; k < i * 9 + 9; k += 3) {
        const a = bases[k] + offsets[k] * pose.half;
        const b = bases[k + 1] + offsets[k + 1] * pose.half;
        const c = bases[k + 2] + offsets[k + 2] * pose.half;
        p[k] = m[0] * a + m[4] * b + m[8] * c + m[12];
        p[k + 1] = m[1] * a + m[5] * b + m[9] * c + m[13];
        p[k + 2] = m[2] * a + m[6] * b + m[10] * c + m[14];
        zSum += p[k] * view[2] + p[k + 1] * view[6] + p[k + 2] * view[10];
      }
      depth[i] = zSum;
    }
    positions.needsUpdate = true;
    order.sort(sortDepth);
    let length = 0;
    for (const i of order) {
      if (faces[i].cap && pose.half >= 0.4999) continue;
      indices.array[length++] = 3 * i;
      indices.array[length++] = 3 * i + 1;
      indices.array[length++] = 3 * i + 2;
    }
    indices.needsUpdate = true;
    geometry.setDrawRange(0, length);
    renderer.render(scene, camera);
    for (const { item, vertex, x: endX, y: endY, side, vertical } of labels) {
      point.fromBufferAttribute(positions, vertex).applyMatrix4(mesh.matrix);
      const ax = cx + point.x * scale, ay = cy - point.y * scale;
      const elbowX = vertical ? endX : endX - side * Math.min(30, Math.abs(ax - endX) * 0.4);
      const elbowY = endY + vertical * Math.min(14, Math.abs(ay - endY) * 0.4);
      item.line?.setAttribute('points', `${ax.toFixed(1)},${ay.toFixed(1)} ${elbowX.toFixed(1)},${elbowY.toFixed(1)} ${endX},${endY}`);
      item.mark?.setAttribute('x', (ax - 5).toFixed(1));
      item.mark?.setAttribute('y', (ay - 5).toFixed(1));
    }
  }
  return { area, resize, updateColors, render };
}
