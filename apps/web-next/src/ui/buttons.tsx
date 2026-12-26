import { uiText } from '../i18n/format';
import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cn } from '../utils/cn';
import { Icon } from './icons';
import type { IconName } from './types';

export type ButtonVariant = 'line' | 'primary' | 'ghost' | 'dark';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  loading?: boolean;
  /** Accessible text shown while loading; defaults to the shared Chinese label. */
  loadingLabel?: string;
}

const SIZE_STYLES: Record<ButtonSize, string> = {
  sm: 'px-3.5 py-1.5 text-caption',
  md: 'px-6 py-2.5 text-label',
  lg: 'px-10 py-4 text-body-small',
};
const OUTER_STYLES: Record<ButtonVariant, string> = { line: 'bg-ink/40 hover:bg-teal', primary: 'bg-teal', ghost: 'bg-transparent', dark: 'bg-inverse' };
const INNER_STYLES: Record<ButtonVariant, string> = {
  line: 'bg-paper text-ink group-hover:bg-paper-raised',
  primary: 'bg-teal text-on-teal',
  ghost: 'bg-transparent text-ink2 hover:text-teal-d',
  dark: 'bg-inverse text-on-inverse',
};

/** Native button with Animus chamfer, loading/disable semantics and mobile hit area. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ children, variant = 'line', size = 'md', icon, loading = false, loadingLabel = uiText('ui.processing'), disabled, className, type = 'button', ...props }, ref) {
  // Loading carries live status text, so it keeps full contrast; an unavailable button only fades enough to read as inert.
  const unavailable = disabled && !loading;
  return (
    <button {...props} ref={ref} type={type} disabled={disabled || loading} aria-busy={loading || undefined} className={cn('group relative chamfer p-px transition-all duration-300 cursor-pointer active:scale-95 disabled:cursor-not-allowed max-sm:min-h-11', unavailable && 'opacity-65', OUTER_STYLES[variant], className)}>
      <span className={cn('chamfer relative flex items-center justify-center gap-3 font-display uppercase tracking-button overflow-hidden transition-colors', SIZE_STYLES[size], INNER_STYLES[variant])}>
        <span className="absolute inset-0 -translate-x-full group-hover:translate-x-full transition-transform duration-700 bg-gradient-to-r from-transparent via-teal/20 to-transparent motion-reduce:hidden" />
        {loading && <span className="relative w-3 h-3 border border-current border-t-transparent rounded-full animate-spin motion-reduce:animate-none" aria-hidden="true" />}
        <span className="relative">{loading ? loadingLabel : children}</span>
        {icon && !loading && <Icon name={icon} size={size === 'lg' ? 20 : 15} className="relative transition-transform duration-300 group-hover:translate-x-1" />}
      </span>
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  name: IconName;
  'aria-label': string;
  active?: boolean;
  size?: number;
}

/** Share the icon control's appearance with navigation links while keeping native link semantics. */
export function iconButtonClassName(className?: string, active = false) {
  return cn(
    'w-11 h-11 sm:w-8 sm:h-8 grid place-items-center border transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-45',
    active ? 'border-teal text-teal-d bg-teal/10' : 'border-line text-ink2 hover:border-ink2 hover:text-ink',
    className,
  );
}

/** Icon-only action requires an explicit accessible name. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton({ name, active = false, size = 15, className, type = 'button', ...props }, ref) {
  return (
    <button {...props} ref={ref} type={type} className={iconButtonClassName(className, active)}>
      <Icon name={name} size={size} />
    </button>
  );
});
