import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import type { ExperienceJudgment as ExperienceJudgmentData } from '@agent-chamber/shared';
import { EXPERIENCE_INTENT_LABELS } from './experience-display';
import { Panel, Tag } from '../../ui';

interface JudgmentRow {
  label: string;
  value: string;
  suggested?: boolean;
}

const LEVELS: Record<string, string> = {
  get missing() {
    return uiText('experiences.missingElements');
  },
  get thin() {
    return uiText('experiences.thin');
  },
  get partial() {
    return uiText('experiences.partial');
  },
  get complete() {
    return uiText('experiences.complete');
  },
  get one_off() {
    return uiText('experiences.oneOff');
  },
  get narrow() {
    return uiText('experiences.narrow');
  },
  get broad() {
    return uiText('experiences.broad');
  },
  get noise() {
    return uiText('experiences.noise');
  },
  get weak() {
    return uiText('experiences.weakSignal');
  },
  get distinctive() {
    return uiText('experiences.distinctive');
  },
};
const VERDICTS: Record<string, string> = {
  get distinct() {
    return uiText('experiences.distinct');
  },
  get possible_duplicate() {
    return uiText('experiences.possibleDuplicate');
  },
  get likely_duplicate() {
    return uiText('experiences.likelyDuplicate');
  },
  get keep() {
    return uiText('experiences.keep');
  },
  get none_fits() {
    return uiText('experiences.noneFits');
  },
  get admit() {
    return uiText('experiences.admit');
  },
  get needs_human() {
    return uiText('experiences.needsHuman');
  },
  get reject() {
    return uiText('experiences.reject');
  },
};
const score = (value: number) => uiText('experiences.confidence', { value: value.toFixed(2) });

export function experienceJudgmentRows(judgment: ExperienceJudgmentData): JudgmentRow[] {
  const rows: JudgmentRow[] = [];
  if (judgment.completeness)
    rows.push({
      label: uiText('experiences.completeness'),
      value: `${LEVELS[judgment.completeness.level]} · ${score(judgment.completeness.confidence)}`,
    });
  if (judgment.reusability)
    rows.push({
      label: uiText('experiences.reusability'),
      value: `${LEVELS[judgment.reusability.level]} · ${score(judgment.reusability.confidence)}`,
    });
  if (judgment.signalQuality)
    rows.push({
      label: uiText('experiences.signalQuality'),
      value: `${LEVELS[judgment.signalQuality.level]} · ${score(judgment.signalQuality.confidence)}`,
    });
  if (judgment.duplicate)
    rows.push({
      label: uiText('experiences.duplication'),
      value: `${VERDICTS[judgment.duplicate.verdict]} · ${score(judgment.duplicate.confidence)}`,
    });
  if (judgment.intentSuggestion) {
    const item = judgment.intentSuggestion;
    rows.push({
      label: uiText('experiences.suggestedType'),
      suggested: item.verdict === 'suggested' && Boolean(item.value),
      value: `${item.verdict === 'suggested' && item.value ? uiText('experiences.suggestedValue', { value: EXPERIENCE_INTENT_LABELS[item.value] }) : VERDICTS[item.verdict]} · ${score(item.confidence)}`,
    });
  }
  if (judgment.domainSuggestion) {
    const item = judgment.domainSuggestion;
    rows.push({
      label: uiText('experiences.suggestedDomain'),
      suggested: item.verdict === 'suggested' && Boolean(item.value),
      value: `${item.verdict === 'suggested' && item.value ? uiText('experiences.suggestedValue', { value: item.value }) : VERDICTS[item.verdict]} · ${score(item.confidence)}`,
    });
  }
  if (judgment.admissionSuggestion)
    rows.push({
      label: uiText('experiences.admissionSuggestion'),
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
  title = uiText('experiences.machineAssessment'),
  variant = 'panel',
}: ExperienceJudgmentProps) {
  const tr = useUiText();
  const rows = judgment ? experienceJudgmentRows(judgment) : [];
  const body = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone="line">{tr('experiences.observeOnly')}</Tag>
        {judgment?.rubricVersion && (
          <Tag tone="line">
            {tr('experiences.rubric')} {judgment.rubricVersion}
          </Tag>
        )}
      </div>
      {suppressed ? (
        <p className="text-body-small text-ink2" data-testid="experience-judgment-suppressed">
          {tr('experiences.assessmentHidden')}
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
          <p className="text-body-small text-ink2">{tr('experiences.emptyAssessment')}</p>
        )
      ) : (
        <p className="text-body-small text-ink2" data-testid="experience-judgment-none">
          {tr('experiences.noAssessment')}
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
    <Panel title={title} data-testid="experience-judgment-panel">
      {body}
    </Panel>
  );
}
