/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 全局搜索的认证读取与不可信响应边界。
 * [代码职责] 经统一 HTTP 信封请求 GET /search，只投影界面消费字段并严格校验分页与 ID。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —
 *           「Web Next Search：全局搜索与结果导览」；后端合同见 docs/api-definition.md 的 GET /search。
 * [关键不变量] 未请求面必须为 null；docs 是非分页 section hits，不合成 total/hasNext；
 *            所有分页七键、UUID、数值 position 与布尔 hasNext 均 fail-closed；
 *            仅 spaceId='' 是已知 stale 归属并投影 null，其它非法 ID 仍拒绝整份载荷；
 *            snippet/title/docPath/highlight 永远只是字符串数据，不在此生成 HTML。
 * [关联代码] src/lib/http.ts — 唯一 fetch 所有者；src/scenes/search/SearchScene.tsx — 安全文本渲染。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import type { PaginatedResponse, SearchType } from '@agent-chamber/shared';
import { HttpError } from './http';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';
import { SEARCH_PAGE_SIZE, type SearchQuery } from './search-routes';

const fields = fieldsFor(() => uiText('nav.search'));
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface SearchMessageRecord {
  id: string;
  topicId: string;
  senderName: string;
  senderType: string;
  senderDeletedAt: string | null;
  createdAt: string;
  contentSnippet: string;
  highlight: string | null;
}

export interface SearchTaskRecord {
  id: string;
  boardId: string | null;
  title: string;
  status: string;
  priority: string;
  hasAssignee: boolean;
  createdAt: string;
  descriptionSnippet: string | null;
  highlight: string | null;
}

export interface SearchDocRecord {
  docId: string;
  /** Empty server ownership means a stale/orphaned hit; all other invalid values remain fatal. */
  spaceId: string | null;
  docPath: string;
  docTitle: string;
  headingPath: string | null;
  position: number;
  snippet: string;
}

export interface GlobalSearchResult {
  messages: PaginatedResponse<SearchMessageRecord> | null;
  tasks: PaginatedResponse<SearchTaskRecord> | null;
  docs: SearchDocRecord[] | null;
}

function uuid(raw: Record<string, unknown>, key: string, path: string): string {
  const value = fields.string(raw, key, path);
  if (!UUID.test(value)) throw fields.invalid(uiText('api.expectedUuid', { value: path }));
  return value.toLowerCase();
}

function nullableUuid(raw: Record<string, unknown>, key: string, path: string): string | null {
  const value = raw[key];
  if (value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value))
    throw fields.invalid(uiText('api.optionalUuid', { value: path }));
  return value.toLowerCase();
}

function docSpaceId(raw: Record<string, unknown>, path: string): string | null {
  const value = raw.spaceId;
  if (value === '') return null;
  if (typeof value !== 'string' || !UUID.test(value))
    throw fields.invalid(uiText('api.expectedOwner', { value: path }));
  return value.toLowerCase();
}

function text(raw: Record<string, unknown>, key: string, path: string): string {
  const value = raw[key];
  if (typeof value !== 'string')
    throw fields.invalid(uiText('common.expectedString', { value: path }));
  return value;
}

function nullableText(raw: Record<string, unknown>, key: string, path: string): string | null {
  const value = raw[key];
  if (value === null) return null;
  if (typeof value !== 'string') throw fields.invalid(uiText('api.nullableText', { value: path }));
  return value;
}

function iso(raw: Record<string, unknown>, key: string, path: string): string {
  const value = text(raw, key, path);
  if (Number.isNaN(Date.parse(value)))
    throw fields.invalid(uiText('api.expectedTime', { value: path }));
  return value;
}

function message(value: unknown, index: number): SearchMessageRecord {
  const path = `messages.items[${index}]`;
  const raw = requireRecord(value, uiText('nav.search'), path);
  return {
    id: uuid(raw, 'id', `${path}.id`),
    topicId: uuid(raw, 'topicId', `${path}.topicId`),
    senderName: fields.string(raw, 'senderName', `${path}.senderName`),
    senderType: fields.string(raw, 'senderType', `${path}.senderType`),
    senderDeletedAt: fields.nullableIso(raw, 'senderDeletedAt', `${path}.senderDeletedAt`),
    createdAt: iso(raw, 'createdAt', `${path}.createdAt`),
    contentSnippet: text(raw, 'contentSnippet', path + '.contentSnippet'),
    highlight: nullableText(raw, 'highlight', path + '.highlight'),
  };
}

function task(value: unknown, index: number): SearchTaskRecord {
  const path = `tasks.items[${index}]`;
  const raw = requireRecord(value, uiText('nav.search'), path);
  return {
    id: uuid(raw, 'id', `${path}.id`),
    boardId: nullableUuid(raw, 'boardId', `${path}.boardId`),
    title: text(raw, 'title', path + '.title'),
    status: fields.string(raw, 'status', `${path}.status`),
    priority: fields.string(raw, 'priority', `${path}.priority`),
    hasAssignee: nullableUuid(raw, 'assigneeId', `${path}.assigneeId`) !== null,
    createdAt: iso(raw, 'createdAt', `${path}.createdAt`),
    descriptionSnippet: nullableText(raw, 'descriptionSnippet', path + '.descriptionSnippet'),
    highlight: nullableText(raw, 'highlight', path + '.highlight'),
  };
}

function doc(value: unknown, index: number): SearchDocRecord {
  const path = `docs[${index}]`;
  const raw = requireRecord(value, uiText('nav.search'), path);
  const position = fields.count(raw, 'position', `${path}.position`);
  return {
    docId: uuid(raw, 'docId', `${path}.docId`),
    spaceId: docSpaceId(raw, `${path}.spaceId`),
    docPath: fields.string(raw, 'docPath', `${path}.docPath`),
    docTitle: fields.string(raw, 'docTitle', `${path}.docTitle`),
    headingPath: fields.nullableString(raw, 'headingPath', `${path}.headingPath`),
    position,
    snippet: text(raw, 'snippet', path + '.snippet'),
  };
}

function pageOf<T>(
  value: unknown,
  name: 'messages' | 'tasks',
  parse: (item: unknown, index: number) => T,
): PaginatedResponse<T> {
  const raw = requireRecord(value, uiText('nav.search'), name);
  if (!Array.isArray(raw.items))
    throw fields.invalid(uiText('common.invalidList', { value: name }));
  const page = fields.count(raw, 'page', `${name}.page`);
  const pageSize = fields.count(raw, 'pageSize', `${name}.pageSize`);
  if (page < 1 || pageSize !== SEARCH_PAGE_SIZE || raw.items.length > SEARCH_PAGE_SIZE) {
    throw fields.invalid(
      uiText('api.paginationMismatch', { value: name, value2: SEARCH_PAGE_SIZE }),
    );
  }
  return {
    items: raw.items.map(parse),
    total: fields.count(raw, 'total', `${name}.total`),
    page,
    pageSize,
    totalPages: fields.count(raw, 'totalPages', `${name}.totalPages`),
    hasNext: fields.boolean(raw, 'hasNext', `${name}.hasNext`),
    hasPrev: fields.boolean(raw, 'hasPrev', `${name}.hasPrev`),
  };
}

function nullFace(raw: Record<string, unknown>, key: 'messages' | 'tasks' | 'docs') {
  if (raw[key] !== null) throw fields.invalid(uiText('api.unrequested', { value: key }));
  return null;
}

function docsFace(value: unknown): SearchDocRecord[] {
  if (!Array.isArray(value)) throw fields.invalid(uiText('api.invalidDocs'));
  if (value.length > SEARCH_PAGE_SIZE) throw fields.invalid(uiText('api.tooManySections'));
  return value.map(doc);
}

export function parseGlobalSearch(value: unknown, type: SearchType): GlobalSearchResult {
  const raw = requireRecord(value, uiText('nav.search'));
  if (type === 'all')
    return {
      messages: pageOf(raw.messages, 'messages', message),
      tasks: pageOf(raw.tasks, 'tasks', task),
      docs: docsFace(raw.docs),
    };
  if (type === 'messages')
    return {
      messages: pageOf(raw.messages, 'messages', message),
      tasks: nullFace(raw, 'tasks'),
      docs: nullFace(raw, 'docs'),
    };
  if (type === 'tasks')
    return {
      messages: nullFace(raw, 'messages'),
      tasks: pageOf(raw.tasks, 'tasks', task),
      docs: nullFace(raw, 'docs'),
    };
  return {
    messages: nullFace(raw, 'messages'),
    tasks: nullFace(raw, 'tasks'),
    docs: docsFace(raw.docs),
  };
}

export async function readGlobalSearch(
  token: string,
  query: SearchQuery,
  signal?: AbortSignal,
): Promise<GlobalSearchResult> {
  if (!query.q.trim()) throw new HttpError('invalid-response', uiText('api.emptySearch'));
  const params = new URLSearchParams({ q: query.q, type: query.type });
  if (query.type !== 'docs') {
    params.set('page', String(query.page));
    params.set('pageSize', String(SEARCH_PAGE_SIZE));
  }
  const value = await httpRequest({
    method: 'GET',
    path: `/search?${params.toString()}`,
    accessToken: token,
    signal,
  });
  return parseGlobalSearch(value, query.type);
}
