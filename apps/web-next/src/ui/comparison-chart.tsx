'use client';

import { useUiLocale, useUiText } from '../i18n/client';
import { useId, useState, type KeyboardEvent, type PointerEvent } from 'react';

export interface ComparisonPoint {
  label: string;
  tick: string;
  primary: number;
  secondary: number;
}

export interface ComparisonChartProps {
  points: readonly ComparisonPoint[];
  primaryLabel: string;
  secondaryLabel: string;
  label: string;
  unit?: string;
}

/** AGENT-CODE-HOOK · docs/frontend/web-next-foundation.md §6 公共组件。两条线共用零基线；
 * 点击、悬停及键盘使用同一游标，不以颜色区分系列的唯一身份。 */
export function ComparisonChart({ points, primaryLabel, secondaryLabel, label, unit = '' }: ComparisonChartProps) {
  const tr = useUiText();
  const locale = useUiLocale();
  const id = useId().replace(/:/g, '');
  const [selected, setSelected] = useState<number | null>(null);
  if (!points.length) return null;
  const last = points.length - 1;
  const index = Math.min(selected ?? last, last);
  const point = points[index];
  const peak = Math.max(1, ...points.map((p) => Math.max(p.primary, p.secondary)));
  const height = 160;
  const width = 800;
  const x = (i: number) => last === 0 ? width / 2 : i * width / last;
  const y = (count: number) => height - count * (height - 8) / peak;
  const line = (key: 'primary' | 'secondary') => points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p[key])}`).join(' ');
  const primary = line('primary');
  const secondary = line('secondary');
  const floor = `L${x(last)},${height} L${x(0)},${height} Z`;
  const selectAt = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width > 0) setSelected(Math.min(last, Math.max(0, Math.round((event.clientX - rect.left) * last / rect.width))));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next = index;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      case 'ArrowRight': case 'ArrowUp': next = Math.min(last, index + 1); break;
      case 'ArrowLeft': case 'ArrowDown': next = Math.max(0, index - 1); break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
  };
  const ticks = [...new Set([0, Math.round(last / 3), Math.round(2 * last / 3), last])];
  const first = `${primaryLabel} ${point.primary.toLocaleString(locale)}${unit}`;
  const second = `${secondaryLabel} ${point.secondary.toLocaleString(locale)}${unit}`;
  const reading = [point.label, first, second].join(tr('common.comma'));
  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-caption">
        <span className="mono text-ink2">{point.label}</span>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
          <span className="inline-flex items-center gap-1.5 text-teal-d"><span aria-hidden="true" className="w-4 border-t-2 border-teal" />{first}</span>
          <span className="inline-flex items-center gap-1.5 text-ink"><span aria-hidden="true" className="w-4 border-t border-dashed border-ink" />{second}</span>
        </div>
      </div>
      <div className="flex items-stretch gap-2">
        <div aria-hidden="true" className="flex flex-col justify-between text-right mono text-step-10 text-mute"><span>{peak}</span><span>0</span></div>
        <div role="slider" aria-label={label} tabIndex={0} aria-valuemin={0} aria-valuemax={last} aria-valuenow={index}
          aria-valuetext={reading} onKeyDown={onKeyDown} onPointerMove={selectAt} onPointerDown={selectAt}
          className="relative min-w-0 flex-1 cursor-crosshair touch-pan-y">
          <svg aria-hidden="true" width="100%" height={height + 4} viewBox={`0 -2 ${width} ${height + 4}`} preserveAspectRatio="none">
            <defs>
              <linearGradient id={`${id}-wash`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="var(--color-teal)" stopOpacity=".28" /><stop offset="1" stopColor="var(--color-teal)" stopOpacity=".04" /></linearGradient>
              <pattern id={`${id}-hatch`} width="8" height="8" patternUnits="userSpaceOnUse"><path d="M-2 2L2 -2M0 8L8 0M6 10L10 6" fill="none" stroke="var(--color-ink2)" opacity=".2" vectorEffect="non-scaling-stroke" /></pattern>
            </defs>
            {[0, .25, .5, .75, 1].map((v) => <line key={v} x1="0" x2={width} y1={height * v} y2={height * v} stroke="var(--color-line)" vectorEffect="non-scaling-stroke" />)}
            <path d={`${primary} ${floor}`} fill={`url(#${id}-wash)`} />
            <path d={`${secondary} ${floor}`} fill={`url(#${id}-hatch)`} />
            <path d={primary} fill="none" stroke="var(--color-teal)" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
            <path d={secondary} fill="none" stroke="var(--color-ink)" strokeWidth="1.3" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
            <line x1={x(index)} x2={x(index)} y1={0} y2={height} stroke="var(--color-mute)" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
          </svg>
        </div>
      </div>
      <div aria-hidden="true" className="mt-1 flex justify-between pl-4 mono text-step-10 text-mute">
        {ticks.map((i) => <span key={i}>{points[i].tick}</span>)}
      </div>
    </div>
  );
}
