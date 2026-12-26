'use client';

import { TaskStatus } from '@agent-chamber/shared';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical } from 'lucide-react';
import type { TaskSummary } from '@/types';
import { TaskCardBadges, statusStyles } from '@/components/tasks/task-card-badges';

/** Card activation and drag handle are separate keyboard targets. */
export function SortableTask({
  task,
  listId,
  onSelect,
}: {
  task: TaskSummary;
  listId: string;
  onSelect: (taskId: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    data: { type: 'task', listId },
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  const statusStyle = statusStyles[task.status] || statusStyles.todo;
  const isDone = task.status === TaskStatus.DONE || task.status === TaskStatus.ARCHIVED;

  return (
    // 滚动区重复元素红线：半透实色底（bg-card/60），禁 backdrop-blur；
    // hover 微光 = 边框提亮 + 小号青光投影（shadow-glow-sm）
    <div
      data-task-card={task.id}
      ref={setNodeRef}
      style={style}
      className={`rounded-md border border-border/60 bg-card/60 p-3 shadow-sm cursor-pointer transition-shadow hover:border-primary/40 hover:shadow-glow-sm ${statusStyle.border}`}
      onClick={() => onSelect(task.id)}
    >
      <div className="flex items-start gap-2">
        <div
          {...attributes}
          {...listeners}
          className="mt-0.5 text-muted-foreground cursor-grab active:cursor-grabbing"
          onClick={(e) => e.stopPropagation()}
        >
          <GripVertical className="h-4 w-4" />
        </div>
        <div className="flex-1 min-w-0">
          <button
            type="button"
            data-task-title={task.id}
            title={task.title}
            onClick={(event) => {
              event.stopPropagation();
              onSelect(task.id);
            }}
            className={`block w-full text-left break-words line-clamp-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring text-sm font-medium ${isDone ? 'line-through text-muted-foreground' : ''}`}
          >
            {task.title}
          </button>
          <TaskCardBadges task={task} hasBlockers={task.hasBlockers} />
        </div>
      </div>
    </div>
  );
}
