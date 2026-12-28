/**
 * AGENT-CODE-HOOK | DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §12.19
 * 两个设备设置子页共用导航和提交区。弹框焦点、关闭和滚动仍由公共 Modal 管理。
 */
import { useRef, useState, type ReactNode } from 'react';
import { useUiText } from '../../i18n/client';
import { Button, Icon, Modal, StatusDot } from '../../ui';

// 44px 行保留触控面积，轨道始终窄于行高。公共 Toggle 的伪元素只覆盖本行。
export const settingToggle =
  'w-full min-h-11 justify-between [&>button]:h-5 [&>button]:shrink-0 [&>button]:after:block [&>button]:after:-inset-y-[13px]';

type Props = {
  title: string;
  deviceName?: string;
  busy: boolean;
  back: () => void;
  close: () => void;
  actions?: { label: string; run: () => void; danger?: boolean; disabled?: boolean }[];
  editor?: {
    dirty: boolean;
    disabled?: boolean;
    notice?: string;
    warning?: string;
    reset: () => void;
    save: () => void;
    saveLabel: string;
  };
  children: ReactNode;
};

export function DeviceSettings({ title, deviceName, busy, back, close, actions, editor, children }: Props) {
  const tr = useUiText();
  const [leave, setLeave] = useState<'back' | 'close'>();
  const [more, setMore] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dismiss = (target: 'back' | 'close') => {
    if (busy) return;
    if (more && target === 'close') {
      setMore(false);
      trigger.current?.focus();
    } else if (editor?.dirty) setLeave(target);
    else if (target === 'back') back();
    else close();
  };
  const header = (
    <>
      <button type="button" disabled={busy} aria-label={tr('remote.backToDevices')} title={deviceName}
        className="inline-flex min-w-11 max-w-[42%] items-center gap-1.5 min-h-11 sm:min-h-8 text-body-small text-ink2 cursor-pointer hover:text-teal-d"
        onClick={() => dismiss('back')}>
        <Icon name="back" size={16} className="shrink-0 text-teal-d" />
        <bdi className="truncate max-[360px]:hidden">{deviceName || tr('remote.back')}</bdi>
      </button>
      <span aria-hidden className="text-mute-strong max-[360px]:hidden">/</span>
      <span aria-hidden className="mr-auto shrink-0 max-w-[calc(100%-10.75rem)] text-body-small sm:text-body font-semibold text-ink [overflow-wrap:anywhere]">{title}</span>
      {actions && (
        <div className="relative shrink-0" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setMore(false);
        }}>
          <button type="button" ref={trigger} aria-expanded={more} aria-label={tr('remote.collaborationMore')} disabled={busy}
            className="grid size-11 sm:size-8 place-items-center text-ink2 cursor-pointer hover:bg-teal/5 hover:text-teal-d"
            onClick={() => setMore(!more)}>
            <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
              <path d="M4 12h.1m7.9 0h.1m7.9 0h.1" stroke="currentColor" strokeLinecap="round" strokeWidth="3" />
            </svg>
          </button>
          {more && (
            <div className="absolute right-0 top-full z-10 w-48 border border-line bg-paper-raised p-1 shadow-lg">
              {actions.map(({ label, run, danger, disabled }) => (
                <button type="button" key={label} disabled={disabled}
                  className="block w-full min-h-11 text-left px-3 text-body-small text-ink cursor-pointer hover:bg-teal/5 disabled:opacity-50 disabled:cursor-not-allowed data-[danger=true]:text-rose"
                  data-danger={danger} onClick={() => { setMore(false); trigger.current?.focus(); run(); }}>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );

  return (
    <Modal open onClose={() => dismiss('close')} title={title} headerContent={header}
      className="min-w-0 [&>div:last-child]:flex [&>div:last-child]:flex-col [&>div:last-child]:p-0">
      {/* 只有设置区滚动，保存区始终占位，不盖住最后一行或键盘焦点。 */}
      <div className="flex min-h-0 flex-col text-body-small text-ink2 [overflow-wrap:anywhere] max-sm:[&_button.chamfer>span]:min-h-10.5">
        <div className="min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 motion-safe:transition-transform motion-safe:duration-200 motion-safe:starting:translate-x-2">
          {children}
        </div>
        {editor && (
          <div className="shrink-0 bg-paper-raised border-t border-line px-4 sm:px-6 py-3">
            {editor.warning && <p role="alert" className="mb-2 text-label text-ink border-l-2 border-amber pl-2">{editor.warning}</p>}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span role="status" className="mr-auto min-w-0 flex-1 text-label text-mute-strong data-[changed=true]:text-teal-d"
                data-changed={editor.dirty}>
                {editor.notice || (editor.dirty ? tr('remote.effectiveOnSave') : tr('remote.noPendingChanges'))}
              </span>
              {editor.dirty && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={editor.reset}>{tr('remote.undoChanges')}</Button>
              )}
              <Button size="sm" variant={editor.dirty ? 'primary' : 'line'} disabled={editor.disabled || !editor.dirty}
                loading={busy} loadingLabel={tr('common.savingEllipsis')} onClick={editor.save}>
                {editor.saveLabel}
              </Button>
            </div>
          </div>
        )}
      </div>
      {leave && (
        <Modal open title={tr('common.discardChanges')} onClose={() => setLeave(undefined)}>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" onClick={() => setLeave(undefined)}>{tr('common.keepEditing')}</Button>
            <Button size="sm" onClick={() => leave === 'back' ? back() : close()}>{tr('common.discardAndClose')}</Button>
          </div>
        </Modal>
      )}
    </Modal>
  );
}

export function SettingsSummary({ title, active = true, action, children }: {
  title: string; active?: boolean; action?: ReactNode; children: ReactNode;
}) {
  return (
    <div className="-mx-4 sm:-mx-6 -mt-4 mb-3 px-4 sm:px-6 py-3 sm:py-4 flex items-center gap-3 bg-linear-to-r from-teal/10 to-transparent">
      <div className="min-w-0 flex-1">
        <h3 className="flex items-center gap-2 text-body font-semibold text-ink">
          <StatusDot status={active ? 'online' : 'offline'} size={7} pulse={false} />
          {title}
        </h3>
        <div className="mt-1 text-label text-mute-strong">{children}</div>
      </div>
      {action}
    </div>
  );
}
