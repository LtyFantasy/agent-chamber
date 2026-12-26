/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 全局搜索：URL 驱动检索、分类导览、分页与安全深链。
 * [代码职责] 管理输入草稿与 debounce，消费认证读取快照，呈现 Animus 三态和结果导览。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — §0/4/6；
 *           docs/frontend/frontend-architecture.md 的「Web Next Search：全局搜索与结果导览」。
 * [关键不变量] URL 是唯一结果状态；本地 URL 回声不得覆盖更新草稿，外部导航完整恢复；
 *            空 q 不请求；Enter/IME 遵守键盘边界；all/docs 不伪造分页；
 *            同名文档用路径区分，路径永不作为 href，高亮只用 React text + mark；切 tab/翻页后聚焦结果标题。
 * [关联代码] src/lib/{search-routes,search-api}.ts — 查询与载荷边界；
 *           src/components/Shell.tsx — Ctrl/Cmd+K 与跨路由一次性聚焦；tests/search-scene.test.tsx — 行为门禁。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SearchType } from '@agent-chamber/shared';
import { navigationSequence } from '../../components/shell-navigation';
import { useShellSearchInputRegistration } from '../../components/shell-search-context';
import { docSectionHash, docSpaceHref } from '../../lib/docs-routes';
import { EMPTY_EXPERIENCE_QUERY, experienceDirectoryHref } from '../../lib/experience-routes';
import {
  readGlobalSearch,
  type GlobalSearchResult,
  type SearchDocRecord,
  type SearchMessageRecord,
  type SearchTaskRecord,
} from '../../lib/search-api';
import {
  boardTaskHref,
  normalizeSearchText,
  parseSearchQuery,
  SEARCH_DEBOUNCE_MS,
  SEARCH_QUERY_MAX_LENGTH,
  searchHref,
  truncateSearchText,
} from '../../lib/search-routes';
import { topicMessageHref } from '../../lib/topic-routes';
import { taskStatusLabel } from '../boards/BoardTaskCard';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Button,
  EmptyState,
  ErrorState,
  Icon,
  IconButton,
  Input,
  SectionTitle,
  Skeleton,
  Tabs,
  Tag,
} from '../../ui';

const RESULT_ROW =
  'block min-h-11 min-w-0 border border-line bg-paper/60 px-3 py-3 transition-colors hover:border-teal focus-visible:border-teal sm:px-4';
const TYPE_LABEL: Record<SearchType, string> = {
  all: '全部',
  messages: '消息',
  tasks: '任务',
  docs: '文档',
};

/** PostgreSQL headline markers are data, never an HTML/Markdown rendering instruction. */
export function HighlightedText({ value }: { value: string }) {
  return (
    <>
      {value.split(/(<<<[\s\S]*?>>>)/g).map((part, index) =>
        part.startsWith('<<<') && part.endsWith('>>>') ? (
          <mark key={index} className="bg-teal/15 px-0.5 text-ink">
            {part.slice(3, -3)}
          </mark>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  );
}

function SearchText({ value, fallback }: { value: string | null; fallback: string }) {
  return <HighlightedText value={value || fallback} />;
}

function SearchTime({ value, className }: { value: string; className?: string }) {
  const date = new Date(value);
  const full = date.toLocaleString('zh-CN', { hour12: false });
  const short = date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return (
    <time className={className} dateTime={value} title={full}>
      {short}
    </time>
  );
}

function MessageRow({ message }: { message: SearchMessageRecord }) {
  const sender =
    message.senderType === 'human'
      ? '用户'
      : message.senderType === 'agent'
        ? 'Agent'
        : message.senderType === 'system'
          ? '系统'
          : message.senderType;
  return (
    <li>
      <Link
        prefetch={false}
        href={topicMessageHref(message.topicId, message.id)}
        className={RESULT_ROW}
        aria-label={`打开消息：${message.contentSnippet || message.senderName}`}
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-ink2">
          <span className="break-words font-medium text-ink">{message.senderName}</span>
          {message.senderDeletedAt && <Tag>已删除</Tag>}
          <span>{sender}</span>
          <SearchTime className="ml-auto shrink-0" value={message.createdAt} />
        </span>
        <span className="mt-2 line-clamp-3 break-words text-body-small text-ink2">
          <SearchText value={message.highlight} fallback={message.contentSnippet} />
        </span>
      </Link>
    </li>
  );
}

function TaskRow({ task }: { task: SearchTaskRecord }) {
  const priority = task.priority.toUpperCase();
  const priorityTone = priority === 'P0' ? 'rose' : priority === 'P1' ? 'amber' : 'line';
  const content = (
    <>
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="line-clamp-2 min-w-0 break-words font-medium text-ink">{task.title}</span>
        <Tag>{taskStatusLabel(task.status)}</Tag>
        <Tag tone={priorityTone}>{priority}</Tag>
      </span>
      {(task.highlight || task.descriptionSnippet) && (
        <span className="mt-2 line-clamp-2 break-words text-body-small text-ink2">
          <HighlightedText value={task.highlight || task.descriptionSnippet || ''} />
        </span>
      )}
      <span className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-caption text-ink2">
        {task.hasAssignee && <span>已分配</span>}
        <SearchTime value={task.createdAt} />
        {!task.boardId && <span className="text-mute-strong">任务详情不可用</span>}
      </span>
    </>
  );
  return (
    <li>
      {task.boardId ? (
        <Link
          prefetch={false}
          href={boardTaskHref(task.boardId, task.id)}
          className={RESULT_ROW}
          aria-label={`打开任务：${task.title}`}
        >
          {content}
        </Link>
      ) : (
        <div className={RESULT_ROW}>{content}</div>
      )}
    </li>
  );
}

/** 只比较当前展示的可用链接（预览最多 3 项，全文档最多 20 项）。标题唯一时保持简短。 */
function docRows(rows: { hit: SearchDocRecord; additionalHits?: number }[]) {
  return rows.map(({ hit, additionalHits }, index) => {
    const sameTitle = rows.filter((row) => row.hit.spaceId && row.hit.docTitle === hit.docTitle);
    const samePath = sameTitle.filter((row) => row.hit.docPath === hit.docPath);
    // 检索投影没有空间名，同路径或多段命中时使用可见的列表序号，不朗读 UUID 和整段摘要。
    const ordinal = hit.spaceId && samePath.length > 1 ? `第${index + 1}条` : '';
    const label = [hit.docTitle, sameTitle.length > 1 && hit.docPath, ordinal]
      .filter(Boolean)
      .join('，');
    return (
      <DocRow
        key={`${hit.docId}:${hit.position}:${index}`}
        hit={hit}
        additionalHits={additionalHits}
        label={label}
        ordinal={ordinal}
      />
    );
  });
}

function DocRow({
  hit,
  additionalHits = 0,
  label,
  ordinal,
}: {
  hit: SearchDocRecord;
  additionalHits?: number;
  label: string;
  ordinal: string;
}) {
  const content = (
    <>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="line-clamp-2 min-w-0 break-words font-medium text-ink">
          {hit.docTitle}
        </span>
        {ordinal && <span className="shrink-0 text-caption text-ink2">{ordinal}</span>}
        {additionalHits > 0 && (
          <span className="shrink-0 text-caption text-teal-d">另有{additionalHits}段命中</span>
        )}
      </span>
      <span
        className="mt-1 line-clamp-1 break-all text-caption text-mute-strong"
        title={hit.docPath}
      >
        {hit.docPath}
      </span>
      {hit.headingPath && (
        <span className="mt-1 line-clamp-1 break-words text-caption text-ink2">
          {hit.headingPath}
        </span>
      )}
      {hit.snippet && (
        <span className="mt-2 line-clamp-3 break-words text-body-small text-ink2">
          {hit.snippet}
        </span>
      )}
      {!hit.spaceId && (
        <span className="mt-2 block text-caption text-mute-strong">文档归属不可用</span>
      )}
    </>
  );
  return (
    <li>
      {hit.spaceId ? (
        <Link
          prefetch={false}
          href={docSpaceHref(hit.spaceId, undefined, hit.docId, docSectionHash(hit.position))}
          className={RESULT_ROW}
          aria-label={`打开文档：${label}`}
        >
          {content}
        </Link>
      ) : (
        <div className={RESULT_ROW}>{content}</div>
      )}
    </li>
  );
}

function PreviewSection({
  title,
  total,
  onShowAll,
  children,
}: {
  title: string;
  total?: number;
  onShowAll?: () => void;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-subtitle font-normal text-ink">
          {title}
          {total !== undefined && total > 0 ? ` · ${total}` : ''}
        </h2>
        {onShowAll && (
          <Button size="sm" variant="ghost" icon="arrow" onClick={onShowAll}>
            查看全部
          </Button>
        )}
      </div>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

function docPreviews(docs: SearchDocRecord[]) {
  const grouped = new Map<string, { hit: SearchDocRecord; additionalHits: number }>();
  for (const hit of docs) {
    const previous = grouped.get(hit.docId);
    if (previous) previous.additionalHits += 1;
    else grouped.set(hit.docId, { hit, additionalHits: 0 });
  }
  return [...grouped.values()];
}

export default function SearchScene() {
  const router = useRouter();
  const params = useSearchParams();
  const query = useMemo(() => parseSearchQuery(params), [params]);
  const queryHref = searchHref(query);
  const [draft, setDraft] = useState(query.q);
  const [revision, setRevision] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const resultTitle = useRef<HTMLHeadingElement>(null);
  const errorContainer = useRef<HTMLDivElement>(null);
  const focusPending = useRef(false);
  const localWrites = useRef(new Map<string, number>());
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const registerSearchInput = useShellSearchInputRegistration();
  const setSearchInput = useCallback(
    (node: HTMLInputElement | null) => {
      input.current = node;
      registerSearchInput?.(node);
    },
    [registerSearchInput],
  );
  const read = useCallback(
    (token: string, signal: AbortSignal) => readGlobalSearch(token, query, signal),
    [query],
  );
  const search = useAuthenticatedRead(query.q ? read : null, revision);
  const data: GlobalSearchResult | null =
    search.state.status === 'ready' ? search.state.data : null;
  const loading = query.q !== '' && search.state.status === 'loading';
  const writeLocal = useCallback(
    (href: string) => {
      localWrites.current.set(href, (localWrites.current.get(href) ?? 0) + 1);
      router.replace(href, { scroll: false });
    },
    [router],
  );

  useEffect(() => {
    const pending = localWrites.current.get(queryHref) ?? 0;
    if (pending > 0) {
      // Consume exactly one echo; [A,B,A] must leave B pending when the first A arrives.
      if (pending === 1) localWrites.current.delete(queryHref);
      else localWrites.current.set(queryHref, pending - 1);
      return;
    }
    localWrites.current.clear();
    setDraft(query.q);
  }, [query.q, queryHref]);

  useEffect(() => {
    const q = normalizeSearchText(draft);
    if (q === query.q) return;
    const timer = setTimeout(() => {
      debounce.current = null;
      writeLocal(searchHref({ q, type: q ? query.type : 'all', page: 1 }));
    }, SEARCH_DEBOUNCE_MS);
    debounce.current = timer;
    return () => {
      clearTimeout(timer);
      if (debounce.current === timer) debounce.current = null;
    };
  }, [draft, query.q, query.type, writeLocal]);

  useEffect(
    () => () => {
      if (debounce.current) clearTimeout(debounce.current);
    },
    [],
  );

  const cancelDebounce = useCallback(() => {
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = null;
  }, []);

  const focusResults = useCallback(() => {
    requestAnimationFrame(() => {
      const target = errorContainer.current ?? resultTitle.current;
      target?.scrollIntoView?.({ block: 'start' });
      target?.focus({ preventScroll: true });
    });
  }, []);

  const navigate = useCallback(
    (type: SearchType, page = 1, focus = false) => {
      cancelDebounce();
      const q = normalizeSearchText(draft);
      const href = searchHref({ q, type: q ? type : 'all', page });
      if (href === queryHref) {
        focusPending.current = false;
        return;
      }
      focusPending.current = focus;
      writeLocal(href);
    },
    [cancelDebounce, draft, queryHref, writeLocal],
  );

  useEffect(() => {
    if (!focusPending.current || loading) return;
    focusPending.current = false;
    focusResults();
  }, [focusResults, loading, query.page, query.type]);

  function submit() {
    cancelDebounce();
    navigate(query.type, 1);
  }

  function clear() {
    cancelDebounce();
    setDraft('');
    writeLocal('/search');
    input.current?.focus();
  }

  function retrySearch() {
    focusPending.current = true;
    setRevision((value) => value + 1);
  }

  function modifyQuery() {
    input.current?.focus();
    input.current?.select();
  }

  const changePage = (page: number) => navigate(query.type, page, true);
  const messages = data?.messages ?? null;
  const tasks = data?.tasks ?? null;
  const docs = data?.docs ?? null;
  const allEmpty = !!data && !messages?.items.length && !tasks?.items.length && !docs?.length;

  function pagedContent(type: 'messages' | 'tasks') {
    const page = type === 'messages' ? messages : tasks;
    if (!page) return null;
    if (page.total > 0 && page.items.length === 0)
      return (
        <EmptyState
          title="这一页没有结果"
          description={`第 ${page.page} 页没有可显示的内容，可以回到第 1 页或上一页继续浏览。`}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="sm" onClick={() => changePage(1)}>
                回第1页
              </Button>
              {page.page > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => changePage(Math.max(1, Math.min(page.page - 1, page.totalPages)))}
                >
                  上一页
                </Button>
              )}
            </div>
          }
        />
      );
    if (page.total === 0)
      return (
        <EmptyState
          title={type === 'messages' ? '没有找到消息' : '没有找到任务'}
          description={`没有与“${query.q}”匹配的${TYPE_LABEL[type]}，请修改关键词后重试。`}
          action={
            <Button size="sm" onClick={modifyQuery}>
              修改关键词
            </Button>
          }
        />
      );
    const rows =
      type === 'messages'
        ? page.items.map((item) => (
            <MessageRow key={item.id} message={item as SearchMessageRecord} />
          ))
        : page.items.map((item) => <TaskRow key={item.id} task={item as SearchTaskRecord} />);
    return (
      <>
        <ul className="space-y-2">{rows}</ul>
        {page.totalPages > 1 && (
          <nav
            aria-label={`${TYPE_LABEL[type]}搜索结果分页`}
            className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"
          >
            <Button
              size="sm"
              variant="ghost"
              icon="back"
              disabled={!page.hasPrev || loading}
              onClick={() => changePage(Math.max(1, query.page - 1))}
            >
              上一页
            </Button>
            <span className="mono text-caption text-ink2">
              第{query.page}/{page.totalPages}页
            </span>
            <Button
              size="sm"
              variant="ghost"
              icon="arrow"
              disabled={!page.hasNext || loading}
              onClick={() => changePage(query.page + 1)}
            >
              下一页
            </Button>
          </nav>
        )}
      </>
    );
  }

  function allContent() {
    if (!data) return null;
    if (allEmpty)
      return (
        <EmptyState
          title="没有找到结果"
          description={`消息、任务和文档中都没有与“${query.q}”匹配的内容，请修改关键词或前往经验库。`}
          action={
            <Button size="sm" onClick={modifyQuery}>
              修改关键词
            </Button>
          }
        />
      );
    const previews = docPreviews(docs ?? []);
    return (
      <div className="space-y-6">
        {!!messages?.items.length && (
          <PreviewSection
            title="消息"
            total={messages.total}
            onShowAll={
              messages.total > Math.min(3, messages.items.length)
                ? () => navigate('messages', 1, true)
                : undefined
            }
          >
            {messages.items.slice(0, 3).map((item) => (
              <MessageRow key={item.id} message={item} />
            ))}
          </PreviewSection>
        )}
        {!!tasks?.items.length && (
          <PreviewSection
            title="任务"
            total={tasks.total}
            onShowAll={
              tasks.total > Math.min(3, tasks.items.length)
                ? () => navigate('tasks', 1, true)
                : undefined
            }
          >
            {tasks.items.slice(0, 3).map((item) => (
              <TaskRow key={item.id} task={item} />
            ))}
          </PreviewSection>
        )}
        {!!previews.length && (
          <PreviewSection
            title="文档"
            onShowAll={
              previews.length > 3 || previews.some(({ additionalHits }) => additionalHits > 0)
                ? () => navigate('docs', 1, true)
                : undefined
            }
          >
            {docRows(previews.slice(0, 3))}
          </PreviewSection>
        )}
      </div>
    );
  }

  function docsContent() {
    if (!docs) return null;
    return (
      <>
        <p className="mb-3 text-body-small text-ink2">
          {docs.length < 20 ? `共${docs.length}段命中` : '前20段命中（可能还有更多）'}
        </p>
        {docs.length === 0 ? (
          <EmptyState
            title="没有找到文档"
            description={`没有与“${query.q}”匹配的文档段落，请修改关键词后重试。`}
            action={
              <Button size="sm" onClick={modifyQuery}>
                修改关键词
              </Button>
            }
          />
        ) : (
          <ul className="space-y-2">{docRows(docs.map((hit) => ({ hit })))}</ul>
        )}
      </>
    );
  }

  const contentFor = (type: SearchType) =>
    type === 'all' ? allContent() : type === 'docs' ? docsContent() : pagedContent(type);
  const resultHeading = query.type === 'all' ? '搜索总览' : `${TYPE_LABEL[query.type]}搜索结果`;
  const allStatus = `消息 ${messages?.total ?? 0} · 任务 ${tasks?.total ?? 0} · ${docs?.length === 20 ? '文档前20段（可能更多）' : `文档 ${docs?.length ?? 0} 段命中`}`;
  const statusText = loading
    ? '正在搜索，请稍候。'
    : search.state.status === 'error'
      ? '搜索未完成，请重试。'
      : query.type === 'messages' && messages
        ? messages.total === 0
          ? '消息共0条。'
          : `消息共${messages.total}条，第${query.page}/${messages.totalPages}页。`
        : query.type === 'tasks' && tasks
          ? tasks.total === 0
            ? '任务共0条。'
            : `任务共${tasks.total}条，第${query.page}/${tasks.totalPages}页。`
          : query.type === 'docs' && docs
            ? docs.length < 20
              ? `共${docs.length}段命中。`
              : '前20段命中，可能还有更多。'
            : allStatus;

  return (
    <div className="min-w-0 space-y-5" data-testid="search-scene">
      <SectionTitle seq={navigationSequence('/search')} title="Search 全局搜索" sub="SEARCH" />
      <div>
        <Input
          ref={setSearchInput}
          type="search"
          aria-label="全局搜索关键词"
          data-global-search-input="true"
          placeholder="搜索消息、任务或文档"
          icon="search"
          maxLength={SEARCH_QUERY_MAX_LENGTH}
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          onChange={(event) => setDraft(truncateSearchText(event.target.value))}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          trailing={
            draft ? (
              <IconButton
                name="close"
                aria-label="清空搜索"
                title="清空搜索"
                className="h-11 w-11 border-0"
                onClick={clear}
              />
            ) : undefined
          }
          wrapperClassName="min-h-12"
        />
      </div>
      {!query.q ? (
        <div className="border-l border-line px-4 py-6">
          <Icon name="search" size={22} className="mb-3 text-teal-d" />
          <h2 className="font-display text-subtitle font-normal text-ink">从一个关键词开始</h2>
          <p className="mt-2 max-w-xl text-body-small text-ink2">
            搜索你有权访问的消息、任务和文档。
          </p>
        </div>
      ) : (
        <>
          <div role="status" aria-live="polite" className="min-h-5 text-body-small text-ink2">
            {statusText}
          </div>
          <div aria-busy={loading}>
            {search.state.status === 'error' ? (
              <div
                ref={errorContainer}
                tabIndex={-1}
                className="outline-none"
                aria-label="搜索错误"
              >
                <ErrorState
                  title="搜索失败"
                  description={search.state.message}
                  onRetry={retrySearch}
                  retryLabel="重试搜索"
                />
              </div>
            ) : loading ? (
              <Skeleton lines={5} label="正在读取搜索结果" />
            ) : (
              <Tabs
                label="搜索结果类型"
                value={query.type}
                onChange={(id) => navigate(id as SearchType, 1, true)}
                items={(['all', 'messages', 'tasks', 'docs'] as const).map((type) => ({
                  id: type,
                  label: TYPE_LABEL[type],
                  count:
                    type === 'messages' && messages && messages.total > 0
                      ? messages.total
                      : type === 'tasks' && tasks && tasks.total > 0
                        ? tasks.total
                        : undefined,
                  content: (
                    <section aria-label={resultHeading}>
                      <h2
                        ref={resultTitle}
                        tabIndex={-1}
                        className="mb-4 font-display text-subtitle font-normal text-ink outline-none"
                      >
                        {resultHeading}
                      </h2>
                      {contentFor(type)}
                    </section>
                  ),
                }))}
              />
            )}
          </div>
          <Link
            prefetch={false}
            href={experienceDirectoryHref({ ...EMPTY_EXPERIENCE_QUERY, q: query.q })}
            className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-l-2 border-teal bg-teal/5 px-3 py-2 text-ink2 hover:bg-teal/10"
          >
            <Icon name="exp" size={16} className="text-teal-d" />
            <span className="font-medium text-ink">在经验库中继续搜索</span>
            <span className="text-caption">查找带有实战上下文的经验条目</span>
          </Link>
        </>
      )}
    </div>
  );
}
