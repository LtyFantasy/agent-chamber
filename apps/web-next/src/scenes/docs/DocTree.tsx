'use client';

/**
 * AGENT-CODE-HOOK — DocSpace / docs/frontend/frontend-architecture.md
 * 「Web Next Docs：文档空间目录、搜索与阅读」。
 * 只挂载展开的目录。每层有自己的请求与分页，自动追页只跟随当前路径。
 * 展开不改路由、不触发离开守卫。换文仍使用工作区捕获的普通链接。
 */
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import type { DocSpaceDetail, DocTreeDoc, DocTreeResponse } from '@agent-chamber/shared';
import { readDocTree } from '../../lib/docs-api';
import { docSpaceHref, type DocBrowseQuery } from '../../lib/docs-routes';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, Icon, Skeleton } from '../../ui';
import { cn } from '../../utils/cn';

/** 每层至多自动读取十页（含首屏），未命中仍可手动继续。 */
const MAX_LOCATE_PAGES = 10;
const rowClass =
  'flex min-h-11 w-full min-w-0 items-center gap-1.5 border-l-2 border-transparent px-1.5 text-left text-body-small text-ink2 hover:bg-paper hover:text-ink min-[1280px]:min-h-8';

interface TreeProps {
  space: DocSpaceDetail;
  query: DocBrowseQuery;
  activeDoc?: DocTreeDoc;
  revision: number;
  onNavigate: () => void;
}

interface LevelProps extends TreeProps {
  prefix: string;
  depth: number;
  target: string;
  expanded: ReadonlySet<string>;
  toggle: (path: string) => void;
  locate: (row: HTMLAnchorElement | null) => void;
}

/** 文件的直接上级使用 tree 接口的前缀格式，根层为空串。 */
function parentFolder(path: string) {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

function readExpanded(key: string): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(stored))
      return new Set(stored.filter((path) => typeof path === 'string' && path.endsWith('/')));
  } catch {
    /* 隐私模式或旧数据损坏时仍可使用本次展开状态。 */
  }
  return new Set();
}

/** 只滚动目录所在的侧栏或抽屉，避免覆盖正文的章节定位与焦点。 */
function revealRow(row: HTMLAnchorElement) {
  const panel = row.closest('nav')?.parentElement;
  if (!panel) return;
  const item = row.getBoundingClientRect();
  const bounds = panel.getBoundingClientRect();
  const top = bounds.top + panel.clientTop;
  const bottom = Math.min(window.innerHeight, top + panel.clientHeight);
  if (item.top < top) panel.scrollTop += item.top - top;
  else if (item.bottom > bottom) panel.scrollTop += item.bottom - bottom;
}

function FileLink({
  doc,
  href,
  current,
  locate,
  onNavigate,
}: {
  doc: DocTreeDoc;
  href: string;
  current: boolean;
  locate?: LevelProps['locate'];
  onNavigate: () => void;
}) {
  const filename = doc.path.split('/').at(-1)?.replace(/\.md$/i, '') || doc.path;
  const title = doc.title.trim();
  const distinct = title && title.toLowerCase().replace(/\.md$/, '') !== filename.toLowerCase();
  return (
    <Link
      href={href}
      scroll={false}
      prefetch={false}
      onClick={onNavigate}
      ref={current ? locate : undefined}
      aria-current={current ? 'page' : undefined}
      title={title ? `${doc.path} — ${title}` : doc.path}
      className={cn(rowClass, current && 'border-teal bg-teal/10 text-teal-d hover:bg-teal/10')}
    >
      <Icon
        name={doc.docType === 'diagram' ? 'grid' : 'file'}
        size={13}
        className="shrink-0 text-teal-d"
      />
      <span className="truncate">{filename}</span>
      {distinct && <span className="flex-1 truncate text-caption text-mute">{title}</span>}
    </Link>
  );
}

function TreeLevel(props: LevelProps) {
  const tr = useUiText();
  const { space, prefix, depth, query, target, activeDoc, expanded, toggle, locate, onNavigate } =
    props;
  // 旧链接的两个偏移量仅属于指定层。加载更多时保留已有行，折叠即中止该层读取。
  const [fromStart, setFromStart] = useState(false);
  const [previous, setPrevious] = useState<DocTreeResponse[]>([]);
  const useOffsets = !fromStart && prefix === target;
  const foldersPage = useOffsets ? query.foldersPage : 1;
  const docsPage = useOffsets ? query.docsPage : 1;
  const read = useCallback(
    (token: string, signal: AbortSignal) =>
      readDocTree(
        space,
        {
          folder: prefix,
          foldersPage: foldersPage + previous.length,
          docsPage: docsPage + previous.length,
        },
        token,
        signal,
      ),
    [space, prefix, foldersPage, docsPage, previous.length],
  );
  const { state, retry } = useAuthenticatedRead(read);
  const page = state.status === 'ready' ? state.data : null;
  const pages = page ? [...previous, page] : previous;
  // 最近更新排序可能在两次读取之间改变，按路径和文档 ID 合并相邻页。
  const folders = new Map(
    pages.flatMap((part) => part.folders.items.map((item) => [item.path, item] as const)),
  );
  const docs = new Map(
    pages.flatMap((part) => part.docs.items.map((item) => [item.id, item] as const)),
  );
  const seeking =
    prefix === target
      ? activeDoc &&
        parentFolder(activeDoc.path) === prefix &&
        !docs.has(activeDoc.id) &&
        page?.docs.hasMore
      : target.startsWith(prefix) &&
        ![...folders.keys()].some((path) => target.startsWith(path)) &&
        page?.folders.hasMore;
  const autoLoad = seeking && pages.length < MAX_LOCATE_PAGES;
  useEffect(() => {
    if (page && autoLoad) setPrevious([...previous, page]);
  }, [page, autoLoad, previous]);

  const fileQuery = {
    ...query,
    folder: prefix || (query.folder === '/' ? '/' : ''),
    foldersPage,
    docsPage,
  };
  // 深层结构只增加前五级缩进，窄栏仍为文件名留出足够的空间。
  return (
    <div className={cn(depth > 0 && depth <= 5 && 'ml-2 border-l border-line pl-1')}>
      {(foldersPage > 1 || docsPage > 1) && (
        <Button
          size="sm"
          onClick={() => {
            setPrevious([]);
            setFromStart(true);
          }}
        >
          {tr('docs.fromBeginning')}
        </Button>
      )}
      <ul>
        {[...folders.values()].map((folder) => {
          const open = expanded.has(folder.path);
          return (
            <li key={folder.path}>
              <button
                type="button"
                title={folder.path}
                aria-expanded={open}
                onClick={() => toggle(folder.path)}
                className={cn(rowClass, open && 'text-ink')}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-1.5 shrink-0 border-r border-t text-mute',
                    open ? 'rotate-135' : 'rotate-45',
                  )}
                />
                <Icon name="folder" size={14} className={cn('shrink-0', open && 'text-teal-d')} />
                <span className="flex-1 truncate">{folder.name}</span>
                <span className="mono shrink-0 text-caption text-mute">{folder.docCount}</span>
              </button>
              {open && <TreeLevel {...props} prefix={folder.path} depth={depth + 1} />}
            </li>
          );
        })}
      </ul>
      <ul>
        {[...docs.values()].map((doc) => (
          <li key={doc.id}>
            <FileLink
              doc={doc}
              current={activeDoc?.id === doc.id}
              locate={locate}
              onNavigate={onNavigate}
              href={docSpaceHref(space.id, fileQuery, doc.id)}
            />
          </li>
        ))}
      </ul>
      {state.status === 'loading' && (
        <Skeleton label={tr('docs.loadingTree')} lines={previous.length ? 1 : 2} />
      )}
      {state.status === 'error' && (
        <div role="alert" className="space-y-1 p-2 text-caption text-rose">
          <p>{state.message}</p>
          <Button size="sm" onClick={retry}>
            {tr('common.retry')}
          </Button>
        </div>
      )}
      {page && !folders.size && !docs.size && (
        <p className="p-2 text-body-small text-ink2">{tr('docs.emptyFolder')}</p>
      )}
      {page && !autoLoad && (page.folders.hasMore || page.docs.hasMore) && (
        <Button size="sm" className="w-full" onClick={() => setPrevious(pages)}>
          {tr('common.loadMore')}
        </Button>
      )}
    </div>
  );
}

export function DocTree(props: TreeProps) {
  const tr = useUiText();
  const { space, query, activeDoc, revision, onNavigate } = props;
  const storageKey = 'docs:expanded-folders:' + space.id;
  const [expanded, setExpanded] = useState(() => readExpanded(storageKey));
  const [located, setLocated] = useState<HTMLAnchorElement | null>(null);
  const parent = activeDoc ? parentFolder(activeDoc.path) : '';
  // folder=/ 明确指定根层。普通深链等文档通过空间校验后再展开祖先链。
  const folder = query.folder.replace(/^\/+|\/+$/g, '');
  const target = query.folder ? (folder ? folder + '/' : '') : parent;
  const expandTo = useCallback((path: string) => {
    if (!path) return;
    setExpanded((current) => {
      const next = new Set(current);
      for (const part of path.matchAll(/\//g)) next.add(path.slice(0, part.index + 1));
      return next.size === current.size ? current : next;
    });
  }, []);
  useEffect(() => {
    expandTo(target);
  }, [activeDoc?.id, target, expandTo]);
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...expanded]));
    } catch {
      /* 存储不可用不影响阅读。 */
    }
  }, [expanded, storageKey]);
  useLayoutEffect(() => {
    if (located) revealRow(located);
  }, [located]);

  const toggle = (path: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const paged = query.foldersPage > 1 || query.docsPage > 1;
  return (
    <>
      {activeDoc && !located && (
        <section aria-label={tr('docs.currentDocument')} className="border-b border-line pb-2">
          <h3 className="label px-2">{tr('docs.currentDocument')}</h3>
          <FileLink
            doc={activeDoc}
            current
            onNavigate={() => {
              expandTo(parent);
              onNavigate();
            }}
            href={docSpaceHref(
              space.id,
              { ...query, folder: parent, foldersPage: 1, docsPage: 1 },
              activeDoc.id,
            )}
          />
        </section>
      )}
      <TreeLevel
        key={paged ? [revision, target, query.foldersPage, query.docsPage].join(':') : revision}
        {...props}
        prefix=""
        depth={0}
        target={target}
        expanded={expanded}
        toggle={toggle}
        locate={setLocated}
      />
    </>
  );
}
