/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next 看板内任务详情与编辑。
 * [代码职责] 校验同板任务详情、编辑能力、保存回执及各个按需阅读接口的投影。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Boards：看板目录与任务阅读。
 * [关键不变量] 任务详情独立授权；编辑仅接受 canEdit === true，保存用原始更新时间作前提。相关资料须独立授权。
 * [关联代码] scenes/boards/BoardTaskDrawer.tsx、BoardTaskEditor.tsx、BoardTaskReferences.tsx。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图
 *   □ 已复核关键不变量与关联代码的影响面
 *   □ 合同或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复前核对根因及相应的回归证据
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import type {
  Activity,
  Comment,
  DocSectionOutline,
  TaskDependencyItem,
  TaskDetail,
  UpdateTaskInput,
} from '@agent-chamber/shared';
import { parseBoardTaskId } from './board-workspace-api';
import { HttpError, httpRequest, isRecord } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

type TaskScope = { boardId: string; taskId: string };

export type BoardTaskDetail = Pick<
  TaskDetail,
  'id' | 'title' | 'description' | 'status' | 'priority' | 'listId'
> & {
  descriptionFormat: string | null;
  canEdit: boolean;
  assigneeId: string | null;
  assigneeName: string | null;
  assigneeDeletedAt: string | null;
  labels: string[];
  dueDate: string | null;
  createdAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  milestoneId: string | null;
  milestoneName: string | null;
  topicId: string | null;
  docIds: string[];
};

export type BoardTaskChanges = Pick<
  UpdateTaskInput,
  | 'title'
  | 'description'
  | 'status'
  | 'priority'
  | 'assigneeId'
  | 'milestoneId'
  | 'labels'
  | 'dueDate'
>;

type TaskRelation = Pick<TaskDependencyItem, 'id' | 'dependsOnTaskId'> & { type: string };
type TaskComment = Pick<Comment, 'id' | 'content'> & {
  authorName: string | null;
  createdAt: string;
};
type TaskActivity = Pick<Activity, 'id' | 'action'> & {
  actorName: string | null;
  actorDeletedAt: string | null;
  details: string | null;
  createdAt: string;
};

const subject = () => uiText('boards.taskDetails');
const fields = fieldsFor(subject);
const docFields = fieldsFor(() => uiText('boards.linkedDocs'));
const topicFields = fieldsFor(() => uiText('common.relatedTopic'));
const referenceFields = fieldsFor(() => uiText('common.relatedTask'));
export const BOARD_TASK_TIMELINE_LIMIT = 50;
const DOC_PREVIEW_TOKENS = 1200;

function unavailable(error: unknown) {
  return error instanceof HttpError && [400, 403, 404].includes(error.status ?? 0);
}

function requiredTime(raw: Record<string, unknown>, key: string, path = key) {
  const date = fields.nullableIso(raw, key, path);
  if (!date) throw fields.invalid(uiText('common.missingTime', { value: path }));
  return date;
}

function relatedId(value: unknown) {
  return typeof value === 'string' ? parseBoardTaskId(value) : null;
}

function readTaskPath(token: string, taskId: string, suffix: string, signal: AbortSignal) {
  return httpRequest({
    method: 'GET',
    path: `/tasks/${encodeURIComponent(taskId)}${suffix}`,
    accessToken: token,
    signal,
  });
}

/** The task endpoint authorizes the selected task. Match both identities before consuming the response. */
export async function readBoardTask(
  token: string,
  scope: TaskScope,
  signal: AbortSignal,
): Promise<BoardTaskDetail | null> {
  const taskId = parseBoardTaskId(scope.taskId);
  if (!taskId) return null;

  let value: unknown;
  try {
    value = await readTaskPath(token, taskId, '?includeEditPermission=true', signal);
  } catch (error) {
    if (unavailable(error)) return null;
    throw error;
  }

  const raw = requireRecord(value, subject());
  if (raw.id !== taskId || raw.boardId !== scope.boardId) return null;
  const labels = raw.labels == null ? [] : raw.labels;
  if (!Array.isArray(labels) || !labels.every((label) => typeof label === 'string')) {
    throw fields.invalid(uiText('boards.invalidLabels'));
  }
  const milestoneId = fields.nullableString(raw, 'milestoneId');
  const milestone =
    raw.milestone == null ? null : requireRecord(raw.milestone, subject(), 'milestone');
  const docIds = new Set<string>();
  // A readable task can refer to a document in a space this reader cannot access.
  for (const doc of Array.isArray(raw.docs) ? raw.docs : []) {
    const id = isRecord(doc) ? relatedId(doc.docId) : null;
    if (id) docIds.add(id);
  }
  return {
    id: taskId,
    title: fields.string(raw, 'title'),
    description: fields.nullableString(raw, 'description'),
    descriptionFormat: fields.nullableString(raw, 'descriptionFormat'),
    canEdit: raw.canEdit === true,
    status: fields.string(raw, 'status'),
    priority: fields.string(raw, 'priority'),
    listId: fields.string(raw, 'listId'),
    assigneeId: fields.nullableString(raw, 'assigneeId'),
    assigneeName: fields.nullableString(raw, 'assigneeName'),
    assigneeDeletedAt: fields.nullableIso(raw, 'assigneeDeletedAt'),
    labels,
    dueDate: fields.nullableIso(raw, 'dueDate'),
    createdAt: fields.nullableIso(raw, 'createdAt'),
    completedAt: fields.nullableIso(raw, 'completedAt'),
    updatedAt: requiredTime(raw, 'updatedAt'),
    milestoneId,
    milestoneName:
      milestone && milestone.id === milestoneId && milestone.boardId === scope.boardId
        ? fields.string(milestone, 'name', 'milestone.name')
        : null,
    topicId: relatedId(raw.topicId),
    docIds: [...docIds],
  };
}

/** A limited PATCH response confirms persistence and provides the actual position and status. */
export async function updateBoardTask(
  token: string,
  { boardId, taskId }: TaskScope,
  changes: BoardTaskChanges,
  expectedUpdatedAt: string,
  signal: AbortSignal,
) {
  if (signal.aborted) throw new HttpError('aborted', uiText('common.canceled'));
  const raw = requireRecord(
    await httpRequest({
      method: 'PATCH',
      path: `/tasks/${encodeURIComponent(taskId)}`,
      body: { ...changes, expectedUpdatedAt },
      accessToken: token,
      signal,
    }),
    subject(),
  );
  if (
    raw.id !== taskId ||
    raw.boardId !== boardId ||
    typeof raw.listId !== 'string' ||
    typeof raw.status !== 'string'
  ) {
    throw fields.invalid(uiText('boards.taskSaveMismatch'));
  }
  return { listId: raw.listId, status: raw.status };
}

const candidateFields = fieldsFor(() => uiText('boards.assigneeCandidates'));
const CANDIDATE_PAGE_SIZE = 12;

/** Request one page of active actors from its JWT-readable directory. */
export async function readAssigneeCandidates(
  token: string,
  kind: 'human' | 'agent',
  q: string,
  page: number,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ page: String(page), pageSize: String(CANDIDATE_PAGE_SIZE) });
  if (q) query.set('q', q);
  const path = kind === 'human' ? '/users' : '/agents/directory';
  const raw = requireRecord(
    await httpRequest({ method: 'GET', path: `${path}?${query}`, accessToken: token, signal }),
    uiText('boards.assigneeCandidates'),
  );
  if (raw.page !== page || !Array.isArray(raw.items) || raw.items.length > CANDIDATE_PAGE_SIZE) {
    throw candidateFields.invalid(uiText('boards.resultPageMismatch'));
  }
  return {
    hasNext: candidateFields.boolean(raw, 'hasNext'),
    items: raw.items.map((item, index) => {
      const path = `items[${index}]`;
      const actor = requireRecord(item, uiText('boards.assigneeCandidates'), path);
      const id = parseBoardTaskId(candidateFields.string(actor, 'id', `${path}.id`));
      if (!id) throw candidateFields.invalid(uiText('boards.invalidActorId', { value: path }));
      return { id, name: candidateFields.string(actor, 'name', `${path}.name`) };
    }),
  };
}

async function readOptionalReference(
  token: string,
  path: string,
  signal: AbortSignal,
  label: string,
) {
  try {
    return requireRecord(
      await httpRequest({ method: 'GET', path, accessToken: token, signal }),
      label,
    );
  } catch (error) {
    if (unavailable(error)) return null;
    throw error;
  }
}

/** A task's topic link is readable only when the topic detail endpoint authorizes it. */
export async function readBoardTaskTopic(token: string, id: string, signal: AbortSignal) {
  const raw = await readOptionalReference(
    token,
    `/topics/${encodeURIComponent(id)}`,
    signal,
    uiText('common.relatedTopic'),
  );
  return raw?.id === id ? { id, title: topicFields.string(raw, 'title') } : null;
}

/** GET /docs/:id enforces the document's own DocSpace read permission. */
async function readDocument(token: string, id: string, maxFullTokens: number, signal: AbortSignal) {
  const path = `/docs/${encodeURIComponent(id)}?maxFullTokens=${maxFullTokens}`;
  const raw = await readOptionalReference(token, path, signal, uiText('boards.linkedDocs'));
  if (raw?.id !== id) return null;
  return {
    raw,
    doc: { id, title: docFields.string(raw, 'title'), path: docFields.string(raw, 'path') },
  };
}

export async function readBoardTaskDocument(token: string, id: string, signal: AbortSignal) {
  return (await readDocument(token, id, 0, signal))?.doc ?? null;
}

export async function readBoardTaskDocumentPreview(token: string, id: string, signal: AbortSignal) {
  const result = await readDocument(token, id, DOC_PREVIEW_TOKENS, signal);
  if (!result) return null;
  const { raw, doc } = result;
  if (raw.mode === 'full') {
    if (typeof raw.content !== 'string') throw docFields.invalid(uiText('boards.invalidContent'));
    return { ...doc, mode: 'full' as const, content: raw.content };
  }
  if (!Array.isArray(raw.sections)) throw docFields.invalid(uiText('boards.invalidOutline'));
  const headings: Pick<DocSectionOutline, 'position' | 'heading'>[] = raw.sections.map(
    (value, index) => {
      const section = requireRecord(value, uiText('boards.linkedDocs'), `sections[${index}]`);
      return {
        position: docFields.count(section, 'position'),
        heading: docFields.nullableString(section, 'heading'),
      };
    },
  );
  return {
    ...doc,
    mode: 'outline' as const,
    summary: docFields.nullableString(raw, 'summary'),
    headings,
  };
}

/** Match both IDs on the ACL-filtered task list rather than consuming the relation's embedded task. */
export async function readBoardTaskReference(token: string, scope: TaskScope, signal: AbortSignal) {
  const { boardId, taskId } = scope;
  const query = new URLSearchParams({
    boardId,
    q: taskId,
    status: 'all',
    page: '1',
    pageSize: '1',
  });
  const raw = await readOptionalReference(
    token,
    `/tasks?${query}`,
    signal,
    uiText('common.relatedTask'),
  );
  if (!raw) return null;
  if (raw.page !== 1 || !Array.isArray(raw.items) || raw.items.length > 1) {
    throw referenceFields.invalid(uiText('boards.resultPageMismatch'));
  }
  if (!raw.items.length) return null;
  const task = requireRecord(raw.items[0], uiText('common.relatedTask'), 'items[0]');
  if (task.id !== taskId || task.boardId !== boardId) return null;
  return {
    id: taskId,
    title: referenceFields.string(task, 'title'),
    status: referenceFields.string(task, 'status'),
  };
}

function taskRows(value: unknown, taskId: string, name: string) {
  if (!Array.isArray(value)) throw fields.invalid(uiText('common.expectedArray', { value: name }));
  return value.map((item, index) => {
    const path = `${name}[${index}]`;
    const raw = requireRecord(item, subject(), path);
    if (raw.taskId !== taskId)
      throw fields.invalid(uiText('boards.taskReferenceMismatch', { value: path }));
    return { raw, path, id: fields.string(raw, 'id', `${path}.id`) };
  });
}

function taskRelations(value: unknown, taskId: string, name: string): TaskRelation[] {
  return taskRows(value, taskId, name).map(({ raw, path, id }) => {
    const dependsOnTaskId = parseBoardTaskId(
      fields.string(raw, 'dependsOnTaskId', `${path}.dependsOnTaskId`),
    );
    if (!dependsOnTaskId || dependsOnTaskId === taskId) {
      throw fields.invalid(uiText('boards.invalidDependency', { value: path }));
    }
    // The relation endpoint authorizes only the source task. The target summary cannot establish target access.
    return { id, dependsOnTaskId, type: fields.string(raw, 'type', `${path}.type`) };
  });
}

export async function readBoardTaskRelations(token: string, taskId: string, signal: AbortSignal) {
  const [dependencies, blockers] = await Promise.all([
    readTaskPath(token, taskId, '/dependencies', signal),
    readTaskPath(token, taskId, '/blockers', signal),
  ]);
  return {
    dependencies: taskRelations(dependencies, taskId, 'dependencies'),
    blockers: taskRelations(blockers, taskId, 'blockers'),
  };
}

export async function readBoardTaskComments(
  token: string,
  taskId: string,
  signal: AbortSignal,
): Promise<TaskComment[]> {
  const value = await readTaskPath(
    token,
    taskId,
    `/comments?limit=${BOARD_TASK_TIMELINE_LIMIT}`,
    signal,
  );
  return taskRows(value, taskId, 'comments').map(({ raw, path, id }) => ({
    id,
    authorName: fields.nullableString(raw, 'authorName', `${path}.authorName`),
    content: fields.string(raw, 'content', `${path}.content`),
    createdAt: requiredTime(raw, 'createdAt', `${path}.createdAt`),
  }));
}

export async function readBoardTaskActivities(
  token: string,
  taskId: string,
  signal: AbortSignal,
): Promise<TaskActivity[]> {
  const value = await readTaskPath(
    token,
    taskId,
    `/activities?limit=${BOARD_TASK_TIMELINE_LIMIT}`,
    signal,
  );
  return taskRows(value, taskId, 'activities').map(({ raw, path, id }) => ({
    id,
    action: fields.string(raw, 'action', `${path}.action`),
    actorName: fields.nullableString(raw, 'actorName', `${path}.actorName`),
    actorDeletedAt: fields.nullableIso(raw, 'actorDeletedAt', `${path}.actorDeletedAt`),
    details: fields.nullableString(raw, 'details', `${path}.details`),
    createdAt: requiredTime(raw, 'createdAt', `${path}.createdAt`),
  }));
}
