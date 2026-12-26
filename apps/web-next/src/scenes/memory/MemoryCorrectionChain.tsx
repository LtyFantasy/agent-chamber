'use client';

import { uiLocale } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  const tr = useUiText();
  return <Panel title={tr('memory.correctionChain')} right={chain && <Button size="sm" variant="ghost" icon="retry" onClick={onRetry}>{tr('memory.refreshChain')}</Button>}>
    <p className="mb-3 text-caption text-ink2">{tr('memory.chainHint')}</p>
    {loading && <Loading label={tr('memory.loadingChain')} />}
    {error && <ErrorState title={tr('memory.chainUnavailable')} description={error} onRetry={onRetry} />}
    {chain && <div className="space-y-4">
      {chain.anchorMissing && <p role="alert" className="text-body-small text-ink2">{tr('memory.missingChainAnchor')}</p>}
      {chain.truncated && <p role="status" className="text-body-small text-ink2">{tr('memory.chainLimit')}</p>}
      {outsideChain && <p role="status" className="text-body-small text-ink2">{tr('memory.versionOutsideChain')}</p>}
      {!chain.nodes.length ? <p className="text-body-small text-ink2">{tr('memory.noCorrectionsInRange')}</p>
        : chain.nodes.length === 1 && chain.withdrawn.length === 0 && !chain.truncated && !outsideChain
          ? <p className="text-body-small text-ink2">{tr('memory.noCorrections')}</p>
          : <ol className="space-y-2" aria-label={tr('memory.mainChain')}>
        {chain.nodes.map((row, index) => <li key={row.id}>
          <button type="button" aria-pressed={row.id === selectedId} aria-current={row.id === chain.currentId ? 'true' : undefined} onClick={() => onSelect(row.id)} className={`min-h-11 w-full border p-3 text-left focus-visible:border-teal ${row.id === selectedId ? 'border-teal bg-teal/10' : 'border-line bg-paper/50'}`}>
            <span className="flex flex-wrap items-center gap-2"><span className="mono text-caption">{String(index + 1).padStart(2, '0')}</span><Tag>{MEMORY_STATUS_LABEL[row.status]}</Tag>{row.id === chain.currentId && <Tag tone="teal">{tr('memory.currentVersion')}</Tag>}{row.projection === 'metadata' && <Tag tone="amber">{tr('memory.metadataOnly')}</Tag>}</span>
            <span className="mt-2 block break-words text-body-small text-ink">{row.projection === 'full' ? row.subject : `${row.category} · ${row.id.slice(0, 8)}`}</span>
            <span className="mt-1 block text-caption text-ink2">{MEMORY_FORMATION_LABEL[row.formationState]} · <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString(uiLocale(), { hour12: false })}</time></span>
          </button>
        </li>)}
      </ol>}
      {chain.withdrawn.length > 0 && <section aria-label={tr('memory.withdrawnCorrections')} className="space-y-2 border-t border-line pt-3">
        <h3 className="label">{tr('memory.withdrawnAttempts')}</h3><p className="text-caption text-ink2">{tr('memory.withdrawnHint')}</p>
        <ul className="space-y-2">{chain.withdrawn.map((row) => <li key={row.id}><button type="button" aria-pressed={row.id === selectedId} onClick={() => onSelect(row.id)} className="min-h-11 w-full border border-line px-3 py-2 text-left text-body-small text-ink2 focus-visible:border-teal">
          {row.projection === 'full' ? row.subject : row.category} · {MEMORY_FORMATION_LABEL[row.formationState]}
        </button></li>)}</ul>
      </section>}
      {chain.currentId && chain.currentId !== selectedId && <Button size="sm" onClick={() => onSelect(chain.currentId as string)}>{tr('memory.backToCurrent')}</Button>}
    </div>}
  </Panel>;
}
