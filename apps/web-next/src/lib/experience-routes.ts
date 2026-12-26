import {
  EXPERIENCE_INTENTS,
  EXPERIENCE_QUALITIES,
  EXPERIENCE_SORT_VALUES,
  type ExperienceIntent,
  type ExperienceQuality,
  type ExperienceSort,
} from '@agent-chamber/shared';

export const EXPERIENCE_PAGE_SIZE = 20;
export const EXPERIENCE_SEARCH_DEBOUNCE_MS = 300;
export const EXPERIENCE_QUERY_MAX_LENGTH = 200;
export const EXPERIENCE_ELEMENT_MAX_LENGTH = 50;
export const EXPERIENCE_MAX_ELEMENTS = 20;
export const EXPERIENCE_ENV_VALUE_MAX_LENGTH = 100;
export const EXPERIENCE_SOURCE_PROJECT_MAX_LENGTH = 128;
export const EXPERIENCE_BY_CREATOR_LIMIT = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENV_KEYS = ['envOs', 'envTool', 'envVersion', 'envRuntime'] as const;

export interface ExperienceDirectoryQuery {
  q?: string;
  intent?: ExperienceIntent;
  quality?: ExperienceQuality;
  domains: string[];
  signals: string[];
  envOs?: string;
  envTool?: string;
  envVersion?: string;
  envRuntime?: string;
  sourceProject?: string;
  createdById?: string;
  includeExpired: boolean;
  sort: ExperienceSort;
  page: number;
}

export type ExperienceSearchParams = Record<string, string | string[] | undefined>;

export const EMPTY_EXPERIENCE_QUERY: ExperienceDirectoryQuery = {
  domains: [],
  signals: [],
  includeExpired: false,
  sort: 'recent',
  page: 1,
};

function searchParamsOf(input: string | URLSearchParams | ExperienceSearchParams) {
  if (typeof input === 'string') return new URLSearchParams(input);
  if (input instanceof URLSearchParams) return input;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) params.append(key, item);
    }
  }
  return params;
}

function enumValue<T extends string>(value: string | null, values: readonly T[]): T | undefined {
  return value && (values as readonly string[]).includes(value) ? (value as T) : undefined;
}

function textValue(value: string | null, max: number, normalize = false) {
  const text = value?.trim() ?? '';
  if (!text || text.length > max) return undefined;
  return normalize ? text.toLowerCase() : text;
}

function elementValues(values: string[]) {
  const normalized = values
    .map((value) => textValue(value, EXPERIENCE_ELEMENT_MAX_LENGTH, true))
    .filter(
      (value): value is string => value !== undefined && value.length > 0 && !value.includes(','),
    );
  return [...new Set(normalized)].slice(0, EXPERIENCE_MAX_ELEMENTS);
}

/** URL is the sole directory state. Unknown keys and invalid values never reach the API. */
export function parseExperienceDirectoryQuery(
  input: string | URLSearchParams | ExperienceSearchParams,
): ExperienceDirectoryQuery {
  const params = searchParamsOf(input);
  const query: ExperienceDirectoryQuery = {
    ...EMPTY_EXPERIENCE_QUERY,
    q: textValue(params.get('q'), EXPERIENCE_QUERY_MAX_LENGTH),
    intent: enumValue(params.get('intent'), EXPERIENCE_INTENTS),
    quality: enumValue(params.get('quality'), EXPERIENCE_QUALITIES),
    signals: elementValues(params.getAll('signals')),
    domains: elementValues([...params.getAll('domains'), ...params.getAll('domain')]),
    sourceProject: textValue(params.get('sourceProject'), EXPERIENCE_SOURCE_PROJECT_MAX_LENGTH),
    includeExpired: params.get('includeExpired') === 'true',
    sort: enumValue(params.get('sort'), EXPERIENCE_SORT_VALUES) ?? 'recent',
    page: 1,
  };
  for (const key of ENV_KEYS)
    query[key] = textValue(params.get(key), EXPERIENCE_ENV_VALUE_MAX_LENGTH, true);
  const creator = params.get('createdById');
  if (creator && UUID.test(creator)) query.createdById = creator.toLowerCase();
  const rawPage = params.get('page');
  if (rawPage && /^[1-9]\d*$/.test(rawPage)) {
    const page = Number(rawPage);
    if (Number.isSafeInteger(page)) query.page = page;
  }
  return query;
}

/** Repeated keys are contractual: never emit comma-joined or bracketed arrays. */
export function serializeExperienceDirectoryQuery(
  query: ExperienceDirectoryQuery,
): URLSearchParams {
  const params = new URLSearchParams();
  const set = (key: string, value: string | undefined) => {
    if (value) params.set(key, value);
  };
  set('q', query.q?.trim());
  set('intent', query.intent);
  set('quality', query.quality);
  for (const signal of elementValues(query.signals)) params.append('signals', signal);
  for (const domain of elementValues(query.domains)) params.append('domains', domain);
  for (const key of ENV_KEYS) set(key, query[key]);
  set('sourceProject', query.sourceProject?.trim());
  set('createdById', query.createdById);
  if (query.includeExpired) params.set('includeExpired', 'true');
  if (query.sort !== 'recent') params.set('sort', query.sort);
  if (query.page > 1) params.set('page', String(query.page));
  return params;
}

export function experienceDirectoryHref(query: ExperienceDirectoryQuery) {
  const params = serializeExperienceDirectoryQuery(query).toString();
  return `/experiences${params ? `?${params}` : ''}`;
}

export function experienceDetailHref(id: string, query: ExperienceDirectoryQuery) {
  const returnTo = experienceDirectoryHref(query);
  return `/experiences/${encodeURIComponent(id)}?returnTo=${encodeURIComponent(returnTo)}`;
}

/** Only the internal directory URL produced by this module can be a return target. */
export function safeExperienceReturnTo(value: string | string[] | undefined) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw || !raw.startsWith('/experiences')) return '/experiences';
  try {
    const url = new URL(raw, 'https://experience.local');
    if (url.origin !== 'https://experience.local' || url.pathname !== '/experiences')
      return '/experiences';
    const query = parseExperienceDirectoryQuery(url.searchParams);
    return experienceDirectoryHref(query);
  } catch {
    return '/experiences';
  }
}

export function hasExperienceFilters(query: ExperienceDirectoryQuery) {
  return Boolean(
    query.q ||
    query.intent ||
    query.quality ||
    query.sourceProject ||
    query.createdById ||
    query.includeExpired ||
    query.signals.length ||
    query.domains.length ||
    ENV_KEYS.some((key) => query[key]),
  );
}

export function clearExperienceFilters(query: ExperienceDirectoryQuery): ExperienceDirectoryQuery {
  return { ...EMPTY_EXPERIENCE_QUERY, sort: query.sort };
}

export function isExperienceId(value: string) {
  return UUID.test(value);
}
