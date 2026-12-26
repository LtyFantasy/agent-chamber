/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Chamber Memory 的可恢复 URL、三 Tab 归属、账本/星图视图、字面窗口过滤与更正链派生。
 * [代码职责] 提供纯函数 URL 合同和确定性数据投影，不持有请求或 React 状态。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Chamber 核心工作台与详情」；plans/web-next-memory-20261124.md。
 * [关键不变量] 已失效按 status 优先归属；字面搜索只读当前窗口；URL 恢复没有召回副作用；
 *            链 cap/孤儿/withdrawn/链外选择不得伪装成完整主链。
 * [关联代码] src/scenes/memory/MemoryWorkbench.tsx、MemoryDetailScene.tsx；tests/memory-routes.test.ts。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import type { MemoryFormationState, MemoryNominationStatus } from '@agent-chamber/shared';
import type { MemoryNomination, MemoryRecallItem } from './memory-api';

export const MEMORY_FORMATION_FILTERS = [
  'submitted',
  'failed',
  'conflict',
  'unknown',
  'rejected',
  'no_memory',
] as const;
export type MemoryFormationFilter = (typeof MEMORY_FORMATION_FILTERS)[number];
export type MemoryTab = 'committed' | 'nominations' | 'inactive';
export type MemorySearchMode = 'semantic' | 'literal';
/** 账本、星图与用量使用同一个项目 URL，切视图时保留账本浏览状态。 */
export type MemoryViewMode = 'ledger' | 'graph' | 'usage';
export interface MemoryWorkbenchQuery {
  project: string | null;
  tab: MemoryTab;
  q: string;
  mode: MemorySearchMode;
  view?: MemoryViewMode;
  page: number;
  formation: 'all' | MemoryFormationFilter;
}
export type MemoryQueryRecord = Record<string, string | string[] | undefined>;
export type MemoryQueryInput = string | URLSearchParams | MemoryQueryRecord;
const MEMORY_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function normalizeMemoryRouteId(value: string | null | undefined): string | null {
  const raw = value?.trim() || null;
  return raw && MEMORY_UUID.test(raw) ? raw.toLowerCase() : raw;
}

function paramsOf(input: MemoryQueryInput): URLSearchParams {
  if (typeof input === 'string')
    return new URLSearchParams(input.includes('?') ? input.slice(input.indexOf('?') + 1) : input);
  if (input instanceof URLSearchParams) return input;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) params.set(key, first);
  }
  return params;
}
function pageOf(raw: string | null): number {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return 1;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= 1_000_000 ? value : 1;
}
export function parseMemoryWorkbenchQuery(input: MemoryQueryInput): MemoryWorkbenchQuery {
  const params = paramsOf(input);
  const rawTab = params.get('tab');
  const rawMode = params.get('mode');
  const rawView = params.get('view');
  const rawFormation = params.get('formation');
  const tab: MemoryTab = rawTab === 'nominations' || rawTab === 'inactive' ? rawTab : 'committed';
  return {
    project: normalizeMemoryRouteId(params.get('project')),
    tab,
    q: (params.get('q') ?? '').trim(),
    mode: rawMode === 'literal' ? 'literal' : 'semantic',
    view: rawView === 'graph' || rawView === 'usage' ? rawView : 'ledger',
    page: tab === 'committed' ? pageOf(params.get('page')) : 1,
    formation:
      tab === 'nominations'
        ? (MEMORY_FORMATION_FILTERS.find((value) => value === rawFormation) ?? 'all')
        : 'all',
  };
}
export function memoryWorkbenchHref(query: MemoryWorkbenchQuery): string {
  const params = new URLSearchParams();
  if (query.project) params.set('project', query.project);
  if (query.tab !== 'committed') params.set('tab', query.tab);
  if (query.q) params.set('q', query.q);
  if (query.mode !== 'semantic') params.set('mode', query.mode);
  if (query.view && query.view !== 'ledger') params.set('view', query.view);
  if (query.tab === 'committed' && query.page > 1) params.set('page', String(query.page));
  if (query.tab === 'nominations' && query.formation !== 'all')
    params.set('formation', query.formation);
  const search = params.toString();
  return `/memory${search ? `?${search}` : ''}`;
}
export function memoryDetailHref(
  id: string,
  projectId?: string | null,
  version?: string | null,
  from?: string | null,
): string {
  const params = new URLSearchParams();
  if (projectId) params.set('project', projectId);
  if (version) params.set('v', version);
  if (from && parseMemoryDetailFrom(from)) params.set('from', from);
  const search = params.toString();
  return `/memory/${encodeURIComponent(id)}${search ? `?${search}` : ''}`;
}
export function parseMemoryDetailVersion(value: string | string[] | undefined): string | null {
  return normalizeMemoryRouteId(Array.isArray(value) ? value[0] : value);
}
export function parseMemoryDetailFrom(
  value: string | string[] | undefined,
): MemoryWorkbenchQuery | null {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!raw || !/^\/memory(?:\?[^\s#]*)?$/.test(raw)) return null;
  const query = parseMemoryWorkbenchQuery(raw);
  if (
    !query.project ||
    normalizeMemoryRouteId(query.project) !== query.project ||
    !MEMORY_UUID.test(query.project)
  )
    return null;
  return query;
}

export function memoryDetailFrom(query: MemoryWorkbenchQuery): string | null {
  return query.project && MEMORY_UUID.test(query.project) ? memoryWorkbenchHref(query) : null;
}

/** Inactive is a status-owned bucket, even when its formation state also matches a nomination filter. */
export function memoryTabForRow(
  row: Pick<MemoryNomination, 'status' | 'formationState'>,
): MemoryTab | null {
  if (row.status === 'superseded' || row.status === 'withdrawn') return 'inactive';
  if (row.status !== 'active') return null;
  return row.formationState === 'committed'
    ? 'committed'
    : MEMORY_FORMATION_FILTERS.some((state) => state === row.formationState)
      ? 'nominations'
      : null;
}
export function memoryLiteralMatch(row: MemoryNomination, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  const content =
    row.projection === 'full'
      ? [row.subject, row.scope, row.category, row.contentExcerpt]
      : [row.category];
  return content.join('\n').toLocaleLowerCase().includes(needle);
}
export function memoryMergeByCreatedAt(
  groups: readonly (readonly MemoryNomination[])[],
): MemoryNomination[] {
  const rows = new Map<string, MemoryNomination>();
  for (const group of groups) for (const row of group) if (!rows.has(row.id)) rows.set(row.id, row);
  return [...rows.values()].sort((a, b) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : b.createdAt.localeCompare(a.createdAt),
  );
}
export function memoryRecallItemScore(item: Pick<MemoryRecallItem, 'score'>): number | null {
  return typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null;
}
export function memoryRecallScoresInformative(items: readonly MemoryRecallItem[]): boolean {
  if (!items.length) return false;
  const scores = items.map(memoryRecallItemScore);
  return !scores.some((score) => score === null) && new Set(scores).size > 1;
}
export function memoryPagination(total: number, page: number, pageSize: number) {
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  return { totalPages, hasPrev: page > 1, hasNext: page < totalPages };
}

export interface MemoryChainView {
  nodes: MemoryNomination[];
  withdrawn: MemoryNomination[];
  currentId: string | null;
  truncated: boolean;
  anchorMissing: boolean;
}
export function buildMemoryCorrectionChain(
  rows: readonly MemoryNomination[],
  anchorId: string,
  _selectedId: string,
  truncated: boolean,
): MemoryChainView {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const anchor = byId.get(anchorId);
  // An explicit cross-project ?v= is detail content only; never re-anchor A's chain to B.
  if (!anchor) return { nodes: [], withdrawn: [], currentId: null, truncated, anchorMissing: true };
  const adjacency = new Map<string, string[]>();
  const link = (from: string, to: string) =>
    adjacency.set(from, [...(adjacency.get(from) ?? []), to]);
  for (const row of rows) {
    // Missing parents are valid bounded-window roots; self links are ignored rather than recursed forever.
    if (!row.correctionOf || row.correctionOf === row.id || !byId.has(row.correctionOf)) continue;
    link(row.id, row.correctionOf);
    link(row.correctionOf, row.id);
  }
  const visited = new Set<string>();
  const stack = [anchor.id];
  const component: MemoryNomination[] = [];
  while (stack.length) {
    const id = stack.pop() as string;
    if (visited.has(id)) continue;
    visited.add(id);
    const row = byId.get(id);
    if (row) component.push(row);
    for (const next of adjacency.get(id) ?? []) if (!visited.has(next)) stack.push(next);
  }
  const chronological = (a: MemoryNomination, b: MemoryNomination) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt);
  const nodes = component.filter((row) => row.status !== 'withdrawn').sort(chronological);
  const nodeIds = new Set(nodes.map((row) => row.id));
  const withdrawn = rows
    .filter(
      (row) => row.status === 'withdrawn' && row.correctionOf && nodeIds.has(row.correctionOf),
    )
    .sort(chronological);
  const corrected = new Set(
    nodes.map((row) => row.correctionOf).filter((id): id is string => !!id),
  );
  const heads = nodes.filter((row) => !corrected.has(row.id));
  return {
    nodes,
    withdrawn,
    currentId: (heads.at(-1) ?? nodes.at(-1))?.id ?? null,
    truncated,
    anchorMissing: false,
  };
}

export const MEMORY_STATUS_LABEL: Record<MemoryNominationStatus, string> = {
  get active() {
    return uiText('common.active');
  },
  get superseded() {
    return uiText('memory.superseded');
  },
  get withdrawn() {
    return uiText('memory.withdrawn');
  },
};
export const MEMORY_FORMATION_LABEL: Record<MemoryFormationState, string> = {
  get submitted() {
    return uiText('memory.submitted');
  },
  get committed() {
    return uiText('memory.committed');
  },
  get no_memory() {
    return uiText('memory.noMemory');
  },
  get rejected() {
    return uiText('common.rejected');
  },
  get failed() {
    return uiText('memory.formationFailed');
  },
  get unknown() {
    return uiText('common.unknownResult');
  },
  get conflict() {
    return uiText('memory.conflict');
  },
};
