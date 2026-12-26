/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Memory 星图数据通道：把 Chamber 的 views/graph 与引擎详情投影成
 *            Hument MemoryBrowser 的 GraphPage / BrowserMemoryDetail / BrowserRepresentation。
 * [代码职责] 只经 http.ts 读取 REST；校验目标身份、分页页与五槽位阶梯后消费平台投影，
 *            不复制上游 80 字段 DTO（vendor 包与实现同版本，字段所有权归 @hument/memory-browser）。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Hument 星图嵌入」。
 * [关键不变量] 星图只读 engine.nodes/edges/node_page/edge_page/omitted_edge_count/navigation_edges，
 *            InfoNode 映射一律交给 vendor 的 projectGraph，禁止手写节点投影；
 *            详情必须校验 memory_id 与请求一致，阶梯必须五槽且 state 与 current 一致；
 *            群目录、图上归属与成员只消费 Chamber 的授权字段，不能读取 engine.memberships；
 *            这里不调用 projectGraph——运行时组件只在客户端适配器里加载。
 * [关联代码] src/scenes/memory/hument-source.ts、MemoryStarMap.tsx；src/lib/memory-api.ts。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ Hument 上游 schema 变更时对照 dist-embed/types 更新校验，禁止放宽身份校验
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import type { MemoryViewResolution } from '@agent-chamber/shared';
import type {
  BrowserGroupDetail,
  BrowserMemoryDetail,
  BrowserRepresentation,
  BrowserRepresentationHistory,
  GraphGroup,
  GraphPage,
} from '@hument/memory-browser';
import type { MemoryProjectionPage } from './memory-api';
import { readMemoryHistory, readMemoryRepresentation } from './memory-api';
import { HttpError, httpRequest, isRecord } from './http';

/** Hument 图关系类型；与 workbench-graph-edge.schema 单源对应。 */
export const MEMORY_GRAPH_RELATION_TYPES = [
  'derived_from',
  'supports',
  'contradicts',
  'supersedes',
  'part_of',
] as const;
export type MemoryGraphRelationType = (typeof MEMORY_GRAPH_RELATION_TYPES)[number];
const LADDER_STATES = [
  'current_materialized',
  'historical_only',
  'missing_within_available',
  'beyond_available',
] as const;
const RESOLUTIONS = ['R0', 'R1', 'R2', 'R3', 'R4'] as const;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function invalid(detail: string): never {
  throw new HttpError('invalid-response', uiText('memory.invalidGraphPayload', { value: detail }));
}
function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(uiText('common.expectedObject', { value: path }));
  return value;
}
function string(
  raw: Record<string, unknown>,
  key: string,
  path: string,
  allowEmpty = false,
): string {
  const value = raw[key];
  if (typeof value !== 'string' || (!allowEmpty && !value))
    invalid(uiText('common.expectedFieldString', { value: path, value2: key }));
  return value;
}
function boolean(raw: Record<string, unknown>, key: string, path: string): boolean {
  const value = raw[key];
  if (typeof value !== 'boolean')
    invalid(uiText('common.expectedFieldBoolean', { value: path, value2: key }));
  return value;
}
function integer(raw: Record<string, unknown>, key: string, path: string, minimum = 0): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum)
    invalid(uiText('memory.invalidInteger', { value: path, value2: key }));
  return value;
}
function iso(raw: Record<string, unknown>, key: string, path: string): string {
  const value = string(raw, key, path);
  if (Number.isNaN(Date.parse(value)))
    invalid(uiText('memory.invalidTime', { value: path, value2: key }));
  return value;
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value))
    invalid(uiText('memory.notAllowed', { value: path }));
  return value as T;
}
function strings(raw: Record<string, unknown>, key: string, path: string): string[] {
  const value = raw[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    invalid(uiText('memory.invalidStringArray', { value: path, value2: key }));
  return value as string[];
}
function encoded(value: string): string {
  return encodeURIComponent(value);
}

function parseProjectionPage(value: unknown, path: string): MemoryProjectionPage {
  const raw = record(value, path);
  if (raw.total_kind !== 'exact') invalid(uiText('memory.expectedExactTotal', { value: path }));
  return {
    total: integer(raw, 'total', path),
    total_kind: 'exact',
    loaded: integer(raw, 'loaded', path),
    next_cursor: string(raw, 'next_cursor', path, true),
    partial: boolean(raw, 'partial', path),
    truncated: boolean(raw, 'truncated', path),
    truncation_reason: string(raw, 'truncation_reason', path, true),
  };
}

/** 星图页 + 空间键：空间键取引擎 target.workspace_id，缺失时退回项目 ID（只用于分组命名）。 */
export interface MemoryGraphPage {
  spaceKey: string;
  page: GraphPage;
}

/**
 * 读取一个项目的记忆关系图页。
 *
 * 平台已按来源权限过滤（filteredByPermission），因此这里直接消费 engine.nodes/edges，
 * 群归属只从平台响应外层读取。旧引擎省略该字段时仍展示普通星图。
 */
export async function readMemoryGraphPage(
  token: string,
  projectId: string,
  signal: AbortSignal,
): Promise<MemoryGraphPage> {
  if (!UUID.test(projectId)) throw new HttpError('http', uiText('memory.invalidProjectId'), 400);
  const raw = record(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/graph`,
      accessToken: token,
      signal,
    }),
    'graph',
  );
  const engine = record(raw.engine, 'graph.engine');
  if (!Array.isArray(engine.nodes)) invalid(uiText('memory.invalidGraphNodes'));
  if (!Array.isArray(engine.edges)) invalid(uiText('memory.invalidGraphEdges'));
  const target = isRecord(engine.target) ? engine.target : null;
  const workspaceId = target && typeof target.workspace_id === 'string' ? target.workspace_id : '';
  const nodes = engine.nodes.map((item, index) => {
    const path = `graph.nodes[${index}]`;
    const node = record(item, path);
    string(node, 'memory_id', path);
    string(node, 'kind', path);
    string(node, 'status', path);
    string(node, 'active_resolution', path);
    string(node, 'available_resolution', path);
    string(node, 'label', path, true);
    string(node, 'preview', path, true);
    iso(node, 'created_at', path);
    iso(node, 'updated_at', path);
    if (node.search_tags !== undefined) strings(node, 'search_tags', path);
    return node;
  });
  const edges = engine.edges.map((item, index) => {
    const path = `graph.edges[${index}]`;
    const edge = record(item, path);
    return {
      relation_id: string(edge, 'relation_id', path),
      from_id: string(edge, 'from_id', path),
      to_id: string(edge, 'to_id', path),
      type: oneOf(edge.type, MEMORY_GRAPH_RELATION_TYPES, `${path}.type`),
    };
  });
  const navigationEdges =
    engine.navigation_edges === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(engine.navigation_edges))
            invalid(uiText('memory.invalidNavigationEdges'));
          return engine.navigation_edges.map((item, index) => {
            const path = `graph.navigation_edges[${index}]`;
            const link = record(item, path);
            return {
              link_id: string(link, 'link_id', path),
              from_id: string(link, 'from_id', path),
              to_id: string(link, 'to_id', path),
            };
          });
        })();
  let memberships: GraphPage['memberships'];
  if (raw.groupMemberships !== undefined) {
    if (!Array.isArray(raw.groupMemberships)) invalid(uiText('memory.invalidGroupMemberships'));
    const nodeIds = new Set(nodes.map((node) => node.memory_id));
    memberships = raw.groupMemberships.map((item, index) => {
      const path = `graph.groupMemberships[${index}]`;
      const membership = record(item, path);
      const memoryId = string(membership, 'memoryId', path);
      if (!nodeIds.has(memoryId)) invalid(uiText('memory.nodeOutsidePage', { value: path }));
      return { group_id: string(membership, 'groupId', path), memory_id: memoryId };
    });
  }
  return {
    spaceKey: workspaceId || projectId,
    page: {
      nodes: nodes as unknown as GraphPage['nodes'],
      edges,
      navigation_edges: navigationEdges,
      memberships,
      node_page: parseProjectionPage(engine.node_page, 'graph.node_page'),
      edge_page: parseProjectionPage(engine.edge_page, 'graph.edge_page'),
      omitted_edge_count: integer(engine, 'omitted_edge_count', 'graph.engine'),
    },
  };
}

/** 目录只包含当前账号有原始成员可读的群。展示文本使用通用群标签。 */
export async function readBrowserGroupDirectory(
  token: string,
  projectId: string,
  signal: AbortSignal,
): Promise<GraphGroup[]> {
  const raw = record(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/groups`,
      accessToken: token,
      signal,
    }),
    'groupDirectory',
  );
  const ids = strings(raw, 'groupIds', 'groupDirectory');
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length)
    invalid(uiText('memory.invalidGroupIds'));
  return ids.map((group_id) => ({
    group_id,
    name: uiText('memory.groupName', { value: group_id.slice(-8) }),
  }));
}

/** 将平台的授权成员页投影为组件合同，缺少可授权出处的正文与元数据不交付。 */
export async function readBrowserGroupDetail(
  token: string,
  projectId: string,
  groupId: string,
  cursor: string,
  signal?: AbortSignal,
): Promise<BrowserGroupDetail> {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : '';
  const raw = record(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/groups/${encoded(groupId)}${query}`,
      accessToken: token,
      signal,
    }),
    'groupDetail',
  );
  if (string(raw, 'groupId', 'groupDetail') !== groupId) invalid(uiText('memory.groupIdMismatch'));
  if (!Array.isArray(raw.members)) invalid(uiText('memory.invalidGroupMembers'));
  const members = raw.members.map((item, index) => {
    const path = `groupDetail.members[${index}]`;
    const member = record(item, path);
    return {
      memory_id: string(member, 'memoryId', path),
      ...(member.currentHeadMemoryId === undefined
        ? {}
        : { current_head_memory_id: string(member, 'currentHeadMemoryId', path) }),
    };
  });
  const count = integer(raw, 'visibleMemberCount', 'groupDetail', 1);
  if (
    members.length === 0 ||
    members.length > count ||
    new Set(members.map((item) => item.memory_id)).size !== members.length
  ) {
    invalid(uiText('memory.memberCountMismatch'));
  }
  const next = raw.nextCursor === undefined ? undefined : string(raw, 'nextCursor', 'groupDetail');
  return {
    members,
    visible_member_count: count,
    ...(next === undefined ? {} : { next_cursor: next }),
    summary: [],
    support: [],
    support_status: '',
    relations: [],
  };
}

/**
 * 读取单条记忆的浏览器详情（memory + 表示阶梯 + 锚点 + 正式关系）。
 *
 * 只校验组件真正消费的身份与结构字段；其余字段原样透传，避免与上游 DTO 双写漂移。
 */
export async function readBrowserMemoryDetail(
  token: string,
  projectId: string,
  engineMemoryId: string,
  signal: AbortSignal,
): Promise<BrowserMemoryDetail> {
  const raw = record(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/memories/${encoded(engineMemoryId)}`,
      accessToken: token,
      signal,
    }),
    'memoryDetail',
  );
  const engine = record(raw.engine, 'memoryDetail.engine');
  const memory = record(engine.memory, 'memoryDetail.memory');
  if (string(memory, 'memory_id', 'memoryDetail.memory') !== engineMemoryId)
    invalid(uiText('memory.memoryIdMismatch'));
  for (const key of [
    'kind',
    'scope',
    'status',
    'active_resolution',
    'available_resolution',
  ] as const) {
    string(memory, key, 'memoryDetail.memory');
  }
  // 非 superseded 记忆的 head 就是自己；少数引擎版本省略该键，按同一语义补全而不是拒绝整页。
  if (typeof memory.head_memory_id !== 'string' || !memory.head_memory_id)
    memory.head_memory_id = engineMemoryId;
  iso(memory, 'created_at', 'memoryDetail.memory');
  iso(memory, 'updated_at', 'memoryDetail.memory');
  boolean(memory, 'confidence_present', 'memoryDetail.memory');
  strings(memory, 'evidence', 'memoryDetail.memory');
  strings(memory, 'contradiction', 'memoryDetail.memory');
  strings(memory, 'supersession', 'memoryDetail.memory');
  const provenance = record(memory.provenance, 'memoryDetail.memory.provenance');
  string(provenance, 'source_type', 'memoryDetail.memory.provenance');
  string(provenance, 'source_ref', 'memoryDetail.memory.provenance', true);

  const sections = record(engine.sections, 'memoryDetail.sections');
  const representations = record(sections.representations, 'memoryDetail.representations');
  if (!Array.isArray(representations.ladder)) invalid(uiText('memory.invalidRepresentationLadder'));
  const ladder = representations.ladder.map((item, index) => {
    const path = `memoryDetail.ladder[${index}]`;
    const slot = record(item, path);
    const state = oneOf(slot.state, LADDER_STATES, `${path}.state`);
    oneOf(slot.resolution, RESOLUTIONS, `${path}.resolution`);
    boolean(slot, 'active', path);
    integer(slot, 'historical_count', path);
    if (slot.current === null) {
      if (state === 'current_materialized')
        invalid(uiText('memory.stateMismatch', { value: path }));
      return slot;
    }
    const current = record(slot.current, `${path}.current`);
    string(current, 'representation_id', `${path}.current`);
    string(current, 'body', `${path}.current`, true);
    string(current, 'digest', `${path}.current`);
    boolean(current, 'current', `${path}.current`);
    integer(current, 'original_bytes', `${path}.current`);
    boolean(current, 'body_truncated', `${path}.current`);
    iso(current, 'created_at', `${path}.current`);
    if (state !== 'current_materialized') invalid(uiText('memory.stateMismatch', { value: path }));
    return slot;
  });
  if (ladder.length !== 5) invalid(uiText('memory.ladderSize'));

  const anchors = record(sections.anchors, 'memoryDetail.anchors');
  if (!Array.isArray(anchors.items)) invalid(uiText('memory.invalidAnchors'));
  parseProjectionPage(anchors.page, 'memoryDetail.anchors.page');
  const relations = record(sections.relations, 'memoryDetail.relations');
  if (!Array.isArray(relations.items)) invalid(uiText('memory.invalidRelations'));
  // 正式关系段的 authority 是常量；少数引擎版本省略该键，按合同补 'formal'，出现其它值仍拒绝。
  if (relations.authority !== undefined && relations.authority !== 'formal')
    invalid(uiText('memory.expectedFormalRelations'));
  relations.authority = 'formal';
  parseProjectionPage(relations.page, 'memoryDetail.relations.page');

  return {
    memory: memory as unknown as BrowserMemoryDetail['memory'],
    sections: {
      representations:
        representations as unknown as BrowserMemoryDetail['sections']['representations'],
      anchors: anchors as unknown as BrowserMemoryDetail['sections']['anchors'],
      relations: relations as unknown as BrowserMemoryDetail['sections']['relations'],
    },
  };
}

/** 读取指定表示正文；复用既有严格解析，只把 resolution 收窄成上游联合类型。 */
export async function readBrowserRepresentation(
  token: string,
  projectId: string,
  engineMemoryId: string,
  representationId: string,
  signal?: AbortSignal,
): Promise<BrowserRepresentation> {
  const body = await readMemoryRepresentation(
    token,
    projectId,
    engineMemoryId,
    representationId,
    signal,
  );
  return { ...body, resolution: oneOf(body.resolution, RESOLUTIONS, 'representation.resolution') };
}

/** 读取某分辨率的历史修订；cursor 直传 Chamber 历史端点，返回结构与 Hument BrowserRepresentationHistory 一致。 */
export async function readBrowserHistory(
  token: string,
  projectId: string,
  engineMemoryId: string,
  resolution: MemoryViewResolution,
  cursor: string,
  signal: AbortSignal,
): Promise<BrowserRepresentationHistory> {
  const history = await readMemoryHistory(
    token,
    projectId,
    engineMemoryId,
    resolution,
    signal,
    cursor,
  );
  return history as unknown as BrowserRepresentationHistory;
}
