import { uiText } from '../i18n/format';
import type { ReactNode } from 'react';
import { cn } from '../utils/cn';
import { Button } from './buttons';
import { Icon } from './icons';

export interface LoadingProps {
  variant?: 'spinner' | 'dots' | 'shimmer';
  label?: string;
  className?: string;
}

/** Loading indicator always has a readable status and a reduced-motion static state. */
export function Loading({ variant = 'spinner', label = uiText('ui.loading'), className }: LoadingProps) {
  return (
    <span role="status" aria-label={label} className={cn('inline-flex items-center gap-2 text-ink2', className)}>
      <span className="sr-only">{label}</span>
      {variant === 'spinner' && <svg viewBox="0 0 40 40" className="w-10 h-10 animate-spin motion-reduce:animate-none" aria-hidden="true"><circle cx="20" cy="20" r="16" fill="none" stroke="var(--color-track-strong)" /><path d="M20 4a16 16 0 0 1 16 16" fill="none" stroke="var(--color-teal)" strokeWidth="1.5" /></svg>}
      {variant === 'dots' && <span className="flex gap-1" aria-hidden="true">{[0, 1, 2, 3].map((dot) => <span key={dot} className="w-2 h-2 bg-teal animate-pulse motion-reduce:animate-none" style={{ animationDelay: `${dot * 120}ms` }} />)}</span>}
      {variant === 'shimmer' && <span className="h-1 w-32 shimmer bg-track" aria-hidden="true" />}
    </span>
  );
}

/** Layout-preserving placeholder; descriptive status remains available to screen readers. */
export function Skeleton({ lines = 3, label = uiText('ui.loadingContent'), className }: { lines?: number; label?: string; className?: string }) {
  return (
    <div role="status" aria-label={label} className={cn('space-y-3', className)}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: lines }, (_, index) => <span key={index} aria-hidden="true" className={cn('block h-3 shimmer bg-track', index === lines - 1 ? 'w-2/3' : 'w-full')} />)}
    </div>
  );
}

export interface EmptyStateProps {
  title: string;
  description: string;
  action?: ReactNode;
  className?: string;
}

/** Empty state includes a next step when one is genuinely available. */
export function EmptyState({ title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cn('brackets text-center px-6 py-10 grid justify-items-center gap-3', className)}>
      <Icon name="file" size={28} className="text-mute" />
      <h2 className="font-display text-title font-normal text-ink">{title}</h2>
      <p className="text-body-small text-ink2 max-w-md">{description}</p>
      {action}
    </div>
  );
}

export interface ErrorStateProps {
  title?: string;
  description: string;
  onRetry?: () => void;
  retryLabel?: string;
  action?: ReactNode;
  className?: string;
}

/** Error state exposes an assertive message and an optional real retry/action. */
export function ErrorState({ title = uiText('ui.notAvailable'), description, onRetry, retryLabel = uiText('common.retry'), action, className }: ErrorStateProps) {
  return (
    <div role="alert" className={cn('brackets border border-rose/40 px-6 py-8 grid justify-items-center gap-3 text-center', className)}>
      <Icon name="alert" size={28} className="text-rose" />
      <h2 className="font-display text-title font-normal text-ink">{title}</h2>
      <p className="text-body-small text-ink2 max-w-md">{description}</p>
      {(onRetry || action) && <div className="flex flex-wrap justify-center gap-3">{onRetry && <Button size="sm" icon="retry" onClick={onRetry}>{retryLabel}</Button>}{action}</div>}
    </div>
  );
}
