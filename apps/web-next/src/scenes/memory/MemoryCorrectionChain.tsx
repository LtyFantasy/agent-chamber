'use client';

import type { MemoryChainView } from '../../lib/memory-routes';
import { MEMORY_FORMATION_LABEL, MEMORY_STATUS_LABEL } from '../../lib/memory-routes';
import { Button, ErrorState, Loading, Panel, Tag } from '../../ui';

export function MemoryCorrectionChain({ chain, selectedId, outsideChain, loading, error, onRetry, onSelect }: {
  chain: MemoryChainView | null;
  selectedId: string;
  outsideChain: boolean;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onSelect: (id: string) => void;
}) {
  return <Panel title="更正链" code="CROSS-MEMORY" right={chain && <Button size="sm" variant="ghost" icon="retry" onClick={onRetry}>刷新链</Button>}>
    <p className="mb-3 text-caption text-ink2">跨记忆的取代关系；与同记忆同分辨率的表示历史不同。</p>
    {loading && <Loading label="正在读取更正链" />}
    {error && <ErrorState title="更正链暂不可读" description={error} onRetry={onRetry} />}
    {chain && <div className="space-y-4">
      {chain.anchorMissing && <p role="alert" className="text-body-small text-ink2">路由账本行不在当前项目链窗口；不会用显式 ?v= 版本替代锚点或冒充其更正链。</p>}
      {chain.truncated && <p role="status" className="text-body-small text-ink2">已读取到 5 页 × 100 行上限，链可能不完整；“现行版本”判断也受此窗口限制。</p>}
      {outsideChain && <p role="status" className="text-body-small text-ink2">选中的 ?v= 版本不在当前链视图内；正文仍按自己的详情响应展示。</p>}
      {!chain.nodes.length ? <p className="text-body-small text-ink2">当前窗口没有找到这条账本的更正关系。</p>
        : chain.nodes.length === 1 && chain.withdrawn.length === 0 && !chain.truncated && !outsideChain
          ? <p className="text-body-small text-ink2">这条账本没有更正关系。</p>
          : <ol className="space-y-2" aria-label="更正主链">
        {chain.nodes.map((row, index) => <li key={row.id}>
          <button type="button" aria-pressed={row.id === selectedId} aria-current={row.id === chain.currentId ? 'true' : undefined} onClick={() => onSelect(row.id)} className={`min-h-11 w-full border p-3 text-left focus-visible:border-teal ${row.id === selectedId ? 'border-teal bg-teal/10' : 'border-line bg-paper/50'}`}>
            <span className="flex flex-wrap items-center gap-2"><span className="mono text-caption">{String(index + 1).padStart(2, '0')}</span><Tag>{MEMORY_STATUS_LABEL[row.status]}</Tag>{row.id === chain.currentId && <Tag tone="teal">现行版本</Tag>}{row.projection === 'metadata' && <Tag tone="amber">仅元数据</Tag>}</span>
            <span className="mt-2 block break-words text-body-small text-ink">{row.projection === 'full' ? row.subject : `${row.category} · ${row.id.slice(0, 8)}`}</span>
            <span className="mt-1 block text-caption text-ink2">{MEMORY_FORMATION_LABEL[row.formationState]} · <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false })}</time></span>
          </button>
        </li>)}
      </ol>}
      {chain.withdrawn.length > 0 && <section aria-label="未达成更正尝试" className="space-y-2 border-t border-line pt-3">
        <h3 className="label">未达成尝试</h3><p className="text-caption text-ink2">withdrawn 不进入主链，但保留为可选择的审计记录。</p>
        <ul className="space-y-2">{chain.withdrawn.map((row) => <li key={row.id}><button type="button" aria-pressed={row.id === selectedId} onClick={() => onSelect(row.id)} className="min-h-11 w-full border border-line px-3 py-2 text-left text-body-small text-ink2 focus-visible:border-teal">
          {row.projection === 'full' ? row.subject : row.category} · {MEMORY_FORMATION_LABEL[row.formationState]}
        </button></li>)}</ul>
      </section>}
      {chain.currentId && chain.currentId !== selectedId && <Button size="sm" onClick={() => onSelect(chain.currentId as string)}>回到现行版本</Button>}
    </div>}
  </Panel>;
}
