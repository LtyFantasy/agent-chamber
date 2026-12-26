'use client';
import { cloneElement, forwardRef, useId, type InputHTMLAttributes, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { cn } from '../utils/cn';
import { Icon } from './icons';
import type { IconName } from './types';

interface ControlProps {
  id?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

interface FieldBaseProps {
  children: ReactElement<ControlProps>;
  hint?: string;
  error?: string;
  className?: string;
}
export type FieldProps = FieldBaseProps & ({ label: string; 'aria-label'?: string } | { label?: never; 'aria-label': string });

/** Associate one native control with its label, hint and error without owning its value. */
export function Field({ children, label, hint, error, className, ...props }: FieldProps) {
  const generatedId = useId();
  const controlId = children.props.id ?? `field-${generatedId}`;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;
  const describedBy = [children.props['aria-describedby'], hint ? hintId : undefined, error ? errorId : undefined].filter(Boolean).join(' ') || undefined;
  const control = cloneElement(children, {
    id: controlId,
    'aria-label': children.props['aria-label'] ?? props['aria-label'],
    'aria-describedby': describedBy,
    'aria-invalid': error ? true : children.props['aria-invalid'],
  });
  return (
    <div className={cn('space-y-1.5', className)}>
      {label && <label htmlFor={controlId} className="label text-step-10">{label}</label>}
      {control}
      {hint && <p id={hintId} className="text-step-11 text-mute-strong">{hint}</p>}
      {error && <p id={errorId} role="alert" className="text-step-11 text-rose">{error}</p>}
    </div>
  );
}

const CONTROL_CLASS = 'w-full bg-transparent outline-none text-body-small placeholder:text-mute-strong placeholder:tracking-wider disabled:cursor-not-allowed disabled:opacity-50';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  icon?: IconName;
  error?: boolean;
  wrapperClassName?: string;
  /** Optional trailing action/content; the input keeps native semantics and flexible width. */
  trailing?: ReactNode;
}

/** Animus single-line input; native value, validity and keyboard behavior stay intact. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ icon, error = false, wrapperClassName, className, trailing, ...props }, ref) {
  return (
    <span className={cn('group relative flex items-center gap-3 border bg-input px-3 min-h-10 transition-colors focus-within:border-teal focus-within:bg-paper-raised', error ? 'border-rose' : 'border-line', wrapperClassName)}>
      {icon && <Icon name={icon} size={15} className="text-mute group-focus-within:text-teal-d" />}
      <input {...props} ref={ref} aria-invalid={error || props['aria-invalid']} className={cn(CONTROL_CLASS, 'composite-control min-w-0 flex-1 max-sm:min-h-11', className)} />
      {trailing && <span className="relative flex shrink-0 items-center">{trailing}</span>}
      <span className="absolute left-0 bottom-0 h-px w-full bg-teal scale-x-0 group-focus-within:scale-x-100 transition-transform duration-500 origin-left" />
    </span>
  );
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> { error?: boolean }
/** Native resizable textarea with tokenized focus/error treatment. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ error = false, className, ...props }, ref) {
  return <textarea {...props} ref={ref} aria-invalid={error || props['aria-invalid']} className={cn('border bg-input px-3 py-2 min-h-24 resize-y focus:border-teal focus:bg-paper-raised', CONTROL_CLASS, error ? 'border-rose' : 'border-line', className)} />;
});

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> { error?: boolean }
/** Native select keeps the focus outline on the existing border. */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select({ error = false, className, children, ...props }, ref) {
  return (
    <select {...props} ref={ref} aria-invalid={error || props['aria-invalid']} className={cn(
      'composite-control border bg-input px-3 min-h-10 max-sm:min-h-11 focus:bg-paper-raised focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2',
      CONTROL_CLASS,
      error ? 'border-rose focus-visible:outline-rose' : 'border-line focus:border-teal-d focus-visible:outline-teal-d',
      className,
    )}>{children}</select>
  );
});

interface ToggleBaseProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}
export type ToggleProps = ToggleBaseProps & ({ label: string; 'aria-label'?: string } | { label?: never; 'aria-label': string });

/** Controlled switch with native button keyboard behavior and 44px mobile target. */
export function Toggle({ checked, onChange, disabled, className, ...props }: ToggleProps) {
  const label = 'label' in props ? props.label : undefined;
  return (
    <span className={cn('inline-flex items-center gap-3', className)}>
      {label && <span className="text-body-small text-ink2">{label}</span>}
      <button type="button" role="switch" aria-checked={checked} aria-label={props['aria-label'] ?? label} disabled={disabled} onClick={() => onChange(!checked)} className={cn('relative w-11 h-11 sm:h-5 border transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 after:absolute after:-inset-y-3 after:inset-x-0 sm:after:hidden', checked ? 'border-teal bg-teal/15' : 'border-line2 bg-paper-raised/60')}>
        <span className={cn('absolute top-1/2 -translate-y-1/2 w-3 h-3 transition-all duration-300', checked ? 'left-6 bg-teal' : 'left-1 bg-ink/40')} style={{ clipPath: 'polygon(0 0,100% 0,100% 70%,70% 100%,0 100%)' }} />
      </button>
    </span>
  );
}

export type { ReactNode as FormContent };
