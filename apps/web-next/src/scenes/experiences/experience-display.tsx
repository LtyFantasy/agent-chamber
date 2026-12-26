import type { ActorType, ExperienceIntent, ExperienceQuality } from '@agent-chamber/shared';
import { Avatar, Tag } from '../../ui';
import { resolveApiAssetUrl } from '../../lib/http';

export const EXPERIENCE_INTENT_LABELS: Record<ExperienceIntent, string> = {
  pitfall: '陷阱',
  repair: '修复',
  howto: '做法',
  optimize: '优化',
  decision: '取舍',
};
export const EXPERIENCE_QUALITY_LABELS: Record<ExperienceQuality, string> = {
  unverified: '未终审',
  verified: '已终审',
  suspect: '可疑',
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
      {actor.deletedAt && <Tag tone="line">已删除</Tag>}
    </span>
  );
}

export function formatExperienceDate(value: string | Date | null) {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
