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
import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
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

const sceneTitle = () => uiText('nav.overview');

/** 数据未就绪的骨架：只有布局，不含任何数字（这是 Counter SSR 不变量的显式例外，见文件头）。 */
function OverviewSkeleton() {
  const tr = useUiText();
  return (
    <>
      <div className="grid grid-cols-12 gap-5">
        <div className="col-span-12 xl:col-span-9">
          <Panel title={tr('overview.collaboration')}>
            <Skeleton lines={4} label={tr('overview.loadingOverview')} />
          </Panel>
        </div>
        <div className="col-span-12 xl:col-span-3">
          <Panel title={tr('overview.ratios')}>
            <Skeleton lines={3} label={tr('overview.loadingRates')} />
          </Panel>
        </div>
      </div>
    </>
  );
}

export default function OverviewScene() {
  const tr = useUiText();
  const { state, reload } = usePlatformData();
  const ready = state.status === 'ready';

  return (
    <div className="flex flex-col gap-6">
      <SectionTitle
        title={sceneTitle()}
        right={ready ? <SnapshotStamp snapshot={state.snapshot} /> : undefined}
      />

      {state.status === 'idle' && (
        <Panel title={tr('overview.awaitingAuth')}>
          <Loading label={tr('overview.authStatus')} />
          <p className="mt-3 text-caption text-mute">{tr('overview.authNeeded')}</p>
        </Panel>
      )}

      {state.status === 'loading' && <OverviewSkeleton />}

      {state.status === 'adminRequired' && (
        <AccessNotice
          code="403"
          title={tr('common.requiresAdmin')}
          description={tr('api.adminRequired')}
          hint={tr('overview.adminHelp')}
          action={
            <>
              <NoticeLink href="/boards">{tr('overview.browseBoards')}</NoticeLink>
              <NoticeLink href="/topics">{tr('overview.browseTopics')}</NoticeLink>
              <NoticeLink href="/docs">{tr('overview.browseDocs')}</NoticeLink>
            </>
          }
        />
      )}

      {state.status === 'authExpired' && (
        <AccessNotice
          code="401"
          title={tr('overview.pleaseSignIn')}
          description={tr('api.dashboardSignIn')}
          hint={tr('overview.authHelp')}
          action={<NoticeLink href={LOGIN_PATH}>{tr('overview.goToLogin')}</NoticeLink>}
        />
      )}

      {state.status === 'error' && (
        <ErrorState
          title={tr('overview.overviewFailed')}
          description={state.message}
          onRetry={reload}
          retryLabel={tr('overview.reloadOverview')}
        />
      )}

      {ready && (
        <>
          {state.snapshot.failures.length > 0 && (
            <FailuresBanner failures={state.snapshot.failures} onRetry={reload} />
          )}

          {state.indicators.length === 0 ? (
            <ErrorState
              title={tr('overview.statsUnavailable')}
              description={tr('overview.statsHelp')}
              onRetry={reload}
              retryLabel={tr('overview.reloadOverview')}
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
