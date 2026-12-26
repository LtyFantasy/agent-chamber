'use client';

import { uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useCallback, useState } from 'react';
import {
  MESSAGE_TREND_MAX_OFFSET,
  type DashboardMessageTrend,
  type MessageTrendWindow,
} from '@agent-chamber/shared';
import { useAuth } from '../../components/auth/AuthProvider';
import { fetchMessageTrend } from '../../lib/message-trend';
import { useAuthenticatedRead } from '../../lib/use-authenticated-read';
import {
  Button,
  ComparisonChart,
  ErrorState,
  FilterGroup,
  IconButton,
  Loading,
  Panel,
} from '../../ui';

const windows = [
  {
    id: '7d',
    get label() {
      return uiText('common.lastWeek');
    },
  },
  {
    id: '24h',
    get label() {
      return uiText('common.lastDay');
    },
  },
];

function TrendReadings({ data }: { data: DashboardMessageTrend }) {
  const tr = useUiText();
  const daily = data.window === '7d';
  const format = (value: string) => value.slice(0, daily ? 10 : 16).replace('T', ' ');
  // 日视图列出首末两个自然日；小时视图明确给出排他的右边界，覆盖最后一整小时。
  const period = daily
    ? `${format(data.from)} — ${format(data.buckets[data.buckets.length - 1].start)} UTC`
    : tr('overview.utcRange', { value: format(data.from), value2: format(data.to) });
  const points = data.buckets.map(({ start, agent, human }) => ({
    label: `${format(start)} UTC`,
    tick: daily ? start.slice(5, 10) : start.slice(11, 16),
    primary: agent,
    secondary: human,
  }));
  const human = data.buckets.reduce((sum, bucket) => sum + bucket.human, 0);
  const agent = data.buckets.reduce((sum, bucket) => sum + bucket.agent, 0);
  const summary = [
    {
      label: tr('overview.agentMessages'),
      value: agent,
      metric: 'agent',
      source: 'SUM(buckets.agent)',
      provenance: 'derived',
    },
    {
      label: tr('overview.humanMessages'),
      value: human,
      metric: 'human',
      source: 'SUM(buckets.human)',
      provenance: 'derived',
    },
    {
      label: tr('overview.jointTopics'),
      value: data.mixedTopicCount,
      metric: 'mixed',
      source: 'mixedTopicCount',
      provenance: 'real',
    },
  ];
  return (
    <div className="min-w-0">
      <div className="mb-4 flex flex-wrap justify-between gap-2 text-caption text-ink2">
        <span className="mono">{period}</span>
        {data.offset === 0 && (
          <span>{tr('overview.asOfUtc', { value: data.asOf.slice(0, 16).replace('T', ' ') })}</span>
        )}
      </div>
      <div className="grid min-w-0 gap-5 lg:grid-cols-4">
        <div
          className="min-w-0 lg:col-span-3"
          data-provenance="real"
          data-source="message-trend.buckets"
        >
          {human + agent > 0 ? (
            <ComparisonChart
              key={data.from}
              points={points}
              primaryLabel={tr('common.agent')}
              secondaryLabel={tr('common.human')}
              label={tr('overview.inspectMessages')}
            />
          ) : (
            <p className="grid min-h-28 place-items-center border-y border-line text-body-small text-mute">
              {tr('overview.noMessages')}
            </p>
          )}
        </div>
        <dl className="grid grid-cols-3 gap-2 border-t border-line pt-3 lg:grid-cols-1 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">
          {summary.map(({ label, value, metric, source, provenance }) => (
            <div key={metric} className="min-w-0">
              <dt className="text-caption text-ink2">{label}</dt>
              <dd
                data-metric={`trend-${metric}`}
                data-provenance={provenance}
                data-source={`message-trend.${source}`}
                className="font-display text-title font-light tabular-nums text-ink"
              >
                {value.toLocaleString(uiLocale())}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

/** 这个面板独立切窗、鉴权重试与取消。统计失败时，原有 Overview 快照仍可操作。 */
export function MessageTrendPanel() {
  const tr = useUiText();
  const { user } = useAuth();
  const [window, setWindow] = useState<MessageTrendWindow>('7d');
  const [offset, setOffset] = useState(0);
  const read = useCallback(
    (token: string, signal: AbortSignal) => fetchMessageTrend(window, offset, token, signal),
    [window, offset],
  );
  const { state, retry } = useAuthenticatedRead(user?.role === 'admin' ? read : null);
  return (
    <Panel
      role="region"
      aria-label={tr('common.topicMessageTrend')}
      title={tr('common.topicMessageTrend')}
      right={
        <FilterGroup
          label={tr('overview.trendWindow')}
          items={windows}
          value={window}
          onChange={(id) => {
            setWindow(id === '24h' ? '24h' : '7d');
            setOffset(0);
          }}
        />
      }
    >
      {state.status === 'loading' && (
        <Loading label={tr('overview.loadingTrend')} variant="shimmer" />
      )}
      {state.status === 'error' && (
        <ErrorState
          title={tr('overview.trendUnavailable')}
          description={state.message}
          onRetry={retry}
        />
      )}
      {state.status === 'ready' && <TrendReadings data={state.data} />}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
        {offset > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setOffset(0)}>
            {tr('overview.present')}
          </Button>
        )}
        <IconButton
          name="back"
          aria-label={tr('overview.previousPeriod')}
          title={tr('overview.previousPeriod')}
          disabled={offset >= MESSAGE_TREND_MAX_OFFSET}
          onClick={() => setOffset((n) => Math.min(MESSAGE_TREND_MAX_OFFSET, n + 1))}
        />
        <IconButton
          name="arrow"
          aria-label={tr('overview.nextPeriod')}
          title={tr('overview.nextPeriod')}
          disabled={offset === 0}
          onClick={() => setOffset((n) => Math.max(0, n - 1))}
        />
      </div>
    </Panel>
  );
}
