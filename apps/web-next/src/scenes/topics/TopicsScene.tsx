/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 频道目录的搜索、筛选、分页与创建。
 * [代码职责] 连接目录与未读读取，维护搜索交互与创建对话框。业务数据经 topics-api。
 * [权威文档] DocSpace / docs/frontend/frontend-architecture.md
 *           「Web Next Topics：频道目录与聊天室」→「频道目录与新建」。
 * [关键不变量] 目录 URL 保存范围、搜索与页码。未读来源与当前目录页独立，缺失的未读数不当作零。
 * [关联代码] src/lib/topic-routes.ts — 目录恢复参数，tests/topics-directory.test.tsx — 搜索、未读、创建重试。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
'use client';

import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../../components/auth/AuthProvider';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { readTopicList, readTopicUnread } from '../../lib/topics-api';
import { topicDetailHref, topicDirectoryHref, type TopicDirectoryQuery } from '../../lib/topic-routes';
import { Button, EmptyState, ErrorState, FilterGroup, Input, Loading, Panel, PageHeader, useToast } from '../../ui';
import { TopicCard, UnreadTopicCard } from './topic-cards';
import CreateTopicDialog from './CreateTopicDialog';

const unreadLimit = 50;

export default function TopicsScene({ query }: { query: TopicDirectoryQuery }) {
  const tr = useUiText();
  const router = useRouter();
  const { status, user } = useAuth();
  const { toast } = useToast();
  const [search, setSearch] = useState(query.q);
  const [createOwner, setCreateOwner] = useState<string>();
  const listTop = useRef<HTMLDivElement>(null);
  const { view, q, page } = query;
  const unreadView = view === 'unread';
  const mine = view === 'mine';
  const readPage = useCallback(
    (token: string, signal: AbortSignal) => readTopicList(token, { mine, q, page }, signal),
    [mine, q, page],
  );
  const listing = useAuthenticatedRead(unreadView ? null : readPage);
  const unread = useAuthenticatedRead(readTopicUnread);
  const unreadItems = unread.state.status === 'ready' ? unread.state.data : undefined;
  const unreadByTopic = new Map(unreadItems?.map((topic) => [topic.topicId, topic.unreadCount]));
  const userId = status === 'authenticated' ? user?.id : undefined;

  // 浏览器返回或目录深链接改变已提交的关键词时，搜索框恢复该次查询。
  useEffect(() => setSearch(q), [q]);

  function navigate(next: TopicDirectoryQuery, scrollToList = false) {
    const href = topicDirectoryHref(next);
    if (href === topicDirectoryHref(query)) return;
    router.push(href, { scroll: false });
    if (scrollToList) listTop.current?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const term = search.trim();
    if (term !== q) navigate({ view, q: term, page: 1 });
  }

  function changeView(next: string) {
    if ((next === 'all' || next === 'mine' || next === 'unread') && next !== view) {
      navigate({ view: next, q, page: 1 });
    }
  }

  function created(id: string) {
    setCreateOwner(undefined);
    toast(tr('topics.topicCreated'), 'success');
    router.push(topicDetailHref(id, query));
  }

  const clearSearch = <Button size="sm" onClick={() => navigate({ view, q: '', page: 1 })}>{tr('topics.clearSearch')}</Button>;
  const directory = listing.state.status === 'ready' ? listing.state.data : undefined;
  const unreadMatches = unreadItems?.filter((topic) => topic.topicName.toLocaleLowerCase().includes(q.toLocaleLowerCase()));

  return (
    <section className="space-y-3">
      <div ref={listTop}>
        <PageHeader
          title={tr('nav.chat')}
          right={<>
            <FilterGroup
              label={tr('topics.channelScope')}
              value={view}
              items={[
                { id: 'all', label: tr('common.all') },
                { id: 'mine', label: tr('topics.joined') },
                { id: 'unread', label: tr('topics.unread'), count: unreadItems && unreadItems.length < unreadLimit ? unreadItems.length : undefined },
              ]}
              onChange={changeView}
            />
            <form role="search" className="flex min-w-0 flex-auto items-center gap-2 max-sm:basis-44 sm:flex-none" onSubmit={submitSearch}>
              <Input
                wrapperClassName="min-w-0 flex-1 sm:w-48 sm:flex-none"
                type="search"
                icon="search"
                aria-label={tr('topics.searchTopics')}
                value={search}
                maxLength={200}
                placeholder={unreadView ? tr('topics.searchUnreadTitles') : tr('common.searchDetails')}
                onChange={(event) => setSearch(event.target.value)}
              />
              <Button type="submit" size="sm" className="shrink-0">{tr('common.searchAction')}</Button>
            </form>
            <Button size="sm" variant="primary" icon="plus" disabled={!userId} onClick={() => setCreateOwner(userId)}>{tr('topics.createTitle')}</Button>
          </>}
        />
      </div>

      {!unreadView && unread.state.status === 'error' && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 border border-line bg-paper/70 px-4 py-2 text-body-small">
          <span>{tr('topics.unreadCountUnavailable')}</span>
          <Button size="sm" variant="ghost" onClick={unread.retry}>{tr('topics.reloadUnread')}</Button>
        </div>
      )}

      {unreadView ? (
        <section aria-label={tr('topics.unreadTopics')} className="space-y-4">
          {unread.state.status === 'loading' && <Panel><Loading label={tr('topics.loadingUnreadChannels')} /></Panel>}
          {unread.state.status === 'error' && <ErrorState title={tr('topics.unreadUnavailable')} description={unread.state.message} onRetry={unread.retry} />}
          {unreadItems?.length === unreadLimit && <p className="text-body-small text-ink2">{tr('topics.unreadLimit')}</p>}
          {unreadMatches?.length === 0 && (
            <EmptyState
              title={q ? tr('topics.noMatchingUnread') : tr('topics.noUnread')}
              description={q ? tr('topics.clearToViewUnread') : tr('topics.browseOtherChannels')}
              action={q ? clearSearch : <Button size="sm" onClick={() => changeView('all')}>{tr('topics.viewAllChannels')}</Button>}
            />
          )}
          {!!unreadMatches?.length && (
            <ul className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {unreadMatches.map((topic) => <li key={topic.topicId} className="min-w-0"><UnreadTopicCard topic={topic} query={query} /></li>)}
            </ul>
          )}
        </section>
      ) : (
        <section aria-label={tr('topics.channelDirectory')} className="space-y-4">
          {listing.state.status === 'loading' && <Panel><Loading label={tr('topics.loadingDirectory')} /></Panel>}
          {listing.state.status === 'error' && <ErrorState title={tr('topics.directoryUnavailable')} description={listing.state.message} onRetry={listing.retry} />}
          {directory && (
            <>
              {directory.items.length > 0 ? (
                <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 2xl:grid-cols-3">
                  {directory.items.map((topic) => (
                    <li key={topic.id} className="min-w-0">
                      <TopicCard topic={topic} query={query} unread={unreadByTopic.get(topic.id)} />
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  title={directory.total > 0 ? tr('topics.emptyPage') : q ? tr('topics.noMatchingChannels') : mine ? tr('topics.noneJoined') : tr('topics.noChannels')}
                  description={directory.total > 0 ? tr('topics.firstPageHint') : q ? tr('topics.shorterSearchHint') : tr('topics.browseOrCreate')}
                  action={directory.total > 0 ? <Button size="sm" onClick={() => navigate({ view, q, page: 1 })}>{tr('common.firstPage')}</Button> : q ? clearSearch : mine ? (
                    <Button size="sm" onClick={() => changeView('all')}>{tr('topics.viewAllChannels')}</Button>
                  ) : undefined}
                />
              )}
              {(directory.total > 0 || page > 1) && (
                <nav aria-label={tr('topics.directoryPagination')} className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                  <span className="mono text-caption text-ink2" role="status">
                    {tr('topics.channelCount', { value: directory.total, value2: directory.totalPages > 0 && tr('topics.pageRange', { value: directory.page, value2: directory.totalPages }) })}
                  </span>
                  <div className="flex gap-2">
                    <Button size="sm" disabled={!directory.hasPrev} onClick={() => navigate({ view, q, page: page - 1 }, true)}>{tr('common.previous')}</Button>
                    <Button size="sm" disabled={!directory.hasNext} onClick={() => navigate({ view, q, page: page + 1 }, true)}>{tr('common.next')}</Button>
                  </div>
                </nav>
              )}
            </>
          )}
        </section>
      )}
      {userId && createOwner === userId && (
        <CreateTopicDialog key={userId} onClose={() => setCreateOwner(undefined)} onCreated={created} />
      )}
    </section>
  );
}
