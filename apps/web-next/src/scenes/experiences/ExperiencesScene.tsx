'use client';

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
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  function add() {
    const value = draft.trim().toLowerCase();
    if (!value) {
      setError('请输入一个关键词。');
      return;
    }
    if (value.includes(',')) {
      setError('一个词条不含逗号，请逐个添加。');
      return;
    }
    if (value.length > EXPERIENCE_ELEMENT_MAX_LENGTH) {
      setError(`每项不能超过 ${EXPERIENCE_ELEMENT_MAX_LENGTH} 字符。`);
      return;
    }
    if (!values.includes(value) && values.length >= 20) {
      setError('最多添加 20 项。');
      return;
    }
    onChange([...new Set([...values, value])]);
    setDraft('');
    setError('');
  }
  return (
    <div className="space-y-2">
      <Field label={label} hint="多个词条为任一命中（ANY-overlap）" error={error || undefined}>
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
              aria-label={`添加${label}`}
              disabled={disabled}
              className="border-0"
              onClick={add}
            />
          }
        />
      </Field>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label={`已选${label}`}>
          {values.map((value) => (
            <li key={value}>
              <Tag className="max-w-full whitespace-normal break-all">
                {value}
                <button
                  type="button"
                  className="ml-2 min-h-6 min-w-6 disabled:opacity-45"
                  disabled={disabled}
                  aria-label={`移除${label} ${value}`}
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
  const data = facets.status === 'ready' ? facets.data : null;
  const qualityCount = (quality: ExperienceQuality) =>
    quality === 'suspect' ? data?.suspectCount : data?.byQuality[quality];
  return (
    <div className="space-y-3">
      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        <FilterGroup
          label="按经验类型筛选"
          value={query.intent ?? ''}
          onChange={(intent) =>
            change({ intent: (intent || undefined) as ExperienceDirectoryQuery['intent'] })
          }
          items={[
            { id: '', label: '全部类型' },
            ...EXPERIENCE_INTENTS.map((intent) => ({
              id: intent,
              label: EXPERIENCE_INTENT_LABELS[intent],
              count: data?.byIntent[intent],
            })),
          ]}
        />
        <FilterGroup
          label="按终审状态筛选"
          value={query.quality ?? ''}
          onChange={(quality) =>
            change({ quality: (quality || undefined) as ExperienceDirectoryQuery['quality'] })
          }
          items={[
            { id: '', label: '全部状态' },
            ...EXPERIENCE_QUALITIES.map((quality) => ({
              id: quality,
              label: EXPERIENCE_QUALITY_LABELS[quality],
              count: qualityCount(quality),
            })),
          ]}
        />
      </div>
      <p className="text-caption text-mute-strong">分面无过滤读取以保留候选；计数为全库口径。</p>
    </div>
  );
}

function AdvancedFilters({ query, change, replace, facets, retryFacets }: FilterProps) {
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
          title="分面暂不可用"
          description={`${facets.message} 录入者候选未静默替换；可重试或继续使用已选条件。`}
          onRetry={retryFacets}
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="录入者"
          hint={
            data?.byCreatorTruncated
              ? `仅显示前 ${EXPERIENCE_BY_CREATOR_LIMIT} 位；当前已选录入者会保留。`
              : facets.status === 'loading'
                ? '正在读取候选'
                : undefined
          }
        >
          <Select
            aria-label="录入者"
            value={query.createdById ?? ''}
            disabled={facets.status !== 'ready'}
            onChange={(event) => change({ createdById: event.target.value || undefined })}
          >
            <option value="">全部录入者</option>
            {creators.map((creator) => (
              <option key={creator.createdById} value={creator.createdById}>
                {creator.createdByName || creator.createdById.slice(0, 8)}
                {creator.createdByDeletedAt ? '（已删除）' : ''}
                {data?.byCreator?.some((item) => item.createdById === creator.createdById)
                  ? `（${creator.count}）`
                  : '（计数未知）'}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="来源项目（自报）">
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
          label="症状信号"
          values={query.signals}
          onChange={(signals) => change({ signals })}
        />
        <div className="space-y-2">
          <QueryTokens
            label="领域"
            values={query.domains}
            onChange={(domains) => change({ domains })}
          />
          {data && data.availableDomains.length > 0 && (
            <Field label="添加已有领域">
              <Select
                value=""
                onChange={(event) => {
                  if (event.target.value && !query.domains.includes(event.target.value))
                    change({ domains: [...query.domains, event.target.value] });
                }}
              >
                <option value="">选择词表项</option>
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
        <legend className="label">环境指纹（精确匹配）</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {(
            [
              ['envOs', 'OS'],
              ['envTool', '工具'],
              ['envVersion', '版本'],
              ['envRuntime', '运行时'],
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
        应用文本筛选
      </Button>
      <Toggle
        label="包含已过期经验"
        checked={query.includeExpired}
        onChange={(includeExpired) => change({ includeExpired })}
      />
      {hasExperienceFilters(query) && (
        <Button size="sm" onClick={() => replace(clearExperienceFilters(query))}>
          清除筛选（保留排序）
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
        seq="SEQUENCE 06"
        title="Insights 经验库"
        sub="EXPERIENCES"
        right={
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon="users" onClick={() => setMembersOpen(true)}>
              成员目录
            </Button>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
              录入经验
            </Button>
          </div>
        }
      />
      <section aria-label="经验检索与筛选" className="min-w-0 space-y-4">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Input
            aria-label="全文症状检索"
            wrapperClassName="min-w-0 flex-1 basis-full sm:basis-0"
            type="search"
            icon="search"
            value={search}
            maxLength={EXPERIENCE_QUERY_MAX_LENGTH}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="输入报错、症状或领域词"
          />
          <Button className="shrink-0" icon="filter" onClick={() => setFiltersOpen(true)}>
            高级筛选{advancedFilterCount(query) ? ` · ${advancedFilterCount(query)} 项已启用` : ''}
          </Button>
          <Select
            aria-label="排序"
            className="w-auto shrink-0"
            value={query.sort}
            onChange={(event) =>
              change({ sort: event.target.value as ExperienceDirectoryQuery['sort'] })
            }
          >
            <option value="recent">最近更新</option>
            <option value="most_used">应用后有效人数</option>
          </Select>
          {data && (
            <span className="shrink-0 mono text-caption text-mute-strong sm:ml-auto">
              {data.total} 条真实结果
            </span>
          )}
        </div>
        <CommonFilters query={query} change={change} facets={facets.state} />
        {query.q ? (
          <p className="text-caption text-mute-strong">
            当前存在全文查询，融合相关性接管排序；所选 sort 不会作为实际排序依据。
          </p>
        ) : query.sort === 'most_used' ? (
          <p className="text-caption text-mute-strong" data-testid="experience-most-used-notice">
            “应用后有效人数”来自使用者自报，可被操纵，只作排序参考，不是质量证明。
          </p>
        ) : null}
      </section>
      <Drawer
        open={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        title="高级筛选"
        code="FILTERS"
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
        <Skeleton lines={6} label="正在读取经验目录" />
      ) : list.state.status === 'error' ? (
        <ErrorState
          title="经验目录读取失败"
          description={list.state.message}
          onRetry={list.retry}
        />
      ) : data && data.total > 0 && data.items.length === 0 ? (
        <EmptyState
          title="当前页已失效"
          description="服务端仍有匹配经验，但当前页没有条目。回到第 1 页继续。"
          action={<Button onClick={() => replaceQuery({ ...query, page: 1 })}>回到第 1 页</Button>}
        />
      ) : data && data.total === 0 && !filtered ? (
        <EmptyState
          title="经验库还是空的"
          description="从一次已验证的修复开始，录入第一条可复用教训。"
          action={
            <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
              录入新经验
            </Button>
          }
        />
      ) : data && data.total === 0 ? (
        <EmptyState
          title="没有匹配的经验"
          description="零命中是正常结果。先减少筛选或换症状词；解决后可把教训录进来。"
          action={
            <div className="flex flex-wrap justify-center gap-2">
              {query.page > 1 && (
                <Button onClick={() => replaceQuery({ ...query, page: 1 })}>回到第 1 页</Button>
              )}
              <Button onClick={() => replaceQuery(clearExperienceFilters(query))}>清除筛选</Button>
              <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
                录入新经验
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
            aria-label="经验目录分页"
            className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"
          >
            <span className="text-body-small text-ink2" data-testid="experience-pagination">
              第 {data.page} / {data.totalPages} 页 · 共 {data.total} 条
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                icon="back"
                disabled={!data.hasPrev}
                onClick={() => replaceQuery({ ...query, page: data.page - 1 })}
              >
                上一页
              </Button>
              <Button
                size="sm"
                icon="arrow"
                disabled={!data.hasNext}
                onClick={() => replaceQuery({ ...query, page: data.page + 1 })}
              >
                下一页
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
