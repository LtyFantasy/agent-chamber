import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useId, useRef, useState } from 'react';
import { Icon, type IconName } from '../../ui';
import { cn } from '../../utils/cn';
import type { ControlPanel } from './SessionControls';

// AGENT-CODE-HOOK · plans/remote-harness-sessions-prototype.md §12.12
// 浮层只负责打开现有设置和确认框。按钮不直接向设备提交命令。
const actions: { panel: ControlPanel; title: string; icon: IconName }[] = [
  { panel: 'model', get title() { return uiText('remote.switchModel'); }, icon: 'cpu' },
  { panel: 'effort', get title() { return uiText('remote.reasoningEffort'); }, icon: 'bolt' },
  { panel: 'access', get title() { return uiText('common.permissionMode'); }, icon: 'lock' },
  { panel: 'context', get title() { return uiText('remote.compactContext'); }, icon: 'memory' },
];

export function MobileSessionTools({
  readOnly,
  location,
  configuration,
  usage,
  access,
  show,
  clear,
}: {
  readOnly?: boolean;
  location: string;
  configuration: string;
  usage: string;
  access: string;
  show: (panel: ControlPanel) => void;
  clear: () => void;
}) {
  const tr = useUiText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const choose = (panel?: ControlPanel) => {
    // 先把焦点交给始终存在的按钮，Modal 关闭时才能回到原触发位置。
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
    if (panel) show(panel);
    else clear();
  };
  const row =
    'flex min-h-11 w-full items-center gap-3 px-4 text-body-small text-ink2 text-left cursor-pointer hover:bg-teal/10 focus-visible:-outline-offset-2 motion-safe:transition-[opacity,translate] motion-safe:duration-150 motion-safe:starting:opacity-0 motion-safe:starting:translate-y-2';
  return (
    <div
      ref={root}
      className="pointer-events-none absolute inset-0 z-20 flex flex-col-reverse items-end gap-2 px-3 pb-1.5 pt-1"
    >
      <button
        ref={trigger}
        type="button"
        aria-label={open ? tr('remote.collapseTools') : tr('remote.moreSessionActions')}
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          'pointer-events-auto relative grid size-11 shrink-0 place-items-center rounded-full border shadow-lift backdrop-blur-panel cursor-pointer motion-safe:transition-[opacity,background-color,border-color]',
          open
            ? 'border-teal bg-teal text-on-teal'
            : 'border-line bg-paper/90 text-ink2 hover:text-teal-d group-data-[scrolling]/timeline:opacity-0 group-data-[scrolling]/timeline:pointer-events-none focus-visible:opacity-100',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'absolute flex gap-1 motion-safe:transition-all motion-safe:duration-200',
            open && 'rotate-90 opacity-0',
          )}
        >
          <span className="size-1 rounded-full bg-current" />
          <span className="size-1 rounded-full bg-current" />
          <span className="size-1 rounded-full bg-current" />
        </span>
        <Icon
          name="close"
          size={21}
          stroke={1.8}
          className={cn(
            'motion-safe:transition-all motion-safe:duration-200',
            !open && '-rotate-90 opacity-0',
          )}
        />
      </button>
      {open && (
        <div
          id={id}
          role="group"
          aria-label={tr('remote.sessionTools')}
          className="pointer-events-auto min-h-0 w-72 max-w-full overflow-y-auto overscroll-contain rounded-2xl border border-line bg-paper/95 shadow-lift backdrop-blur-panel origin-bottom-right motion-safe:transition-[opacity,translate] motion-safe:duration-200 motion-safe:starting:translate-y-2 motion-safe:starting:opacity-0"
        >
          <button
            type="button"
            onClick={() => choose('info')}
            aria-label={tr('remote.sessionInfo', { value: location })}
            className={cn(row, 'border-b border-line py-3 bg-teal/5 motion-safe:delay-100')}
          >
            <span className="flex-1 min-w-0 space-y-1">
              <strong className="block truncate font-medium text-ink">{configuration}</strong>
              <span className="block truncate text-code text-mute-strong">{location}</span>
              <span className="block text-code text-teal-d [overflow-wrap:anywhere]">
                {access} · {usage}
              </span>
            </span>
            <Icon name="info" size={16} />
          </button>
          {actions.map(({ panel, title, icon }, index) =>
            readOnly && panel !== 'context' ? null : (
              <button
                key={panel}
                type="button"
                className={row}
                style={{ transitionDelay: (actions.length - index) * 20 + 'ms' }}
                onClick={() => choose(panel)}
              >
                <Icon name={icon} className="text-teal-d" size={17} />
                {readOnly ? tr('remote.contextUsage') : title}
                <Icon name="arrow" className="ml-auto text-mute-strong" size={14} />
              </button>
            ),
          )}
          <button
            type="button"
            onClick={() => choose()}
            className={cn(row, 'border-t border-line')}
          >
            <Icon name="trash" size={17} className="text-rose" />
            {tr('remote.clearCloudSessions')}
          </button>
        </div>
      )}
    </div>
  );
}
