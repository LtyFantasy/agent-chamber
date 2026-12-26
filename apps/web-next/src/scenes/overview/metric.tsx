/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Overview 指标呈现原子：把 OverviewIndicator 渲染成带出处的 DOM 数字。
 * [代码职责] 只做取值查找、格式化与 data-* 出处标注；不取数、不格式化布局、不持有状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §4（视觉不变量）、§6（公共组件索引）；
 *           指标口径与 provenance 定义见 src/lib/overview-metrics.ts（本文件不另立口径）。
 * [关键不变量] ① 每个可见数字都挂 data-metric + data-provenance（real|derived）+ data-source；
 *            ② value 为 null（分母为 0，不可计算）时显示「不可计算」，绝不补 0、也不把缺失说成 0；
 *            ③ 指标缺失（端点失败）时不渲染任何数字替代品，只显示显式文案；
 *            ④ 不引入环比/趋势/时序装饰——stats 端点没有时间序列字段。
 * [关联代码] src/lib/overview-metrics.ts — findIndicator 与指标表；src/scenes/overview/sections.tsx — 消费方；
 *            tests/overview.test.tsx — 三态渲染与 data-provenance 断言。
 * [修改检查]
 *   □ 是否仍保证「数字 ⇒ 带出处属性」这一双向对应
 *   □ 是否引入了任何硬编码/模拟数字
 * =============================================================================
 */
import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import type { ReactNode } from 'react';
import { cn } from '../../utils/cn';
import { findIndicator, type OverviewIndicator } from '../../lib/overview-metrics';

/** 指标数值的展示格式；null 一律「不可计算」，与「0」严格区分。 */
export function formatIndicatorValue(value: number | null, decimals: number, unit: 'count' | 'percent'): string {
  if (value === null) return uiText('overview.undefinedRatio');
  const base = value.toLocaleString(uiLocale(), { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return unit === 'percent' ? `${base}%` : base;
}

/** 取指标数值；缺失或不可计算都返回 null，调用方据此决定是否渲染进度条/环。 */
export function indicatorValue(indicators: readonly OverviewIndicator[], id: string): number | null {
  return findIndicator(indicators, id)?.value ?? null;
}

/** 时间戳展示；null 或不可解析时返回 null，由调用方给出「从未发言 / 未取到」等真实语义。 */
export function formatTimestamp(value: string | null): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toLocaleString(uiLocale(), {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export interface IndicatorValueProps {
  indicators: readonly OverviewIndicator[];
  id: string;
  className?: string;
  /** 指标缺失时的可读文案；此分支不渲染任何数字。 */
  missingLabel?: string;
}

/**
 * 单个指标数值。`data-provenance` 与 `data-source` 是验收契约的一部分
 * （审计脚本与测试都读它），删掉属性等于把数字变回不可追溯。
 */
export function IndicatorValue({ indicators, id, className, missingLabel = uiText('overview.unavailableValue') }: IndicatorValueProps) {
  const tr = useUiText();
  const indicator = findIndicator(indicators, id);
  if (!indicator) {
    return <span data-metric={id} className={cn('mono text-code text-mute', className)}>{missingLabel}</span>;
  }
  return (
    <span
      data-metric={id}
      data-provenance={indicator.provenance}
      data-source={indicator.source}
      title={`${indicator.label} · ${indicator.provenance === 'real' ? tr('overview.rawValue') : tr('overview.formula')}${tr('common.colon')}${indicator.source}`}
      className={className}
    >
      {formatIndicatorValue(indicator.value, indicator.decimals, indicator.unit)}
    </span>
  );
}

export interface MetricReadoutProps {
  indicators: readonly OverviewIndicator[];
  id: string;
  className?: string;
  valueClassName?: string;
}

/** 数值 + 出处徽标的小组合：Animus 用标注代替装饰，出处直接写在数字下方。 */
export function MetricReadout({ indicators, id, className, valueClassName = 'font-display font-light text-title leading-none mt-2' }: MetricReadoutProps) {
  const tr = useUiText();
  const indicator = findIndicator(indicators, id);
  return (
    <div className={className}>
      <div className={valueClassName}>
        <IndicatorValue indicators={indicators} id={id} />
      </div>
      {indicator && (
        <div className="mt-1 flex items-center gap-2 text-step-8-5">
          <span className="label shrink-0 text-teal-d">{indicator.provenance === 'real' ? tr('overview.reported') : tr('overview.derived')}</span>
          <span className="mono text-mute truncate" title={indicator.source}>{indicator.source}</span>
        </div>
      )}
    </div>
  );
}

/** 列表类区块的显式失败行：未取到 ≠ 空集，二者在 DOM 上必须可区分。 */
export function UnavailableRows({ endpoint, detail }: { endpoint: string; detail: string }) {
  const tr = useUiText();
  return (
    <div className="py-4">
      <p className="label text-rose">{tr('overview.endpointUnavailable')}</p>
      <p className="mono text-caption text-mute mt-1 break-words">{endpoint} · {detail}</p>
      <p className="text-caption text-mute mt-2">{tr('overview.missingDataHelp')}</p>
    </div>
  );
}

/** 面板内的口径说明行。 */
export function ProvenanceNote({ children }: { children: ReactNode }) {
  return <p className="mt-3 text-caption text-mute leading-relaxed">{children}</p>;
}
