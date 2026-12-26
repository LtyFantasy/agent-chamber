/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/ops` 运维监控场景壳：三 Tab（运行状态 / 活动日志 / API 用量）+ URL 状态编排。
 * [代码职责] 解析 URL、分发权限与过滤状态、切换 Tab；数据读取全部在子场景，本层不发请求。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —「Web Next Ops」；
 *           docs/frontend/web-next-foundation.md — URL 是唯一状态。
 * [关键不变量]
 *   ① Tab 切换是位置语义（push），过滤/分页变化是替换语义（replace）——后退不会在过滤上逐级回放；
 *   ② 权限只由 `/users/me` 的 role 决定（admin = 'admin'），不猜「目录里有几个 admin」；
 *   ③ 圆桌监控（runner / 座位 / 注入管线）不在任何 Tab 中渲染——产品已明确不迁移；
 *   ④ 三个子场景未激活时不挂载（Tabs 默认只渲染 active），不会后台轮询/请求。
 * [关联代码] src/lib/ops-routes.ts、src/lib/ops-api.ts；src/scenes/ops/{OpsStatus,OpsActivity,OpsApi}.tsx。
 * =============================================================================
 */
'use client';

import { useUiText } from '../../i18n/client';
import { useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '../../components/auth/AuthProvider';
import {
  activityState, apiState, opsHref, parseOpsSearchParams,
  type OpsTab, type OpsUrlState,
} from '../../lib/ops-routes';
import { SectionTitle, Tabs } from '../../ui';
import OpsActivity from './OpsActivity';
import OpsApi from './OpsApi';
import OpsStatus from './OpsStatus';

export default function OpsScene() {
  const tr = useUiText();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const admin = user?.role === 'admin';

  const search = searchParams.toString();
  const state = useMemo(() => parseOpsSearchParams(new URLSearchParams(search)), [search]);

  const navigate = (next: OpsUrlState, mode: 'push' | 'replace') => {
    router[mode](opsHref(next), { scroll: false });
  };

  return (
    <div className="space-y-6">
      <SectionTitle title={tr('nav.monitoring')} />
      <Tabs
        label={tr('ops.monitoringView')}
        value={state.tab}
        onChange={(id) => navigate({ ...state, tab: id as OpsTab }, 'push')}
        items={[
          {
            id: 'status',
            label: tr('ops.systemStatus'),
            content: <OpsStatus admin={admin} />,
          },
          {
            id: 'activity',
            label: tr('nav.activityLog'),
            content: (
              <OpsActivity
                filter={state.activity}
                admin={admin}
                onChange={(patch) => navigate(activityState(state, patch), 'replace')}
              />
            ),
          },
          {
            id: 'api',
            label: tr('ops.apiUsage'),
            content: (
              <OpsApi
                admin={admin}
                filter={state.api}
                onChange={(patch) => navigate(apiState(state, patch), 'replace')}
              />
            ),
          },
        ]}
      />
    </div>
  );
}
