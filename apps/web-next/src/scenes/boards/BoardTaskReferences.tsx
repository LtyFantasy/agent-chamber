'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import {
  readBoardTaskDocument,
  readBoardTaskDocumentPreview,
  readBoardTaskTopic,
} from '../../lib/board-task-api';
import { HttpError } from '../../lib/http';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Icon, Loading, Modal } from '../../ui';
import type { ExitGuard } from './board-task-edit';

const BoardTaskDescription = lazy(() => import('./BoardTaskDescription'));
const PAGE_SIZE = 8;

type ReferenceRead<T> = (token: string, id: string, signal: AbortSignal) => Promise<T | null>;
export type TaskReferenceRows<T> = ReadonlyMap<string, { value: T | null; failed: boolean }>;

/** Limit each page's independent ACL checks and preserve successful neighbors on partial failure. */
export function useTaskReferencePage<T>(ids: readonly string[], read: ReferenceRead<T>) {
  const [selectedPage, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(ids.length / PAGE_SIZE));
  const page = Math.min(selectedPage, pageCount);
  const pageIds = useMemo(() => ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), [ids, page]);
  const readPage = useCallback(
    async (token: string, signal: AbortSignal): Promise<TaskReferenceRows<T>> => {
      const responses = await Promise.allSettled(pageIds.map((id) => read(token, id, signal)));
      if (signal.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
      const entries = responses.map((response, index) => {
        if (response.status === 'fulfilled') {
          return [pageIds[index], { value: response.value, failed: false }] as const;
        }
        // Let the authenticated reader rotate an expired token and retry the page once.
        if (response.reason instanceof HttpError && response.reason.status === 401)
          throw response.reason;
        return [pageIds[index], { value: null, failed: true }] as const;
      });
      return new Map<string, { value: T | null; failed: boolean }>(entries);
    },
    [pageIds, read],
  );
  const { state, retry } = useAuthenticatedRead(pageIds.length ? readPage : null);
  return { page, pageCount, pageIds, state, retry, setPage };
}

export function TaskReferencePager({
  label,
  page,
  pageCount,
  setPage,
}: {
  label: string;
  page: number;
  pageCount: number;
  setPage: (page: number) => void;
}) {
  const tr = useUiText();
  if (pageCount <= 1) return null;
  return (
    <nav aria-label={tr('boards.referencePagination', { value: label })} className="flex flex-wrap items-center justify-end gap-2">
      <span className="mono text-caption">
        {page} / {pageCount}
      </span>
      <Button variant="ghost" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
        {tr('boards.previousGroup')}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        disabled={page >= pageCount}
        onClick={() => setPage(page + 1)}
      >
        {tr('boards.nextGroup')}
      </Button>
    </nav>
  );
}

export function TaskReferenceRetry({ label, retry }: { label: string; retry: () => void }) {
  const tr = useUiText();
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-1 text-caption text-ink2">
      <span>{tr('boards.referenceUnavailable', { value: label })}</span>
      <Button variant="ghost" size="sm" onClick={retry}>
        {tr('common.retry')}
      </Button>
    </div>
  );
}

function TaskTopicLink({ id, guard }: { id: string; guard: ExitGuard }) {
  const tr = useUiText();
  const router = useRouter();
  const read = useCallback(
    (token: string, signal: AbortSignal) => readBoardTaskTopic(token, id, signal),
    [id],
  );
  const { state, retry } = useAuthenticatedRead(read);
  return (
    <section className="min-w-0 space-y-1" aria-label={tr('common.relatedTopic')}>
      <h4 className="label text-caption text-ink">{tr('common.relatedTopic')}</h4>
      {state.status === 'loading' ? (
        <Loading variant="dots" label={tr('boards.loadingLinkedTopics')} />
      ) : state.status === 'error' ? (
        <TaskReferenceRetry label={tr('common.relatedTopic')} retry={retry} />
      ) : state.data ? (
        <Link
          prefetch={false}
          href={`/topics/${state.data.id}`}
          onNavigate={(event) => {
            const href = `/topics/${id}`;
            let deferred = false;
            if (
              guard(() => {
                if (deferred) router.push(href);
              })
            )
              return;
            deferred = true;
            event.preventDefault();
          }}
          className="inline-flex min-w-0 items-center gap-2 text-teal-d hover:underline max-sm:min-h-11"
        >
          <span className="[overflow-wrap:anywhere]">{state.data.title}</span>
          <Icon name="arrow" size={14} className="shrink-0" />
        </Link>
      ) : (
        <p className="text-caption">{tr('boards.topicHidden')}</p>
      )}
    </section>
  );
}

function TaskDocumentPreview({ id, close }: { id: string; close: () => void }) {
  const tr = useUiText();
  const read = useCallback(
    (token: string, signal: AbortSignal) => readBoardTaskDocumentPreview(token, id, signal),
    [id],
  );
  const { state, retry } = useAuthenticatedRead(read);
  const doc = state.status === 'ready' ? state.data : null;
  return (
    <Modal open onClose={close} title={tr('boards.documentPreview')}>
      {state.status === 'loading' && <Loading variant="dots" label={tr('boards.loadingPreview')} />}
      {state.status === 'error' && <TaskReferenceRetry label={tr('boards.documentPreview')} retry={retry} />}
      {state.status === 'ready' && !doc && <p>{tr('boards.documentHidden')}</p>}
      {doc && (
        <article className="min-w-0 space-y-3 text-body-small text-ink2 [overflow-wrap:anywhere]">
          <header>
            <h3 className="font-display text-title text-ink">{doc.title}</h3>
            <p className="mono text-caption">{doc.path}</p>
          </header>
          {doc.mode === 'full' ? (
            <Suspense fallback={<Loading variant="dots" label={tr('boards.displayingDocument')} />}>
              <BoardTaskDescription>{doc.content}</BoardTaskDescription>
            </Suspense>
          ) : (
            <section className="space-y-2" aria-label={tr('boards.documentOutline')}>
              {doc.summary && <p className="whitespace-pre-wrap">{doc.summary}</p>}
              {doc.headings.some((item) => item.heading) ? (
                <ul className="list-disc space-y-1 pl-5">
                  {doc.headings.map(
                    ({ position, heading }) => heading && <li key={position}>{heading}</li>,
                  )}
                </ul>
              ) : (
                <p className="text-caption">{tr('boards.noOutline')}</p>
              )}
            </section>
          )}
        </article>
      )}
    </Modal>
  );
}

function TaskDocumentLinks({ ids }: { ids: string[] }) {
  const tr = useUiText();
  const { pageIds, state, retry, ...pager } = useTaskReferencePage(ids, readBoardTaskDocument);
  const [preview, setPreview] = useState<string | null>(null);
  const documents = state.status === 'ready' ? state.data : null;
  const failed =
    state.status === 'error' || [...(documents?.values() ?? [])].some((doc) => doc.failed);
  return (
    <section className="min-w-0 space-y-1" aria-label={tr('boards.linkedDocs')}>
      <h4 className="label text-caption text-ink">{tr('boards.linkedDocs')}</h4>
      {state.status === 'loading' && <Loading variant="dots" label={tr('boards.loadingLinkedDocs')} />}
      {documents && (
        <ul className="divide-y divide-line">
          {pageIds.map((id) => {
            const entry = documents.get(id);
            const doc = entry?.value;
            return (
              <li key={id} className="min-w-0 py-1">
                {doc ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-haspopup="dialog"
                    icon="file"
                    onClick={() => setPreview(doc.id)}
                    className="max-w-full [&>span]:justify-start [&>span]:px-1"
                  >
                    <span className="block text-left tracking-normal normal-case [overflow-wrap:anywhere]">
                      <span className="block text-teal-d">{doc.title}</span>
                      <span className="mono block text-caption text-ink2">{doc.path}</span>
                    </span>
                  </Button>
                ) : (
                  <span className="text-caption">
                    {entry?.failed ? tr('boards.documentLoadFailed') : tr('boards.cannotViewDocument')}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {failed && <TaskReferenceRetry label={tr('boards.linkedDocs')} retry={retry} />}
      <TaskReferencePager label={tr('boards.linkedDocs')} {...pager} />
      {preview && <TaskDocumentPreview id={preview} close={() => setPreview(null)} />}
    </section>
  );
}

export function TaskLinkedResources({
  topicId,
  docIds,
  guard,
}: {
  topicId: string | null;
  docIds: string[];
  guard: ExitGuard;
}) {
  return (
    <>
      {topicId && <TaskTopicLink id={topicId} guard={guard} />}
      {docIds.length > 0 && <TaskDocumentLinks ids={docIds} />}
    </>
  );
}
