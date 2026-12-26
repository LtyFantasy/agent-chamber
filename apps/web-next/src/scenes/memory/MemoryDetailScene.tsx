/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Chamber Memory 账本详情：冻结正文、真实来源、更正链与独立引擎阶梯/历史。
 * [代码职责] 以 GET nominations/:id 为正文和头部唯一数据源，并行协调链和引擎投影，不以辅助信息 gate 正文。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Chamber 核心工作台与详情」；plans/web-next-memory-20261124.md。
 * [关键不变量] 响应 projectId 优先于 URL/from；正文只做 pre-wrap 纯文本；?v= 是账本 UUID；
 *            链与引擎 detail/history 互不 gate；无 engineMemoryIds 零请求；来源上下文不足不造链接。
 * [关联代码] src/lib/memory-{api,routes,source-routes}.ts；Memory{SourceLinks,CorrectionChain,EngineProjection}.tsx。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readMemoryCorrectionChain, readMemoryNomination } from '../../lib/memory-api';
import { buildMemoryCorrectionChain, memoryDetailHref, MEMORY_FORMATION_LABEL, MEMORY_STATUS_LABEL, memoryWorkbenchHref, parseMemoryDetailFrom, parseMemoryWorkbenchQuery } from '../../lib/memory-routes';
import { PageBack } from '../../components/PageBack';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, EmptyState, ErrorState, Kv, Loading, Panel, SectionTitle, Tag } from '../../ui';
import { MemoryCorrectionChain } from './MemoryCorrectionChain';
import { MemoryEngineProjection } from './MemoryEngineProjection';
import { MemorySourceList } from './MemorySourceLinks';
import { HttpError } from '../../lib/http';

const detailMissing = () => uiText('memory.entryNotFound');

export default function MemoryDetailScene({ id, urlProject, version, from = null, variant = 'page', onSelectVersion }: {
  id: string;
  urlProject: string | null;
  version: string | null;
  from?: string | null;
  /** `drawer` 复用同一份正文/来源/元数据，只收敛页头与栏宽；页面路由仍是唯一深链入口。 */
  variant?: 'page' | 'drawer';
  /** 抽屉内切换版本留在原地；缺省走路由跳转（完整页面语义）。 */
  onSelectVersion?: (next: string | null) => void;
}) {
  const tr = useUiText();
  const router = useRouter();
  const drawer = variant === 'drawer';
  const selectedId = version ?? id;
  const [chainRevision, setChainRevision] = useState(0);
  const readDetail = useCallback((token: string, signal: AbortSignal) => readMemoryNomination(token, selectedId, signal), [selectedId]);
  const detailRead = useAuthenticatedRead(readDetail, 0, detailMissing());
  const detail = detailRead.state.status === 'ready' ? detailRead.state.data : null;
  const projectId = detail?.projectId ?? null;
  const readChain = useCallback((token: string, signal: AbortSignal) => readMemoryCorrectionChain(token, projectId ?? '', signal), [projectId]);
  const chainRead = useAuthenticatedRead(detail ? readChain : null, chainRevision);
  const chainData = chainRead.state.status === 'ready' ? chainRead.state.data : null;
  const chain = useMemo(() => chainData ? buildMemoryCorrectionChain(chainData.rows, id, selectedId, chainData.truncated) : null, [chainData, id, selectedId]);
  const outsideChain = !!version && !!chain && chain.nodes.length + chain.withdrawn.length > 0
    && !chain.nodes.some((row) => row.id === version) && !chain.withdrawn.some((row) => row.id === version);
  const pendingVersionFocus = useRef<string | null>(null);
  const versionHeading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (detail && pendingVersionFocus.current === detail.id) {
      pendingVersionFocus.current = null;
      versionHeading.current?.focus();
    }
  }, [detail]);
  const navigateVersion = (next: string | null) => {
    pendingVersionFocus.current = next ?? id;
    if (onSelectVersion) onSelectVersion(next);
    else router.push(memoryDetailHref(id, projectId, next, from), { scroll: false });
  };

  if (detailRead.state.status === 'loading') return drawer
    ? <Loading label={tr('memory.loadingEntry')} />
    : <div className="space-y-4"><SectionTitle title={tr('memory.loadingEntry')} /><Loading label={tr('memory.loadingEntry')} /></div>;
  if (detailRead.state.status === 'error' || !detail) return drawer
    ? <ErrorState title={tr('memory.entryLoadFailed')} description={detailRead.state.status === 'error' ? detailRead.state.message : tr('memory.entryMissing')} onRetry={detailRead.state.status === 'error' && !(detailRead.state.error instanceof HttpError && detailRead.state.error.status === 404) ? detailRead.retry : undefined} />
    : <div className="space-y-4"><Link href="/memory" className="inline-flex min-h-11 items-center text-teal-d hover:underline">{tr('memory.backToMemory')}</Link><ErrorState title={tr('memory.entryLoadFailed')} description={detailRead.state.status === 'error' ? detailRead.state.message : tr('memory.entryMissing')} onRetry={detailRead.state.status === 'error' && !(detailRead.state.error instanceof HttpError && detailRead.state.error.status === 404) ? detailRead.retry : undefined} action={<Link href="/memory" className="inline-flex min-h-11 items-center text-teal-d hover:underline">{tr('memory.backToProjects')}</Link>} /></div>;

  const metadata = detail.projection === 'metadata';
  const nominator = detail.nominatorName ?? (detail.nominatorType === 'system' ? tr('common.system') : detail.nominatorId.slice(0, 8));
  const fromQuery = parseMemoryDetailFrom(from ?? undefined);
  const restoredFrom = fromQuery?.project === detail.projectId ? memoryWorkbenchHref(fromQuery) : null;
  const backHref = restoredFrom ?? memoryWorkbenchHref({ ...parseMemoryWorkbenchQuery(''), project: detail.projectId });
  return <div className="min-w-0 space-y-5" data-testid="memory-detail-scene" data-variant={variant}>
    <div ref={versionHeading} tabIndex={-1} className="min-w-0 space-y-2 outline-none" data-testid="memory-version-heading">
      {drawer
        ? <>
          <div className="flex flex-wrap gap-2"><Tag tone="teal">{detail.category}</Tag><Tag>{MEMORY_STATUS_LABEL[detail.status]}</Tag><Tag>{MEMORY_FORMATION_LABEL[detail.formationState]}</Tag>{metadata && <Tag tone="amber">{tr('memory.bodyRestricted')}</Tag>}</div>
          <h3 className="break-words font-display text-subtitle text-ink">{metadata ? tr('memory.entryMetadataOnly', { value: detail.category }) : detail.subject}</h3>
        </>
        : <div className="flex items-start gap-3">
          <PageBack href={backHref} label={restoredFrom ? tr('memory.backToOriginalLedger') : tr('memory.backToProjectLedger')} className="mt-1" />
          <div className="min-w-0 flex-1"><SectionTitle title={metadata ? tr('memory.entryMetadataOnly', { value: detail.category }) : detail.subject} right={<div className="flex flex-wrap gap-2"><Tag tone="teal">{detail.category}</Tag><Tag>{MEMORY_STATUS_LABEL[detail.status]}</Tag><Tag>{MEMORY_FORMATION_LABEL[detail.formationState]}</Tag>{metadata && <Tag tone="amber">{tr('memory.bodyRestricted')}</Tag>}</div>} /></div>
        </div>}
    </div>
    {urlProject && urlProject !== detail.projectId && <p role="status" className="border-l-2 border-amber bg-amber/5 px-3 py-2 text-body-small text-ink2">{tr('memory.projectMismatch')}</p>}
    <div className={drawer ? 'grid min-w-0 gap-5' : 'grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]'}>
      <section className="min-w-0 space-y-5" aria-label={tr('memory.contentAndSources')}>
        <Panel title={tr('memory.frozenContent')} code={detail.id}>
          {metadata ? <EmptyState title={tr('memory.governanceOnly')} description={tr('memory.sourceAccessRequired')} />
            : detail.content ? <article data-testid="memory-detail-content" className="whitespace-pre-wrap break-words text-body leading-relaxed text-ink">{detail.content}</article>
              : <EmptyState title={tr('memory.emptyContent')} description={tr('memory.emptyContentHint')} />}
          {!metadata && detail.contentTruncated && <p role="status" className="mt-3 border-l-2 border-amber pl-3 text-body-small text-ink2">{tr('memory.evidenceTruncated')}</p>}
        </Panel>
        {!metadata && <Panel title={tr('memory.checkSources')} code={tr('memory.sourceCount', { value: detail.sources.length })}><p className="mb-3 text-body-small text-ink2">{tr('memory.sourceHint')}</p><MemorySourceList sources={detail.sources} /></Panel>}
      </section>
      <aside className="min-w-0 space-y-5" aria-label={tr('memory.metadataAndContext')}>
        <Panel title={tr('memory.ledgerMetadata')}>
          <div className="divide-y divide-line">
            <Kv k={tr('memory.ledgerId')} v={detail.id} /><Kv k={tr('memory.projectId')} v={detail.projectId} /><Kv k={tr('memory.nominator')} v={<>{nominator}{detail.nominatorDeletedAt && tr('common.deletedSuffix')}</>} />
            <Kv k={tr('common.createdAt')} v={new Date(detail.createdAt).toLocaleString(uiLocale(), { hour12: false })} /><Kv k={tr('common.modifiedAt')} v={new Date(detail.updatedAt).toLocaleString(uiLocale(), { hour12: false })} />
            <Kv k={tr('memory.reviewReminder')} v={detail.reviewAt ? new Date(detail.reviewAt).toLocaleString(uiLocale(), { hour12: false }) : 'null'} />
            <Kv k={tr('memory.correctionTarget')} v={detail.correctionOf ?? 'null'} />
            {!metadata && <><Kv k={tr('memory.scope')} v={detail.scope} /><Kv k={tr('memory.activationWithdrawal')} v={detail.effectiveNote ?? 'null'} /><Kv k={tr('memory.deferred')} v={String(detail.deferred)} /></>}
          </div>
          {!metadata && (detail.recoveryPath || detail.hintCode || detail.hint) && <section className="mt-4 space-y-2 border-t border-line pt-3" aria-label={tr('memory.recoveryEvidence')}><h3 className="label">{tr('memory.recoveryGuidance')}</h3><p className="text-caption text-ink2">{tr('memory.readOnlyEvidenceHint')}</p>{detail.recoveryPath && <Kv k="recoveryPath" v={detail.recoveryPath} />}{detail.hintCode && <Kv k="hintCode" v={detail.hintCode} />}{detail.hint && <p className="whitespace-pre-wrap text-body-small text-ink2">{detail.hint}</p>}</section>}
          {!metadata && detail.engineDiagnostics && <details className="mt-4 text-caption text-ink2"><summary className="min-h-11 cursor-pointer content-center">{tr('memory.engineDiagnostics')}</summary><pre className="mt-2 max-w-full overflow-x-auto whitespace-pre-wrap break-all bg-input p-2">{JSON.stringify(detail.engineDiagnostics, null, 2)}</pre></details>}
        </Panel>
        <MemoryCorrectionChain chain={chain} selectedId={selectedId} outsideChain={outsideChain} loading={!!detail && chainRead.state.status === 'loading'} error={chainRead.state.status === 'error' ? chainRead.state.message : null} onRetry={() => setChainRevision((value) => value + 1)} onSelect={navigateVersion} />
        <MemoryEngineProjection key={selectedId} projectId={detail.projectId} row={detail} />
      </aside>
    </div>
    {version && <Button size="sm" variant="ghost" onClick={() => navigateVersion(null)}>{tr('memory.clearVersion')}</Button>}
    {drawer && <Link prefetch={false} href={memoryDetailHref(id, detail.projectId, selectedId === id ? null : selectedId, from)} className="inline-flex min-h-11 items-center text-teal-d hover:underline">{tr('memory.openFullLedger')}</Link>}
  </div>;
}
