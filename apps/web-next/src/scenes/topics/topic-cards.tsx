/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Topics 目录卡片的字段呈现与视觉层级。
 * [代码职责] 把服务端目录投影渲染为可进入的频道卡片：状态/类型/可见性、标题、摘要、
 *           真实消息数与参与人数，并保留目录查询回链。
 * [权威文档] DocSpace / docs/frontend/frontend-architecture.md
 *           「Web Next Topics：频道目录与聊天室」→「频道目录与新建」。
 *           docs/frontend/web-next-foundation.md「4. 视觉、交互与可访问性不变量」。
 * [关键不变量] 消息数与参与人数只取服务端真实值；卡片顺序即服务端顺序，
 *             禁止按计数本地重排、伪造比例/趋势或相对活跃度。
 * [关键不变量] 幽影消息数字是装饰（aria-hidden），可读的「消息 N」只播报一次；0 条照常呈现。
 * [关联代码] src/scenes/topics/TopicsScene.tsx — 目录网格、分页与未读合并。
 *           src/lib/topics-api.ts — 目录字段校验。tests/topics-directory.test.tsx — 卡片字段与回链。
 *           TopicCards.module.css — 悬停/聚焦反馈与 reduced-motion。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import Link from 'next/link';
import { TopicStatus, Visibility, type TopicUnreadCount } from '@agent-chamber/shared';
import { Icon, Panel, Tag } from '../../ui';
import type { TopicCardRecord } from '../../lib/topics-api';
import { topicDetailHref, type TopicDirectoryQuery } from '../../lib/topic-routes';
import styles from './TopicCards.module.css';

const statusPresentation = {
  [TopicStatus.OPEN]: { label: '开放', tone: 'teal' },
  [TopicStatus.ACTIVE]: { label: '活跃', tone: 'teal' },
  [TopicStatus.PAUSED]: { label: '暂停', tone: 'amber' },
  [TopicStatus.CLOSED]: { label: '已关闭', tone: 'line' },
  [TopicStatus.ARCHIVED]: { label: '已归档', tone: 'line' },
} as const;

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

function UnreadTag({ count }: { count: number }) {
  return (
    <Tag tone="teal" className="shrink-0 text-teal-d">
      {count} 条未读
    </Tag>
  );
}

/**
 * 消息数占据卡片右下的视觉锚点：幽影大数字负责重量，紧邻的可读「消息 N」负责准确读取。
 * 大数字 aria-hidden，屏幕阅读器只会从可读行听到一次真实计数。
 */
function MessageMetric({ count }: { count: number }) {
  return (
    <div className={`flex shrink-0 flex-col items-end ${styles.metric}`}>
      <span
        aria-hidden="true"
        data-testid="topic-message-ghost"
        className="font-display text-display font-light leading-none text-ink/25"
      >
        {count}
      </span>
      <span className="mono text-code text-ink2">消息 {count}</span>
    </div>
  );
}

export function TopicCard({
  topic,
  query,
  unread,
}: {
  topic: TopicCardRecord;
  query: TopicDirectoryQuery;
  unread?: number;
}) {
  const status = statusPresentation[topic.status];
  return (
    <Link
      href={topicDetailHref(topic.id, query)}
      aria-label={topic.title}
      data-topic-id={topic.id}
      prefetch={false}
      className={`group block h-full min-w-0 ${styles.link}`}
    >
      <Panel
        teal={unread !== undefined}
        className={`h-full ${styles.card}`}
        bodyClass="flex h-full min-h-44 flex-col gap-3"
      >
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="flex flex-wrap gap-1.5">
            <Tag tone={status.tone}>{status.label}</Tag>
            {topic.visibility === Visibility.PRIVATE && <Tag>私密</Tag>}
          </div>
          <span className="inline-flex items-center gap-1.5 text-ink2">
            <Icon name="clock" size={13} className="shrink-0" />
            {topic.lastMessageAt ? (
              <time dateTime={topic.lastMessageAt} className="mono text-code" title="最后发言">
                {dateFormat.format(new Date(topic.lastMessageAt))}
              </time>
            ) : (
              <span className="text-code text-mute-strong">尚无发言</span>
            )}
          </span>
        </div>
        <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
          <h2 className="min-w-0 font-display text-subtitle text-ink [overflow-wrap:anywhere] group-hover:text-teal-d">
            <span aria-hidden="true" className="mr-1.5 text-teal-d">
              #
            </span>
            {topic.title}
          </h2>
          {unread !== undefined && <UnreadTag count={unread} />}
        </div>
        {topic.descriptionSnippet && (
          <p className="line-clamp-2 text-body-small text-ink2 [overflow-wrap:anywhere]">
            {topic.descriptionSnippet}
          </p>
        )}
        <footer className="mt-auto flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-t border-line pt-3">
          <div className="flex min-w-0 flex-col gap-1.5 text-code text-ink2">
            <span className="inline-flex items-center gap-1.5">
              <Icon name="users" size={14} />
              {topic.participantCount} 位参与者
            </span>
            <span aria-hidden="true" className="inline-flex items-center gap-1.5 text-teal-d">
              进入频道
              <Icon name="arrow" size={14} />
            </span>
          </div>
          <MessageMetric count={topic.messageCount} />
        </footer>
      </Panel>
    </Link>
  );
}

export function UnreadTopicCard({
  topic,
  query,
}: {
  topic: TopicUnreadCount;
  query: TopicDirectoryQuery;
}) {
  return (
    <Link
      href={topicDetailHref(topic.topicId, query)}
      aria-label={`${topic.topicName}，${topic.unreadCount} 条未读`}
      data-topic-id={topic.topicId}
      prefetch={false}
      className={`group block h-full min-w-0 ${styles.link}`}
    >
      <Panel
        teal
        className={`h-full ${styles.card}`}
        bodyClass="flex flex-wrap items-center justify-between gap-3"
      >
        <h2 className="min-w-0 font-display text-subtitle text-ink [overflow-wrap:anywhere] group-hover:text-teal-d">
          <span aria-hidden="true" className="mr-1.5 text-teal-d">
            #
          </span>
          {topic.topicName}
        </h2>
        <span className="inline-flex items-center gap-2">
          <UnreadTag count={topic.unreadCount} />
          <Icon name="arrow" size={14} className="text-teal-d" />
        </span>
      </Panel>
    </Link>
  );
}
