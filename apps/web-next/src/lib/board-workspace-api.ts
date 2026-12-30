/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 看板工作区。
 * [代码职责] 读取服务端看板配置、创建者和成员角色、里程碑、物理列中的任务及全板筛选结果。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Boards：看板目录与任务阅读。
 * [关键不变量] Board 先通过读取权限。物理列与任务状态独立，搜索覆盖看板内尚未加载的任务。
 * [关联代码] scenes/boards/BoardScene.tsx、BoardTaskFeed.tsx。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图
 *   □ 已复核关键不变量与关联代码的影响面
 *   □ 合同或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复前核对根因及相应的回归证据
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  BoardMemberRole,
  Visibility,
  TaskStatus,
  type BoardDetail,
  type BoardListSummary,
  type BoardMember,
  type Milestone,
  type PaginatedResponse,
  type TaskSummary,
} from '@agent-chamber/shared';
import { httpRequest, HttpError, resolveApiAssetUrl } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

type BoardColumn = Pick<
  BoardListSummary,
  'id' | 'name' | 'position' | 'mappedStatus' | 'taskCount'
>;
type WorkspaceMember = Pick<BoardMember, 'id' | 'name' | 'avatarUrl' | 'deletedAt'> & {
  type: string;
  /** Missing or unrecognized roles never confer write permission. */
  role?: BoardMemberRole;
};

/** Board detail supplies the configured lists, completion totals, labels and identities in one read. */
export type BoardWorkspace = Pick<
  BoardDetail,
  'id' | 'name' | 'description' | 'taskLabels' | 'creatorId' | 'creatorType' | 'visibility'
> & {
  /** Older responses without the optimistic lock remain readable but cannot replace the description. */
  descriptionHash?: string;
  taskCount: number;
  completedTaskCount: number;
  lists: BoardColumn[];
  members: WorkspaceMember[];
};

export type BoardTask = Pick<
  TaskSummary,
  | 'id'
  | 'title'
  | 'status'
  | 'priority'
  | 'assigneeId'
  | 'assigneeName'
  | 'assigneeType'
  | 'assigneeDeletedAt'
  | 'listId'
  | 'listName'
> & { dueDate: string | null; updatedAt: string | null; labels: string[]; hasBlockers: boolean };

export type BoardTaskPage = Pick<
  PaginatedResponse<BoardTask>,
  'items' | 'page' | 'total' | 'hasNext'
>;
export type BoardTaskFilter = {
  q: string;
  status: TaskStatus | 'all';
  /** A milestone UUID or the URL sentinel for unassigned tasks. */
  milestone?: string;
  /** A single label, using the original Board spelling and whitespace. */
  label?: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const taskStatuses: readonly string[] = Object.values(TaskStatus);
const boardFields = fieldsFor(() => uiText('common.board'));
const taskFields = fieldsFor(() => uiText('boards.boardTasks'));
const milestoneFields = fieldsFor(() => uiText('boards.boardMilestones'));

export function parseBoardTaskId(value: string | undefined): string | null {
  return value && uuid.test(value) ? value.toLowerCase() : null;
}

/** Normalize URL and form input to the shared server search limits. */
export function parseBoardTaskFilter(
  q: string | undefined,
  status: string | undefined,
  milestone?: string,
  label?: string,
): BoardTaskFilter {
  return {
    q: Array.from(q?.trim() ?? '')
      .slice(0, 200)
      .join(''),
    status: status && taskStatuses.includes(status) ? (status as TaskStatus) : 'all',
    milestone: milestone === 'none' ? milestone : (parseBoardTaskId(milestone) ?? undefined),
    label: label?.trim() ? label : undefined,
  };
}

export function parseBoardDirectoryPage(value: string | undefined): number {
  const page = value && /^\d+$/.test(value) ? Number(value) : 1;
  return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

function parseBoard(value: unknown, boardId: string): BoardWorkspace {
  const raw = requireRecord(value, uiText('common.board'));
  if (raw.id !== boardId) throw boardFields.invalid(uiText('boards.boardIdMismatch'));
  const taskCount = boardFields.count(raw, 'taskCount');
  const completedTaskCount = boardFields.count(raw, 'completedTaskCount');
  if (completedTaskCount > taskCount)
    throw boardFields.invalid(uiText('boards.completedExceedsTotal'));
  if (!Array.isArray(raw.taskLabels)) throw boardFields.invalid(uiText('boards.invalidTaskLabels'));

  if (!Array.isArray(raw.lists)) throw boardFields.invalid(uiText('boards.invalidLists'));
  const lists = raw.lists
    .map((value, index) => {
      const path = `lists[${index}]`;
      const list = requireRecord(value, uiText('common.board'), path);
      if (list.boardId !== boardId)
        throw boardFields.invalid(uiText('boards.itemBoardMismatch', { value: path }));
      return {
        id: boardFields.string(list, 'id', `${path}.id`),
        name: boardFields.string(list, 'name', `${path}.name`),
        position: boardFields.count(list, 'position', `${path}.position`),
        mappedStatus: boardFields.nullableString(list, 'mappedStatus', `${path}.mappedStatus`),
        taskCount: boardFields.count(list, 'taskCount', `${path}.taskCount`),
      };
    })
    .sort((a, b) => a.position - b.position);

  const memberValues = raw.members ?? [];
  if (!Array.isArray(memberValues)) throw boardFields.invalid(uiText('boards.invalidMembers'));
  const members = memberValues.map((value, index): WorkspaceMember => {
    const path = `members[${index}]`;
    const member = requireRecord(value, uiText('common.board'), path);
    const role = boardFields.nullableString(member, 'role', `${path}.role`);
    return {
      id: boardFields.string(member, 'id', `${path}.id`),
      name: boardFields.string(member, 'name', `${path}.name`),
      type: boardFields.string(member, 'type', `${path}.type`),
      role: role === BoardMemberRole.EDITOR || role === BoardMemberRole.MEMBER ? role : undefined,
      avatarUrl: resolveApiAssetUrl(
        boardFields.nullableString(member, 'avatarUrl', `${path}.avatarUrl`),
      ),
      deletedAt: boardFields.nullableIso(member, 'deletedAt', `${path}.deletedAt`),
    };
  });

  return {
    id: boardId,
    creatorId: boardFields.nullableString(raw, 'creatorId') ?? undefined,
    creatorType:
      raw.creatorType === 'human' || raw.creatorType === 'agent' || raw.creatorType === 'system'
        ? raw.creatorType
        : undefined,
    name: boardFields.string(raw, 'name'),
    description: boardFields.nullableString(raw, 'description'),
    descriptionHash: boardFields.nullableString(raw, 'descriptionHash') ?? undefined,
    visibility:
      raw.visibility === Visibility.OPEN || raw.visibility === Visibility.PRIVATE
        ? raw.visibility
        : undefined,
    taskLabels: parseLabels(raw.taskLabels, boardFields, 'taskLabels'),
    taskCount,
    completedTaskCount,
    lists,
    members,
  };
}

/** A successful Board detail read gates all column, search, milestone and task-detail reads. */
export async function readBoardWorkspace(
  token: string,
  routeId: string,
  signal: AbortSignal,
): Promise<BoardWorkspace | null> {
  if (!uuid.test(routeId)) return null;
  const boardId = routeId.toLowerCase();
  try {
    const value = await httpRequest({
      method: 'GET',
      path: `/boards/${boardId}`,
      accessToken: token,
      signal,
    });
    return parseBoard(value, boardId);
  } catch (error) {
    // Use one unavailable state so a private Board cannot be distinguished from a missing Board.
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

function parseTaskPage(
  value: unknown,
  boardId: string,
  requestedPage: number,
  listId?: string,
): BoardTaskPage {
  const raw = requireRecord(value, uiText('boards.boardTasks'));
  if (taskFields.count(raw, 'page') !== requestedPage)
    throw taskFields.invalid(uiText('boards.pageMismatch'));
  if (!Array.isArray(raw.items)) throw taskFields.invalid(uiText('common.invalidItems'));
  return {
    page: requestedPage,
    total: taskFields.count(raw, 'total'),
    hasNext: taskFields.boolean(raw, 'hasNext'),
    items: raw.items.map((value, index) => {
      const path = `items[${index}]`;
      const task = requireRecord(value, uiText('boards.boardTasks'), path);
      if (task.boardId !== boardId || (listId && task.listId !== listId)) {
        throw taskFields.invalid(uiText('boards.boardOrColumnMismatch', { value: path }));
      }
      return {
        id: taskFields.string(task, 'id', `${path}.id`),
        title: taskFields.string(task, 'title', `${path}.title`),
        status: taskFields.string(task, 'status', `${path}.status`),
        priority: taskFields.string(task, 'priority', `${path}.priority`),
        assigneeId: taskFields.nullableString(task, 'assigneeId', `${path}.assigneeId`),
        assigneeName: taskFields.nullableString(task, 'assigneeName', `${path}.assigneeName`),
        assigneeType: taskFields.nullableString(task, 'assigneeType', `${path}.assigneeType`),
        assigneeDeletedAt: taskFields.nullableIso(
          task,
          'assigneeDeletedAt',
          `${path}.assigneeDeletedAt`,
        ),
        dueDate: taskFields.nullableIso(task, 'dueDate', `${path}.dueDate`),
        updatedAt: taskFields.nullableIso(task, 'updatedAt', `${path}.updatedAt`),
        labels: parseLabels(task.labels, taskFields, `${path}.labels`),
        hasBlockers: taskFields.boolean(task, 'hasBlockers', `${path}.hasBlockers`),
        listId: taskFields.nullableString(task, 'listId', `${path}.listId`),
        listName: taskFields.nullableString(task, 'listName', `${path}.listName`),
      };
    }),
  };
}

function parseLabels(value: unknown, fields: ReturnType<typeof fieldsFor>, path: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every((label) => typeof label === 'string')) {
    throw fields.invalid(uiText('boards.invalidStringArray', { value: path }));
  }
  // Existing tasks can contain empty or repeated labels because write DTOs accept any string.
  return [...new Set(value.filter((label) => label.trim()))];
}

/** Unfiltered columns preserve the configured physical task order and have independent pagination. */
export async function readBoardColumnTasks(
  token: string,
  boardId: string,
  listId: string,
  page: number,
  signal: AbortSignal,
): Promise<BoardTaskPage> {
  const query = new URLSearchParams({ page: String(page), pageSize: '30', status: 'all' });
  const path = `/boards/${encodeURIComponent(boardId)}/lists/${encodeURIComponent(listId)}/tasks?${query}`;
  const result = await httpRequest({ method: 'GET', path, accessToken: token, signal });
  return parseTaskPage(result, boardId, page, listId);
}

/** Search the full server-side Board scope, including tasks on column pages the browser has never loaded. */
export async function searchBoardTasks(
  token: string,
  boardId: string,
  filter: BoardTaskFilter,
  page: number,
  signal: AbortSignal,
): Promise<BoardTaskPage> {
  const query = new URLSearchParams({
    boardId,
    status: filter.status,
    page: String(page),
    pageSize: '20',
  });
  if (filter.q) query.set('q', filter.q);
  if (filter.milestone === 'none') query.set('withoutMilestone', 'true');
  else if (filter.milestone) query.set('milestoneId', filter.milestone);
  if (filter.label) {
    query.append('labels', filter.label);
    // A single string is split on commas by the DTO. Repeated keys arrive as an array,
    // and PostgreSQL array containment treats duplicate values like a single value.
    if (filter.label.includes(',')) query.append('labels', filter.label);
  }
  const result = await httpRequest({
    method: 'GET',
    path: `/tasks?${query}`,
    accessToken: token,
    signal,
  });
  return parseTaskPage(result, boardId, page);
}

/** Read all pages so filters can include milestones outside the first 100 entries. */
export async function readBoardMilestones(token: string, boardId: string, signal: AbortSignal) {
  const milestones = new Map<string, Pick<Milestone, 'id' | 'name'>>();
  for (let page = 1; ; page += 1) {
    if (signal.aborted) throw new HttpError('aborted', uiText('common.requestCanceled'));
    const query = new URLSearchParams({ boardId, page: String(page), pageSize: '100' });
    const value = await httpRequest({
      method: 'GET',
      path: `/tasks/milestones?${query}`,
      accessToken: token,
      signal,
    });
    const raw = requireRecord(value, uiText('boards.boardMilestones'));
    if (milestoneFields.count(raw, 'page') !== page)
      throw milestoneFields.invalid(uiText('boards.pageMismatch'));
    if (!Array.isArray(raw.items)) throw milestoneFields.invalid(uiText('common.invalidItems'));
    for (const [index, value] of raw.items.entries()) {
      const path = `items[${index}]`;
      const item = requireRecord(value, uiText('boards.boardMilestones'), path);
      const id = parseBoardTaskId(milestoneFields.string(item, 'id', `${path}.id`));
      if (!id) throw milestoneFields.invalid(uiText('boards.invalidUuid', { value: path }));
      if (item.boardId !== boardId)
        throw milestoneFields.invalid(uiText('boards.itemBoardMismatch', { value: path }));
      const name = milestoneFields.string(item, 'name', `${path}.name`);
      milestones.set(id, { id, name });
    }
    if (!milestoneFields.boolean(raw, 'hasNext')) return [...milestones.values()];
  }
}
