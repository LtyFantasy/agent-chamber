import type { ExperienceJudgment as ExperienceJudgmentData } from '@agent-chamber/shared';
import { Panel, Tag } from '../../ui';

interface JudgmentRow {
  label: string;
  value: string;
  suggested?: boolean;
}

const LEVELS: Record<string, string> = {
  missing: '缺关键要素',
  thin: '要素单薄',
  partial: '基本可用',
  complete: '完整',
  one_off: '一次性',
  narrow: '窄场景',
  broad: '广泛适用',
  noise: '噪声',
  weak: '弱信号',
  distinctive: '高辨识',
};
const VERDICTS: Record<string, string> = {
  distinct: '新条目',
  possible_duplicate: '可能重复',
  likely_duplicate: '很可能重复',
  keep: '保持现状',
  none_fits: '既有词表不适合',
  admit: '建议收录',
  needs_human: '需要人工判断',
  reject: '建议不收录',
};
const score = (value: number) => `置信度 ${value.toFixed(2)}`;

export function experienceJudgmentRows(judgment: ExperienceJudgmentData): JudgmentRow[] {
  const rows: JudgmentRow[] = [];
  if (judgment.completeness)
    rows.push({
      label: '完整度',
      value: `${LEVELS[judgment.completeness.level]} · ${score(judgment.completeness.confidence)}`,
    });
  if (judgment.reusability)
    rows.push({
      label: '可复用性',
      value: `${LEVELS[judgment.reusability.level]} · ${score(judgment.reusability.confidence)}`,
    });
  if (judgment.signalQuality)
    rows.push({
      label: '信号质量',
      value: `${LEVELS[judgment.signalQuality.level]} · ${score(judgment.signalQuality.confidence)}`,
    });
  if (judgment.duplicate)
    rows.push({
      label: '重复度',
      value: `${VERDICTS[judgment.duplicate.verdict]} · ${score(judgment.duplicate.confidence)}`,
    });
  if (judgment.intentSuggestion) {
    const item = judgment.intentSuggestion;
    rows.push({
      label: '类型建议',
      suggested: item.verdict === 'suggested' && Boolean(item.value),
      value: `${item.verdict === 'suggested' && item.value ? `建议值 ${item.value}` : VERDICTS[item.verdict]} · ${score(item.confidence)}`,
    });
  }
  if (judgment.domainSuggestion) {
    const item = judgment.domainSuggestion;
    rows.push({
      label: '领域建议',
      suggested: item.verdict === 'suggested' && Boolean(item.value),
      value: `${item.verdict === 'suggested' && item.value ? `建议值 ${item.value}` : VERDICTS[item.verdict]} · ${score(item.confidence)}`,
    });
  }
  if (judgment.admissionSuggestion)
    rows.push({
      label: '准入建议',
      value: `${VERDICTS[judgment.admissionSuggestion.verdict]} · ${score(judgment.admissionSuggestion.confidence)}`,
    });
  return rows;
}

export interface ExperienceJudgmentProps {
  judgment?: ExperienceJudgmentData | null;
  suppressed?: boolean;
  title?: string;
  /**
   * `inline` 用于详情页常驻阅读区：不套 Panel 大卡片，只保留分区标题与行。
   * 录入回执仍使用默认 Panel，避免把同一内容复制成两套组件。
   */
  variant?: 'panel' | 'inline';
}

/** Observe-only rendering. Suppression never reverse-engineers a hidden machine result. */
export function ExperienceJudgment({
  judgment,
  suppressed = false,
  title = '机器初判（仅供参考）',
  variant = 'panel',
}: ExperienceJudgmentProps) {
  const rows = judgment ? experienceJudgmentRows(judgment) : [];
  const body = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone="line">不自动拒绝、改写或升降质量</Tag>
        {judgment?.rubricVersion && <Tag tone="line">Rubric {judgment.rubricVersion}</Tag>}
      </div>
      {suppressed ? (
        <p className="text-body-small text-ink2" data-testid="experience-judgment-suppressed">
          终审为「已终审」后可对照机器初判；「可疑」期间仍隐藏，以避免锚定人工结论。
        </p>
      ) : judgment ? (
        rows.length ? (
          <dl className="space-y-2" data-testid="experience-judgment-body">
            {rows.map((row) => (
              <div
                key={row.label}
                className="grid gap-1 border-b border-line pb-2 sm:grid-cols-[8rem_minmax(0,1fr)]"
              >
                <dt className="label text-step-10">{row.label}</dt>
                <dd
                  className={
                    row.suggested ? 'text-body-small text-teal-d' : 'text-body-small text-ink2'
                  }
                >
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-body-small text-ink2">本次快照没有可展示的维度结论。</p>
        )
      ) : (
        <p className="text-body-small text-ink2" data-testid="experience-judgment-none">
          没有机器初判快照；这不代表任何质量结论。
        </p>
      )}
    </div>
  );
  if (variant === 'inline') {
    return (
      <section className="space-y-3" data-testid="experience-judgment-panel" aria-label={title}>
        <h3 className="label">{title}</h3>
        {body}
      </section>
    );
  }
  return (
    <Panel title={title} code="OBSERVE ONLY" data-testid="experience-judgment-panel">
      {body}
    </Panel>
  );
}
