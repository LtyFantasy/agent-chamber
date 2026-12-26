'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import type { MemorySource } from '../../lib/memory-api';
import { readMemorySourceTask } from '../../lib/memory-api';
import { memoryDirectSourceHref, memoryResolvedTaskHref, memorySourceTaskId } from '../../lib/memory-source-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Loading, Tag } from '../../ui';

function TaskSourceLink({ taskId }: { taskId: string }) {
  const read = useCallback((token: string, signal: AbortSignal) => readMemorySourceTask(token, taskId, signal), [taskId]);
  const { state } = useAuthenticatedRead(read);
  if (state.status === 'loading') return <Loading variant="dots" label="正在解析任务来源" />;
  if (state.status === 'error') return <span className="text-caption text-mute-strong">任务归属读取失败，不构造站内链接；请使用 readWith 回查。</span>;
  return <Link prefetch={false} className="text-teal-d hover:underline" href={memoryResolvedTaskHref(state.data.id, state.data.boardId)}>打开当前任务</Link>;
}

export function MemorySourceRow({ source, index }: { source: MemorySource; index: number }) {
  const direct = memoryDirectSourceHref(source);
  const taskId = memorySourceTaskId(source);
  return <li className="min-w-0 space-y-2 border border-line bg-paper/50 p-3" data-testid="memory-source-row">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="label">来源 {index + 1} · {source.type}</span>
      {source.moved && <Tag tone="amber">来源已变化</Tag>}
    </div>
    <p className="mono break-all text-caption text-ink2">{source.locator}</p>
    {source.headingPath && <p className="whitespace-pre-wrap break-words text-caption text-ink2">{source.headingPath}</p>}
    <div className="min-h-6 text-body-small">
      {direct ? <Link prefetch={false} className="text-teal-d hover:underline" href={direct}>打开当前{source.type === 'doc' ? '文档' : '消息'}</Link>
        : taskId ? <TaskSourceLink taskId={taskId} />
          : <span className="text-caption text-mute-strong">来源上下文不足，不构造站内链接；请使用 readWith 回查。</span>}
    </div>
    <details className="text-caption text-ink2">
      <summary className="min-h-11 cursor-pointer content-center">readWith · {source.readWith.tool}</summary>
      <pre className="mt-1 max-w-full overflow-x-auto whitespace-pre-wrap break-all bg-input p-2">{JSON.stringify(source.readWith.params, null, 2)}</pre>
    </details>
  </li>;
}

export function MemorySourceList({ sources }: { sources: MemorySource[] }) {
  if (!sources.length) return <p className="text-body-small text-ink2">这条记忆没有外部来源引用。</p>;
  return <ul className="space-y-3">{sources.map((source, index) => <MemorySourceRow key={`${source.type}:${source.id}:${index}`} source={source} index={index} />)}</ul>;
}
