/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] `/` Overview 真实场景：消费 usePlatformData 的六态状态机并分派到对应呈现。
 * [代码职责] 只做状态分派与整体排版；取数在 lib/use-platform-data.ts，指标口径在 lib/overview-metrics.ts，
 *           区块呈现在本目录 sections.tsx，数字出处标注在 metric.tsx。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §0 开工必读、§4 视觉不变量；
 *           §6 公共组件合同（Counter/MeshScene/Ring/Progress 的语义边界）。
 * [关键不变量] ① 403（adminRequired）与 401（authExpired）都是显式面板 + 可执行下一步，绝不留白；
 *            ② idle/loading 只渲染骨架，DOM 里不出现任何数字（不补 0、不写假终值）；
 *            ③ 失败端点的区块显示「未取到」，与「0 条」严格区分；
 *            ④ 每个可见数字都带 data-provenance（real|derived），无第三档。
 * [SSR 例外说明] 公共 Counter 的不变量是「SSR / 无 JS / ARIA 恒为终值」。本页的终值只能由客户端
 *           请求得到，服务端没有可用数字，因此这里是对该不变量的一次显式例外：数据未就绪时渲染
 *           Skeleton 骨架（不含任何数字），数据到达后才渲染真值。例外只允许这一种形态——
 *           任何时刻 DOM 上的数字要么带 data-provenance 来自 indicators/snapshot，要么根本不存在，
 *           绝不出现 0 或占位假值等着被替换。
 * [关联代码] src/app/page.tsx — 路由入口；tests/overview.test.tsx — ready/adminRequired/authExpired 三态；
 *            tests/routes.test.tsx — `/` 路由真实渲染。
 * [修改检查]
 *   □ 是否新增了任何「先渲染 0 再补真值」的分支
 *   □ 403/401 是否仍给出真实下一步
 *   □ 是否绕开 metric.tsx 直接手写数字
 * =============================================================================
 */
'use client';
import { LOGIN_PATH } from '@agent-chamber/shared';
import { ErrorState, Loading, Panel, SectionTitle, Skeleton } from '../../ui';
import { MessageTrendPanel } from './MessageTrendPanel';
import { usePlatformData } from '../../lib/use-platform-data';
import {
  AccessNotice,
  AnalyticsBand,
  FailuresBanner,
  MetricsColumn,
  NoticeLink,
  OverviewStage,
  SnapshotStamp,
} from './sections';

const SEQUENCE = 'SEQUENCE 01';
const SCENE_SUB = 'OVERVIEW · REAL DATA';
const SCENE_TITLE = '协作网络总览';

/** 数据未就绪的骨架：只有布局，不含任何数字（这是 Counter SSR 不变量的显式例外，见文件头）。 */
function OverviewSkeleton() {
  return (
    <>
      <div className="grid grid-cols-12 gap-5">
        <div className="col-span-12 xl:col-span-9">
          <Panel title="Collaboration Field" code="LOADING">
            <Skeleton lines={4} label="正在读取仪表盘数据" />
          </Panel>
        </div>
        <div className="col-span-12 xl:col-span-3">
          <Panel title="Rates" code="LOADING">
            <Skeleton lines={3} label="正在读取派生占比" />
          </Panel>
        </div>
      </div>
    </>
  );
}

export default function OverviewScene() {
  const { state, reload } = usePlatformData();
  const ready = state.status === 'ready';

  return (
    <div className="flex flex-col gap-6">
      <SectionTitle
        seq={SEQUENCE}
        sub={SCENE_SUB}
        title={SCENE_TITLE}
        right={ready ? <SnapshotStamp snapshot={state.snapshot} /> : undefined}
      />

      {state.status === 'idle' && (
        <Panel title="等待认证" code="IDLE">
          <Loading label="等待认证状态" />
          <p className="mt-3 text-caption text-mute">未认证时不发起任何请求，也不显示任何数字。</p>
        </Panel>
      )}

      {state.status === 'loading' && <OverviewSkeleton />}

      {state.status === 'adminRequired' && (
        <AccessNotice
          code="403 · ADMIN REQUIRED"
          title="需要管理员权限"
          description={state.message}
          hint="仪表盘的四个端点只对 admin 角色开放：editor 登录后必然走到这里，这是常规路径而不是故障。下面是当前账号确实可以去的业务场景。"
          action={
            <>
              <NoticeLink href="/boards">浏览看板</NoticeLink>
              <NoticeLink href="/topics">浏览话题</NoticeLink>
              <NoticeLink href="/docs">浏览文档库</NoticeLink>
            </>
          }
        />
      )}

      {state.status === 'authExpired' && (
        <AccessNotice
          code="401 · SESSION EXPIRED"
          title="请重新登录"
          description={state.message}
          hint="访问令牌已失效且自动轮换未能恢复：重新登录取到新令牌后，本页会自动重新拉取四个端点。"
          action={<NoticeLink href={LOGIN_PATH}>去登录</NoticeLink>}
        />
      )}

      {state.status === 'error' && (
        <ErrorState
          title="仪表盘取数未完成"
          description={state.message}
          onRetry={reload}
          retryLabel="重新取数"
        />
      )}

      {ready && (
        <>
          {state.snapshot.failures.length > 0 && (
            <FailuresBanner failures={state.snapshot.failures} onRetry={reload} />
          )}

          {state.indicators.length === 0 ? (
            <ErrorState
              title="统计数据未取到"
              description="stats 端点本轮失败，因此没有任何总量与派生占比；列表端点若成功，仍会在下方单独展示真实条目。"
              onRetry={reload}
              retryLabel="重新取数"
            />
          ) : (
            <div className="grid grid-cols-12 gap-5">
              <div className="col-span-12 xl:col-span-9 anim-in">
                <OverviewStage indicators={state.indicators} snapshot={state.snapshot} />
              </div>
              <div className="col-span-12 xl:col-span-3">
                <MetricsColumn indicators={state.indicators} />
              </div>
            </div>
          )}
          <MessageTrendPanel />
          {state.indicators.length > 0 && (
            <AnalyticsBand indicators={state.indicators} snapshot={state.snapshot} />
          )}
        </>
      )}
    </div>
  );
}
