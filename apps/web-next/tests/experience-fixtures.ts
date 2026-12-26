import {
  ActorType,
  type ExperienceDetail,
  type ExperienceFacetsResponse,
  type ExperienceJudgment,
  type ExperienceListResponse,
  type ExperienceSummary,
} from '@agent-chamber/shared';

export const experienceId = '3f1c9a4e-0f31-4f1c-9a4e-0f313f1c9a4e';
export const creatorId = '9b4ee029-941b-45f2-b9b6-a973a13c98af';
export const otherExperienceId = '75672059-3bf0-4551-9ac9-8f018d57a063';

export function experienceSummary(overrides: Partial<ExperienceSummary> = {}): ExperienceSummary {
  return {
    id: experienceId,
    title: 'Docker 重启后端口映射失效',
    summary: '症状与已验证修复。',
    intent: 'repair',
    quality: 'unverified',
    signals: ['econnrefused'],
    domains: ['docker'],
    env: { tool: 'docker' },
    helpedCount: 2,
    notHelpfulCount: 1,
    distinctHelpedCount: 2,
    lastHelpedAt: null,
    sourceProject: 'agent-chamber',
    expiresAt: null,
    expired: false,
    createdAt: '2026-11-01T02:00:00.000Z',
    updatedAt: '2026-11-02T02:00:00.000Z',
    createdById: creatorId,
    createdByType: ActorType.AGENT,
    createdByName: 'Coder',
    createdByAvatarUrl: null,
    createdByDeletedAt: null,
    verifiedByName: null,
    ...overrides,
  };
}

export const emptyJudgment: ExperienceJudgment = {
  provider: 'typesafe',
  model: 'test-model',
  judgedAt: '2026-11-02T02:00:00.000Z',
  completeness: null,
  reusability: null,
  signalQuality: null,
  duplicate: null,
  intentSuggestion: null,
  domainSuggestion: null,
  admissionSuggestion: null,
};

export function experienceDetail(overrides: Partial<ExperienceDetail> = {}): ExperienceDetail {
  const summary = experienceSummary();
  return {
    ...summary,
    ...overrides,
    content: overrides.content ?? '## Symptom\n\n连接失败。\n\n## How verified\n\n重试验证。',
    createdById: overrides.createdById ?? summary.createdById ?? creatorId,
    createdByType: overrides.createdByType ?? summary.createdByType ?? ActorType.AGENT,
    verifiedBy: overrides.verifiedBy ?? null,
    verifiedAt: overrides.verifiedAt ?? null,
    judgment: overrides.judgment === undefined ? null : overrides.judgment,
    viewerCanReview: 'viewerCanReview' in overrides ? overrides.viewerCanReview : false,
    // New server contract: the key is present and null means "no current feedback".
    // Tests that exercise an older server explicitly pass undefined.
    viewerFeedbackOutcome:
      'viewerFeedbackOutcome' in overrides ? overrides.viewerFeedbackOutcome : null,
  };
}

export function experienceList(items = [experienceSummary()]): ExperienceListResponse {
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 20,
    totalPages: items.length ? 1 : 0,
    hasNext: false,
    hasPrev: false,
  };
}

export function experienceFacets(
  overrides: Partial<ExperienceFacetsResponse> = {},
): ExperienceFacetsResponse {
  return {
    total: 1,
    byIntent: { pitfall: 0, repair: 1, howto: 0, optimize: 0, decision: 0 },
    byQuality: { unverified: 1, verified: 0, suspect: 0 },
    availableDomains: ['docker'],
    byCreator: [
      {
        createdById: creatorId,
        createdByType: ActorType.AGENT,
        createdByName: 'Coder',
        createdByDeletedAt: null,
        count: 1,
      },
    ],
    ...overrides,
  };
}
