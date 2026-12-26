import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import type { ActorType, ExperienceIntent, ExperienceQuality } from '@agent-chamber/shared';
import { Avatar, Tag } from '../../ui';
import { resolveApiAssetUrl } from '../../lib/http';

export const EXPERIENCE_INTENT_LABELS: Record<ExperienceIntent, string> = {
  get pitfall() {
    return uiText('experiences.pitfall');
  },
  get repair() {
    return uiText('experiences.repair');
  },
  get howto() {
    return uiText('experiences.howTo');
  },
  get optimize() {
    return uiText('experiences.optimize');
  },
  get decision() {
    return uiText('experiences.decision');
  },
};
export const EXPERIENCE_QUALITY_LABELS: Record<ExperienceQuality, string> = {
  get unverified() {
    return uiText('experiences.unverified');
  },
  get verified() {
    return uiText('experiences.verified');
  },
  get suspect() {
    return uiText('experiences.suspect');
  },
};

export function experienceQualityTone(quality: ExperienceQuality) {
  if (quality === 'verified') return 'teal';
  if (quality === 'suspect') return 'rose';
  return 'line';
}

export interface ExperienceActor {
  id?: string | null;
  name?: string | null;
  type?: ActorType | 'human' | 'agent' | null;
  avatarUrl?: string | null;
  deletedAt?: string | null;
}

/** Soft-deleted actors retain their real name; only a hard-deleted actor uses the ID prefix. */
export function ExperienceAttribution({
  actor,
  showAvatar = true,
}: {
  actor: ExperienceActor;
  showAvatar?: boolean;
}) {
  const tr = useUiText();
  if (!actor.id && !actor.name) return null;
  const name = actor.name || actor.id?.slice(0, 8) || '';
  return (
    <span className="inline-flex min-w-0 items-center gap-2" data-testid="experience-attribution">
      {showAvatar && actor.id && (
        <Avatar
          identity={{
            id: actor.id,
            name,
            kind: actor.type === 'agent' ? 'agent' : 'human',
            avatarUrl: resolveApiAssetUrl(actor.avatarUrl) ?? undefined,
          }}
          size={24}
        />
      )}
      <span className="truncate" title={actor.id ?? undefined}>
        {name}
      </span>
      {actor.deletedAt && <Tag tone="line">{tr('common.deleted')}</Tag>}
    </span>
  );
}

export function formatExperienceDate(value: string | Date | null) {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(
    date,
  );
}
