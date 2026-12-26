/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Chamber Memory 核心工作台：项目、三 Tab、字面窗口过滤与显式召回。
 * [代码职责] 将 URL 作为浏览状态事实源，协调项目读取/创建后的刷新选中、账本与召回的独立生命周期。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Chamber 核心工作台与详情」；plans/web-next-memory-20261124.md。
 * [关键不变量] 缺省首项目只恢复 URL；未列出项目不回退；URL/聚焦/Tab 不触发召回；
 *            项目/Tab/视图用 push，搜索/模式/页码用 replace；创建成功先刷新名单再选中；idle 首屏直接展示账本。
 *            星图与用量只替换浏览面（保留项目与 URL 状态），各自按项目重建。
 *            项目技术元数据常驻高度为零（仅按需浮层）；记忆卡按响应式栅格排布（≥1280 三列 / 768 两列 / 移动端单列）。
 *            列表与召回结果的普通左键在页内开抽屉，修饰键/中键仍是 `/memory/[id]` 深链；抽屉内版本切换不走路由。
 * [关联代码] src/lib/memory-api.ts、memory-routes.ts；MemoryLedger.tsx、useMemoryRecall.ts；tests/memory-workbench.test.tsx。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAuth } from '../../components/auth/AuthProvider';
import { withAuthRetry } from '../../lib/auth-retry';
import { MEMORY_RECALL_QUERY_MAX_LENGTH, readMemoryProjects, type MemoryProject, type MemoryProjectPage } from '../../lib/memory-api';
import { memoryWorkbenchHref, parseMemoryWorkbenchQuery, type MemorySearchMode, type MemoryViewMode, type MemoryWorkbenchQuery } from '../../lib/memory-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Drawer, EmptyState, ErrorState, FilterGroup, Input, Loading, SectionTitle, Select, Tag, useToast } from '../../ui';
import MemoryDetailScene from './MemoryDetailScene';
import { MemoryLedger } from './MemoryLedger';
import { MemoryProjectCreateDialog } from './MemoryProjectCreateDialog';
import { MemoryRecallPanel } from './MemoryRecallPanel';
import MemoryStarMap from './MemoryStarMap';
import MemoryUsage from './MemoryUsage';
import { useMemoryRecall } from './useMemoryRecall';

function ProjectWorkspace({ project, query, onNavigate, onOpenDetail }: {
  project: MemoryProject;
  query: MemoryWorkbenchQuery;
  onNavigate: (next: MemoryWorkbenchQuery, push?: boolean) => void;
  onOpenDetail: (id: string) => void;
}) {
  const tr = useUiText();
  const recall = useMemoryRecall(project.id);
  const [draft, setDraft] = useState(query.q);
  useEffect(() => {
    // A debounced write trims q. Do not let its URL echo erase a trailing space still being typed.
    setDraft((current) => current.trim() === query.q ? current : query.q);
  }, [query.q]);
  useEffect(() => {
    const value = draft.trim();
    if (value === query.q) return;
    const timer = setTimeout(() => onNavigate({ ...query, q: value, page: 1 }), 300);
    return () => clearTimeout(timer);
  }, [draft, onNavigate, query, query.q]);
  useEffect(() => { recall.reset(); }, [draft, recall.reset]);

  const recallUnavailable = !project.canReadContent ? tr('memory.recallRestricted')
    : !project.engineAvailability.available ? tr('memory.offlineLedger') : null;
  function submitRecall() {
    const value = draft.trim();
    if (!value || recallUnavailable) return;
    // State is asynchronous; the hook also has a synchronous in-flight guard for this render gap.
    if (recall.state.status === 'loading' && recall.state.query === value) return;
    if (value !== query.q) onNavigate({ ...query, q: value, page: 1 });
    void recall.submit(value);
  }
  function searchSubmit(event: FormEvent) {
    event.preventDefault();
    if (query.mode === 'semantic') submitRecall();
  }
  const showLedger = query.mode === 'literal' || recall.state.status === 'idle';
  const engineLabel = project.engine === 'none' ? tr('memory.ledgerOnly') : project.engineAvailability.available ? tr('memory.engineOnline') : tr('memory.engineOffline');
  return <>
    {/* 搜索、模式切换与项目元信息压成一条工具行：列表首屏高度优先，详情改为按需浮层。 */}
    <section aria-label={tr('memory.searchRegion')}>
      <div className="flex flex-wrap items-center gap-2">
        <form role="search" aria-label={tr('memory.searchTools')} onSubmit={searchSubmit} className="flex w-full min-w-0 flex-wrap items-center gap-2 md:w-auto md:flex-1">
          <div className="min-w-0 flex-1 basis-48"><Input aria-label={tr('memory.searchLabel')} type="search" icon="search" value={draft} maxLength={MEMORY_RECALL_QUERY_MAX_LENGTH} placeholder={tr('memory.searchPlaceholder')} enterKeyHint="search" onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (query.mode === 'semantic') submitRecall(); }
          }} /></div>
          <FilterGroup label={tr('memory.searchMode')} className="shrink-0" value={query.mode} onChange={(id) => onNavigate({ ...query, mode: id as MemorySearchMode })} items={[{ id: 'semantic', label: tr('memory.semanticRecall') }, { id: 'literal', label: tr('memory.literalFilter') }]} />
          {query.mode === 'semantic' && <Button size="sm" type="submit" disabled={!draft.trim() || !!recallUnavailable || recall.state.status === 'loading'} loading={recall.state.status === 'loading'} loadingLabel={tr('memory.recalling')}>{tr('memory.recall')}</Button>}
          {recall.state.status !== 'idle' && <Button size="sm" variant="ghost" onClick={recall.reset}>{tr('memory.backToLedger')}</Button>}
        </form>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {recallUnavailable && <span role="status" className="text-caption text-ink2">{recallUnavailable}</span>}
          <Tag tone={project.engine === 'none' || project.engineAvailability.available ? 'line' : 'amber'}>{engineLabel}</Tag>
          {project.status === 'archived' && <Tag tone="amber">{tr('common.archived')}</Tag>}
          {!project.canReadContent && <Tag tone="amber">{tr('memory.metadataOnly')}</Tag>}
          <details className="relative" data-testid="memory-project-disclosure">
            <summary className="mono flex min-h-10 cursor-pointer list-none items-center border border-line px-3 text-step-10-5 text-ink2 transition-colors hover:border-ink2 hover:text-ink">{tr('memory.projectDetails')}</summary>
            <div className="absolute right-0 top-full z-20 mt-2 w-[min(26rem,calc(100vw-4rem))] border border-line bg-paper p-3 shadow-xl">
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="label text-ink">{project.name}</span><span className="mono text-caption text-mute-strong">{project.slug}</span></p>
              <dl className="mt-3 grid gap-3 text-body-small text-ink2 sm:grid-cols-2">
                <div><dt className="label">{tr('memory.engine')}</dt><dd className="mt-1 break-words">{project.engine}{!project.engineAvailability.available && project.engine !== 'none' && ` · ${project.engineAvailability.reason ?? tr('memory.unavailable')}`}</dd></div>
                <div><dt className="label">{tr('memory.bindingCount')}</dt><dd className="mt-1">{project.bindings.length}</dd></div>
                <div><dt className="label">{tr('memory.contentAccess')}</dt><dd className="mt-1">{project.canReadContent ? tr('memory.readContentAndSources') : tr('memory.governanceMetadata')}</dd></div>
              </dl>
            </div>
          </details>
        </div>
      </div>
    </section>
    {query.mode === 'semantic' && <MemoryRecallPanel state={recall.state} onSubmit={submitRecall} onOpenDetail={onOpenDetail} />}
    {showLedger && <MemoryLedger project={project} query={query} onNavigate={onNavigate} onOpenDetail={onOpenDetail} />}
  </>;
}

export default function MemoryWorkbench() {
  const tr = useUiText();
  const router = useRouter();
  const searchParams = useSearchParams();
  const query = useMemo(() => parseMemoryWorkbenchQuery(searchParams), [searchParams]);
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { toast } = useToast();
  const [revision, setRevision] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [refreshed, setRefreshed] = useState<MemoryProjectPage | null>(null);
  const [openDetail, setOpenDetail] = useState<{ id: string; version: string | null } | null>(null);
  const createSelectionInFlight = useRef(false);
  const read = useCallback((token: string, signal: AbortSignal) => readMemoryProjects(token, signal), []);
  const projectsRead = useAuthenticatedRead(read, revision);
  const projects = refreshed ?? (projectsRead.state.status === 'ready' ? projectsRead.state.data : null);
  const selected = query.project ? projects?.items.find((project) => project.id === query.project) ?? null : null;
  const navigate = useCallback((next: MemoryWorkbenchQuery, push = false) => {
    const href = memoryWorkbenchHref(next);
    if (push) router.push(href, { scroll: false }); else router.replace(href, { scroll: false });
  }, [router]);

  useEffect(() => {
    if (query.project) createSelectionInFlight.current = false;
  }, [query.project]);
  // 账本抽屉只服务当前项目的账本视图。
  useEffect(() => { setOpenDetail(null); }, [query.project, query.view]);
  useEffect(() => {
    if (createSelectionInFlight.current || query.project || !projects?.items.length) return;
    router.replace(memoryWorkbenchHref({ ...query, project: projects.items[0].id }), { scroll: false });
  }, [projects, query, router]);

  async function created(project: MemoryProject) {
    createSelectionInFlight.current = true;
    try {
      const latest = await withAuthRetry({ getAccessToken, refreshAccessToken }, (token) => readMemoryProjects(token, new AbortController().signal));
      setRefreshed(latest);
      if (!latest.items.some((item) => item.id === project.id)) {
        toast(tr('memory.createdNotListed'), 'warning');
        return;
      }
      router.push(memoryWorkbenchHref({ ...query, project: project.id, page: 1 }), { scroll: false });
      toast(tr('memory.createdAndListed'), 'success');
    } catch {
      createSelectionInFlight.current = false;
      setRefreshed(null);
      setRevision((value) => value + 1);
      toast(tr('memory.createdRefreshFailed'), 'warning');
    }
  }

  return <div className="min-w-0 space-y-3" data-testid="memory-workbench">
    <SectionTitle title={tr('nav.memory')} right={<div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 md:w-auto">
      {/* 切项目视图走 push，保留项目与账本搜索参数。 */}
      <FilterGroup label={tr('memory.view')} className="shrink-0" value={query.view ?? 'ledger'} onChange={(id) => navigate({ ...query, view: id as MemoryViewMode }, true)} items={[
        { id: 'ledger', label: tr('memory.ledger') }, { id: 'graph', label: tr('memory.graph') },
        ...(selected?.engine === 'hument' || query.view === 'usage' ? [{ id: 'usage', label: tr('memory.usage') }] : []),
      ]} />
      <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-none">
        <span aria-hidden="true" className="label text-step-10 text-mute-strong">{tr('memory.project')}</span>
        <Select aria-label={tr('memory.switchProject')} className="w-full min-w-0 md:w-[17rem]" value={selected?.id ?? query.project ?? ''} disabled={!projects?.items.length} onChange={(event) => navigate({ ...query, project: event.target.value || null, page: 1, formation: 'all' }, true)}>
          {!projects?.items.length && <option value="">{projectsRead.state.status === 'loading' ? tr('memory.loadingProject') : tr('memory.noProjects')}</option>}
          {projects?.items.map((project) => <option key={project.id} value={project.id}>{project.name} · {project.engine === 'none' ? tr('memory.ledgerOnly') : project.engine}{project.status === 'archived' ? tr('memory.archivedSuffix') : ''}{!project.canReadContent ? tr('memory.restrictedSuffix') : ''}</option>)}
        </Select>
      </div>
      <Button className="shrink-0" size="sm" aria-haspopup="dialog" onClick={() => setCreateOpen(true)}>{tr('memory.newProjectAction')}</Button>
    </div>} />
    {projects && projects.total > projects.items.length && <p role="status" className="text-caption text-ink2">{tr('memory.projectListLimit', { value: projects.items.length, value2: projects.total })}</p>}
    {projectsRead.state.status === 'loading' && !projects && <Loading label={tr('memory.loadingProjects')} />}
    {projectsRead.state.status === 'error' && !projects && <ErrorState title={tr('memory.projectsFailed')} description={projectsRead.state.message} onRetry={() => { setRefreshed(null); setRevision((value) => value + 1); }} />}
    {projects && !projects.items.length && <EmptyState title={tr('memory.noMemoryProjects')} description={tr('memory.firstProjectHint')} action={<Button onClick={() => setCreateOpen(true)}>{tr('memory.createFirstProject')}</Button>} />}
    {projects && query.project && projects.items.length > 0 && !selected && <EmptyState title={tr('memory.projectNotListed')} description={tr('memory.noAutoSwitch')} action={<Link href={memoryWorkbenchHref({ ...query, project: null, page: 1 })} className="inline-flex min-h-11 items-center text-teal-d hover:underline">{tr('memory.clearProject')}</Link>} />}
    {selected && query.view === 'graph' && <MemoryStarMap key={selected.id} project={selected} />}
    {selected && query.view === 'usage' && <MemoryUsage key={selected.id} project={selected} />}
    {selected && (query.view === 'ledger' || !query.view) && <ProjectWorkspace key={selected.id} project={selected} query={query} onNavigate={navigate} onOpenDetail={(id) => setOpenDetail({ id, version: null })} />}
    {createOpen && <MemoryProjectCreateDialog provisioningAvailable={projects?.provisioningAvailable === true} onClose={() => setCreateOpen(false)} onCreated={created} />}
    <Drawer open={!!openDetail} onClose={() => setOpenDetail(null)} title={tr('memory.entryDetails')} className="max-w-3xl">
      {openDetail && <MemoryDetailScene key={openDetail.id} id={openDetail.id} urlProject={selected?.id ?? query.project} version={openDetail.version} from={memoryWorkbenchHref(query)} variant="drawer" onSelectVersion={(next) => { setOpenDetail((current) => current ? { ...current, version: next } : current); }} />}
    </Drawer>
  </div>;
}
