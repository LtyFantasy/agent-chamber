import { uiText } from '../i18n/format';
import type { Board, BoardDirectoryResponse, BoardListSummary } from '@agent-chamber/shared';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

type BoardColumnPreview = Pick<BoardListSummary, 'id' | 'name' | 'taskCount' | 'mappedStatus'>;

/** Board directory projection from GET /boards, without full descriptions or member identities. */
export type BoardPreview = Pick<
  Board,
  'id' | 'name' | 'memberCount' | 'taskCount' | 'completedTaskCount'
> & {
  descriptionSnippet: string | null;
  updatedAt: string | null;
  lists?: BoardColumnPreview[];
};

const subject = () => uiText('boards.boardDirectory');
const fields = fieldsFor(subject);

function optionalCount(
  raw: Record<string, unknown>,
  key: string,
  path: string,
): number | undefined {
  return raw[key] == null ? undefined : fields.count(raw, key, `${path}.${key}`);
}

function parseBoardColumns(value: unknown, path: string): BoardColumnPreview[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw fields.invalid(uiText('common.expectedArray', { value: path }));
  // The backend sends the non-deleted columns in Board position order.
  return value.map((item, index) => {
    const label = `${path}[${index}]`;
    const raw = requireRecord(item, subject(), label);
    return {
      id: fields.string(raw, 'id', `${label}.id`),
      name: fields.string(raw, 'name', `${label}.name`),
      mappedStatus: fields.nullableString(raw, 'mappedStatus', `${label}.mappedStatus`),
      taskCount: fields.count(raw, 'taskCount', `${label}.taskCount`),
    };
  });
}

function parseBoardPreview(value: unknown, index: number): BoardPreview {
  const label = `items[${index}]`;
  const raw = requireRecord(value, subject(), label);
  const taskCount = optionalCount(raw, 'taskCount', label);
  const completedTaskCount = optionalCount(raw, 'completedTaskCount', label);
  if (
    taskCount !== undefined &&
    completedTaskCount !== undefined &&
    completedTaskCount > taskCount
  ) {
    throw fields.invalid(uiText('boards.itemCompletedExceedsTotal', { value: label }));
  }
  return {
    id: fields.string(raw, 'id', `${label}.id`),
    name: fields.string(raw, 'name', `${label}.name`),
    descriptionSnippet: fields.nullableString(
      raw,
      'descriptionSnippet',
      `${label}.descriptionSnippet`,
    ),
    updatedAt: fields.nullableIso(raw, 'updatedAt', `${label}.updatedAt`),
    memberCount: optionalCount(raw, 'memberCount', label),
    taskCount,
    completedTaskCount,
    lists: parseBoardColumns(raw.lists, `${label}.lists`),
  };
}

function parseBoardDirectory(value: unknown): BoardDirectoryResponse<BoardPreview> {
  const raw = requireRecord(value, subject());
  if (!Array.isArray(raw.items)) throw fields.invalid(uiText('common.invalidItems'));
  const page = fields.count(raw, 'page');
  const pageSize = fields.count(raw, 'pageSize');
  if (page < 1 || pageSize < 1) throw fields.invalid(uiText('boards.invalidPagination'));
  const result: BoardDirectoryResponse<BoardPreview> = {
    items: raw.items.map(parseBoardPreview),
    total: fields.count(raw, 'total'),
    page,
    pageSize,
    totalPages: fields.count(raw, 'totalPages'),
    hasNext: fields.boolean(raw, 'hasNext'),
    hasPrev: fields.boolean(raw, 'hasPrev'),
  };
  if (raw.summary !== undefined) {
    const summary = requireRecord(raw.summary, subject(), 'summary');
    const taskCount = fields.count(summary, 'taskCount', 'summary.taskCount');
    const completedTaskCount = fields.count(
      summary,
      'completedTaskCount',
      'summary.completedTaskCount',
    );
    if (completedTaskCount > taskCount)
      throw fields.invalid(uiText('boards.summaryCompletedExceedsTotal'));
    result.summary = { taskCount, completedTaskCount };
  }
  return result;
}

/** Uses the server's exact access scope and pagination without fetching details per card. */
export async function readBoardDirectory(
  token: string,
  page: number,
  signal?: AbortSignal,
): Promise<BoardDirectoryResponse<BoardPreview>> {
  const params = new URLSearchParams({
    page: String(page),
    pageSize: '12',
    includeSummary: 'true',
  });
  const result = await httpRequest({
    method: 'GET',
    path: `/boards?${params}`,
    accessToken: token,
    signal,
  });
  return parseBoardDirectory(result);
}
