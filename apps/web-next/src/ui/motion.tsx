'use client';
import { uiLocale } from '../i18n/format';
import { useEffect, useRef, useState } from 'react';
import { cn } from '../utils/cn';

/** Initial client state reads the media query so reduced-motion scenes never import Three first. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return reduced;
}

/** RAF loop disabled for reduced motion and paused while the document is hidden. */
export function useAnimationFrame(callback: (time: number) => void, enabled = true): void {
  const reduced = useReducedMotion();
  const current = useRef(callback);
  current.current = callback;
  useEffect(() => {
    if (!enabled || reduced) return;
    let raf = 0;
    const tick = (time: number) => { current.current(time); raf = requestAnimationFrame(tick); };
    const sync = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden) raf = requestAnimationFrame(tick);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => { cancelAnimationFrame(raf); document.removeEventListener('visibilitychange', sync); };
  }, [enabled, reduced]);
}

function formatValue(value: number, decimals: number): string {
  return value.toLocaleString(uiLocale(), { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export interface CounterProps {
  value: number;
  decimals?: number;
  suffix?: string;
  duration?: number;
  className?: string;
}

/** SSR/ARIA/no-JS always contain the final value; animation is an aria-hidden overlay. */
export function Counter({ value, decimals = 0, suffix = '', duration = 1400, className }: CounterProps) {
  const reduced = useReducedMotion();
  const final = `${formatValue(value, decimals)}${suffix}`;
  const [display, setDisplay] = useState(final);
  const [running, setRunning] = useState(false);
  const start = useRef<number | null>(null);
  useEffect(() => {
    start.current = null;
    if (reduced || duration <= 0) { setDisplay(final); setRunning(false); return; }
    setDisplay(`${formatValue(0, decimals)}${suffix}`);
    setRunning(true);
  }, [value, decimals, suffix, duration, reduced, final]);
  useAnimationFrame((time) => {
    if (start.current === null) start.current = time;
    const progress = Math.min(1, (time - start.current) / duration);
    const eased = 1 - Math.pow(1 - progress, 4);
    setDisplay(`${formatValue(value * eased, decimals)}${suffix}`);
    if (progress === 1) { setDisplay(final); setRunning(false); }
  }, running);
  return (
    <span className={cn('relative inline-grid tabular-nums', className)}>
      <span className={cn(running && 'text-transparent')}>{final}</span>
      {running && <span aria-hidden="true" className="absolute inset-0">{display}</span>}
    </span>
  );
}

const GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#%&/<>_+=';

export interface DecryptProps {
  text: string;
  className?: string;
  speed?: number;
  delay?: number;
}

/** Final text remains underneath a deterministic aria-hidden decrypt animation. */
export function Decrypt({ text, className, speed = 28, delay = 0 }: DecryptProps) {
  const reduced = useReducedMotion();
  const [display, setDisplay] = useState(text);
  const [running, setRunning] = useState(false);
  const start = useRef<number | null>(null);
  const last = useRef(0);
  useEffect(() => {
    start.current = null;
    last.current = 0;
    if (reduced) { setDisplay(text); setRunning(false); return; }
    setRunning(true);
  }, [text, speed, delay, reduced]);
  useAnimationFrame((time) => {
    if (start.current === null) start.current = time + delay;
    if (time < start.current || time - last.current < speed) return;
    last.current = time;
    const elapsed = Math.max(0, time - start.current);
    const reveal = elapsed / speed * 0.6;
    setDisplay(text.split('').map((character, index) => {
      if (character === ' ') return ' ';
      if (index < reveal - 3) return character;
      if (index < reveal) return /[\u4e00-\u9fa5]/.test(character) ? character : GLYPHS[(index * 31 + Math.floor(elapsed / speed)) % GLYPHS.length];
      return /[\u4e00-\u9fa5]/.test(character) ? '\u3000' : ' ';
    }).join(''));
    if (reveal - 3 > text.length) { setDisplay(text); setRunning(false); }
  }, running);
  return (
    <span className={cn('relative inline-grid whitespace-pre-wrap break-words', className)}>
      <span className={cn(running && 'text-transparent')}>{text}</span>
      {running && <span aria-hidden="true" className="absolute inset-0">{display}</span>}
    </span>
  );
}
