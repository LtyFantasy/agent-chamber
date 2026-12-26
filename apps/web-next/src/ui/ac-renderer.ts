/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §3、§6
 * A single small WebGL canvas belongs to the workbench header. The login
 * scene uses the same ac-model inside its own renderer instead.
 */
import { resolveTokenValue } from '../theme/resolve';
import { TOKENS } from '../theme/tokens';
import { AC_TRAVEL_SECONDS, acProgress, createAcModel } from './ac-model';

/** Leave the initial legible without drawing identical frames while people work. */
const HOLD_MS = 5200;
const TURN_MS = AC_TRAVEL_SECONDS * 1000;

export function mountAcLogo(three: typeof import('three'), host: HTMLElement, size: number) {
  const renderer = new three.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  const canvas = renderer.domElement;
  const scene = new three.Scene();
  const camera = new three.Camera();
  let model: ReturnType<typeof createAcModel> | undefined;
  let observer: IntersectionObserver | undefined;
  let visible = true, disposed = false, turning = false, returning = false;
  let timer = 0, raf = 0, elapsed = 0, last: number | undefined;
  let fraction = 0;

  function stop() {
    window.clearTimeout(timer);
    cancelAnimationFrame(raf);
    timer = raf = 0;
    last = undefined;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    document.removeEventListener('visibilitychange', resume);
    canvas.removeEventListener('webglcontextlost', dispose);
    observer?.disconnect();
    canvas.remove();
    model?.mesh.geometry.dispose();
    model?.mesh.material.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }

  function active() { return !disposed && visible && !document.hidden; }

  function draw() {
    if (!active() || !model) return;
    try {
      model.setTurn(fraction);
      renderer.render(scene, camera);
      // The fallback remains in the layout and reappears on context loss.
      if (canvas.parentNode !== host) host.appendChild(canvas);
    } catch { dispose(); }
  }

  /** A palette change invalidates one still frame, never the clock or geometry. */
  function updateColors() {
    if (disposed || !model) return;
    model.updateColors({ accent: resolveTokenValue(TOKENS.teal), point: resolveTokenValue(TOKENS.meshPoint) });
    draw();
  }

  function hold() {
    if (!active()) return;
    timer = window.setTimeout(() => {
      timer = 0;
      if (!active()) return;
      turning = true;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }, HOLD_MS);
  }

  function tick(now: number) {
    raf = 0;
    if (!active()) return;
    // Never catch up an interval spent offscreen or hidden.
    elapsed = Math.min(TURN_MS, elapsed + Math.max(0, now - (last ?? now)));
    last = now;
    const progress = acProgress(elapsed / TURN_MS);
    fraction = returning ? 1 - progress : progress;
    draw();
    if (!active()) return;
    if (elapsed < TURN_MS) {
      raf = requestAnimationFrame(tick);
    } else {
      returning = !returning;
      elapsed = 0;
      turning = false;
      hold();
    }
  }

  function resume() {
    stop();
    if (!active()) return;
    draw();
    if (!active()) return;
    if (turning) raf = requestAnimationFrame(tick);
    else hold();
  }

  try {
    // At 38 CSS pixels the diagonal strokes benefit from 2× sampling even
    // when the browser is zoomed out. The backing store stays 76 × 76.
    renderer.setPixelRatio(2);
    renderer.setSize(size, size, false);
    canvas.className = 'absolute inset-0 size-full';
    canvas.setAttribute('aria-hidden', 'true');
    model = createAcModel(three);
    // At the widest intermediate angle the silhouette spans 1.196 units.
    // Scale into the [-1, 1] clip space with a little antialiasing clearance.
    model.frame.set(0, 0, 1.64, 1.64);
    scene.add(model.mesh);
    canvas.addEventListener('webglcontextlost', dispose);
    document.addEventListener('visibilitychange', resume);
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(([entry]) => {
        if (!entry || entry.isIntersecting === visible || disposed) return;
        visible = entry.isIntersecting;
        resume();
      });
      observer.observe(host);
    }
    updateColors();
    hold();
  } catch (error) {
    dispose();
    throw error;
  }
  return { dispose, updateColors };
}
