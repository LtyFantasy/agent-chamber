import Link from 'next/link';
import type { ExperienceSummary } from '@agent-chamber/shared';
import { experienceDetailHref, type ExperienceDirectoryQuery } from '../../lib/experience-routes';
import { Tag } from '../../ui';
import {
  EXPERIENCE_INTENT_LABELS,
  EXPERIENCE_QUALITY_LABELS,
  ExperienceAttribution,
  experienceQualityTone,
  formatExperienceDate,
} from './experience-display';

export interface ExperienceCardProps {
  entry: ExperienceSummary;
  directoryQuery: ExperienceDirectoryQuery;
}

/** One opening link per card; matched signals stay visible even when the full signal list is compacted. */
export function ExperienceCard({ entry, directoryQuery }: ExperienceCardProps) {
  const visibleSignals = entry.signals.slice(0, 3);
  const remainingSignals = entry.signals.length - visibleSignals.length;
  const hasFeedback =
    entry.helpedCount > 0 || entry.notHelpfulCount > 0 || entry.distinctHelpedCount > 0;
  return (
    <Link
      href={experienceDetailHref(entry.id, directoryQuery)}
      className="panel brackets block min-w-0 p-5 transition-colors hover:border-teal focus-visible:outline-2 focus-visible:outline-teal"
      data-testid="experience-card"
    >
      <span className="flex flex-wrap items-start justify-between gap-3">
        <span className="min-w-0 font-display text-title font-light text-ink [overflow-wrap:anywhere]">
          {entry.title}
        </span>
        <span className="flex flex-wrap gap-2">
          <Tag tone={experienceQualityTone(entry.quality)}>
            {EXPERIENCE_QUALITY_LABELS[entry.quality]}
          </Tag>
          {entry.expired && <Tag tone="amber">已过期</Tag>}
        </span>
      </span>
      <span className="mt-3 line-clamp-2 text-body-small text-ink2 [overflow-wrap:anywhere]">
        {entry.summary}
      </span>
      <span className="mt-4 flex flex-wrap gap-2">
        <Tag tone="violet">{EXPERIENCE_INTENT_LABELS[entry.intent]}</Tag>
        {entry.domains.map((domain) => (
          <Tag key={domain}>{domain}</Tag>
        ))}
      </span>
      {visibleSignals.length > 0 && (
        <span className="mt-3 flex min-w-0 items-center gap-2 font-mono text-code text-mute-strong">
          <span className="min-w-0 truncate">{visibleSignals.join(' · ')}</span>
          {remainingSignals > 0 && <span className="shrink-0">+{remainingSignals}</span>}
        </span>
      )}
      {entry.signalsMatched?.length ? (
        <span
          className="mt-2 block text-caption text-mute-strong [overflow-wrap:anywhere]"
          data-testid="experience-match-explanation"
        >
          命中信号 {entry.signalsMatched.join('、')}
        </span>
      ) : null}
      <span className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3 text-caption text-ink2">
        <ExperienceAttribution
          actor={{
            id: entry.createdById,
            name: entry.createdByName,
            type: entry.createdByType,
            avatarUrl: entry.createdByAvatarUrl,
            deletedAt: entry.createdByDeletedAt,
          }}
        />
        <time dateTime={String(entry.createdAt)} className="ml-auto shrink-0">
          录入于 {formatExperienceDate(entry.createdAt)}
        </time>
        <span className="text-teal-d">
          {hasFeedback ? (
            <>
              有效 {entry.helpedCount} / 无效 {entry.notHelpfulCount}
              {entry.distinctHelpedCount !== entry.helpedCount && (
                <> · 去重有效 {entry.distinctHelpedCount}</>
              )}
            </>
          ) : (
            '暂无反馈'
          )}
        </span>
      </span>
    </Link>
  );
}
