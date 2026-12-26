'use client';

import { useUiText } from '../i18n/client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useAuth } from './auth/AuthProvider';
import { readExperienceFacets } from '../lib/experience-api';
import { withAuthRetry } from '../lib/auth-retry';
import { cn } from '../utils/cn';

export const EXPERIENCE_REVIEW_POLL_MS = 30_000;

/** Fail-closed reviewer badge. Hidden documents and unmounted navigation never keep polling. */
export function ExperienceReviewBadge({ inline = false }: { inline?: boolean }) {
  const tr = useUiText();
  const auth = useAuth();
  const [count, setCount] = useState<number | null>(null);
  const { status, getAccessToken, refreshAccessToken } = auth;
  useEffect(() => {
    // Older isolated Shell mocks do not expose auth request methods; absence must not cause a request or error.
    if (status !== 'authenticated' || typeof getAccessToken !== 'function' || typeof refreshAccessToken !== 'function') {
      setCount(null); return;
    }
    let active = true;
    let interval: ReturnType<typeof setInterval> | null = null;
    let controller: AbortController | null = null;
    async function read() {
      if (!active || document.visibilityState === 'hidden') return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      try {
        const facets = await withAuthRetry({ getAccessToken, refreshAccessToken },
          (token) => readExperienceFacets(token, current.signal), current.signal);
        if (!active || current.signal.aborted) return;
        setCount(facets.viewerIsReviewer === true && facets.byQuality.unverified > 0 ? facets.byQuality.unverified : null);
      } catch {
        if (active && !current.signal.aborted) setCount(null);
      }
    }
    function stop() {
      if (interval) clearInterval(interval);
      interval = null; controller?.abort();
    }
    function start() {
      stop();
      if (!active || document.visibilityState === 'hidden') return;
      void read();
      interval = setInterval(() => void read(), EXPERIENCE_REVIEW_POLL_MS);
    }
    function visibility() { if (document.visibilityState === 'hidden') { stop(); setCount(null); } else start(); }
    start();
    document.addEventListener('visibilitychange', visibility);
    return () => { active = false; stop(); document.removeEventListener('visibilitychange', visibility); };
  }, [getAccessToken, refreshAccessToken, status]);
  if (count === null) return null;
  return (
    <Link
      href="/experiences?quality=unverified"
      aria-label={tr('components.pendingExperiences', { value: count })}
      data-review-count={count}
      className={cn('min-w-11 min-h-11 grid place-items-center border border-amber/60 bg-paper text-ink2 mono text-caption',
        inline ? 'px-2' : 'absolute right-2 top-1/2 -translate-y-1/2')}
      data-testid="experience-review-badge"
    >
      {inline ? tr('components.pendingReview', { value: count }) : count}
    </Link>
  );
}
