'use client';
import { useEffect, useId, useRef, useState } from 'react';

interface Layer { id: symbol; root: HTMLElement; origin: HTMLElement | null }
const layers: Layer[] = [];
let previousOverflow = '';
const OVERLAY_Z_INDEX = 1000;

/** Native tab stops excluding hidden, inert, disabled and negative-tabindex controls. */
function candidates(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]'))
    .filter((element) => {
      if (element.tabIndex < 0 || element.matches(':disabled') || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      if (element instanceof HTMLInputElement && element.type === 'hidden') return false;
      for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        if (node === root) break;
      }
      return true;
    })
    .sort((a, b) => (a.tabIndex > 0 ? a.tabIndex : Number.MAX_SAFE_INTEGER) - (b.tabIndex > 0 ? b.tabIndex : Number.MAX_SAFE_INTEGER));
}

/** Own global listeners only while open; nested layers alone consume Esc/Tab and scroll lock. */
export function useOverlay(open: boolean, onClose: () => void) {
  const element = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const externalFocus = useRef<HTMLElement | null>(null);
  // Opening renders before commit-time autoFocus: capture the trigger without closed global listeners.
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement && (!open || !element.current)) externalFocus.current = document.activeElement;
  const key = useRef(Symbol('overlay'));
  const titleId = useId();
  const [level, setLevel] = useState(0);

  useEffect(() => {
    if (!open || !element.current) return;
    const root = element.current;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const origin = externalFocus.current?.isConnected && !root.contains(externalFocus.current) ? externalFocus.current : active && !root.contains(active) ? active : null;
    const id = key.current;
    if (!layers.length) {
      previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    const layer = { id, root, origin };
    layers.push(layer);
    setLevel(layers.length);
    const isTop = () => layers.at(-1)?.id === id;
    const focusFirst = () => (candidates(root)[0] ?? root).focus();
    if (!root.contains(document.activeElement)) focusFirst();
    const keydown = (event: KeyboardEvent) => {
      if (!isTop()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        close.current();
      }
      if (event.key !== 'Tab') return;
      const list = candidates(root);
      const first = list[0];
      const last = list.at(-1);
      if (!first || !last) { event.preventDefault(); root.focus(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === root || !root.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === root || !root.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    };
    const focusin = (event: FocusEvent) => { if (isTop() && !root.contains(event.target as Node)) focusFirst(); };
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('focusin', focusin);
    return () => {
      const wasTop = isTop();
      const index = layers.findIndex((item) => item.id === id);
      const next = layers[index + 1];
      if (next?.origin && root.contains(next.origin)) next.origin = layer.origin;
      if (index >= 0) layers.splice(index, 1);
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('focusin', focusin);
      if (!layers.length) document.body.style.overflow = previousOverflow;
      if (wasTop && layer.origin?.isConnected) layer.origin.focus({ preventScroll: true });
    };
  }, [open]);

  return {
    ref: (node: HTMLElement | null) => { element.current = node; },
    titleId,
    zIndex: OVERLAY_Z_INDEX + level * 10,
    dismiss: () => { if (layers.at(-1)?.id === key.current) close.current(); },
  };
}
