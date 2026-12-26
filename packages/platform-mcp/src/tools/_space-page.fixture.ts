import type { PaginatedResponse } from '@agent-chamber/shared';
import type { DocSpaceListItem } from './_resolve-space';

/** 模拟 GET /doc-spaces 的完整分页信封，测试与可见候选解析共用真实字段。 */
export function spacePage(
  items: DocSpaceListItem[],
  page = 1,
  total = items.length,
): PaginatedResponse<DocSpaceListItem> {
  const pageSize = 100;
  const totalPages = Math.ceil(total / pageSize);
  return {
    items,
    page,
    pageSize,
    total,
    totalPages,
    hasNext: page < totalPages,
    hasPrev: page > 1,
  };
}
