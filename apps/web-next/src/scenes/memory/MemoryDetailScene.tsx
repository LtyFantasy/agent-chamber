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

const DETAIL_MISSING = '账本行不存在、已删除或当前账号无法访问。';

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
  const router = useRouter();
  const drawer = variant === 'drawer';
  const selectedId = version ?? id;
  const [chainRevision, setChainRevision] = useState(0);
  const readDetail = useCallback((token: string, signal: AbortSignal) => readMemoryNomination(token, selectedId, signal), [selectedId]);
  const detailRead = useAuthenticatedRead(readDetail, 0, DETAIL_MISSING);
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
    ? <Loading label="正在读取账本详情" />
    : <div className="space-y-4"><SectionTitle seq="SEQUENCE 07" title="正在读取账本详情" sub="MEMORY.LEDGER" /><Loading label="正在读取账本详情" /></div>;
  if (detailRead.state.status === 'error' || !detail) return drawer
    ? <ErrorState title="账本详情暂不可读" description={detailRead.state.status === 'error' ? detailRead.state.message : '账本行不存在。'} onRetry={detailRead.state.status === 'error' && detailRead.state.message !== DETAIL_MISSING ? detailRead.retry : undefined} />
    : <div className="space-y-4"><Link href="/memory" className="inline-flex min-h-11 items-center text-teal-d hover:underline">返回 Memory 工作台</Link><ErrorState title="账本详情暂不可读" description={detailRead.state.status === 'error' ? detailRead.state.message : '账本行不存在。'} onRetry={detailRead.state.status === 'error' && detailRead.state.message !== DETAIL_MISSING ? detailRead.retry : undefined} action={<Link href="/memory" className="inline-flex min-h-11 items-center text-teal-d hover:underline">回项目列表</Link>} /></div>;

  const metadata = detail.projection === 'metadata';
  const nominator = detail.nominatorName ?? (detail.nominatorType === 'system' ? '系统' : detail.nominatorId.slice(0, 8));
  const fromQuery = parseMemoryDetailFrom(from ?? undefined);
  const restoredFrom = fromQuery?.project === detail.projectId ? memoryWorkbenchHref(fromQuery) : null;
  const backHref = restoredFrom ?? memoryWorkbenchHref({ ...parseMemoryWorkbenchQuery(''), project: detail.projectId });
  return <div className="min-w-0 space-y-5" data-testid="memory-detail-scene" data-variant={variant}>
    <div ref={versionHeading} tabIndex={-1} className="min-w-0 space-y-2 outline-none" data-testid="memory-version-heading">
      {drawer
        ? <>
          <div className="flex flex-wrap gap-2"><Tag tone="teal">{detail.category}</Tag><Tag>{MEMORY_STATUS_LABEL[detail.status]}</Tag><Tag>{MEMORY_FORMATION_LABEL[detail.formationState]}</Tag>{metadata && <Tag tone="amber">无正文权限</Tag>}</div>
          <h3 className="break-words font-display text-subtitle text-ink">{metadata ? `${detail.category} · 仅元数据` : detail.subject}</h3>
        </>
        : <div className="flex items-start gap-3">
          <PageBack href={backHref} label={restoredFrom ? '返回原账本视图' : '返回当前项目账本'} className="mt-1" />
          <div className="min-w-0 flex-1"><SectionTitle seq="SEQUENCE 07" title={metadata ? `${detail.category} · 仅元数据` : detail.subject} sub="MEMORY.LEDGER" right={<div className="flex flex-wrap gap-2"><Tag tone="teal">{detail.category}</Tag><Tag>{MEMORY_STATUS_LABEL[detail.status]}</Tag><Tag>{MEMORY_FORMATION_LABEL[detail.formationState]}</Tag>{metadata && <Tag tone="amber">无正文权限</Tag>}</div>} /></div>
        </div>}
    </div>
    {urlProject && urlProject !== detail.projectId && <p role="status" className="border-l-2 border-amber bg-amber/5 px-3 py-2 text-body-small text-ink2">URL 的 project 与详情响应不一致；已按响应 projectId 读取更正链和引擎投影。</p>}
    <div className={drawer ? 'grid min-w-0 gap-5' : 'grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]'}>
      <section className="min-w-0 space-y-5" aria-label="账本正文与来源">
        <Panel title="冻结正文" code={detail.id}>
          {metadata ? <EmptyState title="只有治理元数据可见" description="来源权限不足，正文、主题和来源不会显示。重试不能替代权限申请。" />
            : detail.content ? <article data-testid="memory-detail-content" className="whitespace-pre-wrap break-words text-body leading-relaxed text-ink">{detail.content}</article>
              : <EmptyState title="正文为空" description="详情响应明确返回空正文；不会从摘要或引擎投影拼接替代内容。" />}
          {!metadata && detail.contentTruncated && <p role="status" className="mt-3 border-l-2 border-amber pl-3 text-body-small text-ink2">形成时的关键依据摘录区曾被截断。</p>}
        </Panel>
        {!metadata && <Panel title="来源回查" code={`${detail.sources.length} SOURCES`}><p className="mb-3 text-body-small text-ink2">正文是形成时冻结快照。关键使用前请打开现行事实源；上下文不足时只保留 readWith，不制造链接。</p><MemorySourceList sources={detail.sources} /></Panel>}
      </section>
      <aside className="min-w-0 space-y-5" aria-label="账本元数据与辅助阅读">
        <Panel title="账本元数据" code="READ ONLY">
          <div className="divide-y divide-line">
            <Kv k="LEDGER ID" v={detail.id} /><Kv k="PROJECT ID" v={detail.projectId} /><Kv k="提名者" v={<>{nominator}{detail.nominatorDeletedAt && '（已删除）'}</>} />
            <Kv k="创建时间" v={new Date(detail.createdAt).toLocaleString('zh-CN', { hour12: false })} /><Kv k="更新时间" v={new Date(detail.updatedAt).toLocaleString('zh-CN', { hour12: false })} />
            <Kv k="复核提醒" v={detail.reviewAt ? new Date(detail.reviewAt).toLocaleString('zh-CN', { hour12: false }) : 'null'} />
            <Kv k="更正目标" v={detail.correctionOf ?? 'null'} />
            {!metadata && <><Kv k="范围" v={detail.scope} /><Kv k="生效/撤销" v={detail.effectiveNote ?? 'null'} /><Kv k="延后" v={String(detail.deferred)} /></>}
          </div>
          {!metadata && (detail.recoveryPath || detail.hintCode || detail.hint) && <section className="mt-4 space-y-2 border-t border-line pt-3" aria-label="形成恢复证据"><h3 className="label">恢复路径与提示</h3><p className="text-caption text-ink2">只读证据；本批不据此自动重试，也不提供写操作。</p>{detail.recoveryPath && <Kv k="recoveryPath" v={detail.recoveryPath} />}{detail.hintCode && <Kv k="hintCode" v={detail.hintCode} />}{detail.hint && <p className="whitespace-pre-wrap text-body-small text-ink2">{detail.hint}</p>}</section>}
          {!metadata && detail.engineDiagnostics && <details className="mt-4 text-caption text-ink2"><summary className="min-h-11 cursor-pointer content-center">引擎诊断 · 只读证据</summary><pre className="mt-2 max-w-full overflow-x-auto whitespace-pre-wrap break-all bg-input p-2">{JSON.stringify(detail.engineDiagnostics, null, 2)}</pre></details>}
        </Panel>
        <MemoryCorrectionChain chain={chain} selectedId={selectedId} outsideChain={outsideChain} loading={!!detail && chainRead.state.status === 'loading'} error={chainRead.state.status === 'error' ? chainRead.state.message : null} onRetry={() => setChainRevision((value) => value + 1)} onSelect={navigateVersion} />
        <MemoryEngineProjection key={selectedId} projectId={detail.projectId} row={detail} />
      </aside>
    </div>
    {version && <Button size="sm" variant="ghost" onClick={() => navigateVersion(null)}>清除 ?v=，回路由账本行</Button>}
    {drawer && <Link prefetch={false} href={memoryDetailHref(id, detail.projectId, selectedId === id ? null : selectedId, from)} className="inline-flex min-h-11 items-center text-teal-d hover:underline">在新页面打开完整账本</Link>}
  </div>;
}
