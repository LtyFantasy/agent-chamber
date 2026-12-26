import type { MoveTaskInput } from '@agent-chamber/shared';

/** Translate a temporary visible preview into one stable server-side placement command. */
export function taskDropPlacement(
  taskId: string,
  listId: string,
  previewIds: string[],
  blankColumnDrop: boolean,
): MoveTaskInput {
  if (blankColumnDrop) return { listId, appendToEnd: true };
  const index = previewIds.indexOf(taskId);
  const next = previewIds[index + 1];
  if (index >= 0 && next) return { listId, beforeTaskId: next };
  const previous = previewIds[index - 1];
  if (index > 0 && previous) return { listId, afterTaskId: previous };
  return { listId, appendToEnd: true };
}
