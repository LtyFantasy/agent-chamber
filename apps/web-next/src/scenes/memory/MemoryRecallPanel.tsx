'use client';

import Link from 'next/link';
import { useEffect, useRef } from 'react';
import type { MemoryRecallResponse } from '../../lib/memory-api';
import { memoryDetailHref, memoryRecallItemScore, memoryRecallScoresInformative } from '../../lib/memory-routes';
import { Button, EmptyState, ErrorState, Loading, Tag } from '../../ui';
import type { MemoryRecallState } from './useMemoryRecall';
import { MemorySourceList } from './MemorySourceLinks';

function RecallResult({ response, onOpenDetail }: { response: MemoryRecallResponse; onOpenDetail?: (id: string) => void }) {
  const showScores = memoryRecallScoresInformative(response.items);
  return <div className="space-y-4">
    <section aria-label="召回信任边界" className="border-l-2 border-amber bg-amber/5 px-3 py-2 text-body text-ink2">
      <p>建议与出处，不是裁决</p>
    </section>
    {(response.filteredByPermission || response.engineDataSuspect) && <div role="status" className="space-y-1 border border-amber/60 p-3 text-body-small text-ink2">
      {response.filteredByPermission && <p>部分条目因来源权限被过滤，未出现在结果中。</p>}
      {response.engineDataSuspect && <p>引擎返回了无法映射到当前项目账本的条目，数据需要运维核对。</p>}
    </div>}
    <details className="text-caption text-ink2" data-testid="memory-recall-diagnostics">
      <summary className="min-h-11 cursor-pointer content-center">本次诊断</summary>
      <p className="mt-2 whitespace-pre-wrap">{response.usageNote}</p>
      <p className="mt-2">score 是本次查询的词面排序权重，不是置信度；不归一化，也不跨查询比较。</p>
      <dl className="mt-2 space-y-1">
        <div><dt className="inline">recallId：</dt><dd className="mono inline break-all">{response.recallId}</dd></div>
        <div><dt className="inline">presentationEventId：</dt><dd className="mono inline break-all">{response.presentationEventId ?? 'null'}</dd></div>
        <div><dt className="inline">trustLevel：</dt><dd className="mono inline">{response.trustLevel}</dd></div>
        <div><dt className="inline">decisionAuthority：</dt><dd className="mono inline">{response.decisionAuthority}</dd></div>
        {response.items.map((item, index) => <div key={item.ledgerId} className="border-t border-line pt-1">
          <dt>items[{index}]</dt><dd className="mono">score={String(item.score)} · resolution={item.resolution} · kind={item.kind}</dd>
        </div>)}
      </dl>
    </details>
    {!response.items.length ? <EmptyState
      title={response.emptyReason === 'all_filtered' ? '匹配内容全部被权限过滤' : '本次没有匹配记忆'}
      description={response.emptyReason === 'all_filtered'
        ? '这不是“没有记忆”。请申请相关来源权限，或让有权限的同伴回查事实源。'
        : '可以换用更短的领域词重新提交；零命中不代表事实不存在。'}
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
            }} className="inline-flex min-h-11 shrink-0 items-center text-teal-d hover:underline">查看账本详情</Link>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink2">
            <span>{item.category}</span><span>{item.kind}</span><span>{item.status}</span><span className="mono">{item.resolution}</span>
            {showScores && memoryRecallItemScore(item) !== null && <span className="mono">排序权重 {memoryRecallItemScore(item)}</span>}
            {item.contentTruncated && <Tag tone="amber">形成时摘录截断</Tag>}{item.reviewDue && <Tag tone="amber">已到复核提醒</Tag>}
          </div>
        </header>
        <p className="mt-3 text-body-small text-ink2">范围：{item.scope}</p>
        <div className="mt-3 whitespace-pre-wrap break-words border border-line bg-input p-3 text-body leading-relaxed text-ink">{item.body}</div>
        <details className="mt-3 text-body-small text-ink2">
          <summary className="min-h-11 cursor-pointer content-center">{item.sources.length} 条来源</summary>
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
  const resultHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (state.status === 'ready') resultHeading.current?.focus(); }, [state]);
  if (state.status === 'idle') return null;
  return <section aria-label="语义召回结果" className="space-y-4">
    {state.status === 'loading' && <Loading label="正在执行本次显式召回" />}
    {state.status === 'error' && <ErrorState title="本次召回未完成" description={state.message} action={<Button size="sm" onClick={onSubmit}>手动重试本次召回</Button>} />}
    {state.status === 'ready' && <><h2 ref={resultHeading} tabIndex={-1} className="font-display text-title font-normal text-ink outline-none">召回结果</h2><RecallResult response={state.data} onOpenDetail={onOpenDetail} /></>}
  </section>;
}
