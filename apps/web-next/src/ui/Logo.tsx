'use client';
/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §3、§6
 * Logo is static by default for authentication, reduced motion and unavailable WebGL.
 * Only the workbench opts into the animated AC model. The label never rotates.
 */
import { useEffect, useRef } from 'react';
import { useTheme } from '../theme/ThemeProvider';
import { AC_PATHS } from './ac-paths';
import { mountAcLogo } from './ac-renderer';
import { useReducedMotion } from './motion';

function StaticMark({ size }: { size: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="-60 -60 120 120" fill="currentColor">
      <path fillRule="evenodd" d={AC_PATHS.outline} />
      <path d={AC_PATHS.crown} fill="var(--color-teal)" />
      <path d={AC_PATHS.ridge} fill="var(--color-mesh-point)" />
      <path d={AC_PATHS.bar} fill="var(--color-mesh-edge)" />
    </svg>
  );
}

function RotatingMark({ size }: { size: number }) {
  const host = useRef<HTMLSpanElement>(null);
  const animation = useRef<ReturnType<typeof mountAcLogo> | null>(null);
  const reduced = useReducedMotion();
  const { themeRevision } = useTheme();

  useEffect(() => { animation.current?.updateColors(); }, [themeRevision]);
  useEffect(() => {
    if (reduced || !window.WebGL2RenderingContext) return;
    let cancelled = false;
    void import('three').then((three) => {
      if (cancelled || !host.current || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      // Resolve the live palette after loading Three, even if it changed in flight.
      animation.current = mountAcLogo(three, host.current, size);
    }).catch(() => { /* The static projection is already visible. */ });
    return () => {
      cancelled = true;
      animation.current?.dispose();
      animation.current = null;
    };
  }, [reduced, size]);

  return <span ref={host} className="relative inline-flex [&:has(canvas)>svg]:invisible"><StaticMark size={size} /></span>;
}

export function Logo({ size = 40, label, animated = false }: { size?: number; label?: string; animated?: boolean }) {
  return (
    <span className="inline-flex shrink-0" aria-hidden={label ? undefined : true} role={label ? 'img' : undefined} aria-label={label}>
      {animated ? <RotatingMark size={size} /> : <StaticMark size={size} />}
    </span>
  );
}
