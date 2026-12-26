/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/ops` 运行状态 Tab：存活探针（版本 / commit / uptime）+ 非圆桌系统脉冲
 *           （事件总线 / Webhook 投递 / SSE 连接数）。
 * [代码职责] 并行读取两个端点、呈现三态、把 null 显示为「未知」而非 0；不发写请求。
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

import { useCallback, useMemo, useState } from 'react';
import { readHealth, readSystemPulse, type OpsSystemPulse } from '../../lib/ops-api';
import { useAuthenticatedRead, type AuthenticatedRead } from '../../lib/use-authenticated-read';
import { Button, ErrorState, Kv, Panel, Skeleton, Tag } from '../../ui';
import { formatMs, formatRate, formatTime, formatUptime } from './ops-format';

export interface OpsStatusProps {
  admin: boolean;
}

export default function OpsStatus({ admin }: OpsStatusProps) {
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
          存活探针每 60 秒可手动刷新，系统脉冲来自只读聚合端点。
        </p>
        <Button variant="ghost" size="sm" icon="retry" onClick={refresh}>刷新</Button>
      </div>

      <Panel title="System Pulse" code="HEALTH" teal>
        {health.state.status === 'loading' ? (
          <Skeleton lines={3} label="正在读取存活探针" />
        ) : health.state.status === 'error' ? (
          <ErrorState title="存活探针不可用" description={health.state.message} onRetry={health.retry} />
        ) : (
          <div className="grid gap-x-8 gap-y-2 sm:grid-cols-2 xl:grid-cols-4">
            <div>
              <div className="label text-step-9 text-mute">VERSION</div>
              <div className="mono mt-1 text-step-13 text-ink">{health.state.data.version ?? '—'}</div>
            </div>
            <div>
              <div className="label text-step-9 text-mute">COMMIT</div>
              <div className="mono mt-1 text-step-13 text-ink">{health.state.data.commit ?? '—'}</div>
            </div>
            <div>
              <div className="label text-step-9 text-mute">UPTIME</div>
              <div className="mono mt-1 text-step-13 text-ink">{formatUptime(health.state.data.uptime)}</div>
            </div>
            <div>
              <div className="label text-step-9 text-mute">LAST PROBE</div>
              <div className="mono mt-1 text-step-13 text-ink">{formatTime(health.state.data.timestamp)}</div>
            </div>
          </div>
        )}
      </Panel>

      {!admin ? (
        <Panel title="System Pulse" code="ADMIN ONLY">
          <p className="text-body-small text-ink2">
            事件总线、Webhook 投递与 SSE 连接数仅对管理员开放。当前账号可以查看上方存活探针，
            活动日志里只显示自己与名下 Agent 的记录。
          </p>
        </Panel>
      ) : pulse.state.status === 'loading' ? (
        <Panel title="System Pulse" code="OVERVIEW"><Skeleton lines={5} label="正在读取系统脉冲" /></Panel>
      ) : pulse.state.status === 'error' ? (
        <Panel title="System Pulse" code="OVERVIEW">
          <ErrorState title="系统脉冲不可用" description={pulse.state.message} onRetry={pulse.retry} />
        </Panel>
      ) : (
        <>
          <div className="grid gap-4 xl:grid-cols-3">
            <Panel title="Event Bus" code="EVENTS">
              <Kv k="累计事件" v={pulse.state.data.events.total} />
              <Kv k="近 24 小时" v={pulse.state.data.events.last24h} />
              <Kv k="最新事件" v={formatTime(pulse.state.data.events.latestEventAt)} />
              {pulse.state.data.events.byTypeLast24h.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
                  {pulse.state.data.events.byTypeLast24h.map((item) => (
                    <Tag key={item.eventType} tone="teal">{item.eventType} · {item.count}</Tag>
                  ))}
                </div>
              )}
            </Panel>

            <Panel title="Webhooks" code="DELIVERY">
              <Kv k="累计投递" v={pulse.state.data.webhooks.total} />
              <Kv k="等待中" v={pulse.state.data.webhooks.pending} />
              <Kv k="成功 / 失败" v={`${pulse.state.data.webhooks.success} / ${pulse.state.data.webhooks.failed}`} />
              <Kv k="重试队列" v={pulse.state.data.webhooks.retrying} />
              <Kv k="成功率" v={formatRate(pulse.state.data.webhooks.successRate)} />
              <Kv k="平均耗时" v={formatMs(pulse.state.data.webhooks.avgResponseTimeMs)} />
            </Panel>

            <Panel title="SSE" code="STREAM">
              <Kv k="活跃连接" v={pulse.state.data.sse.activeConnections} />
              <p className="mt-3 text-step-11 text-mute-strong">
                进程内瞬时值，来自 `/events/stream` 的 gauge；不跨重启累计。
              </p>
            </Panel>
          </div>

          <p className="text-step-11 text-mute-strong">
            数据生成于 {formatTime(pulse.state.data.generatedAt)} · 自动刷新未启用，请用上方「刷新」按钮获取最新快照。
          </p>
        </>
      )}
    </div>
  );
}
