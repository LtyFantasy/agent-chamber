/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Overview 数据取数编排：鉴权、并行取数、401 单次轮换重试、403 权限态与取消。
 * [代码职责] 只做编排与状态机；传输细节在 lib/http.ts，载荷校验在 lib/platform-api.ts，指标口径在 lib/overview-metrics.ts。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md（§0 开工必读）；
 *           M78 计划反证裁决 D2/D3：403 是 editor 的常见路径而非异常路径，token 经 AuthProvider 只读取得。
 * [关键不变量] ① token 只在发请求那一刻从 AuthProvider 取，不进 state/DOM/日志；
 *            ② 401 → 恰好一次 refresh + 恰好一次重试，再 401 判定 authExpired，不做第三次；
 *            ③ 403 → adminRequired（不 refresh，因为它证明凭证有效只是角色不足）；
 *            ④ 端点失败必须显式（snapshot 对应字段为 null + failures 条目），绝不降级成空数组或 0；
 *            ⑤ 卸载与会话代次切换必须 abort 在途请求，且过期响应不得写入 state。
 * [关联代码] src/components/auth/AuthProvider.tsx — getAccessToken/refreshAccessToken；
 *            src/lib/platform-api.ts — 四个读取器；src/lib/overview-metrics.ts — 指标映射；
 *            tests/use-platform-data.test.tsx — 七类路径（成功/超时/取消/401/403/非法载荷/刷新失败）。
 * [修改检查]
 *   □ 是否仍满足「一次 refresh、一次重试」的次数上界
 *   □ 是否新增了任何把失败折叠成空数据/默认值的分支
 *   □ 卸载路径是否 aborts 且不再 setState
 * =============================================================================
 */
'use client';
import { uiText } from '../i18n/format';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentActivity, AgentLeaderboardItem, DashboardStats } from '@agent-chamber/shared';
import { useAuth } from '../components/auth/AuthProvider';
import { HttpError } from './http';
import {
  fetchAgentActivity,
  fetchDashboardStats,
  fetchLeaderboard,
  fetchRecentTopics,
  type DashboardRecentTopic,
} from './platform-api';
import { buildOverviewMetrics, type OverviewIndicator } from './overview-metrics';

/** 四个端点的稳定键；失败条目与重试集合都以它为单位。 */
export const PLATFORM_ENDPOINTS = [
  'stats',
  'agentActivity',
  'leaderboard',
  'recentTopics',
] as const;
export type PlatformEndpoint = (typeof PLATFORM_ENDPOINTS)[number];

/** 失败种类：与 HttpError.kind 同源，外加 `unknown`（非 HttpError 的意外抛错）。 */
export type PlatformFailureKind =
  | 'http'
  | 'network'
  | 'timeout'
  | 'invalid-response'
  | 'aborted'
  | 'unknown';

/**
 * 403 与 401 的显式文案。两者都不是「静默空页」：403 是 editor 的常见路径，401 是会话已死。
 * 放在这里而不是场景层，是为了让「显式」这件事有唯一定义，且可被测试断言。
 */
export const adminRequiredMessage = () => uiText('api.adminRequired');
export const authExpiredMessage = () => uiText('api.dashboardSignIn');

export interface EndpointFailure {
  endpoint: PlatformEndpoint;
  kind: PlatformFailureKind;
  /** 服务端状态码（仅 kind=http 时有）；401/403 靠它区分，不靠文案。 */
  status?: number;
  message: string;
}

/**
 * 一次取数的结果。字段为 `null` 表示该端点本轮失败——**不是**空列表：
 * 空列表是"后端确实是 0 条"，null 是"没读到"，二者不得混同。
 */
export interface PlatformSnapshot {
  stats: DashboardStats | null;
  agentActivity: AgentActivity[] | null;
  leaderboard: AgentLeaderboardItem[] | null;
  recentTopics: DashboardRecentTopic[] | null;
  /** 每个失败端点一条；全部成功时为空数组。 */
  failures: EndpointFailure[];
}

export type PlatformDataState =
  /** 未认证/恢复会话中：不请求，也不显示任何数据。 */
  | { status: 'idle' }
  | { status: 'loading' }
  /** 取到了数据（可能含部分端点失败，见 snapshot.failures）。 */
  | { status: 'ready'; snapshot: PlatformSnapshot; indicators: OverviewIndicator[] }
  /** 轮换后仍然 401：会话已失效，需要重新登录（message 必可见）。 */
  | { status: 'authExpired'; message: string }
  /** 403：凭证有效但角色不足（editor 登录的常见路径，message 必可见）。 */
  | { status: 'adminRequired'; message: string }
  /** 轮换或编排本身失败（超时/网络）：不是会话失效的证据。 */
  | { status: 'error'; message: string };

export interface PlatformDataResult {
  state: PlatformDataState;
  /** 重新取数（可安全重复调用；会 abort 上一轮）。 */
  reload: () => void;
}

/** 四端点的 settled 结果；用 allSettled 保证一个失败不掩盖其余三个的结果。 */
type ReaderResults = {
  stats: PromiseSettledResult<DashboardStats>;
  agentActivity: PromiseSettledResult<AgentActivity[]>;
  leaderboard: PromiseSettledResult<AgentLeaderboardItem[]>;
  recentTopics: PromiseSettledResult<DashboardRecentTopic[]>;
};

/**
 * 并行取四端点。`Promise.allSettled` 的元组签名让键与顺序一一对应，
 * 单点失败只产生一条 rejected，不会中断其它请求。
 */
async function readAll(accessToken: string, signal: AbortSignal): Promise<ReaderResults> {
  const [stats, agentActivity, leaderboard, recentTopics] = await Promise.allSettled([
    fetchDashboardStats(accessToken, signal),
    fetchAgentActivity(accessToken, signal),
    fetchLeaderboard(accessToken, signal),
    fetchRecentTopics(accessToken, signal),
  ]);
  return { stats, agentActivity, leaderboard, recentTopics };
}

/** 把异常归一到可展示的失败条目；非 HttpError 一律 unknown，不猜测原因。 */
function toFailure(endpoint: PlatformEndpoint, reason: unknown): EndpointFailure {
  if (reason instanceof HttpError) {
    return { endpoint, kind: reason.kind, status: reason.status, message: reason.message };
  }
  return { endpoint, kind: 'unknown', message: uiText('api.dashboardError') };
}

/** 收集本轮所有失败端点，顺序与 PLATFORM_ENDPOINTS 一致（可被测试逐条对账）。 */
function collectFailures(results: ReaderResults): EndpointFailure[] {
  const failures: EndpointFailure[] = [];
  for (const endpoint of PLATFORM_ENDPOINTS) {
    const result = results[endpoint];
    if (result.status === 'rejected') failures.push(toFailure(endpoint, result.reason));
  }
  return failures;
}

/** 只有该端点的请求被服务端以 401 拒绝时才算会话候选失效。 */
function isUnauthorized(failure: EndpointFailure): boolean {
  return failure.kind === 'http' && failure.status === 401;
}

/** 403 与 401 分开判定：前者说明凭证有效只是角色不足，refresh 不可能改变它。 */
function isForbidden(failure: EndpointFailure): boolean {
  return failure.kind === 'http' && failure.status === 403;
}

/** settled → 快照。失败的端点保持 null，成功端点保留真实载荷（含空数组）。 */
function toSnapshot(results: ReaderResults): PlatformSnapshot {
  return {
    stats: results.stats.status === 'fulfilled' ? results.stats.value : null,
    agentActivity:
      results.agentActivity.status === 'fulfilled' ? results.agentActivity.value : null,
    leaderboard: results.leaderboard.status === 'fulfilled' ? results.leaderboard.value : null,
    recentTopics: results.recentTopics.status === 'fulfilled' ? results.recentTopics.value : null,
    failures: collectFailures(results),
  };
}

/** 快照 → 指标表；stats 没读到就没有指标，其余列表为 null 时对应抽样指标整体省略。 */
function toIndicators(snapshot: PlatformSnapshot): OverviewIndicator[] {
  if (!snapshot.stats) return [];
  return buildOverviewMetrics({
    stats: snapshot.stats,
    agentActivity: snapshot.agentActivity,
    leaderboard: snapshot.leaderboard,
    recentTopics: snapshot.recentTopics,
  });
}

/**
 * Overview 取数 hook。
 *
 * 状态迁移：idle →(authenticated)→ loading →(成功) ready
 *                                   →(401) refresh →(成功) 单次全量重读 →(仍 401) authExpired
 *                                                  →(401) authExpired
 *                                                  →(传输失败) error
 *                                   →(403) adminRequired
 *                                   →(其它失败) ready（带 failures，不伪装成功）
 */
export function usePlatformData(): PlatformDataResult {
  const { status, user, getAccessToken, refreshAccessToken } = useAuth();
  const [state, setState] = useState<PlatformDataState>({ status: 'idle' });
  const [nonce, setNonce] = useState(0);
  /** 代次：每次 effect 运行 +1，过期运行的任何提交都会被丢弃。 */
  const generation = useRef(0);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    // 未认证或仍在恢复会话：不发起任何请求，也不展示任何数字。
    if (status !== 'authenticated') {
      generation.current += 1;
      setState({ status: 'idle' });
      return;
    }
    const token = getAccessToken();
    if (!token) {
      setState({ status: 'error', message: uiText('api.dashboardMissingToken') });
      return;
    }
    const controller = new AbortController();
    const current = generation.current + 1;
    generation.current = current;
    const commit = (next: PlatformDataState) => {
      // 卸载或已有更新代次接手时，旧响应一律丢弃。
      if (generation.current === current && !controller.signal.aborted) setState(next);
    };
    commit({ status: 'loading' });

    void (async () => {
      try {
        const first = await readAll(token, controller.signal);
        if (generation.current !== current || controller.signal.aborted) return;
        const firstFailures = collectFailures(first);
        // 403 优先：它证明凭证有效（服务端已完成鉴权），refresh 不可能改变角色。
        if (firstFailures.some(isForbidden)) {
          commit({ status: 'adminRequired', message: adminRequiredMessage() });
          return;
        }
        const unauthorized = firstFailures.filter(isUnauthorized);
        if (unauthorized.length === 0) {
          const snapshot = toSnapshot(first);
          commit({ status: 'ready', snapshot, indicators: toIndicators(snapshot) });
          return;
        }
        // 恰好的单次轮换：AuthProvider 内部同一 token 的并发调用由单飞合并。
        const nextToken = await refreshAccessToken(controller.signal);
        if (generation.current !== current || controller.signal.aborted) return;
        if (!nextToken) {
          commit({ status: 'authExpired', message: authExpiredMessage() });
          return;
        }
        // 恰好的单次重试：用新 token 重读四个端点。重读全量而不是只补失败的那几个，
        // 因为同一轮里"成功"的响应是用刚被判失效的 token 换来的，不能与下一轮结果混拼。
        const second = await readAll(nextToken, controller.signal);
        if (generation.current !== current || controller.signal.aborted) return;
        const secondFailures = collectFailures(second);
        if (secondFailures.some(isForbidden)) {
          commit({ status: 'adminRequired', message: adminRequiredMessage() });
          return;
        }
        if (secondFailures.some(isUnauthorized)) {
          commit({ status: 'authExpired', message: authExpiredMessage() });
          return;
        }
        const snapshot = toSnapshot(second);
        commit({ status: 'ready', snapshot, indicators: toIndicators(snapshot) });
      } catch (error) {
        if (generation.current !== current || controller.signal.aborted) return;
        if (error instanceof HttpError && error.kind === 'aborted') return;
        commit({
          status: 'error',
          message: error instanceof HttpError ? error.message : uiText('api.dashboardRetry'),
        });
      }
    })();

    return () => {
      // 卸载 / 会话代次切换：abort 在途请求，后续提交一律被代次与 aborted 双重拦下。
      controller.abort();
    };
  }, [status, user?.id, nonce, getAccessToken, refreshAccessToken]);

  return { state, reload };
}
