import { uiText } from '../../i18n/format';
import { Priority, TaskStatus } from '@agent-chamber/shared';
import type { BoardTaskChanges, BoardTaskDetail } from '../../lib/board-task-api';

export const EDIT_FIELDS = {
  get title() {
    return uiText('boards.taskTitle');
  },
  get status() {
    return uiText('boards.taskStatus');
  },
  get priority() {
    return uiText('boards.priority');
  },
  get assigneeId() {
    return uiText('boards.assignee');
  },
  get milestoneId() {
    return uiText('boards.milestone');
  },
  get dueDate() {
    return uiText('boards.dueTime');
  },
  get labels() {
    return uiText('boards.labels');
  },
  get description() {
    return uiText('boards.description');
  },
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
