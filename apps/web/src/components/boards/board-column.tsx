/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Board列的局部管理与独立滚动
 * [代码职责] 当前Board页面的局部实现，保持既有查询和共享详情边界。
 * [权威文档] DocSpace Agent Chamber docs/frontend/frontend-architecture.md §8.2–8.3、§12。
 * [关键不变量] 匹配数来自当前查询total；拖拽只由页面发位置命令。
 * [修改检查]
 *   □ 已读权威文档，确认设计意图
 *   □ 已核对不变量与关联代码影响面
 *   □ 合同或归属变化同步文档侧Hook
 *   □ 已完成风险匹配验证
 * =============================================================================
 */
'use client';

import { useState } from 'react';
import { Priority, TaskStatus } from '@agent-chamber/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useDroppable } from '@dnd-kit/core';
import { useSortable, SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, Pencil, Trash2, Plus } from 'lucide-react';
import { Api } from '@/lib/api';
import { confirm, toast } from '@/lib/notify';
import { errorMessageOf } from '@/lib/error-message';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import type { BoardListSummary, TaskSummary } from '@/types';
import { SortableTask } from './board-task-card';
import { statusLabelKeys } from '@/components/tasks/task-card-badges';

/** Column-local management and scroll state; parent owns the server window and drag commands. */
export function SortableBoardColumn({
  list,
  boardId,
  tasks,
  onSelectTask,
  agents,
  allLists,
  onLoadMore,
  hasNext,
  onTaskCreated,
  feedback,
  readPending,
  agentsAvailable,
  agentsFeedback,
  matchingCount,
}: {
  /** Count under the current server predicate; undefined remains unknown. */
  matchingCount?: number;
  list: BoardListSummary;
  boardId: string;
  tasks: TaskSummary[];
  onSelectTask: (taskId: string) => void;
  agents: { id: string; name: string; status: string }[];
  allLists: BoardListSummary[];
  onLoadMore?: () => void;
  hasNext?: boolean;
  onTaskCreated?: () => void;
  /** Only this column owns its read error and retry. */
  feedback?: React.ReactNode;
  /** Disable load-more while a read of this column is pending. */
  readPending?: boolean;
  /** A missing agent response is unavailable, never a successful empty option list. */
  agentsAvailable: boolean;
  /** The open creation dialog owns an accessible retry for unavailable agents. */
  agentsFeedback?: React.ReactNode;
}) {
  const queryClient = useQueryClient();
  const t = useTranslations('boards');
  const tGlobal = useTranslations();
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDesc, setNewTaskDesc] = useState('');
  const [newTaskPriority, setNewTaskPriority] = useState<Priority>(Priority.P2);
  const [newTaskAssigneeId, setNewTaskAssigneeId] = useState('');
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [editName, setEditName] = useState(list.name);
  const [editMappedStatus, setEditMappedStatus] = useState<TaskStatus | null>(
    list.mappedStatus as TaskStatus | null,
  );
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [targetListId, setTargetListId] = useState<string | null>(null);

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: list.id,
    data: { type: 'column', listId: list.id },
  });

  const { setNodeRef: setDroppableRef, isOver } = useDroppable({
    id: `droppable-${list.id}`,
    data: { type: 'column-droppable', listId: list.id },
  });

  const columnStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  const createTaskMutation = useMutation({
    mutationFn: (data: {
      title: string;
      description?: string;
      priority: Priority;
      assigneeId?: string;
    }) => {
      const payload: Parameters<typeof Api.tasks.create>[0] = {
        boardId,
        listId: list.id,
        title: data.title,
        description: data.description,
        priority: data.priority,
      };
      if (data.assigneeId) {
        payload.assigneeId = data.assigneeId;
      }
      return Api.tasks.create(payload);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', boardId] });
      onTaskCreated?.();
      setCreateTaskOpen(false);
      setNewTaskTitle('');
      setNewTaskDesc('');
      setNewTaskPriority(Priority.P2);
      setNewTaskAssigneeId('');
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('list.createTaskFailed')) }),
  });

  const updateListMutation = useMutation({
    mutationFn: (data: { name: string; mappedStatus?: TaskStatus | null }) =>
      Api.boards.updateList(list.id, data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', boardId] });
      setEditDialogOpen(false);
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('list.updateFailed')) }),
  });

  const deleteListMutation = useMutation({
    mutationFn: (moveTasksTo?: string) => Api.boards.deleteList(list.id, moveTasksTo),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['boards', 'detail', boardId] });
      setDeleteDialogOpen(false);
      setTargetListId(null);
    },
    onError: (err) => toast.error({ title: errorMessageOf(err, t('list.deleteFailed')) }),
  });

  const handleCreateTask = () => {
    if (!newTaskTitle.trim()) return;
    createTaskMutation.mutate({
      title: newTaskTitle,
      description: newTaskDesc || undefined,
      priority: newTaskPriority,
      assigneeId: newTaskAssigneeId || undefined,
    });
  };

  const handleSave = () => {
    const trimmed = editName.trim();
    if (!trimmed) {
      setEditName(list.name);
      setEditMappedStatus((list.mappedStatus as TaskStatus) || null);
      return;
    }
    if (trimmed === list.name && editMappedStatus === list.mappedStatus) {
      setEditDialogOpen(false);
      return;
    }
    updateListMutation.mutate({ name: trimmed, mappedStatus: editMappedStatus });
  };

  const handleCancel = () => {
    setEditDialogOpen(false);
    setEditName(list.name);
    setEditMappedStatus((list.mappedStatus as TaskStatus) || null);
  };

  const handleDeleteList = async () => {
    const totalTasks = list.taskCount ?? tasks.length;
    if (totalTasks === 0) {
      // 空列直接删：全局确认弹框（v1.48.1 收尾，替代 window.confirm）
      if (
        !(await confirm({
          title: t('list.deleteConfirmSimple', { name: list.name }),
          confirmText: tGlobal('common.confirm'),
          cancelText: tGlobal('common.cancel'),
          confirmVariant: 'danger',
        }))
      )
        return;
      deleteListMutation.mutate(undefined);
      return;
    }

    // 列中有任务
    if (allLists.length === 0) {
      toast.warning({ title: t('list.cannotDelete', { count: totalTasks }) });
      return;
    }

    // 有其他列可转移，打开选择对话框
    setTargetListId(allLists[0]?.id || null);
    setDeleteDialogOpen(true);
  };

  const handleConfirmDeleteWithTransfer = () => {
    if (!targetListId) return;
    deleteListMutation.mutate(targetListId);
  };

  return (
    <div
      ref={setNodeRef}
      style={columnStyle}
      // 看板列：横向滚动区重复元素红线——半透实色底（bg-card/60），禁 backdrop-blur
      className={`flex min-w-[280px] max-w-[280px] flex-col rounded-lg border border-border/60 bg-card/60 p-3 h-full max-h-full overflow-hidden ${isOver ? 'ring-2 ring-primary' : ''}`}
    >
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <div
            {...attributes}
            {...listeners}
            className="cursor-grab active:cursor-grabbing text-muted-foreground shrink-0"
          >
            <GripVertical className="h-4 w-4" />
          </div>
          <div className="flex items-center gap-1.5 flex-1 min-w-0">
            {/* 列名截断时 hover 显示全称：实色 popover 底（横向滚动区禁 blur），纯 CSS group-hover */}
            <span className="group relative min-w-0">
              <h3 className="text-sm font-semibold truncate">{list.name}</h3>
              <span className="pointer-events-none absolute left-0 top-full z-50 mt-1 hidden max-w-[240px] whitespace-normal break-all rounded-md border border-border/60 bg-popover px-2 py-1 text-xs font-normal text-popover-foreground shadow-lg group-hover:block">
                {list.name}
              </span>
            </span>
            {list.mappedStatus && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary shrink-0">
                {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                {tGlobal((statusLabelKeys[list.mappedStatus] || list.mappedStatus) as any)}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 ml-2">
          <button
            onClick={() => {
              setEditName(list.name);
              setEditMappedStatus((list.mappedStatus as TaskStatus) || null);
              setEditDialogOpen(true);
            }}
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
            title={t('list.edit')}
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            onClick={handleDeleteList}
            className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive"
            title={t('list.delete')}
          >
            <Trash2 className="h-3 w-3" />
          </button>
          {/* 列头计数 badge：主光色青微发光点缀（工作区级克制） */}
          <Badge
            variant="outline"
            className="text-xs ml-1 border-primary/40 bg-primary/10 text-primary"
            title={t('list.taskCount')}
          >
            {matchingCount ?? '—'}
          </Badge>
        </div>
      </div>

      {feedback}
      <SortableContext items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
        <div
          data-board-column-scroll={list.id}
          ref={setDroppableRef}
          className="flex flex-col gap-2 flex-1 min-h-[100px] overflow-y-auto scroll-fade"
        >
          {tasks.map((task) => (
            <SortableTask key={task.id} task={task} listId={list.id} onSelect={onSelectTask} />
          ))}
        </div>
      </SortableContext>

      <p className="mt-2 text-xs text-muted-foreground">
        {t('search.loaded', { count: tasks.length })}
      </p>
      {hasNext && onLoadMore && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 w-full justify-start text-muted-foreground"
          onClick={onLoadMore}
          disabled={readPending}
          aria-busy={readPending}
        >
          {t('list.loadMore')}
        </Button>
      )}

      <Button
        variant="ghost"
        size="sm"
        className="mt-2 w-full justify-start text-muted-foreground"
        onClick={() => setCreateTaskOpen(true)}
      >
        <Plus className="mr-2 h-4 w-4" />
        {t('list.addTask')}
      </Button>

      <Dialog open={createTaskOpen} onOpenChange={setCreateTaskOpen}>
        <DialogHeader>
          <DialogTitle>{t('list.createTask')}</DialogTitle>
          <DialogDescription>{t('list.createTaskDesc', { name: list.name })}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">{tGlobal('tasks.form.title')}</label>
            <Input
              placeholder={tGlobal('tasks.form.titlePlaceholder')}
              value={newTaskTitle}
              onChange={(e) => setNewTaskTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreateTask();
              }}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{tGlobal('tasks.form.description')}</label>
            <textarea
              className="flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              placeholder={tGlobal('tasks.form.descPlaceholder')}
              value={newTaskDesc}
              onChange={(e) => setNewTaskDesc(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{tGlobal('tasks.form.priority')}</label>
            <select
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              value={newTaskPriority}
              onChange={(e) => setNewTaskPriority(e.target.value as Priority)}
            >
              <option value="p0">{tGlobal('tasks.priority.p0')}</option>
              <option value="p1">{tGlobal('tasks.priority.p1')}</option>
              <option value="p2">{tGlobal('tasks.priority.p2')}</option>
              <option value="p3">{tGlobal('tasks.priority.p3')}</option>
            </select>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{tGlobal('tasks.form.assignee')}</label>
            {agentsFeedback}
            <select
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              aria-label={tGlobal('tasks.form.assignee')}
              disabled={!agentsAvailable}
              value={newTaskAssigneeId}
              onChange={(e) => setNewTaskAssigneeId(e.target.value)}
            >
              {agentsAvailable ? (
                <option value="">{tGlobal('tasks.form.unassigned')}</option>
              ) : (
                <option value={newTaskAssigneeId}>
                  {newTaskAssigneeId ||
                    tGlobal(agentsFeedback ? 'common.loadFailed' : 'common.loading')}
                </option>
              )}
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setCreateTaskOpen(false)}>
            {tGlobal('common.cancel')}
          </Button>
          <Button onClick={handleCreateTask} isLoading={createTaskMutation.isPending}>
            {tGlobal('common.create')}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Edit List Dialog */}
      <Dialog open={editDialogOpen} onOpenChange={(v) => !v && handleCancel()}>
        <DialogHeader>
          <DialogTitle>{t('list.editTitle', { name: list.name })}</DialogTitle>
          <DialogDescription>{t('list.editDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t('list.name')}</label>
            <Input
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSave();
              }}
              placeholder={t('list.namePlaceholder')}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{t('list.statusBinding')}</label>
            <select
              value={editMappedStatus || ''}
              onChange={(e) =>
                setEditMappedStatus(e.target.value ? (e.target.value as TaskStatus) : null)
              }
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <option value="">{t('list.noBinding')}</option>
              <option value="backlog">{tGlobal('tasks.status.backlog')}</option>
              <option value="todo">{tGlobal('tasks.status.todo')}</option>
              <option value="in_progress">{tGlobal('tasks.status.in_progress')}</option>
              <option value="review">{tGlobal('tasks.status.review')}</option>
              <option value="done">{tGlobal('tasks.status.done')}</option>
              <option value="blocked">{tGlobal('tasks.status.blocked')}</option>
            </select>
            <p className="text-xs text-muted-foreground">{t('list.statusBindingHint')}</p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={handleCancel}>
            {tGlobal('common.cancel')}
          </Button>
          <Button onClick={handleSave} isLoading={updateListMutation.isPending}>
            {tGlobal('common.save')}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Delete List Confirmation Dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogHeader>
          <DialogTitle>{t('list.deleteTitle', { name: list.name })}</DialogTitle>
          <DialogDescription>
            {t('list.deleteDesc', { count: list.taskCount ?? tasks.length })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-4">
          {allLists.map((l) => (
            <label
              key={l.id}
              className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${
                targetListId === l.id
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:bg-muted/50'
              }`}
            >
              <input
                type="radio"
                name="targetList"
                value={l.id}
                checked={targetListId === l.id}
                onChange={() => setTargetListId(l.id)}
                className="h-4 w-4 text-primary"
              />
              <span className="text-sm font-medium">{l.name}</span>
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDeleteDialogOpen(false)}>
            {tGlobal('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={handleConfirmDeleteWithTransfer}
            isLoading={deleteListMutation.isPending}
            disabled={!targetListId}
          >
            {t('list.confirmDeleteAndTransfer')}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
