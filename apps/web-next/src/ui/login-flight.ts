/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Login
 * Share the login clock's latest projection with the existing mesh RAF. Keys are
 * the owning page, so no timing or animation state can leak into other scenes.
 */
import { acProgress } from './ac-model';

export function ramp(t: number, start: number, end: number) {
  const p = Math.min(1, Math.max(0, (t - start) / (end - start)));
  return p * p * (3 - 2 * p);
}

/** Cue positions in the approved 2.5 s composition, scaled by the caller's phase Tokens. */
export function loginFlight(t: number) {
  const surge = Math.exp(-(((t - 0.79) * 5) ** 2));
  const exit = ramp(t, 2.18, 2.5);
  const turn = (start: number, span: number) => acProgress(Math.min(1, Math.max(0, (t - start) / span)));
  return {
    travel: ramp(t, 0, 0.79), surge, exit,
    scale: 1 + 0.13 * exit,
    away: turn(0.04, 0.95), back: turn(1.19, 0.90),
    sweep: ramp(t, 1.64, 2.30),
    dim: 1 - 0.72 * ramp(t, 0.12, 0.79),
  };
}

export const loginFlights = new WeakMap<Element, ReturnType<typeof loginFlight>>();
