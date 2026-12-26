/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 全局搜索的可恢复 URL 状态与固定站内结果深链。
 * [代码职责] 归一 q/type/page，序列化唯一结果状态，并生成固定站内任务链接。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md —
 *           「Web Next Search：全局搜索与结果导览」。
 * [关键不变量] 空 q 不保留 type/page；all/docs 不携带 page；q 按 UTF-16 预算截断且不拆代理对，再 trim；
 *            合法超页不回写为第 1 页；ID 与不可信文本绝不互相替代。
 * [关联代码] src/scenes/search/SearchScene.tsx — URL 派生状态；src/lib/search-api.ts — 请求边界。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { SEARCH_TYPE_VALUES, type SearchType } from '@agent-chamber/shared';

export const SEARCH_PAGE_SIZE = 20;
export const SEARCH_QUERY_MAX_LENGTH = 200;
export const SEARCH_PAGE_MAX = 1_000_000;
export const SEARCH_DEBOUNCE_MS = 300;

export interface SearchQuery {
  q: string;
  type: SearchType;
  page: number;
}

export type SearchQueryRecord = Record<string, string | string[] | undefined>;
export type SearchQueryInput = string | URLSearchParams | SearchQueryRecord;

function paramsOf(input: SearchQueryInput): URLSearchParams {
  if (typeof input === 'string') return new URLSearchParams(input);
  if (input instanceof URLSearchParams) return input;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) params.set(key, first);
  }
  return params;
}

/** Backend MaxLength counts UTF-16 code units. Stop before a surrogate pair would cross the budget. */
export function truncateSearchText(value: string): string {
  let result = '';
  for (const character of value) {
    if (result.length + character.length > SEARCH_QUERY_MAX_LENGTH) break;
    result += character;
  }
  return result;
}

export function normalizeSearchText(value: string): string {
  return truncateSearchText(value).trim();
}

function parsePage(raw: string | null): number {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return 1;
  const page = Number(raw);
  return Number.isSafeInteger(page) && page <= SEARCH_PAGE_MAX ? page : 1;
}

export function parseSearchQuery(input: SearchQueryInput): SearchQuery {
  const params = paramsOf(input);
  const q = normalizeSearchText(params.get('q') ?? '');
  const rawType = params.get('type');
  const requested = SEARCH_TYPE_VALUES.includes(rawType as SearchType)
    ? (rawType as SearchType)
    : 'all';
  const type = q ? requested : 'all';
  return {
    q,
    type,
    page: type === 'messages' || type === 'tasks' ? parsePage(params.get('page')) : 1,
  };
}

export function searchHref(query: SearchQuery): string {
  const q = normalizeSearchText(query.q);
  if (!q) return '/search';
  const params = new URLSearchParams({ q });
  if (query.type !== 'all') params.set('type', query.type);
  if ((query.type === 'messages' || query.type === 'tasks') && query.page > 1)
    params.set('page', String(query.page));
  return `/search?${params.toString()}`;
}

export function boardTaskHref(boardId: string, taskId: string): string {
  return `/boards/${encodeURIComponent(boardId)}?taskId=${encodeURIComponent(taskId)}`;
}
