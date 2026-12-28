/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Overview 的区块级呈现：主舞台（四域标注）、右侧占比栏、分析带（Board 进度 + 三个抽样面板，
 *            排行与活跃榜带相对条形）、状态面板。
 *            总量不再单独占一排 KPI 卡：四张卡的数据全部在主舞台标注里，唯一不重复的「人均消息」
 *            并入舞台右上角的 MESSAGES / BOARDS 行，避免同页重复呈现同一组数字。
 * [代码职责] 只接收 PlatformSnapshot / OverviewIndicator 并渲染；不取数、不发请求、不持有业务状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §0/§2/§4/§6；
 *           指标口径见 src/lib/overview-metrics.ts；取数状态机见 src/lib/use-platform-data.ts。
 * [关键不变量] ① 任何数字只来自 indicators 或 snapshot，并带 data-provenance；
 *            ② 列表端点失败（null）显示显式失败行，空数组（[]）才显示空态——两者不得混同；
 *            ③ 没有时间序列数据，因此不画面积图/ sparkline / 环比 delta，用真实占比与计数替代；
 *            ④ 装饰性网格（MeshScene）不承载指标，所有标注为绝对定位 HTML 且逐条自带出处；
 *            ⑤ 排行/活跃榜/最近话题整行是对应详情的真实链接（`/users?entity=` / `/topics/:id`），
 *              链接内保留原有 Avatar/Progress/Tag 与 data-provenance，不新增请求、不嵌套 button/a。
 * [关联代码] src/scenes/overview/OverviewScene.tsx — 状态分派；src/scenes/overview/metric.tsx — 数字与出处；
 *            src/lib/{entity-routes,topic-routes}.ts — 行链接目标；tests/overview.test.tsx — 三态、出处与链接断言。
 * [修改检查]
 *   □ 新增区块是否只消费 indicators/snapshot，没有引入任何模拟数字
 *   □ 是否仍区分「未取到」与「0 条」
 * =============================================================================
 */
import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import type { AgentActivity, AgentLeaderboardItem, TopicStatus } from '@agent-chamber/shared';
import { Avatar, Divider, EmptyState, Kv, Panel, Progress, Ring, Tag } from '../../ui';
import MeshScene, { type MeshCallout } from '../../ui/MeshScene';
import type { DashboardRecentTopic } from '../../lib/platform-api';
import { entityDetailHref } from '../../lib/entity-routes';
import { topicDetailHref } from '../../lib/topic-routes';
import type {
  EndpointFailure,
  PlatformFailureKind,
  PlatformSnapshot,
} from '../../lib/use-platform-data';
import {
  IndicatorValue,
  MetricReadout,
  ProvenanceNote,
  UnavailableRows,
  formatTimestamp,
  indicatorValue,
} from './metric';
import type { OverviewIndicator } from '../../lib/overview-metrics';

/** 失败条目的一行事实描述（kind/status 都来自失败对象本身，不猜原因）。 */
function failureDetail(failure: EndpointFailure | undefined): string {
  if (!failure) return uiText('overview.unknownFailure');
  return failure.status === undefined ? failure.kind : `${failure.kind} · HTTP ${failure.status}`;
}

function failureOf(
  failures: readonly EndpointFailure[],
  endpoint: PlatformFailureKind | string,
): EndpointFailure | undefined {
  return failures.find((failure) => failure.endpoint === endpoint);
}

/** 话题状态的中文标签；只做展示映射，不改变后端状态值域。 */
const TOPIC_STATUS_LABEL: Record<TopicStatus, string> = {
  get open() {
    return uiText('common.open');
  },
  get active() {
    return uiText('common.activeStatus');
  },
  get paused() {
    return uiText('common.paused');
  },
  get closed() {
    return uiText('common.closed');
  },
  get archived() {
    return uiText('common.archived');
  },
} as Record<TopicStatus, string>;

const TOPIC_STATUS_TONE: Record<TopicStatus, 'line' | 'teal' | 'amber'> = {
  open: 'teal',
  active: 'teal',
  paused: 'amber',
  closed: 'line',
  archived: 'line',
} as Record<TopicStatus, 'line' | 'teal' | 'amber'>;

/** 页面标题右侧的快照标注：取 activity 端点的真实 lastActiveAt 最大值，不是请求时间。 */
export function SnapshotStamp({ snapshot }: { snapshot: PlatformSnapshot }) {
  const tr = useUiText();
  const latest =
    snapshot.agentActivity?.reduce<string | null>((current, item) => {
      if (!current) return item.lastActiveAt;
      return Date.parse(item.lastActiveAt) > Date.parse(current) ? item.lastActiveAt : current;
    }, null) ?? null;
  const formatted = formatTimestamp(latest);
  return (
    <div
      className="flex flex-wrap items-baseline justify-end gap-x-2 text-caption text-mute"
      title={tr('overview.activityTimeHelp')}
    >
      <div className="label text-step-9-5 text-mute">{tr('overview.latestActivity')}</div>
      {formatted ? (
        <div
          data-metric="agent-activity-latest"
          data-provenance="real"
          data-source="max(agentActivity[].lastActiveAt)"
          title={tr('overview.latestField')}
          className="mono text-code text-ink2"
        >
          {formatted}
        </div>
      ) : (
        <div className="mono text-code text-mute">
          {snapshot.agentActivity === null
            ? tr('overview.activityUnavailable')
            : tr('overview.noActivityTime')}
        </div>
      )}
      <span className="sr-only">{tr('overview.activityTimeHelp')}</span>
    </div>
  );
}

/**
 * 主舞台：顶点锚定的分析框。每条标注钉在标本的真实几何顶点上，
 * 四张卡片固定顺序。mesh-interlock 每帧投影各框架上的真实顶点，只更新折线和标记。
 */
function StageCallout({
  active,
  title,
  valueId,
  indicators,
  footer,
}: {
  active: boolean;
  title: string;
  valueId: string;
  indicators: readonly OverviewIndicator[];
  footer: ReactNode;
}) {
  return (
    <div
      className={`panel px-3 py-2 w-full transition-colors duration-200 ${active ? 'border-teal' : ''}`}
    >
      <div className="label text-step-9 text-mute">{title}</div>
      <div className="mono text-step-18 leading-none mt-1">
        <IndicatorValue indicators={indicators} id={valueId} />
      </div>
      <div className="mono text-step-8-5 text-ink2 mt-1 truncate">{footer}</div>
    </div>
  );
}

export function OverviewStage({
  indicators,
  snapshot,
}: {
  indicators: readonly OverviewIndicator[];
  snapshot: PlatformSnapshot;
}) {
  const tr = useUiText();
  const [active, setActive] = useState<number | null>(null);
  const callouts: MeshCallout[] = [
    {
      label: tr('overview.agents'),
      sub: '',
      anchor: [-1, 1, 0],
      side: 'left',
      content: (
        <StageCallout
          active={active === 0}
          title={tr('overview.agents')}
          valueId="total-agents"
          indicators={indicators}
          footer={
            <>
              {tr('overview.enabled')} <IndicatorValue indicators={indicators} id="active-agents" />
            </>
          }
        />
      ),
    },
    {
      label: tr('overview.topics'),
      sub: '',
      anchor: [-1, -0.9, 0],
      side: 'left',
      content: (
        <StageCallout
          active={active === 1}
          title={tr('overview.topics')}
          valueId="total-topics"
          indicators={indicators}
          footer={
            <>
              {tr('common.activeStatus')}{' '}
              <IndicatorValue indicators={indicators} id="active-topics" />
            </>
          }
        />
      ),
    },
    {
      label: tr('overview.tasks'),
      sub: '',
      anchor: [1, 1, 0],
      side: 'right',
      content: (
        <StageCallout
          active={active === 2}
          title={tr('overview.tasks')}
          valueId="total-tasks"
          indicators={indicators}
          footer={
            <>
              {tr('common.finish')} <IndicatorValue indicators={indicators} id="completed-tasks" />
            </>
          }
        />
      ),
    },
    {
      label: tr('overview.docs'),
      sub: '',
      anchor: [1, -0.9, 0],
      side: 'right',
      content: (
        <StageCallout
          active={active === 3}
          title={tr('overview.documents')}
          valueId="doc-count"
          indicators={indicators}
          footer={
            <>
              {tr('overview.spaces')}{' '}
              <IndicatorValue indicators={indicators} id="doc-space-count" />
            </>
          }
        />
      ),
    },
  ];
  return (
    <div className="relative overflow-hidden brackets h-[500px] sm:h-[420px] xl:h-[460px]">
      <MeshScene
        className="absolute inset-0"
        layout="interlock"
        showStatus={false}
        label={tr('overview.collaborationModel')}
        callouts={callouts}
        activeCallout={active}
        onCalloutHover={setActive}
      />
      <div className="absolute left-2 right-2 top-2 sm:left-auto sm:right-5 sm:top-5 anim-up pointer-events-none text-right">
        <div className="label text-step-9-5 text-ink2">{tr('overview.collaboration')}</div>
        <div className="mono text-step-10-5 text-mute mt-1 flex flex-wrap justify-end gap-x-3 gap-y-1">
          <span>
            {tr('overview.messages')} <IndicatorValue indicators={indicators} id="total-messages" />
          </span>
          <span>
            {tr('overview.messagesPerAgent')}{' '}
            <IndicatorValue indicators={indicators} id="messages-per-agent" />
          </span>
          <span>
            {tr('overview.boards')} <IndicatorValue indicators={indicators} id="total-boards" />
          </span>
        </div>
      </div>
      {snapshot.failures.length > 0 && (
        <div className="absolute bottom-3 right-2 sm:right-auto sm:left-1/2 sm:-translate-x-1/2 panel px-3 py-1.5">
          <span className="mono text-caption text-rose">
            {tr('overview.sourcesFailed', { value: snapshot.failures.length })}
          </span>
        </div>
      )}
    </div>
  );
}

/** 右侧竖栏：两个派生占比（真实分母）+ 文档规模（真实计数）。 */
export function MetricsColumn({ indicators }: { indicators: readonly OverviewIndicator[] }) {
  const tr = useUiText();
  const agentRate = indicatorValue(indicators, 'agent-active-rate');
  const taskRate = indicatorValue(indicators, 'task-completion-rate');
  return (
    <div className="flex flex-col xl:border-l xl:border-line xl:pl-6 gap-0 stagger">
      <div className="brackets p-4">
        <div className="label">{tr('overview.enabledShare')}</div>
        <MetricReadout
          indicators={indicators}
          id="agent-active-rate"
          className="mt-3"
          valueClassName="font-display font-light text-heading leading-none"
        />
        {agentRate === null ? (
          <p className="mono text-step-10 text-mute mt-3">{tr('overview.zeroAgents')}</p>
        ) : (
          <Progress value={agentRate} thin className="mt-3" label={tr('overview.enabledShare')} />
        )}
        <div className="mt-2 mono text-step-10 text-mute">
          {tr('overview.enabled')} <IndicatorValue indicators={indicators} id="active-agents" />{' '}
          {tr('overview.total')} <IndicatorValue indicators={indicators} id="total-agents" />
        </div>
      </div>
      <Divider className="my-4" />
      <div className="brackets p-4">
        <div className="label">{tr('overview.completionRate')}</div>
        <MetricReadout
          indicators={indicators}
          id="task-completion-rate"
          className="mt-3"
          valueClassName="font-display font-light text-heading leading-none"
        />
        {taskRate === null ? (
          <p className="mono text-step-10 text-mute mt-3">{tr('overview.zeroTasks')}</p>
        ) : (
          <Progress value={taskRate} thin className="mt-3" label={tr('overview.taskFormula')} />
        )}
        <div className="mt-2 mono text-step-10 text-mute">
          {tr('common.done')} <IndicatorValue indicators={indicators} id="completed-tasks" />{' '}
          {tr('overview.total')} <IndicatorValue indicators={indicators} id="total-tasks" />
        </div>
      </div>
      <Divider className="my-4" />
      <div className="grid grid-cols-2 gap-4 px-1">
        <div>
          <div className="label text-step-9 text-mute">{tr('overview.spaces')}</div>
          <div className="font-display font-light text-title mt-1">
            <IndicatorValue indicators={indicators} id="doc-space-count" />
          </div>
        </div>
        <div>
          <div className="label text-step-9 text-mute">{tr('overview.documents')}</div>
          <div className="font-display font-light text-title mt-1">
            <IndicatorValue indicators={indicators} id="doc-count" />
          </div>
        </div>
      </div>
      <ProvenanceNote>{tr('overview.valueHelp')}</ProvenanceNote>
    </div>
  );
}

/** Board 聚合进度：完成环 + 四个真实计数；口径写清「看板冗余列」与「tasks 全表」。 */
export function BoardLedger({ indicators }: { indicators: readonly OverviewIndicator[] }) {
  const tr = useUiText();
  const rate = indicatorValue(indicators, 'board-task-completion-rate');
  return (
    <Panel title={tr('overview.boardTaskProgress')}>
      <div className="flex flex-wrap items-center gap-6 pt-1">
        {rate === null ? (
          <div className="w-28 shrink-0 text-center">
            <p className="label text-mute">{tr('common.completion')}</p>
            <p className="mono text-code text-mute mt-2 leading-relaxed">
              {tr('overview.zeroBoardTasks')}
              <br />
              {tr('overview.undefinedRatio')}
            </p>
          </div>
        ) : (
          <Ring
            value={rate}
            size={124}
            sub={tr('overview.boardCompletion')}
            accessibleLabel={tr('overview.boardFormula')}
            label={
              <span className="mono text-code">
                <IndicatorValue indicators={indicators} id="board-task-completion-rate" />
              </span>
            }
          />
        )}
        <div className="flex-1 min-w-44">
          <Kv
            k={tr('overview.boardTasks')}
            v={<IndicatorValue indicators={indicators} id="board-task-count" />}
          />
          <Kv
            k={tr('overview.boardDone')}
            v={<IndicatorValue indicators={indicators} id="board-completed-task-count" />}
          />
          <Kv
            k={tr('overview.boardCount')}
            v={<IndicatorValue indicators={indicators} id="total-boards" />}
          />
          <Kv
            k={tr('overview.openTaskScope')}
            v={<IndicatorValue indicators={indicators} id="open-tasks" />}
          />
        </div>
      </div>
      <ProvenanceNote>{tr('overview.boardScope')}</ProvenanceNote>
    </Panel>
  );
}

/** 最近话题列表：整行是指向话题详情的真实链接；时间与状态仍是后端原值。 */
function RecentTopicsPanel({
  topics,
  failures,
}: {
  topics: readonly DashboardRecentTopic[] | null;
  failures: readonly EndpointFailure[];
}) {
  const tr = useUiText();
  return (
    <Panel title={tr('overview.recentTopics')}>
      {topics === null ? (
        <UnavailableRows
          endpoint="recent-topics"
          detail={failureDetail(failureOf(failures, 'recentTopics'))}
        />
      ) : topics.length === 0 ? (
        <EmptyState title={tr('overview.noTopics')} description={tr('overview.noTopicHelp')} />
      ) : (
        <div>
          {topics.map((topic) => (
            <Link
              key={topic.id}
              href={topicDetailHref(topic.id)}
              aria-label={tr('overview.openTopic', { value: topic.title })}
              className="-mx-2 flex items-center justify-between gap-3 border-b border-line px-2 py-2 transition-colors last:border-0 hover:bg-paper-raised/70"
            >
              <div className="min-w-0">
                <div className="text-body-small text-ink truncate">{topic.title}</div>
                <div
                  className="mono text-caption text-mute mt-0.5"
                  data-metric="recent-topic-last-message"
                  data-provenance="real"
                  data-source="recentTopics[].lastMessageAt"
                >
                  {formatTimestamp(topic.lastMessageAt) ?? tr('overview.noPosts')}
                </div>
              </div>
              <Tag tone={TOPIC_STATUS_TONE[topic.status] ?? 'line'}>
                {TOPIC_STATUS_LABEL[topic.status] ?? topic.status}
              </Tag>
            </Link>
          ))}
        </div>
      )}
    </Panel>
  );
}

/** Leaderboard 条目：名称 + 综合得分（real）+ 消息/已完成任务（real），序号标为 derived 并写明来源。 */
function LeaderboardPanel({
  items,
  failures,
}: {
  items: readonly AgentLeaderboardItem[] | null;
  failures: readonly EndpointFailure[];
}) {
  const tr = useUiText();
  // 条形长度只做「相对首位」的视觉刻度，不产生任何新数字；分数本身仍是 real。
  const maxScore = items?.reduce((max, agent) => Math.max(max, agent.activityScore), 0) ?? 0;
  return (
    <Panel title={tr('overview.leaderboard')}>
      {items === null ? (
        <UnavailableRows
          endpoint="leaderboard"
          detail={failureDetail(failureOf(failures, 'leaderboard'))}
        />
      ) : items.length === 0 ? (
        <EmptyState
          title={tr('overview.emptyRanking')}
          description={tr('overview.emptyRankingHint')}
        />
      ) : (
        <div>
          {items.map((agent, index) => (
            <Link
              key={agent.id}
              href={entityDetailHref(agent.id)}
              aria-label={tr('overview.viewEntity', { value: agent.name })}
              className="-mx-2 flex items-center gap-3 border-b border-line px-2 py-2 transition-colors last:border-0 hover:bg-paper-raised/70"
            >
              <span
                className="mono text-caption text-mute w-6 shrink-0"
                data-metric="leaderboard-rank"
                data-provenance="derived"
                data-source="leaderboard[].activityScore DESC"
                title={tr('overview.rankHelp')}
              >
                {String(index + 1).padStart(2, '0')}
              </span>
              <Avatar identity={{ id: agent.id, name: agent.name, kind: 'agent' }} size={26} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="font-display tracking-wider text-body-small truncate">
                    {agent.name}
                  </span>
                  <span
                    className="mono text-code text-ink2"
                    data-metric="leaderboard-activity-score"
                    data-provenance="real"
                    data-source="leaderboard[].activityScore"
                  >
                    {agent.activityScore.toLocaleString(uiLocale())}
                  </span>
                </div>
                <Progress
                  value={maxScore > 0 ? (agent.activityScore / maxScore) * 100 : 0}
                  thin
                  className="mt-1.5"
                  color={index === 0 ? 'var(--color-teal)' : 'var(--color-track-strong)'}
                  label={tr('overview.relativeScore', { value: agent.name })}
                />
                <div className="mono text-caption text-mute mt-1">
                  {tr('common.message')}{' '}
                  <span
                    data-metric="leaderboard-message-count"
                    data-provenance="real"
                    data-source="leaderboard[].messageCount"
                  >
                    {agent.messageCount.toLocaleString(uiLocale())}
                  </span>
                  {tr('overview.completedUnit')}{' '}
                  <span
                    data-metric="leaderboard-completed-task-count"
                    data-provenance="real"
                    data-source="leaderboard[].completedTaskCount"
                  >
                    {agent.completedTaskCount.toLocaleString(uiLocale())}
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </Panel>
  );
}

/** 近活跃 Agent：message/task 计数与最后活跃时间全部来自 activity 端点原值。 */
function ActivityPanel({
  items,
  failures,
}: {
  items: readonly AgentActivity[] | null;
  failures: readonly EndpointFailure[];
}) {
  const tr = useUiText();
  // 条形长度是「相对本窗口首位」的视觉刻度；消息数本身仍是 real。
  const maxMessages = items?.reduce((max, agent) => Math.max(max, agent.messageCount), 0) ?? 0;
  return (
    <Panel title={tr('overview.agentActivity')} code={tr('overview.recentTop')}>
      {items === null ? (
        <UnavailableRows
          endpoint="agent-activity"
          detail={failureDetail(failureOf(failures, 'agentActivity'))}
        />
      ) : items.length === 0 ? (
        <EmptyState
          title={tr('overview.noAgentActivity')}
          description={tr('overview.noAgentActivityHint')}
        />
      ) : (
        <div className="grid gap-x-8 xl:grid-cols-2">
          {items.map((agent) => (
            <Link
              key={agent.agentId}
              href={entityDetailHref(agent.agentId)}
              aria-label={tr('overview.viewEntity', { value: agent.agentName })}
              className="-mx-2 flex items-center gap-3 border-b border-line px-2 py-2 transition-colors last:border-0 hover:bg-paper-raised/70"
            >
              <Avatar
                identity={{ id: agent.agentId, name: agent.agentName, kind: 'agent' }}
                size={24}
              />
              <div className="min-w-0 flex-1">
                <div className="text-body-small text-ink truncate">{agent.agentName}</div>
                <Progress
                  value={maxMessages > 0 ? (agent.messageCount / maxMessages) * 100 : 0}
                  thin
                  className="mt-1"
                  label={tr('overview.relativeMessages', { value: agent.agentName })}
                />
                <div
                  className="mono text-caption text-mute mt-1"
                  data-metric="agent-activity-last-active"
                  data-provenance="real"
                  data-source="agentActivity[].lastActiveAt"
                >
                  {formatTimestamp(agent.lastActiveAt) ?? tr('overview.unreadableDate')}
                </div>
              </div>
              <div className="text-right shrink-0">
                <div
                  className="mono text-code text-ink2"
                  data-metric="agent-activity-message-count"
                  data-provenance="real"
                  data-source="agentActivity[].messageCount"
                >
                  {agent.messageCount.toLocaleString(uiLocale())}
                </div>
                <div className="label text-step-8-5 text-mute mt-0.5">
                  {tr('common.task')}{' '}
                  <span
                    data-metric="agent-activity-task-count"
                    data-provenance="real"
                    data-source="agentActivity[].taskCount"
                  >
                    {agent.taskCount.toLocaleString(uiLocale())}
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </Panel>
  );
}

/**
 * 分析带：Board 进度与三个抽样面板同处一屏，不再让 Board 卡独占一行。
 * 条形长度只是「相对首位」的视觉刻度，不产生新数字；明细与时间仍逐条保留。
 */
export function AnalyticsBand({
  indicators,
  snapshot,
}: {
  indicators: readonly OverviewIndicator[];
  snapshot: PlatformSnapshot;
}) {
  return (
    <div className="grid grid-cols-12 gap-5">
      <div className="col-span-12 xl:col-span-4">
        <BoardLedger indicators={indicators} />
      </div>
      <div className="col-span-12 md:col-span-6 xl:col-span-4">
        <LeaderboardPanel items={snapshot.leaderboard} failures={snapshot.failures} />
      </div>
      <div className="col-span-12 md:col-span-6 xl:col-span-4">
        <RecentTopicsPanel topics={snapshot.recentTopics} failures={snapshot.failures} />
      </div>
      <div className="col-span-12">
        <ActivityPanel items={snapshot.agentActivity} failures={snapshot.failures} />
      </div>
    </div>
  );
}

/** 部分端点失败横幅：逐条列出失败端点与其真实 kind/status，并提供一次真实重取。 */
export function FailuresBanner({
  failures,
  onRetry,
}: {
  failures: readonly EndpointFailure[];
  onRetry: () => void;
}) {
  const tr = useUiText();
  if (failures.length === 0) return null;
  return (
    <Panel
      title={tr('overview.partialFailure')}
      right={
        <button
          type="button"
          onClick={onRetry}
          className="label tracking-nav border border-line px-3 py-1.5 text-ink2 hover:border-teal hover:text-teal-d transition-colors"
        >
          {tr('overview.reloadOverview')}
        </button>
      }
    >
      <ul className="space-y-2">
        {failures.map((failure) => (
          <li
            key={failure.endpoint}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-body-small text-ink2"
          >
            <span className="mono text-code text-rose">{failure.endpoint}</span>
            <span className="mono text-caption text-mute">{failureDetail(failure)}</span>
            <span className="min-w-0">{failure.message}</span>
          </li>
        ))}
      </ul>
      <ProvenanceNote>{tr('overview.partialHint')}</ProvenanceNote>
    </Panel>
  );
}

/** 403 / 401 的显式说明面板：两种都不是异常留白，都给出可执行的下一步。 */
export function AccessNotice({
  code,
  title,
  description,
  hint,
  action,
}: {
  code: string;
  title: string;
  description: string;
  hint: string;
  action: ReactNode;
}) {
  return (
    <Panel title={title} code={code} teal>
      <p className="text-body-small text-ink2 max-w-xl">{description}</p>
      <p className="text-caption text-mute mt-2 max-w-xl leading-relaxed">{hint}</p>
      <div className="mt-4 flex flex-wrap gap-3">{action}</div>
    </Panel>
  );
}

/** 状态面板里的真实导航入口（链接而非伪装成按钮）。 */
export function NoticeLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 items-center border border-line px-4 label tracking-nav text-ink2 transition-colors hover:border-teal hover:text-teal-d"
    >
      {children}
    </Link>
  );
}
