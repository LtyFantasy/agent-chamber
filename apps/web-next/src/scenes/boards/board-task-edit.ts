import { Priority, TaskStatus } from '@agent-chamber/shared';
import type { BoardTaskChanges, BoardTaskDetail } from '../../lib/board-task-api';

export const EDIT_FIELDS = {
  title: '任务标题',
  status: '任务状态',
  priority: '优先级',
  assigneeId: '负责人',
  milestoneId: '里程碑',
  dueDate: '截止时间',
  labels: '标签',
  description: '任务说明',
};

export type EditField = keyof typeof EDIT_FIELDS;
export type TaskDraft = Pick<BoardTaskDetail, EditField> & { description: string };
export type ExitGuard = (action: () => void) => boolean;
export type TaskPosition = Pick<BoardTaskDetail, 'listId' | 'status'>;
export type TaskSaved = { before: TaskPosition; after: TaskPosition };
const fields = Object.keys(EDIT_FIELDS) as EditField[];

export function taskDraft(task: BoardTaskDetail): TaskDraft {
  const { title, status, priority, assigneeId, milestoneId, dueDate, labels, description } = task;
  return {
    title,
    status,
    priority,
    assigneeId,
    milestoneId,
    dueDate,
    labels,
    description: description ?? '',
  };
}

function same(a: TaskDraft, b: TaskDraft, field: EditField) {
  if (field !== 'labels') return a[field] === b[field];
  return (
    a.labels.length === b.labels.length &&
    a.labels.every((label, index) => label === b.labels[index])
  );
}

/** Keep the exact server values out of the request unless the user changes them. */
export function taskChanges(base: TaskDraft, draft: TaskDraft): BoardTaskChanges {
  const changed = <K extends EditField>(key: K) =>
    same(base, draft, key) ? undefined : draft[key];
  const status = changed('status') as TaskStatus | undefined;
  const priority = changed('priority') as Priority | undefined;
  const changes = {
    title: changed('title'),
    status,
    priority,
    assigneeId: changed('assigneeId'),
    milestoneId: changed('milestoneId'),
    dueDate: changed('dueDate'),
    labels: changed('labels'),
    description: changed('description'),
  };
  return Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
}

/** Rebase on the authorized read. A value already present on the server is resolved. */
export function rebaseTaskDraft(base: TaskDraft, draft: TaskDraft, latest: TaskDraft) {
  const dirty = fields.filter((field) => !same(base, draft, field));
  return {
    draft: { ...latest, ...Object.fromEntries(dirty.map((field) => [field, draft[field]])) },
    conflicts: dirty.filter((field) => !same(base, latest, field) && !same(draft, latest, field)),
  };
}

export function dateInputValue(value: string | null) {
  return value ? new Date(value).toISOString().slice(0, 16) : '';
}

/** The overview uses UTC. Use the same timezone in the form and preserve unchanged precision. */
export function dateInputChange(input: string, baseline: string | null) {
  if (!input) return null;
  if (input === dateInputValue(baseline)) return baseline;
  return new Date(`${input}Z`).toISOString();
}
