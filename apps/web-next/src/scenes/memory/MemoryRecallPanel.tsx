'use client';

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useEffect, useRef } from 'react';
import type { MemoryRecallResponse } from '../../lib/memory-api';
import { memoryDetailHref, memoryRecallItemScore, memoryRecallScoresInformative } from '../../lib/memory-routes';
import { Button, EmptyState, ErrorState, Loading, Tag } from '../../ui';
import { memoryRecallErrorMessage, type MemoryRecallState } from './useMemoryRecall';
import { MemorySourceList } from './MemorySourceLinks';

function RecallResult({ response, onOpenDetail }: { response: MemoryRecallResponse; onOpenDetail?: (id: string) => void }) {
  const tr = useUiText();
  const showScores = memoryRecallScoresInformative(response.items);
  return <div className="space-y-4">
    <section aria-label={tr('memory.recallTrustBoundary')} className="border-l-2 border-amber bg-amber/5 px-3 py-2 text-body text-ink2">
      <p>{tr('memory.advisoryOnly')}</p>
    </section>
    {(response.filteredByPermission || response.engineDataSuspect) && <div role="status" className="space-y-1 border border-amber/60 p-3 text-body-small text-ink2">
      {response.filteredByPermission && <p>{tr('memory.filteredSources')}</p>}
      {response.engineDataSuspect && <p>{tr('memory.unmappedMatches')}</p>}
    </div>}
    <details className="text-caption text-ink2" data-testid="memory-recall-diagnostics">
      <summary className="min-h-11 cursor-pointer content-center">{tr('memory.diagnostics')}</summary>
      <p className="mt-2 whitespace-pre-wrap">{response.usageNote}</p>
      <p className="mt-2">{tr('memory.scoreHelp')}</p>
      <dl className="mt-2 space-y-1">
        <div><dt className="inline">recallId{tr('common.colon')}</dt><dd className="mono inline break-all">{response.recallId}</dd></div>
        <div><dt className="inline">presentationEventId{tr('common.colon')}</dt><dd className="mono inline break-all">{response.presentationEventId ?? 'null'}</dd></div>
        <div><dt className="inline">trustLevel{tr('common.colon')}</dt><dd className="mono inline">{response.trustLevel}</dd></div>
        <div><dt className="inline">decisionAuthority{tr('common.colon')}</dt><dd className="mono inline">{response.decisionAuthority}</dd></div>
        {response.items.map((item, index) => <div key={item.ledgerId} className="border-t border-line pt-1">
          <dt>items[{index}]</dt><dd className="mono">score={String(item.score)} · resolution={item.resolution} · kind={item.kind}</dd>
        </div>)}
      </dl>
    </details>
    {!response.items.length ? <EmptyState
      title={response.emptyReason === 'all_filtered' ? tr('memory.allHidden') : tr('memory.noRecallMatches')}
      description={response.emptyReason === 'all_filtered'
        ? response.filteredByPermission
          ? tr('memory.checkSourceAccess')
          : tr('memory.checkNomination')
        : tr('memory.retryShorterQuery')}
    /> : <ol className="space-y-4">{response.items.map((item, index) => <li key={item.ledgerId}>
      <article className="min-w-0 border border-line bg-paper/60 p-4" aria-labelledby={`recall-${index}-title`}>
        <header className="space-y-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h3 id={`recall-${index}-title`} className="min-w-0 break-words font-display text-subtitle font-normal normal-case tracking-normal text-ink">{item.subject}</h3>
            <Link prefetch={false} href={memoryDetailHref(item.ledgerId)} onClick={(event) => {
              // 与账本卡片一致：普通左键留在工作台开抽屉，修饰键/中键保留真实链接。
              if (!onOpenDetail || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onOpenDetail(item.ledgerId);
            }} className="inline-flex min-h-11 shrink-0 items-center text-teal-d hover:underline">{tr('memory.viewEntryDetails')}</Link>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink2">
            <span>{item.category}</span><span>{item.kind}</span><span>{item.status}</span><span className="mono">{item.resolution}</span>
            {showScores && memoryRecallItemScore(item) !== null && <span className="mono">{tr('memory.rankingWeight', { value: memoryRecallItemScore(item) })}</span>}
            {item.contentTruncated && <Tag tone="amber">{tr('memory.excerptTruncated')}</Tag>}{item.reviewDue && <Tag tone="amber">{tr('memory.reviewDue')}</Tag>}
          </div>
        </header>
        <p className="mt-3 text-body-small text-ink2">{tr('memory.scopeLabel', { value: item.scope })}</p>
        <div className="mt-3 whitespace-pre-wrap break-words border border-line bg-input p-3 text-body leading-relaxed text-ink">{item.body}</div>
        <details className="mt-3 text-body-small text-ink2">
          <summary className="min-h-11 cursor-pointer content-center">{tr('memory.sourceCount', { value: item.sources.length })}</summary>
          <div className="mt-2"><MemorySourceList sources={item.sources} /></div>
        </details>
      </article>
    </li>)}</ol>}
  </div>;
}

export function MemoryRecallPanel({ state, onSubmit, onOpenDetail }: {
  state: MemoryRecallState;
  onSubmit: () => void;
  onOpenDetail?: (id: string) => void;
}) {
  const tr = useUiText();
  const resultHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (state.status === 'ready') resultHeading.current?.focus(); }, [state]);
  if (state.status === 'idle') return null;
  return <section aria-label={tr('memory.semanticResults')} className="space-y-4">
    {state.status === 'loading' && <Loading label={tr('memory.recallInProgress')} />}
    {state.status === 'error' && <ErrorState title={tr('memory.recallIncomplete')} description={memoryRecallErrorMessage(state.error)} action={<Button size="sm" onClick={onSubmit}>{tr('memory.retryRecall')}</Button>} />}
    {state.status === 'ready' && <><h2 ref={resultHeading} tabIndex={-1} className="font-display text-title font-normal text-ink outline-none">{tr('memory.recallResults')}</h2><RecallResult response={state.data} onOpenDetail={onOpenDetail} /></>}
  </section>;
}
