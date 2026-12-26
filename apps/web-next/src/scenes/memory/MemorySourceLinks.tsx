'use client';

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useCallback } from 'react';
import type { MemorySource } from '../../lib/memory-api';
import { readMemorySourceTask } from '../../lib/memory-api';
import { memoryDirectSourceHref, memoryResolvedTaskHref, memorySourceTaskId } from '../../lib/memory-source-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Loading, Tag } from '../../ui';

function TaskSourceLink({ taskId }: { taskId: string }) {
  const tr = useUiText();
  const read = useCallback((token: string, signal: AbortSignal) => readMemorySourceTask(token, taskId, signal), [taskId]);
  const { state } = useAuthenticatedRead(read);
  if (state.status === 'loading') return <Loading variant="dots" label={tr('memory.resolvingTaskSource')} />;
  if (state.status === 'error') return <span className="text-caption text-mute-strong">{tr('memory.taskLinkUnavailable')}</span>;
  return <Link prefetch={false} className="text-teal-d hover:underline" href={memoryResolvedTaskHref(state.data.id, state.data.boardId)}>{tr('memory.openCurrentTask')}</Link>;
}

export function MemorySourceRow({ source, index }: { source: MemorySource; index: number }) {
  const tr = useUiText();
  const direct = memoryDirectSourceHref(source);
  const taskId = memorySourceTaskId(source);
  return <li className="min-w-0 space-y-2 border border-line bg-paper/50 p-3" data-testid="memory-source-row">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="label">{tr('memory.sourceHeading', { value: index + 1, value2: source.type })}</span>
      {source.moved && <Tag tone="amber">{tr('memory.sourceChanged')}</Tag>}
    </div>
    <p className="mono break-all text-caption text-ink2">{source.locator}</p>
    {source.headingPath && <p className="whitespace-pre-wrap break-words text-caption text-ink2">{source.headingPath}</p>}
    <div className="min-h-6 text-body-small">
      {direct ? <Link prefetch={false} className="text-teal-d hover:underline" href={direct}>{tr('memory.openCurrentSource', { value: source.type === 'doc' ? tr('common.document') : tr('common.message') })}</Link>
        : taskId ? <TaskSourceLink taskId={taskId} />
          : <span className="text-caption text-mute-strong">{tr('memory.sourceLinkUnavailable')}</span>}
    </div>
    <details className="text-caption text-ink2">
      <summary className="min-h-11 cursor-pointer content-center">readWith · {source.readWith.tool}</summary>
      <pre className="mt-1 max-w-full overflow-x-auto whitespace-pre-wrap break-all bg-input p-2">{JSON.stringify(source.readWith.params, null, 2)}</pre>
    </details>
  </li>;
}

export function MemorySourceList({ sources }: { sources: MemorySource[] }) {
  const tr = useUiText();
  if (!sources.length) return <p className="text-body-small text-ink2">{tr('memory.noExternalSources')}</p>;
  return <ul className="space-y-3">{sources.map((source, index) => <MemorySourceRow key={`${source.type}:${source.id}:${index}`} source={source} index={index} />)}</ul>;
}
