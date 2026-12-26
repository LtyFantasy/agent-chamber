'use client';
import { uiText } from '../i18n/format';
import { useId, useRef } from 'react';
import { cn } from '../utils/cn';
import { ringFontSize } from './geometry';
import { Counter, useAnimationFrame } from './motion';
import { SvgTitle } from './svg-title';
import type { PaintProps } from './types';

export interface ProgressProps extends PaintProps {
  value: number;
  className?: string;
  thin?: boolean;
  label?: string;
}

/** Determinate progress with clamped native ARIA values. */
export function Progress({ value, color = 'var(--color-teal)', className, thin = false, label = uiText('common.progress') }: ProgressProps) {
  const normalized = Math.max(0, Math.min(100, value));
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={normalized} className={cn('relative bg-track overflow-hidden', thin ? 'h-0.5' : 'h-1', className)}>
      <div className="absolute inset-y-0 left-0 grow-x" style={{ width: `${normalized}%`, background: color }} />
    </div>
  );
}

export interface SparklineProps extends PaintProps {
  data: readonly number[];
  w?: number;
  h?: number;
  fill?: boolean;
  className?: string;
  label?: string;
}

/** SVG sparkline with stable useId gradient and a readable summary. */
export function Sparkline({ data, w = 120, h = 32, color = 'var(--color-teal)', fill = true, className, label = uiText('ui.trend') }: SparklineProps) {
  const gradientId = `gradient-${useId().replace(/:/g, '')}`;
  const max = data.length ? Math.max(...data) : 0;
  const min = data.length ? Math.min(...data) : 0;
  const points = data.map((value, index) => [data.length === 1 ? w / 2 : index / (data.length - 1) * w, h - 2 - (value - min) / (max - min || 1) * (h - 4)]);
  const line = points.map((point, index) => `${index ? 'L' : 'M'}${point[0].toFixed(1)} ${point[1].toFixed(1)}`).join(' ');
  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className={className} role="img" aria-label={`${label}${uiText('common.colon')}${data.join(uiText('common.comma'))}`}>
      <SvgTitle text={`${label}${uiText('common.colon')}${data.join(uiText('common.comma'))}`} />
      <defs><linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={color} stopOpacity=".28" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient></defs>
      {fill && line && <path d={`${line} L${w} ${h} L0 ${h}Z`} fill={`url(#${gradientId})`} className="anim-in" />}
      {line && <path d={line} fill="none" stroke={color} strokeWidth="1.2" vectorEffect="non-scaling-stroke" className="draw" pathLength={600} />}
    </svg>
  );
}

function wavePath(h: number, amp: number, freq: number, time: number): string {
  let path = '';
  for (let index = 0; index <= 100; index += 1) {
    const x = index * 2;
    const y = h / 2 + Math.sin(index / 100 * Math.PI * 2 * freq + time * 2) * h * amp * (0.75 + 0.25 * Math.sin(time + index / 30));
    path += `${index ? 'L' : 'M'}${x} ${y.toFixed(2)}`;
  }
  return path;
}

export interface WaveProps extends PaintProps {
  h?: number;
  amp?: number;
  speed?: number;
  freq?: number;
  className?: string;
  label?: string;
}

/** Animated SVG wave with a complete static SSR path and visibility/reduced-motion pausing. */
export function Wave({ color = 'var(--color-teal)', h = 50, amp = 0.35, speed = 1, freq = 3, className, label = uiText('ui.waveform') }: WaveProps) {
  const ref = useRef<SVGPathElement>(null);
  useAnimationFrame((time) => { ref.current?.setAttribute('d', wavePath(h, amp, freq, time / 1000 * speed)); });
  return (
    <svg width="100%" height={h} viewBox={`0 0 200 ${h}`} preserveAspectRatio="none" className={className} role="img" aria-label={label}>
      <SvgTitle text={label} />
      <line x1="0" x2="200" y1={h / 2} y2={h / 2} stroke="var(--color-line2)" vectorEffect="non-scaling-stroke" />
      {Array.from({ length: 9 }, (_, index) => <line key={index} x1={index * 25} x2={index * 25} y1={h / 2 - 4} y2={h / 2 + 4} stroke="var(--color-guide)" vectorEffect="non-scaling-stroke" />)}
      <path ref={ref} d={wavePath(h, amp, freq, 0)} fill="none" stroke={color} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export interface RingProps extends PaintProps {
  value: number;
  size?: number;
  stroke?: number;
  label?: React.ReactNode;
  sub?: string;
  accessibleLabel?: string;
}

/** Ring gauge with CSS-only rotation and centralized center-text geometry. */
export function Ring({ value, size = 110, stroke = 3, label, sub, color = 'var(--color-teal)', accessibleLabel = uiText('ui.ring') }: RingProps) {
  const normalized = Math.max(0, Math.min(100, value));
  const radius = size / 2 - 10;
  const circumference = 2 * Math.PI * radius;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} role="img" aria-label={`${accessibleLabel} ${normalized}%`}>
      <svg width={size} height={size} className="absolute inset-0 -rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={radius + 6} fill="none" stroke="var(--color-guide)" strokeDasharray="1 4" />
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--color-track)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={color} strokeWidth={stroke} strokeDasharray={circumference} strokeDashoffset={circumference * (1 - normalized / 100)} className="transition-all duration-1000" />
      </svg>
      <svg width={size} height={size} className="absolute inset-0 spin-slow" aria-hidden="true"><circle cx={size / 2} cy={size / 2} r={radius - 7} fill="none" stroke="var(--color-guide)" strokeDasharray="10 30" /></svg>
      <div className="absolute inset-0 grid place-items-center text-center" aria-hidden="true">
        <div><div className="font-display font-light text-ink" style={{ fontSize: ringFontSize(size) }}>{label ?? <Counter value={normalized} suffix="%" />}</div>{sub && <div className="label text-step-8-5 text-mute mt-0.5">{sub}</div>}</div>
      </div>
    </div>
  );
}

export interface BarsProps extends PaintProps {
  data: readonly number[];
  h?: number;
  highlight?: number;
  label?: string;
}

/** Compact bar chart with a text alternative for every value. */
export function Bars({ data, h = 80, color = 'var(--color-teal)', highlight, label = uiText('ui.barChart') }: BarsProps) {
  const max = data.length ? Math.max(...data) : 1;
  return (
    <div className="flex items-end gap-1" style={{ height: h }} role="img" aria-label={`${label}${uiText('common.colon')}${data.join(uiText('common.comma'))}`}>
      {data.map((value, index) => <div key={index} className="flex-1 grow-y relative group" style={{ height: `${max ? value / max * 100 : 0}%`, animationDelay: `${index * 25}ms`, background: index === highlight ? color : 'var(--color-track-strong)' }}><div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition" style={{ background: color }} /></div>)}
    </div>
  );
}
