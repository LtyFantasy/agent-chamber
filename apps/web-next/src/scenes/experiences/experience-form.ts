import { uiText } from '../../i18n/format';
import {
  EXPERIENCE_ENV_KEYS,
  type ExperienceDetail,
  type ExperienceEnv,
  type ExperienceEnvKey,
  type ExperienceIntent,
} from '@agent-chamber/shared';
import type { ExperienceCreatePayload, ExperienceEditPayload } from '../../lib/experience-api';
import {
  EXPERIENCE_ELEMENT_MAX_LENGTH,
  EXPERIENCE_MAX_ELEMENTS,
} from '../../lib/experience-routes';

export interface ExperienceDraft {
  title: string;
  summary: string;
  content: string;
  intent: ExperienceIntent;
  signals: string[];
  domains: string[];
  env: Record<ExperienceEnvKey, string>;
  sourceProject: string;
  expiresAt: string;
}

export const experienceContentTemplate = () =>
  [
    '## Symptom',
    '',
    uiText('experiences.symptomPrompt'),
    '',
    '## Root cause',
    '',
    uiText('experiences.causePrompt'),
    '',
    '## Fix',
    '',
    uiText('experiences.fixPrompt'),
    '',
    '## How verified',
    '',
    uiText('experiences.verificationPrompt'),
    '',
  ].join('\n');

export function emptyExperienceDraft(): ExperienceDraft {
  return {
    title: '',
    summary: '',
    content: experienceContentTemplate(),
    intent: 'repair',
    signals: [],
    domains: [],
    env: { os: '', tool: '', version: '', runtime: '' },
    sourceProject: '',
    expiresAt: '',
  };
}

export function experienceDraftFrom(entry: ExperienceDetail): ExperienceDraft {
  return {
    title: entry.title,
    summary: entry.summary,
    content: entry.content,
    intent: entry.intent,
    signals: [...entry.signals],
    domains: [...entry.domains],
    env: {
      os: entry.env.os ?? '',
      tool: entry.env.tool ?? '',
      version: entry.env.version ?? '',
      runtime: entry.env.runtime ?? '',
    },
    sourceProject: entry.sourceProject ?? '',
    expiresAt: entry.expiresAt ? new Date(entry.expiresAt).toISOString().slice(0, 10) : '',
  };
}

export function normalizeExperienceElements(values: readonly string[]) {
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

function normalizedEnv(draft: ExperienceDraft) {
  const env: ExperienceEnv = {};
  for (const key of EXPERIENCE_ENV_KEYS) {
    const value = draft.env[key].trim().toLowerCase();
    if (value) env[key] = value;
  }
  return env;
}

function normalizedExpiresAt(value: string) {
  return value ? new Date(`${value}T23:59:59.999Z`).toISOString() : null;
}

export function createExperiencePayload(draft: ExperienceDraft): ExperienceCreatePayload {
  const domains = normalizeExperienceElements(draft.domains);
  const env = normalizedEnv(draft);
  const expiresAt = normalizedExpiresAt(draft.expiresAt);
  return {
    title: draft.title.trim(),
    summary: draft.summary.trim(),
    content: draft.content,
    intent: draft.intent,
    signals: normalizeExperienceElements(draft.signals),
    domains: domains.length ? domains : undefined,
    env: Object.keys(env).length ? env : undefined,
    sourceProject: draft.sourceProject.trim() || undefined,
    expiresAt: expiresAt ?? undefined,
  };
}

export function editExperiencePayload(
  draft: ExperienceDraft,
  expectedUpdatedAt: string,
  baseline: ExperienceDetail,
): ExperienceEditPayload {
  const create = createExperiencePayload(draft);
  const { expiresAt: _createdExpiry, ...withoutExpiry } = create;
  const originalDate = experienceDraftFrom(baseline).expiresAt;
  const expiresChanged = draft.expiresAt !== originalDate;
  return {
    ...withoutExpiry,
    domains: normalizeExperienceElements(draft.domains),
    env: normalizedEnv(draft),
    sourceProject: draft.sourceProject.trim() || null,
    ...(expiresChanged ? { expiresAt: normalizedExpiresAt(draft.expiresAt) } : {}),
    expectedUpdatedAt,
  };
}

export function changedExperienceExpiryIsPast(
  draft: ExperienceDraft,
  baseline: ExperienceDetail,
  now = Date.now(),
) {
  const originalDate = experienceDraftFrom(baseline).expiresAt;
  if (draft.expiresAt === originalDate || !draft.expiresAt) return false;
  return Date.parse(normalizedExpiresAt(draft.expiresAt)!) <= now;
}

export function experiencePayloadSignature(payload: ExperienceCreatePayload) {
  return JSON.stringify(payload);
}

export function newExperienceRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return crypto.randomUUID();
  return `exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export type ExperienceChipError = 'empty' | 'comma' | 'too_long' | 'too_many';
export function validateExperienceChip(
  raw: string,
  values: readonly string[],
): ExperienceChipError | null {
  const value = raw.trim();
  if (!value) return 'empty';
  if (value.includes(',')) return 'comma';
  if (value.length > EXPERIENCE_ELEMENT_MAX_LENGTH) return 'too_long';
  if (!values.includes(value.toLowerCase()) && values.length >= EXPERIENCE_MAX_ELEMENTS)
    return 'too_many';
  return null;
}
