'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Web Next 文档空间目录：分层树、分类、分层搜索，以及打开文档时的目录定位。
 *
 * [代码职责]
 *   - 目录视图交给 DocTree，按空间记忆展开项。显式 folder、搜索和分类优先。
 *   - revision 刷新当前读面；搜索和分类的程序化导航与链接一样经过工作区草稿守卫。
 *
 * [权威文档]
 *   - 主文档: DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — 「Web Next Docs：文档空间目录、搜索与阅读」
 *
 * [关键不变量]
 *   - 展开只影响本地目录，正文链接仍由工作区守卫。当前文档不在可见行时只保留一条定位链接。
 *   - dirty/busy 时不得经目录、搜索、分类或分页绕过统一离开守卫。
 *
 * [关联代码]
 *   - apps/web-next/src/scenes/docs/DocSpaceScene.tsx — 提供 activeDoc 最小投影与抽屉装配
 *   - apps/web-next/src/scenes/docs/DocTree.tsx — 展开、分页与当前文档定位
 *   - apps/web-next/tests/docspace.test.tsx、docspace-editor.test.tsx — 深链、目录刷新与导航守卫
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useState, type FormEvent, type MouseEvent } from 'react';
import { type DocSpaceDetail, type DocSummary, type DocTreeDoc } from '@agent-chamber/shared';
import { DOC_SEARCH_LIMIT, listSpaceDocuments, searchSpaceSections } from '../../lib/docs-api';
import { docSectionHash, docSpaceHref, type DocBrowseQuery } from '../../lib/docs-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Field, Icon, IconButton, Input, Select, Skeleton } from '../../ui';
import { cn } from '../../utils/cn';
import { DocTree } from './DocTree';
import { DocPagination } from './docs-display';
import type { DocNavigationGuard } from './DocEditor';

interface BrowseProps {
  space: DocSpaceDetail;
  query: DocBrowseQuery;
  docId?: string;
  /** Only the document verified in this space can drive tree positioning. */
  activeDoc?: DocTreeDoc;
  onNavigate: () => void;
  /** A save increments this to refresh every currently mounted navigation read. */
  revision: number;
  guard: DocNavigationGuard;
}

const rowClass =
  'flex min-h-11 min-w-0 items-center gap-2 border-l-2 border-transparent px-2.5 text-body-small text-ink2 hover:bg-paper hover:text-ink min-[1280px]:min-h-9';

function docRowClass(active: boolean) {
  return cn(rowClass, active && 'border-teal bg-teal/10 text-ink');
}

function DocRows({
  docs,
  space,
  query,
  docId,
  onNavigate,
}: BrowseProps & { docs: readonly Pick<DocSummary, 'id' | 'title' | 'path' | 'docType'>[] }) {
  return (
    <ul>
      {docs.map((doc) => (
        <li key={doc.id}>
          <Link
            href={docSpaceHref(space.id, query, doc.id)}
            scroll={false}
            onClick={onNavigate}
            aria-current={docId === doc.id ? 'page' : undefined}
            className={docRowClass(docId === doc.id)}
            title={doc.path}
          >
            <Icon
              name={doc.docType === 'diagram' ? 'grid' : 'file'}
              size={13}
              className="shrink-0 text-teal-d"
            />
            <span className="min-w-0 break-words">{doc.title || doc.path}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function BrowseError({ message, retry }: { message: string; retry: () => void }) {
  const tr = useUiText();
  return (
    <div role="alert" className="space-y-2 px-2 text-caption text-rose">
      <p>{message}</p>
      <Button size="sm" onClick={retry}>
        {tr('common.retry')}
      </Button>
    </div>
  );
}

function CategoryBrowse(props: BrowseProps) {
  const tr = useUiText();
  const { space, query, docId, revision, guard, onNavigate } = props;
  const router = useRouter();
  const categories = space.categories ?? [];
  const category = categories.find((item) => item.slug === query.category);
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      listSpaceDocuments(
        space,
        {
          category: category?.slug,
          page: query.docsPage,
        },
        token,
        signal,
      ),
    [space, category, query.docsPage],
  );
  const { state, retry } = useAuthenticatedRead(read, revision);
  const href = (page: number) => docSpaceHref(space.id, { ...query, docsPage: page }, docId);

  return (
    <div className="space-y-2">
      {categories.length > 0 && (
        <Field aria-label={tr('docs.selectCategory')}>
          <Select
            value={category?.slug ?? ''}
            onChange={(event) => {
              const href = docSpaceHref(
                space.id,
                { ...query, category: event.target.value, docsPage: 1 },
                docId,
              );
              guard(() => {
                onNavigate();
                router.push(href, { scroll: false });
              });
            }}
          >
            <option value="">{tr('docs.allCategories')}</option>
            {categories.map((item) => (
              <option key={item.id} value={item.slug}>
                {item.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {state.status === 'loading' && <Skeleton label={tr('docs.loadingCategoryDocs')} />}
      {state.status === 'error' && <BrowseError message={state.message} retry={retry} />}
      {state.status === 'ready' && (
        <>
          {state.data.items.length ? (
            <DocRows {...props} docs={state.data.items} />
          ) : (
            <p className="px-2 py-2 text-body-small text-ink2">{tr('docs.emptyCategory')}</p>
          )}
          <DocPagination
            label={tr('docs.categoryPagination')}
            page={query.docsPage}
            totalPages={state.data.totalPages}
            previous={state.data.hasPrev ? href(query.docsPage - 1) : undefined}
            next={state.data.hasNext ? href(query.docsPage + 1) : undefined}
          />
        </>
      )}
    </div>
  );
}

function jumpToSameDocument(event: MouseEvent<HTMLAnchorElement>, sameDoc: boolean, hash: string) {
  if (!sameDoc || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (window.location.hash === hash)
    document.getElementById(hash.slice(1))?.scrollIntoView?.({ block: 'start' });
  else window.location.hash = hash;
}

function SearchResults(props: BrowseProps) {
  const tr = useUiText();
  const { space, query, docId, onNavigate, revision } = props;
  const titles = useCallback(
    (token: string, signal: AbortSignal) =>
      listSpaceDocuments(space, { q: query.q, page: query.docsPage }, token, signal),
    [space, query.q, query.docsPage],
  );
  const sections = useCallback(
    (token: string, signal: AbortSignal) => searchSpaceSections(space, query.q, token, signal),
    [space, query.q],
  );
  const titlesRead = useAuthenticatedRead(titles, revision);
  const sectionsRead = useAuthenticatedRead(sections, revision);
  const titlesData = titlesRead.state.status === 'ready' ? titlesRead.state.data : null;
  const sectionsData = sectionsRead.state.status === 'ready' ? sectionsRead.state.data : null;
  const href = (page: number) => docSpaceHref(space.id, { ...query, docsPage: page }, docId);

  return (
    <div className="space-y-4">
      <section aria-label={tr('docs.titlesAndPaths')} className="space-y-1.5">
        <h3 className="label px-2">{tr('docs.titlesAndPaths')}</h3>
        {titlesRead.state.status === 'loading' && (
          <Skeleton label={tr('docs.searchingTitlesAndPaths')} lines={2} />
        )}
        {titlesRead.state.status === 'error' && (
          <BrowseError message={titlesRead.state.message} retry={titlesRead.retry} />
        )}
        {titlesData && (
          <>
            {titlesData.items.length ? (
              <DocRows {...props} docs={titlesData.items} />
            ) : (
              <p className="px-2 text-caption text-ink2">{tr('docs.noTitleOrPathMatch')}</p>
            )}
            <DocPagination
              label={tr('docs.titlePagination')}
              page={query.docsPage}
              totalPages={titlesData.totalPages}
              previous={titlesData.hasPrev ? href(query.docsPage - 1) : undefined}
              next={titlesData.hasNext ? href(query.docsPage + 1) : undefined}
            />
          </>
        )}
      </section>
      <section aria-label={tr('docs.contentMatches')} className="space-y-1.5">
        <h3 className="label px-2">{tr('docs.contentMatches')}</h3>
        {sectionsRead.state.status === 'loading' && (
          <Skeleton label={tr('docs.searchingContent')} lines={2} />
        )}
        {sectionsRead.state.status === 'error' && (
          <BrowseError message={sectionsRead.state.message} retry={sectionsRead.retry} />
        )}
        {sectionsData && (
          <>
            {sectionsData.hits.length ? (
              <ul>
                {sectionsData.hits.map((hit) => (
                  <li key={`${hit.docId}:${hit.position}`}>
                    <Link
                      href={docSpaceHref(space.id, query, hit.docId, docSectionHash(hit.position))}
                      scroll={false}
                      onClick={(event) => {
                        jumpToSameDocument(
                          event,
                          docId === hit.docId,
                          docSectionHash(hit.position),
                        );
                        onNavigate();
                      }}
                      className="block min-h-11 space-y-1 px-2 py-2 hover:bg-teal/10"
                    >
                      <span className="block break-words text-body-small text-ink">
                        {hit.docTitle}
                      </span>
                      {hit.headingPath && (
                        <span className="block break-words text-caption text-teal-d">
                          {hit.headingPath}
                        </span>
                      )}
                      <span className="line-clamp-2 break-words text-caption text-ink2">
                        {hit.snippet}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-2 text-caption text-ink2">{tr('docs.noContentMatch')}</p>
            )}
            {sectionsData.hits.length === DOC_SEARCH_LIMIT && (
              <p className="px-2 text-caption text-ink2">
                {tr('docs.contentMatchesLimit', { value: DOC_SEARCH_LIMIT })}
              </p>
            )}
            {sectionsData.hint && (
              <p className="px-2 text-caption text-ink2">{sectionsData.hint}</p>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function DocSearchForm({ space, query, docId, guard, onNavigate }: BrowseProps) {
  const tr = useUiText();
  const router = useRouter();
  const [value, setValue] = useState(query.q);
  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const q = value.trim();
    if (q !== query.q) {
      const href = docSpaceHref(space.id, { ...query, q, docsPage: 1 }, docId);
      guard(() => {
        onNavigate();
        router.push(href, { scroll: false });
      });
    }
  };

  return (
    <form
      role="search"
      aria-label={tr('docs.searchInSpace')}
      className="flex min-w-0 items-center gap-1"
      onSubmit={search}
    >
      <Field aria-label={tr('docs.searchDocuments')} className="min-w-0 flex-1">
        <Input
          icon="search"
          type="search"
          placeholder={tr('docs.searchDocuments')}
          maxLength={200}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          trailing={
            <IconButton
              name="search"
              aria-label={tr('common.searchAction')}
              type="submit"
              className="border-0 text-ink2"
            />
          }
        />
      </Field>
    </form>
  );
}

export function DocNavigation(props: BrowseProps) {
  const tr = useUiText();
  const { space, docId, query } = props;
  return (
    <nav aria-label={tr('docs.directory')} className="min-w-0 space-y-3">
      <DocSearchForm key={query.q} {...props} />
      {query.q ? (
        <div className="space-y-3">
          <Link
            href={docSpaceHref(space.id, { ...query, q: '', docsPage: 1 }, docId)}
            scroll={false}
            className="inline-flex min-h-11 items-center gap-2 px-2 text-caption text-teal-d min-[1280px]:min-h-8"
          >
            <Icon name="back" size={12} /> {tr('docs.backToBrowse')}
          </Link>
          <SearchResults {...props} />
        </div>
      ) : (
        <>
          <div className="flex gap-3 border-b border-line text-body-small">
            {(['tree', 'category'] as const).map((view) => (
              <Link
                key={view}
                href={docSpaceHref(
                  space.id,
                  { ...query, view, docsPage: view === query.view ? query.docsPage : 1 },
                  docId,
                )}
                scroll={false}
                aria-current={view === query.view ? 'true' : undefined}
                className={cn(
                  'flex min-h-11 items-center gap-1.5 border-b px-2 min-[1280px]:min-h-8',
                  view === query.view
                    ? 'border-teal text-teal-d'
                    : 'border-transparent text-ink2 hover:text-ink',
                )}
              >
                <Icon name={view === 'tree' ? 'folder' : 'list'} size={14} />
                {view === 'tree' ? tr('common.directory') : tr('docs.category')}
              </Link>
            ))}
          </div>
          {query.view === 'tree' ? (
            <DocTree key={space.id} {...props} />
          ) : (
            <CategoryBrowse {...props} />
          )}
        </>
      )}
    </nav>
  );
}
