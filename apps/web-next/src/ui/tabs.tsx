'use client';
import { uiText } from '../i18n/format';
import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../utils/cn';

export interface TabItem {
  id: string;
  label: string;
  content: ReactNode;
  count?: number;
  disabled?: boolean;
  /** Preserve local state while this panel is inactive and hidden from keyboard and assistive technology. */
  keepMounted?: boolean;
}

export interface TabsProps {
  items: readonly TabItem[];
  value: string;
  onChange: (id: string) => void;
  label?: string;
  className?: string;
}

/**
 * True tabs with associated panel, roving focus and automatic arrow activation.
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — Tabs.
 * Only explicitly retained panels stay mounted when inactive. Keep them hidden and outside the tab order.
 * The /ui Tabs example and tests/ui.test.tsx exercise the same contract.
 */
export function Tabs({ items, value, onChange, label = uiText('ui.viewContent'), className }: TabsProps) {
  const baseId = useId();
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const enabled = items.filter((item) => !item.disabled);
  const active = items.some((item) => item.id === value && !item.disabled) ? value : enabled[0]?.id;
  const select = (id: string) => { onChange(id); refs.current.get(id)?.focus(); };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const current = enabled.findIndex((item) => item.id === items[index].id);
    let next = current;
    if (event.key === 'ArrowRight') next = (current + 1) % enabled.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + enabled.length) % enabled.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = enabled.length - 1;
    else return;
    event.preventDefault();
    select(enabled[next].id);
  };
  return (
    <div className={className}>
      <div role="tablist" aria-label={label} className="flex items-center gap-1 border-b border-line overflow-x-auto">
        {items.map((item, index) => {
          const selected = item.id === active;
          return (
            <button key={item.id} ref={(node) => { if (node) refs.current.set(item.id, node); else refs.current.delete(item.id); }} type="button" role="tab" id={`${baseId}-${item.id}-tab`} aria-selected={selected} aria-controls={`${baseId}-${item.id}-panel`} tabIndex={selected ? 0 : -1} disabled={item.disabled} onClick={() => select(item.id)} onKeyDown={(event) => onKeyDown(event, index)} className={cn('relative px-4 py-2.5 max-sm:min-h-11 label text-step-10-5 whitespace-nowrap transition-colors cursor-pointer disabled:opacity-45', selected ? 'text-ink' : 'text-mute-strong hover:text-ink2')}>
              {item.label}
              {item.count !== undefined && <span className={cn('ml-2 mono text-caption', selected ? 'text-teal-d' : 'text-mute-strong')}>{String(item.count).padStart(2, '0')}</span>}
              <span className={cn('absolute left-0 right-0 -bottom-px h-0.5 bg-teal transition-transform duration-300 origin-left', selected ? 'scale-x-100' : 'scale-x-0')} />
            </button>
          );
        })}
      </div>
      {items.filter((item) => item.id === active || item.keepMounted).map((item) => (
        <div key={item.id} role="tabpanel" id={`${baseId}-${item.id}-panel`} aria-labelledby={`${baseId}-${item.id}-tab`} hidden={item.id !== active} tabIndex={item.id === active ? 0 : undefined} className="anim-up pt-4 text-body-small text-ink2 outline-none">{item.content}</div>
      ))}
    </div>
  );
}

export interface FilterItem { id: string; label: string; count?: number; disabled?: boolean }
export interface FilterGroupProps {
  items: readonly FilterItem[];
  value: string;
  onChange: (id: string) => void;
  label?: string;
  className?: string;
}

/** Filters remain a button group, never a tablist without tabpanels. */
export function FilterGroup({ items, value, onChange, label = uiText('common.filters'), className }: FilterGroupProps) {
  return (
    <div role="group" aria-label={label} className={cn('flex flex-wrap gap-2', className)}>
      {items.map((item) => <button key={item.id} type="button" aria-pressed={value === item.id} disabled={item.disabled} onClick={() => onChange(item.id)} className={cn('border px-3 py-1.5 max-sm:min-h-11 mono text-step-10-5 cursor-pointer disabled:opacity-45', value === item.id ? 'border-teal text-teal-d bg-teal/10' : 'border-line text-ink2 hover:border-ink2')}>{item.label}{item.count !== undefined && <span className="ml-2 text-mute-strong">{item.count}</span>}</button>)}
    </div>
  );
}
