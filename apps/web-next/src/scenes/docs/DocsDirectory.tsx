'use client';

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useCallback } from 'react';
import { Visibility, type DocSpaceSummary } from '@agent-chamber/shared';
import { ResourceDirectoryAction } from '../../components/ResourceDirectoryAction';
import { useDirectoryCreation } from '../../components/CreateResourceDialog';
import { DOC_SPACE_PAGE_SIZE, listReadableSpaces } from '../../lib/docs-api';
import { docDirectoryHref, docSpaceHref, parseDocBrowseQuery } from '../../lib/docs-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { EmptyState, ErrorState, Icon, PageHeader, Skeleton } from '../../ui';
import { DocDate, DocPagination } from './docs-display';
import styles from './DocsDirectory.module.css';

/** Six hand-drawn archive marks. Stable ID hashing keeps filtering or paging from changing a space's mark. */
const marks = [
  <path key="pyramid" d="M7 49 31 6 55 49H7l16-14L31 6m-8 29 32 14" />,
  <g key="orbital">
    <circle cx="31" cy="31" r="21" />
    <circle cx="31" cy="31" r="8" />
    <path d="M31 10v13m0 16v13M10 31h13m16 0h13" />
  </g>,
  <g key="quadrants">
    <path d="M11 11h40v40H11zM31 11v40M11 31h40" />
    <path d="M31 11h20v20H31z" fill="var(--color-teal)" fillOpacity=".25" />
  </g>,
  <path key="prism" d="M31 7 53 19v24L31 55 9 43V19zM31 7v48M9 19l44 24M53 19 9 43" />,
  <g key="aperture">
    <path d="M9 53 31 10l22 43M16 39h30" />
    <circle cx="31" cy="10" r="3.5" fill="var(--color-teal)" />
  </g>,
  <g key="matrix">
    <path d="M20 7v48m21-48v48" opacity=".5" />
    <path d="M9 13h44M9 25h44M9 37h44M9 49h44" />
  </g>,
];

function ArchiveMark({ id }: { id: string }) {
  const hash = Array.from(id).reduce(
    (value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) | 0,
    0,
  );
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 62 62"
      className={`size-14 shrink-0 text-ink ${styles.mark}`}
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinejoin="round"
      fill="none"
    >
      {marks[(hash >>> 0) % marks.length]}
    </svg>
  );
}

function SpaceCard({ space, page }: { space: DocSpaceSummary; page: number }) {
  const tr = useUiText();
  const query = parseDocBrowseQuery({ spacePage: String(page) });
  const visibility =
    space.visibility === Visibility.PRIVATE
      ? tr('common.private')
      : space.visibility === Visibility.OPEN
        ? tr('common.public')
        : null;
  return (
    <Link
      href={docSpaceHref(space.id, query)}
      aria-label={space.name}
      className={`panel brackets hover-lift group flex h-full min-w-0 flex-col text-ink ${styles.card}`}
    >
      <div
        className={`grid-bg relative flex min-h-28 items-center justify-between gap-3 overflow-hidden border-b border-line px-5 py-4 ${styles.face}`}
      >
        <ArchiveMark id={space.id} />
        <div className="flex min-w-0 flex-col items-end gap-1 text-right">
          {space.slug && (
            <span
              className="mono max-w-full truncate text-caption uppercase text-ink2"
              title={space.slug}
            >
              {space.slug}
            </span>
          )}
          {space.docCount != null && (
            <span
              aria-label={tr('docs.documentCount', { value: space.docCount })}
              className="font-display text-display font-light leading-none text-ink/35"
            >
              {space.docCount}
            </span>
          )}
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-2 px-5 pb-4 pt-5">
        <h2 className="break-words font-display text-subtitle group-hover:text-teal-d group-focus-visible:text-teal-d group-active:text-teal-d">
          {space.name}
        </h2>
        {space.descriptionSnippet && (
          <p className="line-clamp-2 break-words text-body-small text-ink2">
            {space.descriptionSnippet}
          </p>
        )}
        <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 pt-3 pr-11 text-caption text-ink2">
          {visibility && (
            <span className="inline-flex items-center gap-1.5">
              <Icon name={space.visibility === Visibility.PRIVATE ? 'lock' : 'globe'} size={13} />
              {visibility}
            </span>
          )}
          {space.boardId && <span>{tr('common.linkedBoard')}</span>}
          {space.topicId && <span>{tr('common.relatedTopic')}</span>}
          {space.updatedAt && (
            <span className="ml-auto">
              <DocDate value={space.updatedAt} />
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}

export default function DocsDirectory({ page }: { page: number }) {
  const tr = useUiText();
  const create = useDirectoryCreation('space');
  const read = useCallback(
    (token: string, signal: AbortSignal) => listReadableSpaces(page, token, signal),
    [page],
  );
  const { state, retry } = useAuthenticatedRead(read);

  return (
    <section className="min-w-0 space-y-3">
      <PageHeader title={tr('nav.documents')} right={create.button} />
      {state.status === 'loading' && <Skeleton label={tr('docs.loadingSpace')} />}
      {state.status === 'error' && (
        <ErrorState
          title={tr('docs.spacesLoadFailed')}
          description={state.message}
          onRetry={retry}
        />
      )}
      {state.status === 'ready' && (
        <>
          {state.data.items.length > 0 ? (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
              {state.data.items.map((space) => (
                <div className="relative min-w-0" key={space.id}>
                  <SpaceCard space={space} page={page} />
                  <ResourceDirectoryAction
                    kind="space"
                    id={space.id}
                    name={space.name}
                    onChanged={retry}
                  />
                </div>
              ))}
            </div>
          ) : (
            <EmptyState
              title={page > 1 ? tr('docs.emptySpacesPage') : tr('docs.noSpaces')}
              description={page > 1 ? tr('docs.backToFirstPage') : tr('docs.visibleSpacesHint')}
              action={
                page > 1 ? (
                  <Link className="text-teal-d underline" href={docDirectoryHref()}>
                    {tr('common.firstPage')}
                  </Link>
                ) : (
                  create.button
                )
              }
            />
          )}
          {state.data.items.length > 0 && (
            <DocPagination
              label={tr('docs.spacePagination')}
              page={state.data.page}
              totalPages={
                state.data.totalPages ?? Math.ceil(state.data.total / DOC_SPACE_PAGE_SIZE)
              }
              previous={state.data.hasPrev ? docDirectoryHref(page - 1) : undefined}
              next={state.data.hasNext ? docDirectoryHref(page + 1) : undefined}
            />
          )}
        </>
      )}
      {create.dialog}
    </section>
  );
}
