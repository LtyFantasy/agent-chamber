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

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../../components/auth/AuthProvider';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import { readTopicList, readTopicUnread } from '../../lib/topics-api';
import { topicDetailHref, topicDirectoryHref, type TopicDirectoryQuery } from '../../lib/topic-routes';
import { Button, EmptyState, ErrorState, FilterGroup, Input, Loading, Panel, SectionTitle, useToast } from '../../ui';
import { TopicCard, UnreadTopicCard } from './topic-cards';
import CreateTopicDialog from './CreateTopicDialog';

const unreadLimit = 50;

export default function TopicsScene({ query }: { query: TopicDirectoryQuery }) {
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
    toast('话题已创建', 'success');
    router.push(topicDetailHref(id, query));
  }

  const clearSearch = <Button size="sm" onClick={() => navigate({ view, q: '', page: 1 })}>清除搜索</Button>;
  const directory = listing.state.status === 'ready' ? listing.state.data : undefined;
  const unreadMatches = unreadItems?.filter((topic) => topic.topicName.toLocaleLowerCase().includes(q.toLocaleLowerCase()));

  return (
    <section className="space-y-5">
      <SectionTitle
        seq="Topics"
        title="Topics 协作频道"
        right={<Button variant="dark" icon="plus" disabled={!userId} onClick={() => setCreateOwner(userId)}>新建 Topic</Button>}
      />
      <div ref={listTop} className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <FilterGroup
          label="频道范围"
          value={view}
          items={[
            { id: 'all', label: '全部' },
            { id: 'mine', label: '我参与的' },
            { id: 'unread', label: '未读', count: unreadItems && unreadItems.length < unreadLimit ? unreadItems.length : undefined },
          ]}
          onChange={changeView}
        />
        <form role="search" className="flex w-full gap-2 sm:w-auto" onSubmit={submitSearch}>
          <Input
            wrapperClassName="min-w-0 flex-1 sm:w-56"
            type="search"
            icon="search"
            aria-label="搜索话题"
            value={search}
            maxLength={200}
            placeholder={unreadView ? '搜索未读话题标题' : '搜索标题或描述'}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Button type="submit" size="sm" className="shrink-0">搜索</Button>
        </form>
      </div>

      {!unreadView && unread.state.status === 'error' && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 border border-line bg-paper/70 px-4 py-2 text-body-small">
          <span>未读数暂不可用。</span>
          <Button size="sm" variant="ghost" onClick={unread.retry}>重新读取未读</Button>
        </div>
      )}

      {unreadView ? (
        <section aria-label="未读话题" className="space-y-4">
          {unread.state.status === 'loading' && <Panel><Loading label="正在读取未读频道" /></Panel>}
          {unread.state.status === 'error' && <ErrorState title="未读频道暂不可用" description={unread.state.message} onRetry={unread.retry} />}
          {unreadItems?.length === unreadLimit && <p className="text-body-small text-ink2">最多显示 50 个未读话题。</p>}
          {unreadMatches?.length === 0 && (
            <EmptyState
              title={q ? '没有匹配的未读频道' : '没有未读频道'}
              description={q ? '可清除搜索，查看当前有未读消息的频道。' : '可以回到目录查看其他频道。'}
              action={q ? clearSearch : <Button size="sm" onClick={() => changeView('all')}>查看全部频道</Button>}
            />
          )}
          {!!unreadMatches?.length && (
            <ul className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {unreadMatches.map((topic) => <li key={topic.topicId} className="min-w-0"><UnreadTopicCard topic={topic} query={query} /></li>)}
            </ul>
          )}
        </section>
      ) : (
        <section aria-label="频道目录" className="space-y-4">
          {listing.state.status === 'loading' && <Panel><Loading label="正在读取频道目录" /></Panel>}
          {listing.state.status === 'error' && <ErrorState title="频道目录暂不可用" description={listing.state.message} onRetry={listing.retry} />}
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
                  title={directory.total > 0 ? '本页没有频道' : q ? '没有匹配的频道' : mine ? '尚未参与频道' : '还没有频道'}
                  description={directory.total > 0 ? '可以回到第一页，查看当前结果。' : q ? '试试更短的关键词，或清除搜索。' : '可查看其他频道或创建新话题。'}
                  action={directory.total > 0 ? <Button size="sm" onClick={() => navigate({ view, q, page: 1 })}>返回第一页</Button> : q ? clearSearch : mine ? (
                    <Button size="sm" onClick={() => changeView('all')}>查看全部频道</Button>
                  ) : undefined}
                />
              )}
              {(directory.total > 0 || page > 1) && (
                <nav aria-label="目录分页" className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                  <span className="mono text-caption text-ink2" role="status">
                    {directory.total} 个频道{directory.totalPages > 0 && ` · 第 ${directory.page} / ${directory.totalPages} 页`}
                  </span>
                  <div className="flex gap-2">
                    <Button size="sm" disabled={!directory.hasPrev} onClick={() => navigate({ view, q, page: page - 1 }, true)}>上一页</Button>
                    <Button size="sm" disabled={!directory.hasNext} onClick={() => navigate({ view, q, page: page + 1 }, true)}>下一页</Button>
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
