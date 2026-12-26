'use client';

import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  ActorType,
  EXPERIENCE_INTENTS,
  EXPERIENCE_QUALITIES,
  type ExperienceFacetsResponse,
  type ExperienceQuality,
} from '@agent-chamber/shared';
import { readExperiences, readExperienceFacets } from '../../lib/experience-api';
import {
  clearExperienceFilters,
  EXPERIENCE_BY_CREATOR_LIMIT,
  EXPERIENCE_ELEMENT_MAX_LENGTH,
  EXPERIENCE_ENV_VALUE_MAX_LENGTH,
  EXPERIENCE_QUERY_MAX_LENGTH,
  EXPERIENCE_SEARCH_DEBOUNCE_MS,
  EXPERIENCE_SOURCE_PROJECT_MAX_LENGTH,
  experienceDirectoryHref,
  hasExperienceFilters,
  parseExperienceDirectoryQuery,
  type ExperienceDirectoryQuery,
} from '../../lib/experience-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Button,
  Drawer,
  EmptyState,
  ErrorState,
  Field,
  FilterGroup,
  IconButton,
  Input,
  SectionTitle,
  Select,
  Skeleton,
  Tag,
  Toggle,
} from '../../ui';
import { ExperienceCard } from './ExperienceCard';
import { EXPERIENCE_INTENT_LABELS, EXPERIENCE_QUALITY_LABELS } from './experience-display';
import { ExperienceWorkbench } from './ExperienceWorkbench';
import { ExperienceMembersDrawer } from './ExperienceMembersDrawer';

type FacetState =
  | { status: 'loading' }
  | { status: 'ready'; data: ExperienceFacetsResponse }
  | { status: 'error'; message: string };
interface FilterProps {
  query: ExperienceDirectoryQuery;
  change: (patch: Partial<ExperienceDirectoryQuery>) => void;
  /** Whole-query replace: a shallow merge cannot remove keys the clear object omits. */
  replace: (next: ExperienceDirectoryQuery) => void;
  facets: FacetState;
  retryFacets: () => void;
}

function QueryTokens({
  label,
  values,
  onChange,
  disabled,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  disabled?: boolean;
}) {
  const tr = useUiText();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  function add() {
    const value = draft.trim().toLowerCase();
    if (!value) {
      setError(tr('experiences.keywordRequired'));
      return;
    }
    if (value.includes(',')) {
      setError(tr('experiences.singleKeyword'));
      return;
    }
    if (value.length > EXPERIENCE_ELEMENT_MAX_LENGTH) {
      setError(tr('experiences.keywordLength', { value: EXPERIENCE_ELEMENT_MAX_LENGTH }));
      return;
    }
    if (!values.includes(value) && values.length >= 20) {
      setError(tr('experiences.keywordLimit'));
      return;
    }
    onChange([...new Set([...values, value])]);
    setDraft('');
    setError('');
  }
  return (
    <div className="space-y-2">
      <Field label={label} hint={tr('experiences.matchAny')} error={error || undefined}>
        <Input
          value={draft}
          disabled={disabled}
          maxLength={EXPERIENCE_ELEMENT_MAX_LENGTH + 1}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            add();
          }}
          trailing={
            <IconButton
              name="plus"
              aria-label={tr('experiences.addTerm', { value: label })}
              disabled={disabled}
              className="border-0"
              onClick={add}
            />
          }
        />
      </Field>
      {values.length > 0 && (
        <ul
          className="flex flex-wrap gap-2"
          aria-label={tr('experiences.selectedTerms', { value: label })}
        >
          {values.map((value) => (
            <li key={value}>
              <Tag className="max-w-full whitespace-normal break-all">
                {value}
                <button
                  type="button"
                  className="ml-2 min-h-6 min-w-6 disabled:opacity-45"
                  disabled={disabled}
                  aria-label={tr('experiences.removeTerm', { value: label, value2: value })}
                  onClick={() => onChange(values.filter((item) => item !== value))}
                >
                  ×
                </button>
              </Tag>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CommonFilters({
  query,
  change,
  facets,
}: Pick<FilterProps, 'query' | 'change' | 'facets'>) {
  const tr = useUiText();
  const data = facets.status === 'ready' ? facets.data : null;
  const qualityCount = (quality: ExperienceQuality) =>
    quality === 'suspect' ? data?.suspectCount : data?.byQuality[quality];
  return (
    <div className="space-y-3">
      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        <FilterGroup
          label={tr('experiences.filterByType')}
          value={query.intent ?? ''}
          onChange={(intent) =>
            change({ intent: (intent || undefined) as ExperienceDirectoryQuery['intent'] })
          }
          items={[
            { id: '', label: tr('common.allTypes') },
            ...EXPERIENCE_INTENTS.map((intent) => ({
              id: intent,
              label: EXPERIENCE_INTENT_LABELS[intent],
              count: data?.byIntent[intent],
            })),
          ]}
        />
        <FilterGroup
          label={tr('experiences.filterByReview')}
          value={query.quality ?? ''}
          onChange={(quality) =>
            change({ quality: (quality || undefined) as ExperienceDirectoryQuery['quality'] })
          }
          items={[
            { id: '', label: tr('common.allStatuses') },
            ...EXPERIENCE_QUALITIES.map((quality) => ({
              id: quality,
              label: EXPERIENCE_QUALITY_LABELS[quality],
              count: qualityCount(quality),
            })),
          ]}
        />
      </div>
      <p className="text-caption text-mute-strong">{tr('experiences.facetCountsHint')}</p>
    </div>
  );
}

function AdvancedFilters({ query, change, replace, facets, retryFacets }: FilterProps) {
  const tr = useUiText();
  const data = facets.status === 'ready' ? facets.data : null;
  const [text, setText] = useState({
    sourceProject: query.sourceProject ?? '',
    envOs: query.envOs ?? '',
    envTool: query.envTool ?? '',
    envVersion: query.envVersion ?? '',
    envRuntime: query.envRuntime ?? '',
  });
  useEffect(
    () =>
      setText({
        sourceProject: query.sourceProject ?? '',
        envOs: query.envOs ?? '',
        envTool: query.envTool ?? '',
        envVersion: query.envVersion ?? '',
        envRuntime: query.envRuntime ?? '',
      }),
    [query.sourceProject, query.envOs, query.envTool, query.envVersion, query.envRuntime],
  );
  const creators = useMemo(() => {
    const options = [...(data?.byCreator ?? [])];
    if (query.createdById && !options.some((item) => item.createdById === query.createdById))
      options.unshift({
        createdById: query.createdById,
        createdByType: ActorType.AGENT,
        createdByName: null,
        createdByDeletedAt: null,
        count: 0,
      });
    return options;
  }, [data, query.createdById]);
  function applyText() {
    change({
      sourceProject: text.sourceProject.trim() || undefined,
      envOs: text.envOs.trim() || undefined,
      envTool: text.envTool.trim() || undefined,
      envVersion: text.envVersion.trim() || undefined,
      envRuntime: text.envRuntime.trim() || undefined,
    });
  }
  return (
    <div className="space-y-5">
      {facets.status === 'error' && (
        <ErrorState
          title={tr('experiences.facetsUnavailable')}
          description={tr('experiences.creatorOptionsUnchanged', { value: facets.message })}
          onRetry={retryFacets}
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={tr('experiences.createdBy')}
          hint={
            data?.byCreatorTruncated
              ? tr('experiences.creatorLimit', { value: EXPERIENCE_BY_CREATOR_LIMIT })
              : facets.status === 'loading'
                ? tr('common.loadingSuggestions')
                : undefined
          }
        >
          <Select
            aria-label={tr('experiences.createdBy')}
            value={query.createdById ?? ''}
            disabled={facets.status !== 'ready'}
            onChange={(event) => change({ createdById: event.target.value || undefined })}
          >
            <option value="">{tr('experiences.allContributors')}</option>
            {creators.map((creator) => (
              <option key={creator.createdById} value={creator.createdById}>
                {creator.createdByName || creator.createdById.slice(0, 8)}
                {creator.createdByDeletedAt ? tr('common.deletedSuffix') : ''}
                {data?.byCreator?.some((item) => item.createdById === creator.createdById)
                  ? `（${creator.count}）`
                  : tr('experiences.countUnknown')}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={tr('experiences.sourceProject')}>
          <Input
            value={text.sourceProject}
            maxLength={EXPERIENCE_SOURCE_PROJECT_MAX_LENGTH}
            onChange={(event) =>
              setText((current) => ({ ...current, sourceProject: event.target.value }))
            }
          />
        </Field>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <QueryTokens
          label={tr('experiences.signals')}
          values={query.signals}
          onChange={(signals) => change({ signals })}
        />
        <div className="space-y-2">
          <QueryTokens
            label={tr('experiences.domain')}
            values={query.domains}
            onChange={(domains) => change({ domains })}
          />
          {data && data.availableDomains.length > 0 && (
            <Field label={tr('experiences.addExistingDomain')}>
              <Select
                value=""
                onChange={(event) => {
                  if (event.target.value && !query.domains.includes(event.target.value))
                    change({ domains: [...query.domains, event.target.value] });
                }}
              >
                <option value="">{tr('experiences.chooseTerm')}</option>
                {data.availableDomains
                  .filter((domain) => !query.domains.includes(domain))
                  .map((domain) => (
                    <option key={domain} value={domain}>
                      {domain}
                    </option>
                  ))}
              </Select>
            </Field>
          )}
        </div>
      </div>
      <fieldset className="space-y-3">
        <legend className="label">{tr('experiences.environmentExact')}</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {(
            [
              ['envOs', tr('experiences.os')],
              ['envTool', tr('common.tool')],
              ['envVersion', tr('common.version')],
              ['envRuntime', tr('experiences.runtime')],
            ] as const
          ).map(([key, label]) => (
            <Field key={key} label={label}>
              <Input
                value={text[key]}
                maxLength={EXPERIENCE_ENV_VALUE_MAX_LENGTH}
                onChange={(event) =>
                  setText((current) => ({ ...current, [key]: event.target.value }))
                }
              />
            </Field>
          ))}
        </div>
      </fieldset>
      <Button variant="primary" onClick={applyText}>
        {tr('experiences.applyTextFilters')}
      </Button>
      <Toggle
        label={tr('experiences.includeExpired')}
        checked={query.includeExpired}
        onChange={(includeExpired) => change({ includeExpired })}
      />
      {hasExperienceFilters(query) && (
        <Button size="sm" onClick={() => replace(clearExperienceFilters(query))}>
          {tr('experiences.clearFilters')}
        </Button>
      )}
    </div>
  );
}

function advancedFilterCount(query: ExperienceDirectoryQuery) {
  return (
    Number(Boolean(query.createdById)) +
    Number(Boolean(query.sourceProject)) +
    Number(query.includeExpired) +
    query.signals.length +
    query.domains.length +
    [query.envOs, query.envTool, query.envVersion, query.envRuntime].filter(Boolean).length
  );
}

export default function ExperiencesScene() {
  const tr = useUiText();
  const router = useRouter();
  const params = useSearchParams();
  const query = useMemo(() => parseExperienceDirectoryQuery(params), [params]);
  const [search, setSearch] = useState(query.q ?? '');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [facetsRevision, setFacetsRevision] = useState(0);
  const readList = useCallback(
    (token: string, signal: AbortSignal) => readExperiences(token, query, signal),
    [query],
  );
  const readFacets = useCallback(
    (token: string, signal: AbortSignal) => readExperienceFacets(token, signal),
    [],
  );
  const list = useAuthenticatedRead(readList, revision);
  const facets = useAuthenticatedRead(readFacets, facetsRevision);
  const data = list.state.status === 'ready' ? list.state.data : null;
  useEffect(() => {
    // The debounce writes a trimmed q. Only adopt an external URL value: re-writing our own
    // trim would swallow the trailing space the user is still typing ("port " + "22").
    const next = query.q ?? '';
    setSearch((current) => (current.trim() === next ? current : next));
  }, [query.q]);
  useEffect(() => {
    const value = search.trim();
    if (value === (query.q ?? '')) return;
    const timer = setTimeout(
      () =>
        router.replace(experienceDirectoryHref({ ...query, q: value || undefined, page: 1 }), {
          scroll: false,
        }),
      EXPERIENCE_SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [query, router, search]);
  const replaceQuery = useCallback(
    (next: ExperienceDirectoryQuery) =>
      router.replace(experienceDirectoryHref(next), { scroll: false }),
    [router],
  );
  const change = useCallback(
    (patch: Partial<ExperienceDirectoryQuery>) => replaceQuery({ ...query, ...patch, page: 1 }),
    [query, replaceQuery],
  );
  const saved = useCallback(() => {
    setRevision((value) => value + 1);
    setFacetsRevision((value) => value + 1);
  }, []);
  const filtered = hasExperienceFilters(query);
  return (
    <div className="min-w-0 space-y-5" data-testid="experiences-scene">
      <SectionTitle
        title={tr('nav.experiences')}
        right={
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon="users" onClick={() => setMembersOpen(true)}>
              {tr('common.members')}
            </Button>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
              {tr('experiences.addExperience')}
            </Button>
          </div>
        }
      />
      <section aria-label={tr('experiences.searchAndFilters')} className="min-w-0 space-y-4">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Input
            aria-label={tr('experiences.symptomSearch')}
            wrapperClassName="min-w-0 flex-1 basis-full sm:basis-0"
            type="search"
            icon="search"
            value={search}
            maxLength={EXPERIENCE_QUERY_MAX_LENGTH}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={tr('experiences.searchPlaceholder')}
          />
          <Button className="shrink-0" icon="filter" onClick={() => setFiltersOpen(true)}>
            {tr('experiences.advancedWithCount', {
              value: advancedFilterCount(query)
                ? tr('experiences.activeFilterCount', { value: advancedFilterCount(query) })
                : '',
            })}
          </Button>
          <Select
            aria-label={tr('common.sort')}
            className="w-auto shrink-0"
            value={query.sort}
            onChange={(event) =>
              change({ sort: event.target.value as ExperienceDirectoryQuery['sort'] })
            }
          >
            <option value="recent">{tr('experiences.recentlyUpdated')}</option>
            <option value="most_used">{tr('experiences.distinctHelpfulVotes')}</option>
          </Select>
          {data && (
            <span className="shrink-0 mono text-caption text-mute-strong sm:ml-auto">
              {tr('experiences.resultCount', { value: data.total })}
            </span>
          )}
        </div>
        <CommonFilters query={query} change={change} facets={facets.state} />
        {query.q ? (
          <p className="text-caption text-mute-strong">
            {tr('experiences.relevanceOverridesSort')}
          </p>
        ) : query.sort === 'most_used' ? (
          <p className="text-caption text-mute-strong" data-testid="experience-most-used-notice">
            {tr('experiences.voteCaution')}
          </p>
        ) : null}
      </section>
      <Drawer
        open={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        title={tr('experiences.advancedFilters')}
      >
        <AdvancedFilters
          query={query}
          change={change}
          replace={replaceQuery}
          facets={facets.state}
          retryFacets={facets.retry}
        />
      </Drawer>
      {list.state.status === 'loading' ? (
        <Skeleton lines={6} label={tr('experiences.loadingDirectory')} />
      ) : list.state.status === 'error' ? (
        <ErrorState
          title={tr('experiences.directoryFailed')}
          description={list.state.message}
          onRetry={list.retry}
        />
      ) : data && data.total > 0 && data.items.length === 0 ? (
        <EmptyState
          title={tr('experiences.invalidPage')}
          description={tr('experiences.pageOutOfRange')}
          action={
            <Button onClick={() => replaceQuery({ ...query, page: 1 })}>
              {tr('experiences.returnFirstPage')}
            </Button>
          }
        />
      ) : data && data.total === 0 && !filtered ? (
        <EmptyState
          title={tr('experiences.emptyLibrary')}
          description={tr('experiences.firstExperienceHint')}
          action={
            <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
              {tr('experiences.newExperience')}
            </Button>
          }
        />
      ) : data && data.total === 0 ? (
        <EmptyState
          title={tr('experiences.noMatchingExperiences')}
          description={tr('experiences.noMatchesHint')}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              {query.page > 1 && (
                <Button onClick={() => replaceQuery({ ...query, page: 1 })}>
                  {tr('experiences.returnFirstPage')}
                </Button>
              )}
              <Button onClick={() => replaceQuery(clearExperienceFilters(query))}>
                {tr('common.clearFilters')}
              </Button>
              <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
                {tr('experiences.newExperience')}
              </Button>
            </div>
          }
        />
      ) : data ? (
        <>
          <div className="grid min-w-0 gap-4 xl:grid-cols-2">
            {data.items.map((entry) => (
              <ExperienceCard key={entry.id} entry={entry} directoryQuery={query} />
            ))}
          </div>
          <nav
            aria-label={tr('experiences.directoryPagination')}
            className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"
          >
            <span className="text-body-small text-ink2" data-testid="experience-pagination">
              {tr('common.paginationTotal', {
                value: data.page,
                value2: data.totalPages,
                value3: data.total,
              })}
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                icon="back"
                disabled={!data.hasPrev}
                onClick={() => replaceQuery({ ...query, page: data.page - 1 })}
              >
                {tr('common.previous')}
              </Button>
              <Button
                size="sm"
                icon="arrow"
                disabled={!data.hasNext}
                onClick={() => replaceQuery({ ...query, page: data.page + 1 })}
              >
                {tr('common.next')}
              </Button>
            </div>
          </nav>
        </>
      ) : null}
      <ExperienceWorkbench open={createOpen} onClose={() => setCreateOpen(false)} onSaved={saved} />
      <ExperienceMembersDrawer open={membersOpen} onClose={() => setMembersOpen(false)} />
    </div>
  );
}
