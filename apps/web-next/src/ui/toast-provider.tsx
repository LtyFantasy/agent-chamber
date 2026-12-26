'use client';
import { useUiText } from '../i18n/client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../utils/cn';
import { Icon } from './icons';
import { IconButton } from './buttons';

export type ToastKind = 'success' | 'warning' | 'error' | 'info';
export interface ChamberToast { id: number; text: string; kind: ToastKind }
interface ToastContextValue {
  toasts: ChamberToast[];
  toast: (text: string, kind?: ToastKind) => number;
  dismissToast: (id: number) => void;
}
const Context = createContext<ToastContextValue | null>(null);
/** Default auto-dismissal; callers receive an id for explicit early dismissal. */
export const TOAST_DURATION_MS = 5200;
/** Notifications sit above the base overlay layer without arbitrary utility values. */
const TOAST_Z_INDEX = 1100;
const TOAST_STYLE: Record<ToastKind, string> = { success: 'text-teal-d border-teal', warning: 'text-amber border-amber', error: 'text-rose border-rose', info: 'text-violet border-violet' };
const TOAST_ICON = { success: 'check', warning: 'alert', error: 'alert', info: 'info' } as const;

/** Layout-lifetime notifications; all timers are cancelled on dismiss and provider teardown. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const tr = useUiText();
  const [toasts, setToasts] = useState<ChamberToast[]>([]);
  const sequence = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const dismissToast = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setToasts((list) => list.filter((item) => item.id !== id));
  }, []);
  const toast = useCallback((text: string, kind: ToastKind = 'success') => {
    const id = ++sequence.current;
    setToasts((list) => [...list.slice(-3), { id, text, kind }]);
    const timer = setTimeout(() => dismissToast(id), TOAST_DURATION_MS);
    timers.current.set(id, timer);
    return id;
  }, [dismissToast]);
  useEffect(() => () => { timers.current.forEach(clearTimeout); timers.current.clear(); }, []);
  const value = useMemo(() => ({ toasts, toast, dismissToast }), [toasts, toast, dismissToast]);
  return (
    <Context.Provider value={value}>
      {children}
      {toasts.length > 0 && typeof document !== 'undefined' && createPortal(
        <div aria-label={tr('common.notifications')} className="fixed right-4 bottom-20 flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2" style={{ zIndex: TOAST_Z_INDEX }}>
          {toasts.map((item) => (
            <div key={item.id} role={item.kind === 'error' || item.kind === 'warning' ? 'alert' : 'status'} aria-live={item.kind === 'error' || item.kind === 'warning' ? 'assertive' : 'polite'} className={cn('panel bg-strong brackets anim-up flex items-center gap-3 pl-4 pr-2 py-3 border-l-2', TOAST_STYLE[item.kind])}>
              <Icon name={TOAST_ICON[item.kind]} size={16} />
              <span className="text-code text-ink flex-1">{item.text}</span>
              <IconButton name="close" aria-label={tr('ui.dismissNotice', { value: item.text })} onClick={() => dismissToast(item.id)} />
            </div>
          ))}
        </div>, document.body,
      )}
    </Context.Provider>
  );
}

/** Public notification hook; a missing provider is a programming error, not silent feedback. */
export function useToast(): ToastContextValue {
  const value = useContext(Context);
  if (!value) throw new Error('ToastProvider is required');
  return value;
}
