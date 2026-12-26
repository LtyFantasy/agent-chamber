'use client';
import { useUiText } from '../i18n/client';
import { useEffect, useId, useRef, useState } from 'react';
import { IconButton } from '../ui';
import { useTheme } from '../theme/ThemeProvider';
import { THEMES, type ThemeId } from '../theme/themes';
import { cn } from '../utils/cn';

/** Non-modal Shell preference panel with real Token previews and radio keyboard behavior. */
export default function ThemeSwitcher() {
  const tr = useUiText();
  const { theme, setTheme, storageAvailable } = useTheme();
  const [open, setOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(() => THEMES.findIndex((item) => item.id === theme));
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<(HTMLButtonElement | null)[]>([]);
  const panelId = useId();

  const close = (restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };

  useEffect(() => {
    if (open) options.current[focusIndex]?.focus();
  }, [open, focusIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const choose = (next: ThemeId) => setTheme(next);
  const onRadioKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % THEMES.length;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (index + THEMES.length - 1) % THEMES.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = THEMES.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    setFocusIndex(next);
    choose(THEMES[next].id);
    options.current[next]?.focus();
  };

  return (
    <div ref={root} className="shrink-0">
      <IconButton ref={trigger} name="palette" aria-label={tr('components.changeTheme')} aria-expanded={open} aria-controls={panelId} active={open} onClick={() => {
        if (open) close();
        else {
          setFocusIndex(THEMES.findIndex((item) => item.id === theme));
          setOpen(true);
        }
      }} />
      {open && <div id={panelId} role="radiogroup" aria-label={tr('components.theme')} className="absolute right-0 top-[calc(100%+0.5rem)] z-50 w-80 max-w-[calc(100vw-2rem)] border border-line bg-paper p-3 shadow-lift">
        <div className="label text-step-9 text-mute-strong mb-2">{tr('components.theme')}</div>
        <div className="flex flex-col gap-1">
          {THEMES.map((item, index) => <button
            key={item.id}
            ref={(node) => { options.current[index] = node; }}
            type="button"
            role="radio"
            aria-checked={theme === item.id}
            tabIndex={focusIndex === index ? 0 : -1}
            onClick={() => { setFocusIndex(index); choose(item.id); }}
            onKeyDown={(event) => onRadioKeyDown(event, index)}
            className={cn('flex min-h-11 w-full items-center gap-3 border px-2 py-2 text-left cursor-pointer', theme === item.id ? 'border-teal bg-teal/10 text-ink' : 'border-transparent text-ink2 hover:bg-paper-raised')}
          >
            <span data-theme-preview={item.id} aria-hidden="true" className="flex h-8 w-12 shrink-0 overflow-hidden border border-line bg-bg">
              <span className="h-full w-1/2 bg-paper" /><span className="h-full w-1/4 bg-teal" /><span className="h-full w-1/4 bg-teal-l" />
            </span>
            <span className="min-w-0 flex-1"><span className="block text-body-small text-ink">{item.name}</span><span className="block text-caption text-mute-strong">{item.description}</span></span>
            <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-full', theme === item.id ? 'bg-teal' : 'bg-line2')} />
          </button>)}
        </div>
        {!storageAvailable && <p role="status" className="mt-2 text-caption text-mute-strong">{tr('components.themeNotSaved')}</p>}
      </div>}
    </div>
  );
}
