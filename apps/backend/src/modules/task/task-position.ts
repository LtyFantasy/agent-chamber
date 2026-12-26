/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 分页看板的整列位置写入
 * [代码职责] 列先锁、规范顺序、锚点放置与批量位置维护。
 * [权威文档] DocSpace Agent Chamber: plans/board-large-scale-ux.md §5；docs/api-definition.md §7.9/7.14。
 * [关键不变量] 调用方先锁全部源/目标列再锁任务；只在事务 manager 上写；仅更新位置实际变化行；既有数据库 trigger 仍推进这些行的 updatedAt。
 * [关键不变量] 任务的 milestoneId 只能跟随同板目标列；跨板须显式解绑或在 PATCH 里同时改绑。
 * [关联代码] task.service.ts；board.service.ts；test/task-position.e2e-spec.ts。
 * [修改检查]
 *   □ 已读权威文档并核对相关入口
 *   □ 已核对锁序、权限和状态时间不变量
 *   □ 合同变化同步线上文档及 Hook
 *   □ 根因、影响面与真实 PG 验证齐备
 * =============================================================================
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorCode, MoveTaskInput } from '@agent-chamber/shared';
import { Milestone } from '../../database/entities/milestone.entity';
import { BoardList } from '../../database/entities/board-list.entity';
import { Task } from '../../database/entities/task.entity';

/** Only one placement mode is allowed; the numeric mode retains position-over-order precedence. */
export type TaskPlacement =
  | { mode: 'index'; index: number }
  | { mode: 'before' | 'after'; anchorId: string }
  | { mode: 'end' };

/** Validate modes before applying the historical numeric default of zero. */
export function taskPlacement(input: Omit<MoveTaskInput, 'listId'>): TaskPlacement {
  const numeric = input.position !== undefined || input.order !== undefined;
  const before = input.beforeTaskId !== undefined;
  const after = input.afterTaskId !== undefined;
  const end = input.appendToEnd === true;
  if (Number(numeric) + Number(before) + Number(after) + Number(end) > 1) {
    throw new BadRequestException({
      message:
        'Use numeric position/order, one anchor, or appendToEnd; placement modes are exclusive',
      code: ErrorCode.VALIDATION_ERROR,
    });
  }
  if (before) return { mode: 'before', anchorId: input.beforeTaskId!.toLowerCase() };
  if (after) return { mode: 'after', anchorId: input.afterTaskId!.toLowerCase() };
  if (end) return { mode: 'end' };
  return { mode: 'index', index: input.position ?? input.order ?? 0 };
}

/** Acquire the complete list lock set in UUID order, before any task row lock. */
export async function lockTaskLists(manager: EntityManager, listIds: string[]) {
  const lists = new Map<string, BoardList>();
  for (const id of [...new Set(listIds.map((id) => id.toLowerCase()))].sort()) {
    const list = await manager
      .getRepository(BoardList)
      .createQueryBuilder('list')
      .setLock('pessimistic_write')
      .where('list.id = :id', { id })
      .getOne();
    if (!list)
      throw new NotFoundException({ message: 'List not found', code: ErrorCode.LIST_NOT_FOUND });
    lists.set(id, list);
  }
  return lists;
}

/** Report a stale pre-read without acquiring a new list lock out of order. */
export function assertTaskSource(task: Task, expectedListId: string) {
  if (task.listId !== expectedListId.toLowerCase()) {
    throw new ConflictException({
      message: 'Task changed columns. Re-read the task and retry.',
      code: ErrorCode.RESOURCE_CONFLICT,
    });
  }
}

/** Read only ordering fields; callers already hold the list mutex. */
export function readTaskOrder(manager: EntityManager, listId: string): Promise<Task[]> {
  return manager.getRepository(Task).find({
    where: { listId },
    select: ['id', 'listId', 'position', 'createdAt'],
    order: { position: 'ASC', createdAt: 'DESC', id: 'ASC' },
  });
}

/**
 * Reflow only changed neighbours in one statement. The existing database updated_at trigger
 * still advances their edit versions; this helper preserves that DB contract without a migration.
 */
export async function writeTaskOrder(
  manager: EntityManager,
  rows: Task[],
  explicitIds = new Set<string>(),
) {
  const changes = rows
    .map((row, position) => ({ row, position }))
    .filter(({ row, position }) => row.position !== position && !explicitIds.has(row.id));
  if (!changes.length) return;
  // 数组配对，SQL 形状和参数数目固定，超长列也无需逐项展开 CASE。
  await manager.query(
    `UPDATE tasks AS t SET position = desired.position
       FROM unnest($1::uuid[], $2::integer[]) AS desired(id, position)
      WHERE t.id = desired.id AND t.deleted_at IS NULL`,
    [changes.map(({ row }) => row.id), changes.map(({ position }) => position)],
  );
}

/** Determine an insertion index against the real column, with the moving task removed. */
export function taskInsertionIndex(rows: Task[], taskId: string, placement: TaskPlacement) {
  if (placement.mode === 'end') return rows.length;
  if (placement.mode === 'index') return Math.min(rows.length, Math.max(0, placement.index));
  const anchor = rows.findIndex((row) => row.id === placement.anchorId);
  if (placement.anchorId === taskId || anchor < 0) {
    throw new ConflictException({
      message:
        'Anchor is no longer in the target column or refers to the moving task. Re-read and retry.',
      code: ErrorCode.RESOURCE_CONFLICT,
    });
  }
  return anchor + (placement.mode === 'after' ? 1 : 0);
}

/**
 * 只在列、任务都已锁定的放置事务内调用。任务可不绑里程碑；已绑定时必须与目标列同板。
 * 批量搬迁用一次查询按 UUID 取共享锁。改里程碑所属板取排他锁，两者不能同时越过检查。
 */
export async function assertMilestonePlacement(
  manager: EntityManager,
  listId: string,
  milestoneIds: (string | null | undefined)[],
) {
  const ids = [
    ...new Set(milestoneIds.filter((id): id is string => !!id).map((id) => id.toLowerCase())),
  ];
  if (!ids.length) return;
  const list = await manager
    .getRepository(BoardList)
    .findOne({ where: { id: listId }, select: ['boardId'] });
  if (!list)
    throw new NotFoundException({ message: 'List not found', code: ErrorCode.LIST_NOT_FOUND });
  const repo = manager.getRepository(Milestone);
  const rows =
    ids.length === 1
      ? [
          await repo.findOne({
            where: { id: ids[0] },
            select: ['id', 'boardId'],
            lock: { mode: 'pessimistic_read' },
          }),
        ]
      : await repo
          .createQueryBuilder('milestone')
          .select(['milestone.id', 'milestone.boardId'])
          .where('milestone.id IN (:...ids)', { ids })
          .orderBy('milestone.id', 'ASC')
          .setLock('pessimistic_read')
          .getMany();
  if (rows.length !== ids.length || rows.some((row) => !row)) {
    throw new NotFoundException({
      message: 'Milestone not found',
      code: ErrorCode.MILESTONE_NOT_FOUND,
    });
  }
  if (rows.some((row) => row?.boardId !== list.boardId)) {
    throw new ConflictException({
      message:
        'Milestone does not belong to the same board as the task. Unlink it or choose a milestone on the destination board.',
      code: ErrorCode.RESOURCE_CONFLICT,
    });
  }
}

/** Place one existing task; its caller saves the explicit subject and advances its updatedAt. */
export async function placeTask(
  manager: EntityManager,
  task: Task,
  sourceListId: string,
  targetListId: string,
  placement: TaskPlacement,
) {
  if (sourceListId !== targetListId)
    await assertMilestonePlacement(manager, targetListId, [task.milestoneId]);
  const target = (await readTaskOrder(manager, targetListId)).filter((row) => row.id !== task.id);
  const position = taskInsertionIndex(target, task.id, placement);
  target.splice(position, 0, task);
  await writeTaskOrder(manager, target, new Set([task.id]));
  if (sourceListId !== targetListId) {
    await writeTaskOrder(
      manager,
      (await readTaskOrder(manager, sourceListId)).filter((row) => row.id !== task.id),
    );
  }
  task.listId = targetListId;
  task.position = position;
  task.updatedAt = new Date();
}

/**
 * 列锁串行化新建。position 是排序键，移动命令里的 position 则是完整列下标。
 * 只读最前一项即可分配更小的键，避免让整列邻卡的 updatedAt 跟着推进。
 */
export async function prepareTaskCreation(manager: EntityManager, listId: string): Promise<number> {
  const [head] = await manager.getRepository(Task).find({
    where: { listId },
    select: ['id', 'position'],
    order: { position: 'ASC' },
    take: 1,
  });
  if (!head) return 0;
  if (head.position > -2147483648) return head.position - 1;
  // integer 下界只在极值或旧数据才会命中。按完整稳定顺序给新行留出 0。
  const rows = await readTaskOrder(manager, listId);
  await writeTaskOrder(manager, [{ id: '' } as Task, ...rows], new Set(['']));
  return 0;
}

/** Apply the legacy batch's absolute positions while preserving every unmentioned task. */
export async function reorderTaskPositions(
  manager: EntityManager,
  targetListId: string,
  tasks: Task[],
  positions: { id: string; position: number }[],
) {
  await assertMilestonePlacement(
    manager,
    targetListId,
    tasks.filter((task) => task.listId !== targetListId).map((task) => task.milestoneId),
  );
  const explicit = new Set(tasks.map((task) => task.id));
  const target = (await readTaskOrder(manager, targetListId)).filter(
    (row) => !explicit.has(row.id),
  );
  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const item of [...positions].sort((a, b) => a.position - b.position)) {
    const task = byId.get(item.id)!;
    target.splice(Math.min(item.position, target.length), 0, task);
  }
  await writeTaskOrder(manager, target, explicit);
  for (const source of new Set(tasks.map((task) => task.listId))) {
    if (source !== targetListId) {
      await writeTaskOrder(
        manager,
        (await readTaskOrder(manager, source)).filter((row) => !explicit.has(row.id)),
      );
    }
  }
  for (const [position, task] of target.entries()) {
    if (explicit.has(task.id)) {
      task.listId = targetListId;
      task.position = position;
      task.updatedAt = new Date();
    }
  }
  if (tasks.length) {
    const params: Record<string, string | number> = {};
    const cases = tasks.map((task, index) => {
      params[`placedId${index}`] = task.id;
      params[`placedPosition${index}`] = task.position;
      return `WHEN :placedId${index}::uuid THEN :placedPosition${index}::integer`;
    });
    // Explicit legacy targets remain real writes even if their final position is unchanged.
    await manager
      .getRepository(Task)
      .createQueryBuilder()
      .update(Task)
      .set({
        listId: targetListId,
        position: () => `CASE id ${cases.join(' ')} END`,
        updatedAt: () => 'CURRENT_TIMESTAMP',
      })
      .whereInIds(tasks.map((task) => task.id))
      .setParameters(params)
      .execute();
  }
}
