'use client';

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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
  get current_materialized() {
    return uiText('memory.currentRepresentation');
  },
  get historical_only() {
    return uiText('memory.historicalOnly');
  },
  get missing_within_available() {
    return uiText('memory.missingSlot');
  },
  get beyond_available() {
    return uiText('memory.notPromoted');
  },
} as const;

function viewFailure(error: unknown): { message: string; retry: boolean } {
  if (error instanceof HttpError && error.status === 404 && error.code === 14003)
    return { message: uiText('memory.engineViewInaccessible'), retry: false };
  if (error instanceof HttpError && error.status === 502 && error.code === 14004)
    return { message: uiText('memory.engineViewDenied'), retry: true };
  if (error instanceof HttpError && error.status === 503 && error.code === 14000)
    return { message: uiText('memory.engineUnavailable'), retry: true };
  if (error instanceof HttpError && error.kind === 'invalid-response')
    return { message: error.message, retry: true };
  if (error instanceof HttpError && error.kind === 'timeout')
    return { message: uiText('memory.engineViewTimeout'), retry: true };
  if (error instanceof HttpError && error.kind === 'network')
    return { message: uiText('memory.engineViewOffline'), retry: true };
  return { message: uiText('memory.engineViewFailed'), retry: true };
}
function ProjectionError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const tr = useUiText();
  const failure = viewFailure(error);
  return (
    <ErrorState
      title={tr('memory.engineViewUnavailable')}
      description={failure.message}
      onRetry={failure.retry ? onRetry : undefined}
    />
  );
}
function PlainBody({ body }: { body: MemoryRepresentationBody }) {
  const tr = useUiText();
  return (
    <div className="space-y-3">
      {body.body_truncated && (
        <p role="status" className="text-body-small text-ink2">
          {tr('memory.engineContentTruncated', { value: body.original_bytes })}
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
  const tr = useUiText();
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
    <Modal
      open={!!item}
      onClose={onClose}
      title={tr('memory.historicalContent')}
      code={item?.representation_id}
    >
      {representation.state.status === 'loading' && (
        <Loading label={tr('memory.loadingHistoricalContent')} />
      )}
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
  const tr = useUiText();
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
      <Panel title={tr('memory.noEngineView')}>
        <p className="text-body-small text-ink2">
          {row.projection === 'metadata'
            ? tr('memory.engineViewRestricted')
            : tr('memory.noEngineMemory')}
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
            {slot.active && <Tag tone="teal">{tr('memory.defaultView')}</Tag>}
            <Tag>{tr('memory.historyCount', { value: slot.historical_count })}</Tag>
            {slot.state === 'missing_within_available' && (
              <Tag tone="amber">{tr('memory.incompleteEngineData')}</Tag>
            )}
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
            aria-label={tr('memory.viewCurrentContent', { value: slot.resolution })}
            onClick={() => setCurrentBody(slot.current)}
            className="flex min-h-11 w-full items-center border border-line bg-paper/50 p-3 text-left focus-visible:border-teal"
          >
            {content}
            <span className="text-caption text-ink2">{tr('common.viewContent')}</span>
          </button>
          {slot.historical_count > 0 && (
            <Button size="sm" variant="ghost" onClick={() => openHistory(slot.resolution)}>
              {tr('memory.viewHistoryCount', {
                value: slot.resolution,
                value2: slot.historical_count,
              })}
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
          aria-label={tr('memory.viewLevelHistory', { value: slot.resolution })}
          onClick={() => openHistory(slot.resolution)}
          className="flex min-h-11 w-full items-center border border-line bg-input p-3 text-left focus-visible:border-teal"
        >
          {content}
          <span className="text-caption text-ink2">{tr('memory.viewHistory')}</span>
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
        title={tr('memory.resolutionLadder')}
        right={
          !(view.state.status === 'error' && !viewFailure(view.state.error).retry) && (
            <Button
              size="sm"
              variant="ghost"
              icon="retry"
              onClick={() => setRevision((value) => value + 1)}
            >
              {tr('common.refresh')}
            </Button>
          )
        }
      >
        <p className="mb-3 text-caption text-ink2">{tr('memory.resolutionHint')}</p>
        {engineMemoryIds.length > 1 && (
          <p className="mb-3 text-caption text-ink2">
            {tr('memory.multipleMemories', { value: engineMemoryIds.length })}
          </p>
        )}
        {view.state.status === 'loading' && <Loading label={tr('memory.loadingLadder')} />}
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
                {tr('memory.enginePartial', {
                  value: data.representations.page.truncation_reason || tr('memory.noReason'),
                })}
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
            <p className="text-caption text-ink2">{tr('memory.resolutionHelp')}</p>
          </div>
        )}
      </Panel>
      <Panel
        title={tr('memory.representationHistory')}
        code={resolution}
        right={
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? tr('memory.collapse') : tr('memory.expandAndLoad')}
          </Button>
        }
      >
        <p className="mb-3 text-caption text-ink2">{tr('memory.historyHint')}</p>
        {expanded && (
          <div className="space-y-3">
            <Field label={tr('memory.resolution')}>
              <Select
                aria-label={tr('memory.historyResolution')}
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
              <Loading label={tr('memory.loadingRepresentationHistory', { value: resolution })} />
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
                    {tr('memory.historyWindow', {
                      value: historyData.page.loaded,
                      value2: historyData.page.total,
                    })}
                  </p>
                )}
                {(historyData.page.partial || historyData.page.truncated) && (
                  <p role="status" className="text-body-small text-ink2">
                    {tr('memory.historyPartial', {
                      value: historyData.page.truncation_reason || tr('memory.noReason'),
                    })}
                  </p>
                )}
                {!historyData.items.length ? (
                  <EmptyState
                    title={tr('memory.noPastRepresentations')}
                    description={tr('memory.historyEmptyHint')}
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
                              {new Date(item.created_at).toLocaleString(uiLocale(), {
                                hour12: false,
                              })}
                            </time>
                            {item.preview_truncated && tr('memory.previewTruncated')}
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
        title={tr('memory.currentContent')}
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
