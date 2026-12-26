import { uiText } from '../i18n/format';
import type { CSSProperties, HTMLAttributes, ReactNode } from 'react';
import { cn } from '../utils/cn';
import type { StatusKind } from './types';

export interface SectionTitleProps {
  title: string;
  sub?: string;
  right?: ReactNode;
  as?: 'h1' | 'h2';
  className?: string;
}

/** Animus bracketed page/section heading with a mobile-wrapping action area. */
export function SectionTitle({ title, sub, right, as: Heading = 'h1', className }: SectionTitleProps) {
  return (
    <div className={cn('flex flex-wrap items-end justify-between gap-4 md:gap-6 anim-up', className)}>
      <div className="brackets-tl pl-5 py-2 min-w-0">
        {sub && <div className="mono text-mute-strong mb-1 text-caption break-all">{sub}</div>}
        <Heading tabIndex={-1} className="font-display font-light text-heading text-ink break-words">{title}</Heading>
      </div>
      {right && <div className="max-w-full">{right}</div>}
    </div>
  );
}

export interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  title?: string;
  code?: string;
  right?: ReactNode;
  children: ReactNode;
  bodyClass?: string;
  teal?: boolean;
}

/** Glass panel with optional bracketed header; body remains a non-interactive container. */
export function Panel({ title, code, right, children, className, bodyClass, teal, ...props }: PanelProps) {
  return (
    <div {...props} className={cn('panel brackets anim-up', teal && 'brackets-teal', className)}>
      {(title || right) && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-1 h-1 bg-teal shrink-0" />
            <span className="label break-words">{title}</span>
            {code && <span className="mono text-caption text-mute break-all">{code}</span>}
          </div>
          {right}
        </div>
      )}
      <div className={cn('px-5 pb-5', !title && !right && 'pt-5', bodyClass)}>{children}</div>
    </div>
  );
}

/** Thin Animus separator with terminal marks. */
export function Divider({ className }: { className?: string }) {
  return <div role="separator" className={cn('h-px bg-line relative', className)}><span className="absolute -top-0.5 left-0 w-1 h-1 bg-ink/40" /><span className="absolute -top-0.5 right-0 w-1 h-1 bg-ink/40" /></div>;
}

/** Key/value row for compact metadata. */
export function Kv({ k, v, className }: { k: string; v: ReactNode; className?: string }) {
  return <div className={cn('flex items-center justify-between gap-4 py-1.5 text-code', className)}><span className="label text-step-9-5 text-mute-strong">{k}</span><span className="mono text-ink2 text-step-11-5 text-right break-words">{v}</span></div>;
}

export type TagTone = 'line' | 'teal' | 'amber' | 'rose' | 'dark' | 'violet';
const TAG_STYLES: Record<TagTone, string> = {
  line: 'border-line2 text-ink2',
  teal: 'border-teal/60 text-teal-d bg-teal/10',
  amber: 'border-amber/60 text-amber bg-amber/10',
  rose: 'border-rose/60 text-rose bg-rose/10',
  violet: 'border-violet/60 text-violet bg-violet/10',
  dark: 'border-inverse bg-inverse text-on-inverse',
};

/** Compact status/category tag. */
export function Tag({ children, tone = 'line', className }: { children: ReactNode; tone?: TagTone; className?: string }) {
  return <span className={cn('inline-flex items-center gap-1 border px-1.5 py-0.5 mono text-step-9-5 uppercase tracking-tag whitespace-nowrap', TAG_STYLES[tone], className)}>{children}</span>;
}

const STATUS_LABEL: Record<StatusKind, string> = { get online() { return uiText('common.online'); }, get busy() { return uiText('ui.busy'); }, get idle() { return uiText('common.idle'); }, get offline() { return uiText('common.offline'); }, get healthy() { return uiText('ui.healthy'); }, get degraded() { return uiText('ui.degraded'); }, get down() { return uiText('ui.down'); } };
const STATUS_PAINT: Record<StatusKind, string> = { online: 'bg-teal', busy: 'bg-amber', idle: 'bg-idle', offline: 'bg-offline', healthy: 'bg-teal', degraded: 'bg-amber', down: 'bg-rose' };

export interface StatusDotProps {
  status: StatusKind;
  size?: number;
  label?: string;
  showLabel?: boolean;
  className?: string;
  /**
   * 是否播放脉冲。默认 true（单个状态点用脉冲表达「活」）；长列表必须传 false——
   * 一屏几十个 `animate-ping` 既吵闹又让每个点都在渲染色层，而列表里状态是「事实」不是「事件」。
   */
  pulse?: boolean;
}

/** Status is always exposed as text to assistive technology, never color alone. */
export function StatusDot({ status, size = 7, label, showLabel = false, className, pulse = true }: StatusDotProps) {
  const text = label ?? STATUS_LABEL[status];
  const live = pulse && ['online', 'busy', 'healthy', 'degraded'].includes(status);
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <span className="relative inline-block shrink-0" style={{ width: size, height: size }} role="img" aria-label={text}>
        {live && <span className={cn('absolute inset-0 rounded-full animate-ping motion-reduce:animate-none', STATUS_PAINT[status])} />}
        <span className={cn('absolute inset-0 rounded-full', STATUS_PAINT[status])} />
      </span>
      {showLabel && <span className="label text-step-9-5">{text}</span>}
    </span>
  );
}

/** Re-exported for consumers that need panel-compatible inline custom properties. */
export type PanelStyle = CSSProperties;
