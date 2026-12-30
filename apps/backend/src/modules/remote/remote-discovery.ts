/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · 设备范围
 * [代码职责] 分离首次授权、所有者策略和动态目录。只投影最终可访问工作区。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §12.18、§12.30、§12.45
 * [关键不变量] 设备不能改变授权方式、排除项或把旧的工作区 ID 转给另一个项目。
 *   RH-14 新增客户端不扩大旧版的显式子集。全量发现继续覆盖 DSH 和 Claude。
 *   RH-62 原设备的协作默认值可能允许读取正文，旧授权须显式开启 Antigravity。
 * [修改检查] 核对旧配对、撤权重连、Agent 授权与协议往返。
 * =============================================================================
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  discoveryAllows,
  type AuthorizationPreview,
  type DiscoveryPolicy,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';

/** Private endpoint JSON. Only policy is returned to the device. */
export interface DiscoveryState {
  /** Private JSON marker. Prior explicit client selections named only the original clients. */
  dshAware?: true;
  claudeAware?: true;
  antigravityAware?: true;
  initial: RemoteWorkspace[];
  catalog: RemoteWorkspace[];
  policy: DiscoveryPolicy;
}

/** Project legacy exclusions consistently for pending authorizations, devices and the owner. */
export function discoveryExclusions(
  { excludedHarnesses }: NonNullable<AuthorizationPreview['discovery']>,
  dshAware = false,
  claudeAware = false,
  antigravityAware = false,
): DiscoveryPolicy['excludedHarnesses'] {
  const excluded = [...excludedHarnesses];
  if (excludedHarnesses.length && !dshAware && !excluded.includes('deepseek-harness'))
    excluded.push('deepseek-harness');
  if (excludedHarnesses.length && !claudeAware && !excluded.includes('claude-code'))
    excluded.push('claude-code');
  if (!antigravityAware && !excluded.includes('antigravity')) excluded.push('antigravity');
  return excluded;
}

export function effectivePolicy({
  policy,
  dshAware,
  claudeAware,
  antigravityAware,
}: DiscoveryState): DiscoveryPolicy {
  if (policy.mode === 'selected') return { ...policy };
  return {
    ...policy,
    excludedHarnesses: discoveryExclusions(policy, dshAware, claudeAware, antigravityAware),
  };
}

export function initialDiscovery(
  initial: RemoteWorkspace[],
  automatic?: AuthorizationPreview['discovery'],
): DiscoveryState {
  return {
    dshAware: true,
    claudeAware: true,
    antigravityAware: true,
    initial,
    catalog: initial,
    policy: {
      mode: automatic ? 'all' : 'selected',
      revision: 1,
      excludedHarnesses: automatic?.excludedHarnesses ?? [],
      excludedProjects: [],
    },
  };
}

/** The effective list is the only input to the existing session and command gates. */
export function effectiveWorkspaces(state: DiscoveryState): RemoteWorkspace[] {
  const { initial, catalog } = state;
  const policy = effectivePolicy(state);
  if (policy.mode === 'selected') {
    // Preserve the immutable pairing hello but keep learned project identities
    // across mode changes so an exception cannot fall back to the defaults.
    const indexed = new Map(catalog.map((row) => [row.workspaceId, row]));
    return initial.map((row) => {
      const known = indexed.get(row.workspaceId);
      return !row.projectId && known?.projectId && known.installationId === row.installationId
        ? { ...row, projectId: known.projectId }
        : row;
    });
  }
  // An upgraded fixed directory needs a project key before it can be safely filtered by path.
  return catalog.filter(
    (row) => (row.projectId || !policy.excludedProjects.length) && discoveryAllows(policy, row),
  );
}

export function changePolicy(
  state: DiscoveryState | null,
  request: DiscoveryPolicy,
  claudeAware = false,
  antigravityAware = false,
): DiscoveryState {
  if (!state || state.policy.revision !== request.revision)
    throw new ConflictException('Refresh device settings');
  const known = new Set(state.catalog.map((w) => w.projectId));
  if (
    (request.mode === 'selected' && !state.initial.length) ||
    request.excludedProjects.some((id) => !known.has(id))
  )
    throw new BadRequestException('Invalid device selection');
  // An older browser may have no Claude switch. Even "reset all" must preserve a prior
  // exclusion. A project-only change to an existing all-client grant retains that grant.
  const excludedHarnesses = discoveryExclusions(request, true, claudeAware, true);
  if (
    !claudeAware &&
    request.mode === 'all' &&
    !excludedHarnesses.length &&
    (state.policy.mode === 'selected' ||
      effectivePolicy(state).excludedHarnesses.includes('claude-code'))
  )
    excludedHarnesses.push('claude-code');
  // A browser without the switch may edit other projects, but cannot grant a new client.
  if (
    !antigravityAware &&
    request.mode === 'all' &&
    !excludedHarnesses.includes('antigravity') &&
    (state.policy.mode === 'selected' ||
      excludedHarnesses.length > 0 ||
      effectivePolicy(state).excludedHarnesses.includes('antigravity'))
  )
    excludedHarnesses.push('antigravity');
  return {
    ...state,
    antigravityAware: true,
    dshAware: true,
    claudeAware: true,
    policy: { ...request, excludedHarnesses, revision: request.revision + 1 },
  };
}

/** Batch deltas can be replayed after network failure. Labels may change, identifiers cannot.
 * The same native directory on another harness shares a project exception, not a workspace ID.
 */
export function addProjects(state: DiscoveryState | null, rows: RemoteWorkspace[]): DiscoveryState {
  if (!state || state.policy.mode !== 'all')
    throw new ConflictException('Automatic discovery required');
  const byId = new Map(state.catalog.map((w) => [w.workspaceId, w]));
  const installations = new Map(state.catalog.map((w) => [w.harness, w.installationId]));
  const harnesses = new Map(state.catalog.map((w) => [w.installationId, w.harness]));
  let changed = false;
  for (const w of rows) {
    const prior = byId.get(w.workspaceId);
    if (
      !w.projectId ||
      (w.harness === 'antigravity' && w.create) ||
      (installations.has(w.harness) && installations.get(w.harness) !== w.installationId) ||
      (harnesses.has(w.installationId) && harnesses.get(w.installationId) !== w.harness) ||
      (prior &&
        (prior.installationId !== w.installationId ||
          prior.harness !== w.harness ||
          prior.create !== w.create ||
          (prior.projectId && prior.projectId !== w.projectId)))
    )
      throw new ConflictException('Conflicting project identity');
    if (prior?.projectId === w.projectId && prior.label === w.label) continue;
    changed = true;
    byId.set(w.workspaceId, w);
    installations.set(w.harness, w.installationId);
    harnesses.set(w.installationId, w.harness);
  }
  return changed ? { ...state, catalog: [...byId.values()] } : state;
}
