'use client';

import { useCallback, useState } from 'react';
import { MEMORY_VIEW_RESOLUTIONS, type MemoryViewResolution } from '@agent-chamber/shared';
import { HttpError } from '../../lib/http';
import {
  readMemoryHistory,
  readMemoryRepresentation,
  readMemoryView,
  type MemoryHistoryItem,
  type MemoryLadderSlot,
  type MemoryNomination,
  type MemoryRepresentationBody,
} from '../../lib/memory-api';
import { useMemoryEngineRead } from './useMemoryEngineRead';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Loading,
  Modal,
  Panel,
  Select,
  Tag,
} from '../../ui';

const SLOT_LABEL = {
  current_materialized: '有当前表示',
  historical_only: '只有历史表示',
  missing_within_available: '可用范围内缺槽',
  beyond_available: '尚未晋升',
} as const;

function viewFailure(error: unknown): { message: string; retry: boolean } {
  if (error instanceof HttpError && error.status === 404 && error.code === 14003)
    return { message: '该记忆的引擎投影当前不可读：映射可能缺失，或来源已不可见。', retry: false };
  if (error instanceof HttpError && error.status === 502 && error.code === 14004)
    return { message: '引擎拒绝了投影读取；本地账本正文不受影响。', retry: true };
  if (error instanceof HttpError && error.status === 503 && error.code === 14000)
    return { message: '引擎当前不可用；本地账本与更正链仍可独立阅读。', retry: true };
  if (error instanceof HttpError && error.kind === 'invalid-response')
    return { message: error.message, retry: true };
  if (error instanceof HttpError && error.kind === 'timeout')
    return { message: '引擎投影读取超时，请稍后手动重试。', retry: true };
  if (error instanceof HttpError && error.kind === 'network')
    return { message: '无法连接引擎投影服务，请稍后手动重试。', retry: true };
  return { message: '引擎投影暂时不可读，请稍后手动重试。', retry: true };
}
function ProjectionError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const failure = viewFailure(error);
  return (
    <ErrorState
      title="引擎投影不可用"
      description={failure.message}
      onRetry={failure.retry ? onRetry : undefined}
    />
  );
}
function PlainBody({ body }: { body: MemoryRepresentationBody }) {
  return (
    <div className="space-y-3">
      {body.body_truncated && (
        <p role="status" className="text-body-small text-ink2">
          正文已被引擎截断；原始字节数 {body.original_bytes}。
        </p>
      )}
      <pre className="max-w-full whitespace-pre-wrap break-words font-sans text-body-small text-ink">
        {body.body}
      </pre>
    </div>
  );
}
function HistoryBody({
  projectId,
  engineMemoryId,
  item,
  onClose,
}: {
  projectId: string;
  engineMemoryId: string;
  item: MemoryHistoryItem | null;
  onClose: () => void;
}) {
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readMemoryRepresentation(
        token,
        projectId,
        engineMemoryId,
        item?.representation_id ?? '',
        signal,
      ),
    [engineMemoryId, item?.representation_id, projectId],
  );
  const representation = useMemoryEngineRead(item ? read : null);
  return (
    <Modal open={!!item} onClose={onClose} title="历史表示正文" code={item?.representation_id}>
      {representation.state.status === 'loading' && <Loading label="正在读取历史表示正文" />}
      {representation.state.status === 'error' && (
        <ProjectionError error={representation.state.error} onRetry={representation.retry} />
      )}
      {representation.state.status === 'ready' && <PlainBody body={representation.state.data} />}
    </Modal>
  );
}

export function MemoryEngineProjection({
  projectId,
  row,
}: {
  projectId: string;
  row: MemoryNomination;
}) {
  const engineMemoryIds = row.projection === 'full' ? row.engineMemoryIds : [];
  const engineMemoryId = engineMemoryIds[0] ?? null;
  const [revision, setRevision] = useState(0);
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readMemoryView(token, projectId, engineMemoryId ?? '', signal),
    [engineMemoryId, projectId],
  );
  const view = useMemoryEngineRead(engineMemoryId ? read : null, revision);
  const data = view.state.status === 'ready' ? view.state.data : null;
  const activeResolution =
    data?.representations.ladder.find((slot) => slot.active)?.resolution ?? 'R0';
  const [resolutionOverride, setResolutionOverride] = useState<MemoryViewResolution | null>(null);
  const resolution = resolutionOverride ?? activeResolution;
  const [expanded, setExpanded] = useState(false);
  const [currentBody, setCurrentBody] = useState<MemoryRepresentationBody | null>(null);
  const [historyItem, setHistoryItem] = useState<MemoryHistoryItem | null>(null);
  const readHistory = useCallback(
    (token: string, signal: AbortSignal) =>
      readMemoryHistory(token, projectId, engineMemoryId ?? '', resolution, signal),
    [engineMemoryId, projectId, resolution],
  );
  const history = useMemoryEngineRead(engineMemoryId && expanded ? readHistory : null);
  const historyData = history.state.status === 'ready' ? history.state.data : null;
  const openHistory = (next: MemoryViewResolution) => {
    setResolutionOverride(next);
    setExpanded(true);
  };

  if (!engineMemoryId)
    return (
      <Panel title="尚无引擎投影" code="ENGINE">
        <p className="text-body-small text-ink2">
          {row.projection === 'metadata'
            ? '当前仅有元数据权限，引擎投影需要内容读权限；不会发出投影请求。'
            : '这条账本行尚未形成引擎记忆；未形成、no_memory 或 withdrawn 都是合法状态，不会发出投影请求。'}
        </p>
      </Panel>
    );

  function slot(slot: MemoryLadderSlot) {
    const content = (
      <>
        <span className="mono w-8 shrink-0 text-ink">{slot.resolution}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-body-small text-ink">{SLOT_LABEL[slot.state]}</span>
          <span className="mt-1 flex flex-wrap gap-2">
            {slot.active && <Tag tone="teal">默认呈现</Tag>}
            <Tag>历史 {slot.historical_count}</Tag>
            {slot.state === 'missing_within_available' && <Tag tone="amber">引擎数据不完整</Tag>}
          </span>
        </span>
      </>
    );
    if (slot.state === 'current_materialized' && slot.current)
      return (
        <div className="space-y-1">
          <button
            type="button"
            data-testid={`memory-slot-${slot.resolution}`}
            data-state={slot.state}
            aria-label={`查看 ${slot.resolution} 当前正文`}
            onClick={() => setCurrentBody(slot.current)}
            className="flex min-h-11 w-full items-center border border-line bg-paper/50 p-3 text-left focus-visible:border-teal"
          >
            {content}
            <span className="text-caption text-ink2">查看当前正文</span>
          </button>
          {slot.historical_count > 0 && (
            <Button size="sm" variant="ghost" onClick={() => openHistory(slot.resolution)}>
              查看 {slot.resolution} 的历史 {slot.historical_count} 条
            </Button>
          )}
        </div>
      );
    if (slot.state === 'historical_only')
      return (
        <button
          type="button"
          data-testid={`memory-slot-${slot.resolution}`}
          data-state={slot.state}
          aria-label={`查看 ${slot.resolution} 历史表示`}
          onClick={() => openHistory(slot.resolution)}
          className="flex min-h-11 w-full items-center border border-line bg-input p-3 text-left focus-visible:border-teal"
        >
          {content}
          <span className="text-caption text-ink2">查看历史表示</span>
        </button>
      );
    return (
      <div
        aria-disabled="true"
        data-testid={`memory-slot-${slot.resolution}`}
        data-state={slot.state}
        className="flex min-h-11 items-center border border-dashed border-line p-3 opacity-70"
      >
        {content}
      </div>
    );
  }

  return (
    <>
      <Panel
        title="分辨率阶梯"
        code="ENGINE.DETAIL"
        right={
          !(view.state.status === 'error' && !viewFailure(view.state.error).retry) && (
            <Button
              size="sm"
              variant="ghost"
              icon="retry"
              onClick={() => setRevision((value) => value + 1)}
            >
              刷新
            </Button>
          )
        }
      >
        <p className="mb-3 text-caption text-ink2">
          active 是默认呈现层级；available_resolution 是最高已物化层级，两者不混用。
        </p>
        {engineMemoryIds.length > 1 && (
          <p className="mb-3 text-caption text-ink2">
            这条账本映射了 {engineMemoryIds.length} 条引擎记忆，此处只显示第 1 条。
          </p>
        )}
        {view.state.status === 'loading' && <Loading label="正在读取引擎阶梯" />}
        {view.state.status === 'error' && (
          <ProjectionError
            error={view.state.error}
            onRetry={() => setRevision((value) => value + 1)}
          />
        )}
        {data && (
          <div className="space-y-3">
            <p className="mono text-caption text-ink2">
              active={data.memory.active_resolution} · available={data.memory.available_resolution}
            </p>
            {(data.representations.page.partial || data.representations.page.truncated) && (
              <p role="status" className="text-body-small text-ink2">
                引擎投影为 partial/truncated：
                {data.representations.page.truncation_reason || '未给出原因'}。
              </p>
            )}
            <div className="space-y-2">
              {MEMORY_VIEW_RESOLUTIONS.map((item) => {
                const value = data.representations.ladder.find(
                  (entry) => entry.resolution === item,
                );
                return value ? <div key={item}>{slot(value)}</div> : null;
              })}
            </div>
            <p className="text-caption text-ink2">
              R0 是形成默认，更高层级需引擎晋升；尚未晋升不等于数据丢失，缺槽则单独表示异常。
            </p>
          </div>
        )}
      </Panel>
      <Panel
        title="表示历史"
        code={resolution}
        right={
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? '折叠' : '展开并读取'}
          </Button>
        }
      >
        <p className="mb-3 text-caption text-ink2">
          同一引擎记忆、同一分辨率的旧表示；默认折叠，展开才请求。
        </p>
        {expanded && (
          <div className="space-y-3">
            <Field label="分辨率">
              <Select
                aria-label="历史分辨率"
                value={resolution}
                onChange={(event) =>
                  setResolutionOverride(event.target.value as MemoryViewResolution)
                }
              >
                {MEMORY_VIEW_RESOLUTIONS.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </Select>
            </Field>
            {history.state.status === 'loading' && (
              <Loading label={`正在读取 ${resolution} 表示历史`} />
            )}
            {history.state.status === 'error' && (
              <ProjectionError error={history.state.error} onRetry={history.retry} />
            )}
            {historyData && (
              <>
                {(historyData.page.next_cursor !== '' ||
                  historyData.page.loaded < historyData.page.total) && (
                  <p
                    role="status"
                    className="text-body-small text-ink2"
                    data-testid="memory-history-window"
                  >
                    当前展示 {historyData.page.loaded}/{historyData.page.total}{' '}
                    条；这是只读历史窗口，未加载后续游标页。
                  </p>
                )}
                {(historyData.page.partial || historyData.page.truncated) && (
                  <p role="status" className="text-body-small text-ink2">
                    历史投影 partial/truncated：{historyData.page.truncation_reason || '未给出原因'}
                    。
                  </p>
                )}
                {!historyData.items.length ? (
                  <EmptyState
                    title="没有旧表示，这是合法常态"
                    description="只有同一记忆在同一分辨率重新形成时才产生旧版本；跨记忆更正请查看更正链。"
                  />
                ) : (
                  <ul className="space-y-2">
                    {historyData.items.map((item) => (
                      <li key={item.representation_id}>
                        <button
                          type="button"
                          onClick={() => setHistoryItem(item)}
                          className="min-h-11 w-full border border-line p-3 text-left focus-visible:border-teal"
                        >
                          <span className="line-clamp-2 block whitespace-pre-wrap text-body-small text-ink">
                            {item.preview}
                          </span>
                          <span className="mt-1 block text-caption text-ink2">
                            <time dateTime={item.created_at}>
                              {new Date(item.created_at).toLocaleString('zh-CN', { hour12: false })}
                            </time>
                            {item.preview_truncated && ' · 预览已截断'}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
      </Panel>
      <Modal
        open={!!currentBody}
        onClose={() => setCurrentBody(null)}
        title="当前表示正文"
        code={currentBody?.resolution}
      >
        {currentBody && <PlainBody body={currentBody} />}
      </Modal>
      <HistoryBody
        projectId={projectId}
        engineMemoryId={engineMemoryId}
        item={historyItem}
        onClose={() => setHistoryItem(null)}
      />
    </>
  );
}
