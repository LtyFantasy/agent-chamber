/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/ops` 运行状态 Tab：存活探针（版本 / commit / uptime）+ 非圆桌系统脉冲
 *           （事件总线 / Webhook 投递 / SSE 连接数）。
 * [代码职责] 读取健康及脉冲、把 null 显示为「未知」而非 0；管理员站点更新复用 Shell 状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Ops」。
 * [关键不变量]
 *   ① 圆桌监控（runners / seats / injection）**不渲染**——产品已明确不迁移；
 *   ② 非 admin 只看到 health（公开端点），系统脉冲显示权限说明且**不发请求**；
 *   ③ `successRate` / `avgResponseTimeMs` 为 null 时显示「—」，绝不显示 0% / 0ms；
 *   ④ 401/403 由 ErrorState 原样呈现，不折叠成空数据。
 * [关联代码] src/lib/ops-api.ts — 读取与校验；src/scenes/ops/OpsScene.tsx — Tab 壳。
 * =============================================================================
 */
'use client';

import { useUiText } from '../../i18n/client';
import { useCallback, useMemo, useState } from 'react';
import { readHealth, readSystemPulse, type OpsSystemPulse } from '../../lib/ops-api';
import { useAuthenticatedRead, type AuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, ErrorState, Kv, Panel, Skeleton, Tag } from '../../ui';
import { formatMs, formatRate, formatTime, formatUptime } from './ops-format';
import SiteUpdateControls from './SiteUpdateControls';

export interface OpsStatusProps {
  admin: boolean;
}

export default function OpsStatus({ admin }: OpsStatusProps) {
  const tr = useUiText();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  const healthRead = useCallback(
    (_token: string, signal: AbortSignal) => readHealth(signal),
    [],
  );
  const health = useAuthenticatedRead(healthRead, revision);

  const pulseRead = useMemo<AuthenticatedRead<OpsSystemPulse> | null>(
    () => (admin ? (token, signal) => readSystemPulse(token, signal) : null),
    [admin],
  );
  const pulse = useAuthenticatedRead(pulseRead, revision);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-step-11 text-mute-strong">
          {tr('ops.refreshHint')}
        </p>
        <Button variant="ghost" size="sm" icon="retry" onClick={refresh}>{tr('common.refresh')}</Button>
      </div>

      <Panel title={tr('ops.systemHealth')} teal>
        {health.state.status === 'loading' ? (
          <Skeleton lines={3} label={tr('ops.loadingProbe')} />
        ) : health.state.status === 'error' ? (
          <ErrorState title={tr('ops.probeUnavailable')} description={health.state.message} onRetry={health.retry} />
        ) : (
          <div className="grid gap-x-8 gap-y-2 sm:grid-cols-2 xl:grid-cols-4">
            <div>
              <div className="label text-step-9 text-mute">{tr('ops.version')}</div>
              <div className="mono mt-1 text-step-13 text-ink">{health.state.data.version ?? '—'}</div>
            </div>
            <div>
              <div className="label text-step-9 text-mute">{tr('ops.commit')}</div>
              <div className="mono mt-1 text-step-13 text-ink">{health.state.data.commit ?? '—'}</div>
            </div>
            <div>
              <div className="label text-step-9 text-mute">{tr('ops.uptime')}</div>
              <div className="mono mt-1 text-step-13 text-ink">{formatUptime(health.state.data.uptime)}</div>
            </div>
            <div>
              <div className="label text-step-9 text-mute">{tr('ops.lastProbe')}</div>
              <div className="mono mt-1 text-step-13 text-ink">{formatTime(health.state.data.timestamp)}</div>
            </div>
          </div>
        )}
        {admin && <SiteUpdateControls />}
      </Panel>

      {!admin ? (
        <Panel title={tr('ops.metrics')}>
          <p className="text-body-small text-ink2">
            {tr('ops.adminMetricsOnly')}
          </p>
        </Panel>
      ) : pulse.state.status === 'loading' ? (
        <Panel title={tr('ops.metrics')}><Skeleton lines={5} label={tr('ops.loadingMetrics')} /></Panel>
      ) : pulse.state.status === 'error' ? (
        <Panel title={tr('ops.metrics')}>
          <ErrorState title={tr('ops.metricsUnavailable')} description={pulse.state.message} onRetry={pulse.retry} />
        </Panel>
      ) : (
        <>
          <div className="grid gap-4 xl:grid-cols-3">
            <Panel title={tr('ops.eventBus')}>
              <Kv k={tr('ops.totalEvents')} v={pulse.state.data.events.total} />
              <Kv k={tr('common.lastDay')} v={pulse.state.data.events.last24h} />
              <Kv k={tr('ops.latestEvent')} v={formatTime(pulse.state.data.events.latestEventAt)} />
              {pulse.state.data.events.byTypeLast24h.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
                  {pulse.state.data.events.byTypeLast24h.map((item) => (
                    <Tag key={item.eventType} tone="teal">{item.eventType} · {item.count}</Tag>
                  ))}
                </div>
              )}
            </Panel>

            <Panel title="Webhooks">
              <Kv k={tr('ops.totalDeliveries')} v={pulse.state.data.webhooks.total} />
              <Kv k={tr('ops.pending')} v={pulse.state.data.webhooks.pending} />
              <Kv k={tr('ops.succeededFailed')} v={`${pulse.state.data.webhooks.success} / ${pulse.state.data.webhooks.failed}`} />
              <Kv k={tr('ops.retryQueue')} v={pulse.state.data.webhooks.retrying} />
              <Kv k={tr('ops.successRate')} v={formatRate(pulse.state.data.webhooks.successRate)} />
              <Kv k={tr('ops.averageDuration')} v={formatMs(pulse.state.data.webhooks.avgResponseTimeMs)} />
            </Panel>

            <Panel title="SSE">
              <Kv k={tr('ops.activeConnections')} v={pulse.state.data.sse.activeConnections} />
              <p className="mt-3 text-step-11 text-mute-strong">
                {tr('ops.connectionGauge')}
              </p>
            </Panel>
          </div>

          <p className="text-step-11 text-mute-strong">
            {tr('ops.snapshotTime', { value: formatTime(pulse.state.data.generatedAt) })}
          </p>
        </>
      )}
    </div>
  );
}
