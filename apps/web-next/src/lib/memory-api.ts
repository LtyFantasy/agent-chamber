/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Chamber Memory 的项目、账本、显式召回与单记忆引擎投影数据通道。
 * [代码职责] 只经 http.ts 读取既有 REST；用本地 DTO 和运行时解析守住 full/metadata、信任框与 snake_case 引擎合同。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Chamber 核心工作台与详情」；plans/web-next-memory-20261124.md。
 * [关键不变量] metadata 的 full 档键必须缺席；URL 恢复不得调用本文件的 recall；score 缺席不阻断结果；
 *            contextEpoch 只能是 0..1e9 的相对值；当前表示正文已在 ladder，不能再请求 representation；不调用 views/graph。
 * [关联代码] src/lib/memory-routes.ts、memory-source-routes.ts；src/scenes/memory/**；tests/memory-*.test.ts*。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  MEMORY_BINDING_TYPES,
  MEMORY_ENGINES,
  MEMORY_FORMATION_STATES,
  MEMORY_NOMINATION_STATUSES,
  MEMORY_PROJECT_STATUSES,
  MEMORY_RECALL_EMPTY_REASONS,
  MEMORY_SOURCE_READ_TOOLS,
  MEMORY_SOURCE_REF_TYPES,
  MEMORY_UNAVAILABLE_REASONS,
  MEMORY_VIEW_LADDER_STATES,
  MEMORY_VIEW_RESOLUTIONS,
  type MemoryBindingType,
  type MemoryEngine,
  type MemoryFormationState,
  type MemoryNominationStatus,
  type MemoryProjectStatus,
  type MemoryRecallEmptyReason,
  type MemorySourceReadTool,
  type MemorySourceRefType,
  type MemoryUnavailableReason,
  type MemoryViewLadderState,
  type MemoryViewResolution,
} from '@agent-chamber/shared';
import { HttpError, httpRequest, isRecord } from './http';

export const MEMORY_PROJECT_PAGE_SIZE = 100;
export const MEMORY_LEDGER_PAGE_SIZE = 20;
export const MEMORY_AGGREGATE_PAGE_SIZE = 100;
export const MEMORY_CHAIN_MAX_PAGES = 5;
export const MEMORY_RECALL_MAX_ITEMS = 20;
export const MEMORY_RECALL_QUERY_MAX_LENGTH = 16384;
export const MEMORY_CONTEXT_EPOCH_MAX = 1_000_000_000;
const MEMORY_EPOCH_ORIGIN_SECONDS = 1767225600;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function invalid(detail: string): never {
  throw new HttpError('invalid-response', uiText('memory.invalidPayload', { value: detail }));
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
function nullableString(raw: Record<string, unknown>, key: string, path: string): string | null {
  const value = raw[key];
  if (value === null) return null;
  if (typeof value !== 'string')
    invalid(uiText('memory.expectedNullableString', { value: path, value2: key }));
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
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    invalid(uiText('memory.invalidInteger', { value: path, value2: key }));
  }
  return value;
}
function iso(raw: Record<string, unknown>, key: string, path: string): string {
  const value = string(raw, key, path);
  if (Number.isNaN(Date.parse(value)))
    invalid(uiText('memory.invalidTime', { value: path, value2: key }));
  return value;
}
function nullableIso(raw: Record<string, unknown>, key: string, path: string): string | null {
  const value = nullableString(raw, key, path);
  if (value !== null && Number.isNaN(Date.parse(value)))
    invalid(uiText('memory.invalidTime', { value: path, value2: key }));
  return value;
}
function uuid(raw: Record<string, unknown>, key: string, path: string): string {
  const value = string(raw, key, path);
  if (!UUID.test(value)) invalid(uiText('memory.invalidUuid', { value: path, value2: key }));
  return value.toLowerCase();
}
function nullableUuid(raw: Record<string, unknown>, key: string, path: string): string | null {
  if (raw[key] === null) return null;
  return uuid(raw, key, path);
}
function oneOf<T extends string>(value: unknown, values: readonly T[], path: string): T {
  if (typeof value !== 'string') invalid(uiText('common.expectedString', { value: path }));
  return (
    values.find((item) => item === value) ?? invalid(uiText('memory.outsideRange', { value: path }))
  );
}
function nullableOneOf<T extends string>(
  value: unknown,
  values: readonly T[],
  path: string,
): T | null {
  return value === null ? null : oneOf(value, values, path);
}
function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) invalid(uiText('common.expectedArray', { value: path }));
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item)
      invalid(uiText('common.invalidListString', { value: path, value2: index }));
    return item;
  });
}
function encoded(id: string): string {
  return encodeURIComponent(id);
}

export interface MemoryBinding {
  type: MemoryBindingType;
  id: string;
}
export interface MemoryEngineAvailability {
  engine: MemoryEngine;
  available: boolean;
  reason: MemoryUnavailableReason | null;
}
export interface MemoryProject {
  id: string;
  slug: string;
  name: string;
  bindings: MemoryBinding[];
  engine: MemoryEngine;
  status: MemoryProjectStatus;
  retainQueryText: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  engineAvailability: MemoryEngineAvailability;
  canReadContent: boolean;
  canReadUsage: boolean;
}
export interface MemoryProjectPage {
  items: MemoryProject[];
  total: number;
  page: number;
  pageSize: number;
  provisioningAvailable?: boolean;
}
export interface MemorySource {
  type: MemorySourceRefType;
  id: string;
  parent: { type: string; id: string } | null;
  versionHash: string | null;
  headingPath: string | null;
  locator: string;
  moved: boolean;
  readWith: { tool: MemorySourceReadTool; params: Record<string, unknown> };
}
export interface MemoryEngineDiagnostics {
  admissionCause?: string;
  engineReasonCode?: string;
  errorDetail?: string;
  failureClass?: string;
  requestId?: string;
}
interface MemoryNominationBase {
  projection: 'full' | 'metadata';
  id: string;
  category: string;
  formationState: MemoryFormationState;
  status: MemoryNominationStatus;
  nominatorId: string;
  nominatorType: string;
  nominatorName: string | null;
  nominatorDeletedAt: string | null;
  projectId: string;
  correctionOf: string | null;
  reviewAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface MemoryMetadataNomination extends MemoryNominationBase {
  projection: 'metadata';
}
export interface MemoryFullNomination extends MemoryNominationBase {
  projection: 'full';
  subject: string;
  scope: string;
  effectiveNote: string | null;
  content?: string;
  contentExcerpt: string;
  contentTruncated: boolean;
  sourceRefs: Array<{ type: MemorySourceRefType; id: string; parentId?: string }>;
  sources: MemorySource[];
  engineMemoryIds: string[];
  recoveryPath: string | null;
  hint?: string | null;
  hintCode?: string | null;
  engineDiagnostics?: MemoryEngineDiagnostics;
  deferred: boolean;
}
export type MemoryNomination = MemoryMetadataNomination | MemoryFullNomination;
export interface MemoryNominationPage {
  items: MemoryNomination[];
  total: number;
  page: number;
  pageSize: number;
  engineAvailability: MemoryEngineAvailability;
}
export interface MemoryNominationFilters {
  page: number;
  pageSize: number;
  status?: MemoryNominationStatus;
  formationState?: MemoryFormationState;
}
export interface MemoryRecallItem {
  memoryId: string;
  ledgerId: string;
  category: string;
  subject: string;
  scope: string;
  score?: number;
  body: string;
  kind: string;
  resolution: string;
  status: string;
  derivation: 'sourced' | 'authorship';
  contentTruncated: boolean;
  reviewDue: boolean;
  sources: MemorySource[];
}
export interface MemoryRecallResponse {
  items: MemoryRecallItem[];
  emptyReason: MemoryRecallEmptyReason;
  filteredByPermission: boolean;
  engineDataSuspect: boolean;
  recallId: string;
  presentationEventId: string | null;
  trustLevel: 'untrusted_advisory';
  decisionAuthority: 'none';
  usageNote: string;
}
export interface MemoryRecallInput {
  query: string;
  view: 'current' | 'history';
  maxItems: number;
  contextIdentity: string;
  contextEpoch: number;
}
export interface MemoryCreateProjectInput {
  name: string;
  slug: string;
  engine: MemoryEngine;
  bindings: MemoryBinding[];
  engineWorkspaceId?: string;
  engineActorId?: string;
  engineCredentialRef?: string;
}
export interface MemoryBindingTarget {
  id: string;
  label: string;
}

function parseBinding(value: unknown, path: string): MemoryBinding {
  const raw = record(value, path);
  return { type: oneOf(raw.type, MEMORY_BINDING_TYPES, `${path}.type`), id: uuid(raw, 'id', path) };
}
function parseAvailability(value: unknown, path: string): MemoryEngineAvailability {
  const raw = record(value, path);
  const available = boolean(raw, 'available', path);
  const reason = nullableOneOf(raw.reason, MEMORY_UNAVAILABLE_REASONS, `${path}.reason`);
  if (available && reason !== null) invalid(uiText('memory.unexpectedReason', { value: path }));
  if (!available && reason === null) invalid(uiText('memory.missingReason', { value: path }));
  return { engine: oneOf(raw.engine, MEMORY_ENGINES, `${path}.engine`), available, reason };
}
export function parseMemoryProject(value: unknown, path = 'project'): MemoryProject {
  const raw = record(value, path);
  if (!Array.isArray(raw.bindings)) invalid(uiText('memory.invalidBindings', { value: path }));
  return {
    id: uuid(raw, 'id', path),
    slug: string(raw, 'slug', path),
    name: string(raw, 'name', path),
    bindings: raw.bindings.map((item, index) => parseBinding(item, `${path}.bindings[${index}]`)),
    engine: oneOf(raw.engine, MEMORY_ENGINES, `${path}.engine`),
    status: oneOf(raw.status, MEMORY_PROJECT_STATUSES, `${path}.status`),
    retainQueryText: boolean(raw, 'retainQueryText', path),
    createdBy: uuid(raw, 'createdBy', path),
    createdAt: iso(raw, 'createdAt', path),
    updatedAt: iso(raw, 'updatedAt', path),
    engineAvailability: parseAvailability(raw.engineAvailability, `${path}.engineAvailability`),
    canReadContent: boolean(raw, 'canReadContent', path),
    canReadUsage: boolean(raw, 'canReadUsage', path),
  };
}
export function parseMemoryProjectPage(value: unknown): MemoryProjectPage {
  const raw = record(value, 'projects');
  if (!Array.isArray(raw.items)) invalid(uiText('memory.invalidProjects'));
  const page = integer(raw, 'page', 'projects', 1);
  const pageSize = integer(raw, 'pageSize', 'projects', 1);
  const total = integer(raw, 'total', 'projects');
  const items = raw.items.map((item, index) =>
    parseMemoryProject(item, `projects.items[${index}]`),
  );
  if (items.length > pageSize || total < items.length)
    invalid(uiText('memory.projectCountMismatch'));
  if (raw.provisioningAvailable !== undefined && typeof raw.provisioningAvailable !== 'boolean') {
    invalid(uiText('memory.invalidProvisioningFlag'));
  }
  return { items, total, page, pageSize, provisioningAvailable: raw.provisioningAvailable };
}
function parseSource(value: unknown, path: string): MemorySource {
  const raw = record(value, path);
  let parent: MemorySource['parent'] = null;
  if (raw.parent !== null) {
    const parentRaw = record(raw.parent, `${path}.parent`);
    parent = {
      type: string(parentRaw, 'type', `${path}.parent`),
      id: uuid(parentRaw, 'id', `${path}.parent`),
    };
  }
  const readWith = record(raw.readWith, `${path}.readWith`);
  return {
    type: oneOf(raw.type, MEMORY_SOURCE_REF_TYPES, `${path}.type`),
    id: uuid(raw, 'id', path),
    parent,
    versionHash: nullableString(raw, 'versionHash', path),
    headingPath: nullableString(raw, 'headingPath', path),
    locator: string(raw, 'locator', path),
    moved: boolean(raw, 'moved', path),
    readWith: {
      tool: oneOf(readWith.tool, MEMORY_SOURCE_READ_TOOLS, `${path}.readWith.tool`),
      params: record(readWith.params, `${path}.readWith.params`),
    },
  };
}
const FULL_ONLY_KEYS = [
  'subject',
  'scope',
  'effectiveNote',
  'content',
  'contentExcerpt',
  'contentTruncated',
  'sourceRefs',
  'sources',
  'engineNominationId',
  'engineCanonicalNominationId',
  'engineJobId',
  'engineMemoryIds',
  'engineCorrectionId',
  'correctionTargetMemoryId',
  'clientRequestId',
  'recoveryPath',
  'engineDiagnostics',
  'deferred',
  'hint',
  'hintCode',
  'currentExecution',
] as const;
function parseDiagnostics(value: unknown, path: string): MemoryEngineDiagnostics {
  const raw = record(value, path);
  const result: MemoryEngineDiagnostics = {};
  for (const key of [
    'admissionCause',
    'engineReasonCode',
    'errorDetail',
    'failureClass',
    'requestId',
  ] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'string')
        invalid(uiText('common.expectedFieldString', { value: path, value2: key }));
      result[key] = raw[key];
    }
  }
  return result;
}
export function parseMemoryNomination(
  value: unknown,
  path = 'nomination',
  detail = false,
): MemoryNomination {
  const raw = record(value, path);
  const base: MemoryNominationBase = {
    projection: oneOf(raw.projection, ['full', 'metadata'] as const, `${path}.projection`),
    id: uuid(raw, 'id', path),
    category: string(raw, 'category', path),
    formationState: oneOf(raw.formationState, MEMORY_FORMATION_STATES, `${path}.formationState`),
    status: oneOf(raw.status, MEMORY_NOMINATION_STATUSES, `${path}.status`),
    nominatorId: uuid(raw, 'nominatorId', path),
    nominatorType: string(raw, 'nominatorType', path),
    nominatorName: nullableString(raw, 'nominatorName', path),
    nominatorDeletedAt: nullableIso(raw, 'nominatorDeletedAt', path),
    projectId: uuid(raw, 'projectId', path),
    correctionOf: nullableUuid(raw, 'correctionOf', path),
    reviewAt: nullableIso(raw, 'reviewAt', path),
    createdAt: iso(raw, 'createdAt', path),
    updatedAt: iso(raw, 'updatedAt', path),
  };
  if (base.projection === 'metadata') {
    for (const key of FULL_ONLY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, key))
        invalid(uiText('memory.metadataFieldForbidden', { value: path, value2: key }));
    }
    return { ...base, projection: 'metadata' };
  }
  if (!Array.isArray(raw.sources) || !Array.isArray(raw.sourceRefs))
    invalid(uiText('memory.invalidFullSources', { value: path }));
  const sourceRefs = raw.sourceRefs.map((item, index) => {
    const ref = record(item, `${path}.sourceRefs[${index}]`);
    const parsed: MemoryFullNomination['sourceRefs'][number] = {
      type: oneOf(ref.type, MEMORY_SOURCE_REF_TYPES, `${path}.sourceRefs[${index}].type`),
      id: uuid(ref, 'id', `${path}.sourceRefs[${index}]`),
    };
    if (ref.parentId !== undefined)
      parsed.parentId = uuid(ref, 'parentId', `${path}.sourceRefs[${index}]`);
    return parsed;
  });
  const full: MemoryFullNomination = {
    ...base,
    projection: 'full',
    subject: string(raw, 'subject', path),
    scope: string(raw, 'scope', path),
    effectiveNote: nullableString(raw, 'effectiveNote', path),
    contentExcerpt: string(raw, 'contentExcerpt', path, true),
    contentTruncated: boolean(raw, 'contentTruncated', path),
    sourceRefs,
    sources: raw.sources.map((item, index) => parseSource(item, `${path}.sources[${index}]`)),
    engineMemoryIds: strings(raw.engineMemoryIds, `${path}.engineMemoryIds`),
    recoveryPath: nullableString(raw, 'recoveryPath', path),
    deferred: boolean(raw, 'deferred', path),
  };
  if (detail) full.content = string(raw, 'content', path, true);
  else if (raw.content !== undefined) full.content = string(raw, 'content', path, true);
  for (const key of ['hint', 'hintCode'] as const) {
    if (raw[key] !== undefined) full[key] = nullableString(raw, key, path);
  }
  if (raw.engineDiagnostics !== undefined)
    full.engineDiagnostics = parseDiagnostics(raw.engineDiagnostics, `${path}.engineDiagnostics`);
  if (base.status === 'withdrawn' && full.engineMemoryIds.length)
    invalid(uiText('memory.withdrawnMemoryId', { value: path }));
  return full;
}
export function parseMemoryNominationPage(value: unknown): MemoryNominationPage {
  const raw = record(value, 'nominations');
  if (!Array.isArray(raw.items)) invalid(uiText('memory.invalidNominations'));
  const page = integer(raw, 'page', 'nominations', 1);
  const pageSize = integer(raw, 'pageSize', 'nominations', 1);
  const total = integer(raw, 'total', 'nominations');
  const items = raw.items.map((item, index) =>
    parseMemoryNomination(item, `nominations.items[${index}]`),
  );
  if (items.length > pageSize || total < items.length)
    invalid(uiText('memory.nominationCountMismatch'));
  return {
    items,
    total,
    page,
    pageSize,
    engineAvailability: parseAvailability(raw.engineAvailability, 'nominations.engineAvailability'),
  };
}
function parseRecallItem(value: unknown, path: string): MemoryRecallItem {
  const raw = record(value, path);
  if (!Array.isArray(raw.sources)) invalid(uiText('memory.invalidSources', { value: path }));
  let score: number | undefined;
  if (raw.score !== undefined) {
    if (typeof raw.score !== 'number' || !Number.isFinite(raw.score))
      invalid(uiText('memory.invalidScore', { value: path }));
    score = raw.score;
  }
  return {
    memoryId: string(raw, 'memoryId', path),
    ledgerId: uuid(raw, 'ledgerId', path),
    category: string(raw, 'category', path),
    subject: string(raw, 'subject', path),
    scope: string(raw, 'scope', path),
    body: string(raw, 'body', path, true),
    kind: string(raw, 'kind', path),
    resolution: string(raw, 'resolution', path),
    status: string(raw, 'status', path),
    derivation: oneOf(raw.derivation, ['sourced', 'authorship'] as const, `${path}.derivation`),
    contentTruncated: boolean(raw, 'contentTruncated', path),
    reviewDue: boolean(raw, 'reviewDue', path),
    sources: raw.sources.map((item, index) => parseSource(item, `${path}.sources[${index}]`)),
    ...(score === undefined ? {} : { score }),
  };
}
export function parseMemoryRecall(value: unknown): MemoryRecallResponse {
  const raw = record(value, 'recall');
  if (!Array.isArray(raw.items)) invalid(uiText('memory.invalidRecallItems'));
  const items = raw.items.map((item, index) => parseRecallItem(item, `recall.items[${index}]`));
  const emptyReason = oneOf(raw.emptyReason, MEMORY_RECALL_EMPTY_REASONS, 'recall.emptyReason');
  if (items.length > 0 !== (emptyReason === 'none')) invalid(uiText('memory.recallEmptyMismatch'));
  if (raw.trustLevel !== 'untrusted_advisory' || raw.decisionAuthority !== 'none')
    invalid(uiText('memory.recallTrustMismatch'));
  return {
    items,
    emptyReason,
    filteredByPermission: boolean(raw, 'filteredByPermission', 'recall'),
    engineDataSuspect: boolean(raw, 'engineDataSuspect', 'recall'),
    recallId: string(raw, 'recallId', 'recall'),
    presentationEventId: nullableString(raw, 'presentationEventId', 'recall'),
    trustLevel: 'untrusted_advisory',
    decisionAuthority: 'none',
    usageNote: string(raw, 'usageNote', 'recall'),
  };
}

export async function readMemoryProjects(
  token: string,
  signal: AbortSignal,
): Promise<MemoryProjectPage> {
  const query = new URLSearchParams({ page: '1', pageSize: String(MEMORY_PROJECT_PAGE_SIZE) });
  return parseMemoryProjectPage(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects?${query}`,
      accessToken: token,
      signal,
    }),
  );
}
export async function createMemoryProject(
  token: string,
  input: MemoryCreateProjectInput,
  signal: AbortSignal,
): Promise<MemoryProject> {
  return parseMemoryProject(
    await httpRequest({
      method: 'POST',
      path: '/memory/projects',
      body: input,
      accessToken: token,
      signal,
    }),
  );
}
export async function readMemoryNominations(
  token: string,
  projectId: string,
  filters: MemoryNominationFilters,
  signal: AbortSignal,
): Promise<MemoryNominationPage> {
  if (!UUID.test(projectId))
    throw new HttpError('http', uiText('memory.projectUnavailable'), 404, 14001);
  const query = new URLSearchParams({
    page: String(filters.page),
    pageSize: String(filters.pageSize),
  });
  if (filters.status) query.set('status', filters.status);
  if (filters.formationState) query.set('formationState', filters.formationState);
  const value = await httpRequest({
    method: 'GET',
    path: `/memory/projects/${encoded(projectId)}/nominations?${query}`,
    accessToken: token,
    signal,
  });
  const page = parseMemoryNominationPage(value);
  if (page.page !== filters.page || page.pageSize !== filters.pageSize)
    invalid(uiText('memory.nominationPageMismatch'));
  return page;
}
export async function readMemoryNomination(
  token: string,
  id: string,
  signal: AbortSignal,
): Promise<MemoryNomination> {
  if (!UUID.test(id)) throw new HttpError('http', uiText('memory.entryUnavailable'), 404, 14003);
  const nomination = parseMemoryNomination(
    await httpRequest({
      method: 'GET',
      path: `/memory/nominations/${encoded(id)}`,
      accessToken: token,
      signal,
    }),
    'nomination',
    true,
  );
  if (nomination.id !== id.toLowerCase()) invalid(uiText('memory.nominationIdMismatch'));
  return nomination;
}
export async function recallMemory(
  token: string,
  projectId: string,
  input: MemoryRecallInput,
  signal: AbortSignal,
): Promise<MemoryRecallResponse> {
  if (
    !UUID.test(projectId) ||
    !input.query.trim() ||
    input.query.length > MEMORY_RECALL_QUERY_MAX_LENGTH ||
    input.maxItems < 1 ||
    input.maxItems > 128 ||
    !Number.isInteger(input.maxItems) ||
    !input.contextIdentity ||
    input.contextIdentity.length > 256 ||
    !Number.isInteger(input.contextEpoch) ||
    input.contextEpoch < 0 ||
    input.contextEpoch > MEMORY_CONTEXT_EPOCH_MAX
  ) {
    throw new HttpError('invalid-response', uiText('memory.invalidRecallRequest'));
  }
  return parseMemoryRecall(
    await httpRequest({
      method: 'POST',
      path: `/memory/projects/${encoded(projectId)}/recalls`,
      body: input,
      accessToken: token,
      signal,
    }),
  );
}
export function memoryContextIdentity(userId: string, projectId: string): string {
  return `web-next:user:${userId}:project:${projectId}`.slice(0, 256);
}
export function memoryContextEpoch(now = Date.now()): number {
  const value = Math.floor(now / 1000) - MEMORY_EPOCH_ORIGIN_SECONDS;
  return Math.max(0, Math.min(MEMORY_CONTEXT_EPOCH_MAX, value));
}

export interface MemoryCorrectionChainPage {
  rows: MemoryNomination[];
  truncated: boolean;
}
export async function readMemoryCorrectionChain(
  token: string,
  projectId: string,
  signal: AbortSignal,
): Promise<MemoryCorrectionChainPage> {
  const rows: MemoryNomination[] = [];
  for (let page = 1; page <= MEMORY_CHAIN_MAX_PAGES; page += 1) {
    const result = await readMemoryNominations(token, projectId, { page, pageSize: 100 }, signal);
    rows.push(...result.items);
    if (rows.length >= result.total) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

export interface MemoryProjectionPage {
  total: number;
  total_kind: 'exact';
  loaded: number;
  next_cursor: string;
  partial: boolean;
  truncated: boolean;
  truncation_reason: string;
}
export interface MemoryRepresentationBody {
  representation_id: string;
  resolution: string;
  revision_id: string;
  mutation_id: string;
  source_ref: string;
  current: boolean;
  body: string;
  digest: string;
  original_bytes: number;
  body_truncated: boolean;
  created_at: string;
}
export interface MemoryLadderSlot {
  resolution: MemoryViewResolution;
  state: MemoryViewLadderState;
  active: boolean;
  current: MemoryRepresentationBody | null;
  historical_count: number;
}
export interface MemoryViewDetail {
  memory: {
    memory_id: string;
    kind: string;
    scope: string;
    status: string;
    available_resolution: string;
    active_resolution: string;
  };
  representations: { page: MemoryProjectionPage; ladder: MemoryLadderSlot[] };
  trustLevel: 'untrusted_advisory';
  decisionAuthority: 'none';
  usageNote: string;
}
export interface MemoryHistoryItem {
  representation_id: string;
  resolution: MemoryViewResolution;
  revision_id: string;
  mutation_id: string;
  current: false;
  preview: string;
  digest: string;
  original_bytes: number;
  preview_truncated: boolean;
  created_at: string;
}
export interface MemoryViewHistory {
  memory_id: string;
  resolution: MemoryViewResolution;
  page: MemoryProjectionPage;
  items: MemoryHistoryItem[];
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
function parseRepresentation(value: unknown, path: string): MemoryRepresentationBody {
  const raw = record(value, path);
  const created = string(raw, 'created_at', path);
  if (Number.isNaN(Date.parse(created)))
    invalid(uiText('memory.invalidCreatedAt', { value: path }));
  return {
    representation_id: string(raw, 'representation_id', path),
    resolution: string(raw, 'resolution', path),
    revision_id: string(raw, 'revision_id', path),
    mutation_id: string(raw, 'mutation_id', path),
    source_ref: string(raw, 'source_ref', path, true),
    current: boolean(raw, 'current', path),
    body: string(raw, 'body', path, true),
    digest: string(raw, 'digest', path),
    original_bytes: integer(raw, 'original_bytes', path),
    body_truncated: boolean(raw, 'body_truncated', path),
    created_at: created,
  };
}
function trust(raw: Record<string, unknown>, path: string) {
  if (raw.trustLevel !== 'untrusted_advisory' || raw.decisionAuthority !== 'none')
    invalid(uiText('memory.trustMismatch', { value: path }));
  return {
    trustLevel: 'untrusted_advisory' as const,
    decisionAuthority: 'none' as const,
    usageNote: string(raw, 'usageNote', path),
  };
}
export function parseMemoryView(value: unknown): MemoryViewDetail {
  const raw = record(value, 'view');
  const engine = record(raw.engine, 'view.engine');
  const memory = record(engine.memory, 'view.engine.memory');
  const sections = record(engine.sections, 'view.engine.sections');
  const representations = record(sections.representations, 'view.engine.sections.representations');
  if (!Array.isArray(representations.ladder)) invalid(uiText('memory.invalidLadder'));
  const ladder = representations.ladder.map((item, index) => {
    const path = `view.ladder[${index}]`;
    const slot = record(item, path);
    const state = oneOf(slot.state, MEMORY_VIEW_LADDER_STATES, `${path}.state`);
    const current = slot.current === null ? null : parseRepresentation(slot.current, path);
    if ((state === 'current_materialized') !== (current !== null))
      invalid(uiText('memory.stateMismatch', { value: path }));
    return {
      resolution: oneOf(slot.resolution, MEMORY_VIEW_RESOLUTIONS, `${path}.resolution`),
      state,
      active: boolean(slot, 'active', path),
      current,
      historical_count: integer(slot, 'historical_count', path),
    };
  });
  if (ladder.length !== 5 || new Set(ladder.map((slot) => slot.resolution)).size !== 5)
    invalid(uiText('memory.missingResolutionSlots'));
  return {
    memory: {
      memory_id: string(memory, 'memory_id', 'view.memory'),
      kind: string(memory, 'kind', 'view.memory'),
      scope: string(memory, 'scope', 'view.memory'),
      status: string(memory, 'status', 'view.memory'),
      available_resolution: string(memory, 'available_resolution', 'view.memory'),
      active_resolution: string(memory, 'active_resolution', 'view.memory'),
    },
    representations: {
      page: parseProjectionPage(representations.page, 'view.representations.page'),
      ladder,
    },
    ...trust(raw, 'view'),
  };
}
export function parseMemoryHistory(value: unknown): MemoryViewHistory {
  const raw = record(value, 'history');
  const engine = record(raw.engine, 'history.engine');
  if (!Array.isArray(engine.items)) invalid(uiText('memory.invalidHistoryItems'));
  const items = engine.items.map((item, index) => {
    const path = `history.items[${index}]`;
    const entry = record(item, path);
    if (entry.current !== false) invalid(uiText('memory.historyCurrentFlag', { value: path }));
    const created = string(entry, 'created_at', path);
    if (Number.isNaN(Date.parse(created)))
      invalid(uiText('memory.invalidCreatedAt', { value: path }));
    return {
      representation_id: string(entry, 'representation_id', path),
      resolution: oneOf(entry.resolution, MEMORY_VIEW_RESOLUTIONS, `${path}.resolution`),
      revision_id: string(entry, 'revision_id', path),
      mutation_id: string(entry, 'mutation_id', path),
      current: false as const,
      preview: string(entry, 'preview', path, true),
      digest: string(entry, 'digest', path),
      original_bytes: integer(entry, 'original_bytes', path),
      preview_truncated: boolean(entry, 'preview_truncated', path),
      created_at: created,
    };
  });
  return {
    memory_id: string(engine, 'memory_id', 'history.engine'),
    resolution: oneOf(engine.resolution, MEMORY_VIEW_RESOLUTIONS, 'history.engine.resolution'),
    page: parseProjectionPage(engine.page, 'history.page'),
    items,
  };
}
export function parseMemoryRepresentationResponse(value: unknown): MemoryRepresentationBody {
  const raw = record(value, 'representationResponse');
  const engine = record(raw.engine, 'representationResponse.engine');
  trust(raw, 'representationResponse');
  return parseRepresentation(engine.representation, 'representationResponse.representation');
}
export async function readMemoryView(
  token: string,
  projectId: string,
  engineMemoryId: string,
  signal: AbortSignal,
): Promise<MemoryViewDetail> {
  const result = parseMemoryView(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/memories/${encoded(engineMemoryId)}`,
      accessToken: token,
      signal,
    }),
  );
  if (result.memory.memory_id !== engineMemoryId) invalid(uiText('memory.viewIdMismatch'));
  return result;
}
export async function readMemoryHistory(
  token: string,
  projectId: string,
  engineMemoryId: string,
  resolution: MemoryViewResolution,
  signal: AbortSignal,
  cursor = '',
): Promise<MemoryViewHistory> {
  const query = new URLSearchParams({ historyLimit: '100' });
  // Hument 浏览器的历史翻页游标；空游标与既有调用保持同一请求形状。
  if (cursor) query.set('cursor', cursor);
  const result = parseMemoryHistory(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/memories/${encoded(engineMemoryId)}/history/${resolution}?${query}`,
      accessToken: token,
      signal,
    }),
  );
  if (result.memory_id !== engineMemoryId || result.resolution !== resolution)
    invalid(uiText('memory.historyTargetMismatch'));
  return result;
}
export async function readMemoryRepresentation(
  token: string,
  projectId: string,
  engineMemoryId: string,
  representationId: string,
  signal?: AbortSignal,
): Promise<MemoryRepresentationBody> {
  const result = parseMemoryRepresentationResponse(
    await httpRequest({
      method: 'GET',
      path: `/memory/projects/${encoded(projectId)}/views/memories/${encoded(engineMemoryId)}/representations/${encoded(representationId)}`,
      accessToken: token,
      signal,
    }),
  );
  if (result.representation_id !== representationId)
    invalid(uiText('memory.representationIdMismatch'));
  return result;
}

export async function readMemoryBindingTargets(
  token: string,
  type: MemoryBindingType,
  signal: AbortSignal,
): Promise<MemoryBindingTarget[]> {
  const endpoint = type === 'topic' ? '/topics' : type === 'board' ? '/boards' : '/doc-spaces';
  const query = new URLSearchParams({ page: '1', pageSize: '100' });
  if (type === 'topic') query.set('status', 'all');
  const raw = record(
    await httpRequest({ method: 'GET', path: `${endpoint}?${query}`, accessToken: token, signal }),
    'bindingTargets',
  );
  if (!Array.isArray(raw.items)) invalid(uiText('memory.invalidBindingTargets'));
  return raw.items.map((item, index) => {
    const path = `bindingTargets.items[${index}]`;
    const entry = record(item, path);
    return {
      id: uuid(entry, 'id', path),
      label: string(entry, type === 'topic' ? 'title' : 'name', path),
    };
  });
}
export interface MemorySourceTaskLink {
  id: string;
  boardId: string;
}
export async function readMemorySourceTask(
  token: string,
  taskId: string,
  signal: AbortSignal,
): Promise<MemorySourceTaskLink> {
  if (!UUID.test(taskId)) throw new HttpError('http', uiText('memory.taskSourceUnavailable'), 404);
  const raw = record(
    await httpRequest({
      method: 'GET',
      path: `/tasks/${encoded(taskId)}`,
      accessToken: token,
      signal,
    }),
    'sourceTask',
  );
  const id = uuid(raw, 'id', 'sourceTask');
  if (id !== taskId.toLowerCase()) invalid(uiText('memory.taskSourceIdMismatch'));
  return { id, boardId: uuid(raw, 'boardId', 'sourceTask') };
}
