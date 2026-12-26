/**
 * =============================================================================
 * AGENT-CODE-HOOK | Web Next 经验库 API 边界
 * [功能概念] 经验目录、详情、写入、反馈、终审与成员治理的真实 API 适配。
 * [代码职责] 校验请求与响应，拒绝串号、畸形枚举和不符合契约的回执。
 * [权威文档] DocSpace `Agent Chamber` → `docs/frontend/frontend-architecture.md`
 *   → `Web Next Experiences：目录、详情与治理`。
 * [关键不变量] 缺省权限字段必须失败闭合；`viewerFeedbackOutcome` 缺键（旧服务端）与
 *   null（无现行反馈）必须区分；撤销回执必须同 id、outcome 恒 null、三计数非负。
 * [关联代码] `src/lib/experience-routes.ts`、`tests/experience-api.test.ts`、
 *   `src/scenes/experiences/ExperienceDetailScene.tsx` — 反馈选中态与撤销能力降级。
 * [修改检查]
 *   □ 已读权威文档并核对权限、幂等与字段合同
 *   □ 已核对关联代码与调用方影响面
 *   □ 行为、合同、不变量或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复已完成根因、影响面、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  EXPERIENCE_ENV_KEYS,
  EXPERIENCE_INTENTS,
  EXPERIENCE_MEMBER_ROLES,
  EXPERIENCE_QUALITIES,
  ActorType,
  type ExperienceCreatorFacet,
  type ExperienceDetail,
  type ExperienceEnv,
  type ExperienceFacetsResponse,
  type ExperienceFeedbackOutcome,
  type ExperienceFeedbackResponse,
  type ExperienceFeedbackWithdrawalResponse,
  type ExperienceIntent,
  type ExperienceJudgment,
  type ExperienceListResponse,
  type ExperienceMemberDto,
  type ExperienceMemberRole,
  type ExperienceMembersResponse,
  type ExperienceQuality,
  type ExperienceQualityReviewResponse,
  type ExperienceSummary,
  type RecordExperienceResponse,
} from '@agent-chamber/shared';
import { HttpError, httpRequest, isRecord } from './http';
import { fieldsFor, requireRecord } from './payload-fields';
import {
  EXPERIENCE_PAGE_SIZE,
  isExperienceId,
  serializeExperienceDirectoryQuery,
  type ExperienceDirectoryQuery,
} from './experience-routes';

const fields = fieldsFor(() => uiText('nav.experiences'));
const memberFields = fieldsFor(() => uiText('experiences.libraryMembers'));

function enumValue<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  values: readonly T[],
  path = key,
): T {
  const value = fields.string(raw, key, path);
  if (!(values as readonly string[]).includes(value))
    throw fields.invalid(uiText('experiences.invalidTerm', { value: path }));
  return value as T;
}

function requiredIso(raw: Record<string, unknown>, key: string, path = key) {
  const value = fields.nullableIso(raw, key, path);
  if (!value) throw fields.invalid(uiText('common.missingTime', { value: path }));
  return value;
}

function optionalBoolean(raw: Record<string, unknown>, key: string) {
  return raw[key] === undefined ? undefined : fields.boolean(raw, key);
}

function readEnv(value: unknown, path: string): ExperienceEnv {
  const raw = requireRecord(value, uiText('nav.experiences'), path);
  const env: ExperienceEnv = {};
  for (const key of EXPERIENCE_ENV_KEYS) {
    const item = raw[key];
    if (item === undefined) continue;
    if (typeof item !== 'string')
      throw fields.invalid(uiText('common.expectedFieldString', { value: path, value2: key }));
    env[key] = item;
  }
  return env;
}

function readSummary(value: unknown, path: string): ExperienceSummary {
  const raw = requireRecord(value, uiText('nav.experiences'), path);
  const score = raw.score;
  if (score !== undefined && (typeof score !== 'number' || !Number.isFinite(score))) {
    throw fields.invalid(uiText('experiences.invalidScore', { value: path }));
  }
  return {
    id: fields.string(raw, 'id', `${path}.id`),
    title: fields.string(raw, 'title', `${path}.title`),
    summary: fields.string(raw, 'summary', `${path}.summary`),
    intent: enumValue(raw, 'intent', EXPERIENCE_INTENTS, `${path}.intent`),
    quality: enumValue(raw, 'quality', EXPERIENCE_QUALITIES, `${path}.quality`),
    signals: fields.stringArray(raw, 'signals', `${path}.signals`),
    domains: fields.stringArray(raw, 'domains', `${path}.domains`),
    env: readEnv(raw.env, `${path}.env`),
    helpedCount: fields.count(raw, 'helpedCount', `${path}.helpedCount`),
    notHelpfulCount: fields.count(raw, 'notHelpfulCount', `${path}.notHelpfulCount`),
    distinctHelpedCount: fields.count(raw, 'distinctHelpedCount', `${path}.distinctHelpedCount`),
    lastHelpedAt: fields.nullableIso(raw, 'lastHelpedAt', `${path}.lastHelpedAt`),
    sourceProject: fields.nullableString(raw, 'sourceProject', `${path}.sourceProject`),
    expiresAt: fields.nullableIso(raw, 'expiresAt', `${path}.expiresAt`),
    expired: fields.boolean(raw, 'expired', `${path}.expired`),
    createdAt: requiredIso(raw, 'createdAt', `${path}.createdAt`),
    updatedAt: requiredIso(raw, 'updatedAt', `${path}.updatedAt`),
    score,
    signalsMatched:
      raw.signalsMatched === undefined
        ? undefined
        : fields.stringArray(raw, 'signalsMatched', `${path}.signalsMatched`),
    createdById: fields.nullableString(raw, 'createdById', `${path}.createdById`) ?? undefined,
    createdByType:
      raw.createdByType === undefined || raw.createdByType === null
        ? undefined
        : enumValue(
            raw,
            'createdByType',
            [ActorType.AGENT, ActorType.HUMAN, ActorType.SYSTEM] as const,
            `${path}.createdByType`,
          ),
    createdByName: fields.nullableString(raw, 'createdByName', `${path}.createdByName`),
    createdByAvatarUrl: fields.nullableString(
      raw,
      'createdByAvatarUrl',
      `${path}.createdByAvatarUrl`,
    ),
    createdByDeletedAt: fields.nullableIso(raw, 'createdByDeletedAt', `${path}.createdByDeletedAt`),
    verifiedByName: fields.nullableString(raw, 'verifiedByName', `${path}.verifiedByName`),
  };
}

function confidence(raw: Record<string, unknown>, path: string) {
  const value = raw.confidence;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw fields.invalid(uiText('experiences.invalidConfidence', { value: path }));
  }
  return value;
}

function readDimension(value: unknown, path: string) {
  if (value === null || value === undefined) return null;
  return requireRecord(value, uiText('experiences.assessment'), path);
}

function readLevel<T extends string>(
  value: unknown,
  values: readonly T[],
  path: string,
): { level: T; confidence: number } | null {
  const raw = readDimension(value, path);
  return raw
    ? { level: enumValue(raw, 'level', values, `${path}.level`), confidence: confidence(raw, path) }
    : null;
}

function readVerdict<T extends string>(
  value: unknown,
  values: readonly T[],
  path: string,
): { verdict: T; confidence: number } | null {
  const raw = readDimension(value, path);
  return raw
    ? {
        verdict: enumValue(raw, 'verdict', values, `${path}.verdict`),
        confidence: confidence(raw, path),
      }
    : null;
}

/** Every dimension is independently nullable; no machine verdict is inferred from absence. */
export function readExperienceJudgment(value: unknown): ExperienceJudgment | null {
  if (value === null || value === undefined) return null;
  const raw = requireRecord(value, uiText('experiences.assessment'));
  const intent = readDimension(raw.intentSuggestion, 'judgment.intentSuggestion');
  const domain = readDimension(raw.domainSuggestion, 'judgment.domainSuggestion');
  let intentValue: ExperienceIntent | null = null;
  if (intent && intent.value !== null && intent.value !== undefined) {
    intentValue = enumValue(intent, 'value', EXPERIENCE_INTENTS, 'judgment.intentSuggestion.value');
  }
  return {
    provider: fields.string(raw, 'provider', 'judgment.provider'),
    model: fields.string(raw, 'model', 'judgment.model'),
    judgedAt: requiredIso(raw, 'judgedAt', 'judgment.judgedAt'),
    completeness: readLevel(
      raw.completeness,
      ['missing', 'thin', 'partial', 'complete'],
      'judgment.completeness',
    ),
    reusability: readLevel(raw.reusability, ['one_off', 'narrow', 'broad'], 'judgment.reusability'),
    signalQuality: readLevel(
      raw.signalQuality,
      ['noise', 'weak', 'distinctive'],
      'judgment.signalQuality',
    ),
    duplicate: readVerdict(
      raw.duplicate,
      ['distinct', 'possible_duplicate', 'likely_duplicate'],
      'judgment.duplicate',
    ),
    intentSuggestion: intent
      ? {
          verdict: enumValue(
            intent,
            'verdict',
            ['keep', 'suggested'],
            'judgment.intentSuggestion.verdict',
          ),
          value: intentValue,
          confidence: confidence(intent, 'judgment.intentSuggestion'),
        }
      : null,
    domainSuggestion: domain
      ? {
          verdict: enumValue(
            domain,
            'verdict',
            ['keep', 'none_fits', 'suggested'],
            'judgment.domainSuggestion.verdict',
          ),
          value: fields.nullableString(domain, 'value', 'judgment.domainSuggestion.value'),
          confidence: confidence(domain, 'judgment.domainSuggestion'),
        }
      : null,
    admissionSuggestion: readVerdict(
      raw.admissionSuggestion,
      ['admit', 'needs_human', 'reject'],
      'judgment.admissionSuggestion',
    ),
    rubricVersion:
      fields.nullableString(raw, 'rubricVersion', 'judgment.rubricVersion') ?? undefined,
  };
}

/**
 * 详情/PATCH 的 `viewerFeedbackOutcome` 是三态字段：
 * - 键缺失 → `undefined`，表示旧服务端或能力未知，消费方不得把它读成“无反馈”；
 * - `null` → 新服务端的“无现行反馈”（从未反馈或本人已撤销）；
 * - 枚举 → 当前 actor 的现行反馈。
 */
function readViewerFeedbackOutcome(
  raw: Record<string, unknown>,
): ExperienceFeedbackOutcome | null | undefined {
  const value = raw.viewerFeedbackOutcome;
  if (value === undefined) return undefined;
  if (value === null) return null;
  return enumValue(
    raw,
    'viewerFeedbackOutcome',
    ['helped', 'not_helpful'] as const,
    'detail.viewerFeedbackOutcome',
  );
}

function readDetail(value: unknown): ExperienceDetail {
  const raw = requireRecord(value, uiText('experiences.entryDetails'));
  const summary = readSummary(raw, 'detail');
  return {
    ...summary,
    content: fields.string(raw, 'content'),
    createdByType: enumValue(raw, 'createdByType', [
      ActorType.AGENT,
      ActorType.HUMAN,
      ActorType.SYSTEM,
    ] as const),
    createdById: fields.string(raw, 'createdById'),
    verifiedBy: fields.nullableString(raw, 'verifiedBy'),
    verifiedByDeletedAt: fields.nullableIso(raw, 'verifiedByDeletedAt'),
    verifiedAt: fields.nullableIso(raw, 'verifiedAt'),
    judgment: readExperienceJudgment(raw.judgment),
    judgmentSuppressed: optionalBoolean(raw, 'judgmentSuppressed'),
    viewerCanReview: optionalBoolean(raw, 'viewerCanReview'),
    viewerFeedbackOutcome: readViewerFeedbackOutcome(raw),
  };
}

function request<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  token: string,
  signal: AbortSignal,
  body?: unknown,
) {
  return httpRequest({ method, path, body, accessToken: token, signal }) as Promise<T>;
}

export async function readExperiences(
  token: string,
  query: ExperienceDirectoryQuery,
  signal: AbortSignal,
): Promise<ExperienceListResponse> {
  const params = serializeExperienceDirectoryQuery(query);
  params.set('page', String(query.page));
  params.set('pageSize', String(EXPERIENCE_PAGE_SIZE));
  const raw = requireRecord(
    await request<unknown>('GET', `/experiences?${params}`, token, signal),
    uiText('experiences.directory'),
  );
  if (!Array.isArray(raw.items)) throw fields.invalid(uiText('common.invalidItems'));
  const result: ExperienceListResponse = {
    items: raw.items.map((item, index) => readSummary(item, `items[${index}]`)),
    total: fields.count(raw, 'total'),
    page: fields.count(raw, 'page'),
    pageSize: fields.count(raw, 'pageSize'),
    totalPages: fields.count(raw, 'totalPages'),
    hasNext: fields.boolean(raw, 'hasNext'),
    hasPrev: fields.boolean(raw, 'hasPrev'),
    hint: fields.nullableString(raw, 'hint') ?? undefined,
    availableDomains:
      raw.availableDomains === undefined ? undefined : fields.stringArray(raw, 'availableDomains'),
  };
  if (result.page !== query.page || result.pageSize !== EXPERIENCE_PAGE_SIZE) {
    throw fields.invalid(uiText('experiences.paginationMismatch'));
  }
  return result;
}

function readCreatorFacet(value: unknown, index: number): ExperienceCreatorFacet {
  const path = `byCreator[${index}]`;
  const raw = requireRecord(value, uiText('experiences.facets'), path);
  return {
    createdById: fields.string(raw, 'createdById', `${path}.createdById`),
    createdByType: enumValue(
      raw,
      'createdByType',
      [ActorType.AGENT, ActorType.HUMAN, ActorType.SYSTEM] as const,
      `${path}.createdByType`,
    ),
    createdByName: fields.nullableString(raw, 'createdByName', `${path}.createdByName`),
    createdByDeletedAt: fields.nullableIso(raw, 'createdByDeletedAt', `${path}.createdByDeletedAt`),
    count: fields.count(raw, 'count', `${path}.count`),
  };
}

export async function readExperienceFacets(
  token: string,
  signal: AbortSignal,
): Promise<ExperienceFacetsResponse> {
  const raw = requireRecord(
    await request<unknown>('GET', '/experiences/facets', token, signal),
    uiText('experiences.facets'),
  );
  const byIntentRaw = requireRecord(raw.byIntent, uiText('experiences.facets'), 'byIntent');
  const byQualityRaw = requireRecord(raw.byQuality, uiText('experiences.facets'), 'byQuality');
  const byIntent = {} as Record<ExperienceIntent, number>;
  const byQuality = {} as Record<ExperienceQuality, number>;
  for (const key of EXPERIENCE_INTENTS)
    byIntent[key] = fields.count(byIntentRaw, key, `byIntent.${key}`);
  for (const key of EXPERIENCE_QUALITIES)
    byQuality[key] = fields.count(byQualityRaw, key, `byQuality.${key}`);
  if (raw.byCreator !== undefined && !Array.isArray(raw.byCreator))
    throw fields.invalid(uiText('experiences.invalidCreators'));
  return {
    total: fields.count(raw, 'total'),
    byIntent,
    byQuality,
    availableDomains: fields.stringArray(raw, 'availableDomains'),
    byCreator: raw.byCreator?.map(readCreatorFacet),
    byCreatorTruncated: optionalBoolean(raw, 'byCreatorTruncated'),
    suspectCount: raw.suspectCount === undefined ? undefined : fields.count(raw, 'suspectCount'),
    viewerIsReviewer: optionalBoolean(raw, 'viewerIsReviewer'),
  };
}

export async function readExperience(id: string, token: string, signal: AbortSignal) {
  if (!isExperienceId(id))
    throw new HttpError('http', uiText('experiences.entryUnavailable'), 404, 13000);
  const detail = readDetail(
    await request<unknown>(
      'GET',
      `/experiences/${encodeURIComponent(id.toLowerCase())}`,
      token,
      signal,
    ),
  );
  if (detail.id.toLowerCase() !== id.toLowerCase())
    throw new HttpError('invalid-response', uiText('experiences.entryIdMismatch'));
  return detail;
}

export interface ExperienceCreatePayload {
  title: string;
  summary: string;
  content: string;
  intent: ExperienceIntent;
  signals: string[];
  domains?: string[];
  env?: ExperienceEnv;
  sourceProject?: string;
  expiresAt?: string;
}

export interface ExperienceEditPayload extends Omit<
  ExperienceCreatePayload,
  'domains' | 'env' | 'sourceProject' | 'expiresAt'
> {
  domains: string[];
  env: ExperienceEnv;
  sourceProject: string | null;
  /** Omitted when the date was untouched, preserving exact server time and allowing expired entries to be edited. */
  expiresAt?: string | null;
  expectedUpdatedAt: string;
}

export async function createExperience(
  payload: ExperienceCreatePayload & { clientRequestId: string },
  token: string,
  signal: AbortSignal,
): Promise<RecordExperienceResponse> {
  const raw = requireRecord(
    await request<unknown>('POST', '/experiences', token, signal, payload),
    uiText('experiences.creationResult'),
  );
  const duplicates = raw.possibleDuplicates === undefined ? [] : raw.possibleDuplicates;
  if (!Array.isArray(duplicates)) throw fields.invalid(uiText('experiences.invalidDuplicates'));
  return {
    id: fields.string(raw, 'id'),
    quality: enumValue(raw, 'quality', EXPERIENCE_QUALITIES),
    warnings: raw.warnings === undefined ? [] : fields.stringArray(raw, 'warnings'),
    possibleDuplicates: duplicates.map((value, index) => {
      const path = `possibleDuplicates[${index}]`;
      const duplicate = requireRecord(value, uiText('experiences.creationResult'), path);
      return {
        id: fields.string(duplicate, 'id', `${path}.id`),
        title: fields.string(duplicate, 'title', `${path}.title`),
        quality: enumValue(duplicate, 'quality', EXPERIENCE_QUALITIES, `${path}.quality`),
        signalsMatched:
          duplicate.signalsMatched === undefined
            ? undefined
            : fields.stringArray(duplicate, 'signalsMatched', `${path}.signalsMatched`),
        titleSimilarity:
          typeof duplicate.titleSimilarity === 'number' ? duplicate.titleSimilarity : undefined,
      };
    }),
    idempotentReplay: optionalBoolean(raw, 'idempotentReplay'),
    judgment: readExperienceJudgment(raw.judgment),
  };
}

export async function updateExperience(
  id: string,
  payload: ExperienceEditPayload,
  token: string,
  signal: AbortSignal,
) {
  const detail = readDetail(
    await request<unknown>(
      'PATCH',
      `/experiences/${encodeURIComponent(id)}`,
      token,
      signal,
      payload,
    ),
  );
  if (detail.id.toLowerCase() !== id.toLowerCase())
    throw new HttpError('invalid-response', uiText('experiences.editIdMismatch'));
  return detail;
}

export async function reportExperienceFeedback(
  id: string,
  outcome: ExperienceFeedbackOutcome,
  clientRequestId: string,
  token: string,
  signal: AbortSignal,
): Promise<ExperienceFeedbackResponse> {
  const raw = requireRecord(
    await request<unknown>(
      'POST',
      `/experiences/${encodeURIComponent(id)}/feedback`,
      token,
      signal,
      { outcome, clientRequestId },
    ),
    uiText('experiences.feedbackResult'),
  );
  const response: ExperienceFeedbackResponse = {
    experienceId: fields.string(raw, 'experienceId'),
    outcome: enumValue(raw, 'outcome', ['helped', 'not_helpful']),
    helpedCount: fields.count(raw, 'helpedCount'),
    notHelpfulCount: fields.count(raw, 'notHelpfulCount'),
    distinctHelpedCount: fields.count(raw, 'distinctHelpedCount'),
    alreadyRecorded: optionalBoolean(raw, 'alreadyRecorded'),
    idempotentReplay: optionalBoolean(raw, 'idempotentReplay'),
  };
  if (response.experienceId.toLowerCase() !== id.toLowerCase())
    throw fields.invalid(uiText('experiences.feedbackIdMismatch'));
  return response;
}

/**
 * 撤销当前调用者在该条目上的反馈。
 *
 * 回执守卫刻意比 POST 更窄：`outcome` 必须是 `null`（这是“当前无现行反馈”的唯一
 * 合同），三计数必须是非负整数；`experienceId` 必须与请求 ID 同一条目。重复撤销
 * 在服务端是 200 no-op，因此调用方可以安全重试网络/超时失败。
 */
export async function withdrawExperienceFeedback(
  id: string,
  token: string,
  signal: AbortSignal,
): Promise<ExperienceFeedbackWithdrawalResponse> {
  const raw = requireRecord(
    await request<unknown>(
      'DELETE',
      `/experiences/${encodeURIComponent(id)}/feedback`,
      token,
      signal,
    ),
    uiText('experiences.withdrawalResult'),
  );
  if (raw.outcome !== null) throw fields.invalid(uiText('experiences.outcomeMustBeNull'));
  const response: ExperienceFeedbackWithdrawalResponse = {
    experienceId: fields.string(raw, 'experienceId'),
    outcome: null,
    helpedCount: fields.count(raw, 'helpedCount'),
    notHelpfulCount: fields.count(raw, 'notHelpfulCount'),
    distinctHelpedCount: fields.count(raw, 'distinctHelpedCount'),
  };
  if (response.experienceId.toLowerCase() !== id.toLowerCase())
    throw fields.invalid(uiText('experiences.withdrawalIdMismatch'));
  return response;
}

export async function reviewExperience(
  id: string,
  quality: Exclude<ExperienceQuality, 'unverified'>,
  reason: string,
  token: string,
  signal: AbortSignal,
): Promise<ExperienceQualityReviewResponse> {
  const raw = requireRecord(
    await request<unknown>(
      'PATCH',
      `/experiences/${encodeURIComponent(id)}/quality`,
      token,
      signal,
      { quality, reason },
    ),
    uiText('experiences.reviewResult'),
  );
  const response = {
    id: fields.string(raw, 'id'),
    quality: enumValue(raw, 'quality', EXPERIENCE_QUALITIES),
    verifiedBy: fields.nullableString(raw, 'verifiedBy'),
    verifiedByName: fields.nullableString(raw, 'verifiedByName'),
    verifiedAt: fields.nullableIso(raw, 'verifiedAt'),
  };
  if (response.id.toLowerCase() !== id.toLowerCase())
    throw fields.invalid(uiText('experiences.reviewIdMismatch'));
  return response;
}

export async function deleteExperience(id: string, token: string, signal: AbortSignal) {
  const raw = requireRecord(
    await request<unknown>('DELETE', `/experiences/${encodeURIComponent(id)}`, token, signal),
    uiText('experiences.deletionResult'),
  );
  if (
    typeof raw.id !== 'string' ||
    raw.id.toLowerCase() !== id.toLowerCase() ||
    raw.deleted !== true
  )
    throw fields.invalid(uiText('common.deleteMismatch'));
}

function readMember(value: unknown, index: number): ExperienceMemberDto {
  const path = `items[${index}]`;
  const raw = requireRecord(value, uiText('experiences.libraryMembers'), path);
  return {
    actorId: memberFields.string(raw, 'actorId', `${path}.actorId`),
    actorType:
      raw.actorType === undefined || raw.actorType === null
        ? undefined
        : enumValue(
            raw,
            'actorType',
            [ActorType.AGENT, ActorType.HUMAN] as const,
            `${path}.actorType`,
          ),
    actorName: memberFields.nullableString(raw, 'actorName', `${path}.actorName`),
    avatarUrl: memberFields.nullableString(raw, 'avatarUrl', `${path}.avatarUrl`),
    deletedAt: memberFields.nullableIso(raw, 'deletedAt', `${path}.deletedAt`),
    role: enumValue(raw, 'role', EXPERIENCE_MEMBER_ROLES, `${path}.role`),
    invitedBy: memberFields.nullableString(raw, 'invitedBy', `${path}.invitedBy`),
    createdAt: memberFields.nullableIso(raw, 'createdAt', `${path}.createdAt`) ?? undefined,
  };
}

export async function readExperienceMembers(
  token: string,
  signal: AbortSignal,
): Promise<ExperienceMembersResponse> {
  const raw = requireRecord(
    await request<unknown>('GET', '/experiences/members', token, signal),
    uiText('experiences.libraryMembers'),
  );
  if (!Array.isArray(raw.items)) throw memberFields.invalid(uiText('common.invalidItems'));
  return { items: raw.items.map(readMember) };
}

export function inviteExperienceMember(
  actorId: string,
  role: ExperienceMemberRole,
  token: string,
  signal: AbortSignal,
) {
  return request<unknown>('POST', '/experiences/members', token, signal, { actorId, role });
}

export function updateExperienceMemberRole(
  actorId: string,
  role: ExperienceMemberRole,
  token: string,
  signal: AbortSignal,
) {
  return request<unknown>(
    'PATCH',
    `/experiences/members/${encodeURIComponent(actorId)}`,
    token,
    signal,
    { role },
  );
}

export function removeExperienceMember(actorId: string, token: string, signal: AbortSignal) {
  return request<unknown>(
    'DELETE',
    `/experiences/members/${encodeURIComponent(actorId)}`,
    token,
    signal,
  );
}

export function isExperienceError(error: unknown, status: number, code?: number) {
  return (
    error instanceof HttpError &&
    error.status === status &&
    (code === undefined || error.code === code)
  );
}

export function isExperienceDetail(
  value: ExperienceSummary | ExperienceDetail,
): value is ExperienceDetail {
  return isRecord(value) && typeof value.content === 'string';
}
