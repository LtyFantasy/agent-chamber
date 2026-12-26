/**
 * AGENT-CODE-HOOK | docs/frontend/frontend-architecture.md — Web Next Login
 * One composition split around the existing transparent Three canvas. The
 * LoginTimeline subscriber owns every cue. No second clock or render loop.
 */
import { useUiText } from '../../i18n/client';
import { useId } from 'react';
import { loginFlight, loginFlights, ramp } from '../../ui/login-flight';
import type { LoginFrame } from './login-timeline';

/** The three logical phases keep their theme Token durations, even on a slow frame. */
export function paintLoginSuccess(page: HTMLElement, frame: LoginFrame) {
  const p = frame.progress;
  const t = frame.phase === 'success' ? 1.2 * p : frame.phase === 'boot' ? 1.2 + p : 2.2 + 0.3 * p;
  const flight = loginFlight(t);
  loginFlights.set(page, flight);
  const put = (key: string, value: number, unit = '') =>
    page.style.setProperty('--login-' + key, value.toFixed(4) + unit);
  const open = ramp(t, 0.22, 0.94);
  const beam = t * 4.15 - 1.12;
  put('depart', ramp(t, 0, 0.4));
  put('heading', 1 - ramp(t, 0, 0.29));
  put('field', flight.dim);
  put('visibility', 1 - flight.exit);
  put('zoom', flight.scale);
  put('arrival', ramp(t, 0.27, 0.78));
  put('flash', flight.surge);
  put('turn', (t + 1.25) * 0.12, 'rad');
  put('arc', (t + 1.25) * 0.48 + 0.38, 'rad');
  put('open', 1 - open);
  put('reveal', ramp(t, 0.60, 1.08));
  put('beam', beam, 'rad');
  // Project the head separately so the star keeps its shape at a grazing angle.
  put('beam-x', 256 * Math.cos(beam), 'px');
  put('beam-y', 256 * 0.27 * Math.sin(beam), 'px');
  put('spark', (0.8 + 0.2 * Math.sin(3 * t)) * ramp(t, 0.72, 0.92));
  put('dust', 0.17 * t, 'rad');
  for (let i = 0; i < 7; i++) {
    put('letter-' + i, ramp(t, 0.53 + 0.047 * i, 0.82 + 0.047 * i));
    put('shine-' + i, Math.exp(-(((t - 1.18 - 0.087 * i) * 9) ** 2)));
  }
}

/** Split a real ellipse into front/back arcs. Clip the moving head and
 * tapered tail before flattening the circle, preserving correct occlusion. */
function Tracks({ front }: { front: boolean }) {
  const id = useId();
  return <g transform="rotate(-13.52)" stroke="var(--color-teal)" fill="none">
    <defs>
      <radialGradient id={id + '-glow'}>
        <stop stopColor="var(--color-ink)" />
        <stop offset=".27" stopColor="currentColor" stopOpacity=".56" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </radialGradient>
      <clipPath id={id}><rect x="-330" y={front ? 0 : -330} width="660" height="330" /></clipPath>
    </defs>
    {[256, 269].map((radius, track) => (
      <g key={radius} opacity={track ? 0.39 : 1} transform={track ? 'scale(1 .28)' : 'scale(1 .27)'}>
        <g clipPath={`url(#${id})`}>
          <circle r={radius} strokeWidth="0.9" opacity=".42" vectorEffect="non-scaling-stroke"
            pathLength="2" strokeDasharray="1 1" strokeDashoffset="var(--login-open)" transform={front ? undefined : 'rotate(180)'} />
          <g opacity="var(--login-spark)" transform={track ? 'rotate(45)' : undefined}>
            <g style={{ transform: 'rotate(var(--login-beam))' }}>
              {[1.12, 0.8, 0.52, 0.32, 0.16].map((length, i) =>
                <path key={length} d={`M${radius * Math.cos(length)} ${-radius * Math.sin(length)} A${radius} ${radius} 0 0 1 ${radius} 0`}
                  opacity={0.18 + 0.1 * i} strokeWidth={2.1 - 0.21 * i} vectorEffect="non-scaling-stroke"
                  stroke={i < 2 ? 'var(--color-teal)' : 'var(--color-ink)'} />)}
            </g>
          </g>
        </g>
      </g>
    ))}
    <g clipPath={`url(#${id})`} stroke="none" opacity="var(--login-spark)">
      <g style={{ transform: 'translate(var(--login-beam-x), var(--login-beam-y))' }}>
        <ellipse rx="18" ry="18" fill={`url(#${id}-glow)`} opacity=".52" />
        <ellipse rx="80" ry="2.4" fill={`url(#${id}-glow)`} />
        <path d="M-19 0 -2 -1 0 -14 2 -1 19 0 2 1 0 14 -2 1Z" fill="var(--color-ink)" />
      </g>
    </g>
  </g>;
}

/** Centre and scale match the login-only clip-space projection in mesh-adapter. */
export function LoginOrbit({ front = false }: { front?: boolean }) {
  const tr = useUiText();
  const id = useId();
  // Spread the localized word over the same seven light pulses as the original arc.
  const letters = Array.from(tr('login.success'));
  return <svg className="login-orbit-layer absolute pointer-events-none overflow-visible text-teal"
    viewBox="-355 -385 710 770" fill="none" aria-hidden="true" data-login-orbit={front ? 'front' : 'back'}>
    <defs>
      <radialGradient id={id}>
        <stop stopColor="currentColor" />
        <stop offset=".48" stopColor="currentColor" stopOpacity=".24" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </radialGradient>
    </defs>
    {!front && <>
      <ellipse rx="349" ry="307" fill={`url(#${id})`} opacity=".32" />
      <circle r="167" opacity="var(--login-flash)" fill={`url(#${id})`} />
      <g style={{ transform: 'rotate(var(--login-dust))' }}>
        {Array.from({ length: 72 }, (_, i) => <rect key={i} fill={i % 5 ? 'currentColor' : 'var(--color-ink)'}
          opacity={0.15 + (i * 37 % 62) / 100} x={88 + i * 101 % 327} width={i % 3 ? 1.7 : 2.6} height={i % 3 ? 1.7 : 2.6}
          transform={`rotate(${i * 137.51})`} />)}
      </g>
      <g stroke="currentColor">
        <circle r="144" opacity=".14" />
        <circle r="185" opacity=".35" pathLength="2" strokeDasharray="calc(1 - var(--login-open)) var(--login-open)" transform="rotate(-90)" />
        <circle r="184" opacity=".72" strokeWidth="1.7" pathLength="2" strokeDasharray=".36 .64" style={{ transform: 'rotate(var(--login-arc))' }} />
        <g style={{ transform: 'rotate(var(--login-turn))' }}>
          <circle r="193" strokeWidth="4" opacity=".48" pathLength="144" strokeDasharray=".1 .9" />
          <circle r="196" strokeWidth="9" opacity=".72" stroke="var(--color-ink)" pathLength="12" strokeDasharray=".013 .987" />
        </g>
        {[0, 90, 180, 270].map(angle => <g key={angle} transform={`rotate(${angle + 45})`}>
          <path opacity=".44" d="M203 -68A214 214 0 0 1 214 -9M214 9A214 214 0 0 1 203 68M206 0H219" />
          <rect x="212" y="-2" width="4" height="4" fill="currentColor" />
        </g>)}
        <path d="M-257 0H-205M205 0H257" opacity=".5" />
        <path d="M-213 0h4M209 0h4" strokeWidth="3" />
      </g>
      <Tracks front={false} />
      <g textAnchor="middle" fill="var(--color-ink)" className="font-display font-medium">
        {letters.map((letter, i) => {
          const position = letters.length > 1 ? i / (letters.length - 1) : 0.5;
          const pulse = Math.round(position * 6);
          return <g key={i} transform={`rotate(${(position - 0.5) * 61.2}) translate(0 -155) scale(1.15)`} className="text-title">
            <text opacity={`var(--login-letter-${pulse})`} className="login-success-letter"
              style={{ transform: `translateY(calc((1 - var(--login-letter-${pulse})) * 12px))` }}>{letter}</text>
            <text opacity={`var(--login-shine-${pulse})`} className="login-success-letter">{letter}</text>
          </g>;
        })}
        <g opacity="var(--login-reveal)">
          <path stroke="currentColor" d="M-101 119H-78M78 119H101" />
          <path fill="currentColor" d="M-109 -123l3 3 -3 3 -3 -3ZM109 -123l3 3 -3 3 -3 -3Z" />
          <text y="125" letterSpacing="2" className="font-sans text-step-15">{tr('login.opening')}</text>
          <text y="162" className="text-step-11-5" letterSpacing="2.5" fill="var(--color-teal-d)">AGENT CHAMBER</text>
        </g>
      </g>
    </>}
    {front && <>
      <Tracks front />
      <g opacity="var(--login-flash)">
        <ellipse rx="335" ry="2" fill={`url(#${id})`} />
        <ellipse rx="227" ry="26" opacity=".35" fill={`url(#${id})`} />
        <path d="M-30 0 -2 -1 0 -19 2 -1 30 0 2 1 0 19 -2 1Z" fill="var(--color-ink)" opacity=".75" />
      </g>
    </>}
  </svg>;
}
