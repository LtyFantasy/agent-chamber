/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 任务依赖与阻塞标记
 * [代码职责] 保留依赖读写接口，批量布尔结果复用 IDs-only 查询。
 * [权威文档] DocSpace Agent Chamber: docs/api-definition.md §7.3b、§7.10、§7.20、§7.29；docs/spec.md Task。
 * [关键不变量] 增边先获取事务锁，再按可达性拒绝回边。读取摘要行数不限制循环检测。
 * [关联代码] task-dependency.entity.ts、test/task-position.e2e-spec.ts
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { TaskDependency } from '../../database/entities/task-dependency.entity';
import { Task } from '../../database/entities/task.entity';
import { ErrorCode, TaskDependencyType, TaskStatus } from '@agent-chamber/shared';
import { AddTaskDependencyDto } from './dto';
import { findTaskIdsWithBlockers } from './task-blocker-query';

/**
 * 依赖三端点（dependencies/dependents/blockers）单次返回行数上限。
 * rationale：依赖列表是摘要消费（web 只读 id/dependsOnTaskId/嵌套 title），
 * 无分页契约；take 100 防止极端依赖图下全量实体泄漏与响应膨胀，
 * 与 findOne 内嵌依赖的既有体量（无上限）相比是收紧而非破坏。
 */
const MAX_DEPENDENCY_ROWS = 100;

@Injectable()
export class TaskDependencyService {
  constructor(
    @InjectRepository(TaskDependency)
    private depRepo: Repository<TaskDependency>,
    @InjectRepository(Task)
    private taskRepo: Repository<Task>,
  ) {}

  /**
   * 整张依赖图允许跨板。锁两个端点仍拦不住两条端点互异的边同时闭环。
   * 在同一条短事务中串行化增边，持锁后的下一条语句读取上一个写者的提交。
   * 删除只会减少可达路径，无需参与增边排队。
   */
  async addDependency(taskId: string, dto: AddTaskDependencyDto) {
    taskId = taskId.toLowerCase();
    const dependsOnTaskId = dto.dependsOnTaskId.toLowerCase();
    const type = dto.type ?? TaskDependencyType.BLOCKS;
    if (taskId === dependsOnTaskId) {
      throw new BadRequestException({
        message: 'A task cannot depend on itself',
        code: ErrorCode.TASK_DEPENDENCY_SELF,
      });
    }

    return this.taskRepo.manager.transaction('READ COMMITTED', async (manager) => {
      await manager.query(
        "SELECT pg_advisory_xact_lock(hashtext('agent-chamber'), hashtext('task_dependencies.add'))",
      );
      const target = await manager.getRepository(Task).findOne({
        where: { id: dependsOnTaskId },
        select: ['id'],
      });
      if (!target) {
        throw new NotFoundException({
          message: `Task ${dependsOnTaskId} not found`,
          code: ErrorCode.TASK_NOT_FOUND,
        });
      }
      const repo = manager.getRepository(TaskDependency);
      if (await repo.findOne({ where: { taskId, dependsOnTaskId } })) {
        throw new BadRequestException({
          message: 'Dependency already exists',
          code: ErrorCode.TASK_ALREADY_DEPENDS,
        });
      }
      await this.detectCycle(manager, taskId, dependsOnTaskId);
      return repo.save(repo.create({ taskId, dependsOnTaskId, type }));
    });
  }

  /** 仅以节点 ID 去重，存量环也能终止。摘要的 100 行限制不参与图遍历。 */
  private async detectCycle(manager: EntityManager, taskId: string, dependsOnTaskId: string) {
    const backEdges: { id: string }[] = await manager.query(
      `WITH RECURSIVE reachable(id) AS (
         SELECT $1::uuid
         UNION
         SELECT d.depends_on_task_id
         FROM task_dependencies d JOIN reachable r ON d.task_id = r.id
       )
       SELECT id FROM reachable WHERE id = $2::uuid LIMIT 1`,
      [dependsOnTaskId, taskId],
    );
    if (backEdges.length) {
      throw new BadRequestException({
        message: 'Circular dependency detected',
        code: ErrorCode.TASK_DEPENDENCY_CYCLE,
      });
    }
  }

  async removeDependency(taskId: string, depId: string) {
    const dep = await this.depRepo.findOne({ where: { id: depId, taskId } });
    if (!dep) {
      throw new NotFoundException({
        message: 'Dependency not found',
        code: ErrorCode.TASK_DEPENDENCY_NOT_FOUND,
      });
    }
    await this.depRepo.remove(dep);
    return true;
  }

  /**
   * 依赖行摘要投影（接口瘦身二期）：行字段与 findOne 内嵌行逐字段一致
   * `{id, taskId, dependsOnTaskId, type, createdAt}`，嵌套 Task 仅保留
   * `{id, title, status}` 摘要（同构 shared TaskDependencyItem，task.service.ts:463-473 范式）。
   * 为什么显式投影而非 `...d` 展开：三端点契约收敛到 TaskDependencyItem 字段集，
   * 避免实体新增字段时摘要端点被动泄漏。
   * @param nested 嵌套键：dependencies/blockers 用 'dependsOnTask'，dependents 用 'task'
   *   （与 findOne 内嵌行一致：dependencies 行无 task 键，dependents 行无 dependsOnTask 键）
   */
  private toDependencyItem(
    d: TaskDependency,
    nested: 'dependsOnTask' | 'task',
  ): {
    id: string;
    taskId: string;
    dependsOnTaskId: string;
    type: TaskDependencyType;
    createdAt: Date;
    dependsOnTask?: { id: string; title: string; status: string } | null;
    task?: { id: string; title: string; status: string } | null;
  } {
    const base = {
      id: d.id,
      taskId: d.taskId,
      dependsOnTaskId: d.dependsOnTaskId,
      type: d.type,
      createdAt: d.createdAt,
    };
    if (nested === 'dependsOnTask') {
      return {
        ...base,
        dependsOnTask: d.dependsOnTask
          ? { id: d.dependsOnTask.id, title: d.dependsOnTask.title, status: d.dependsOnTask.status }
          : null,
      };
    }
    return {
      ...base,
      task: d.task ? { id: d.task.id, title: d.task.title, status: d.task.status } : null,
    };
  }

  /** 我依赖谁（taskId 作为依赖方） */
  async findDependencies(taskId: string) {
    const deps = await this.depRepo.find({
      where: { taskId },
      relations: ['dependsOnTask'],
      order: { createdAt: 'DESC' },
      take: MAX_DEPENDENCY_ROWS,
    });
    return deps.map((d) => this.toDependencyItem(d, 'dependsOnTask'));
  }

  /** 谁依赖我（taskId 作为被依赖方） */
  async findDependents(taskId: string) {
    const deps = await this.depRepo.find({
      where: { dependsOnTaskId: taskId },
      relations: ['task'],
      order: { createdAt: 'DESC' },
      take: MAX_DEPENDENCY_ROWS,
    });
    return deps.map((d) => this.toDependencyItem(d, 'task'));
  }

  /**
   * 直接阻塞者：blocks 类型 + 被依赖任务未完成。
   * status 过滤下沉 SQL（仿 hasBlockers :151-159）再 take——禁止查询层 take 后
   * JS 过滤（截断会破坏语义：先截断再过滤可能漏掉本应返回的 blocker）。
   */
  async findBlockers(taskId: string) {
    const deps = await this.depRepo
      .createQueryBuilder('dep')
      .leftJoinAndSelect('dep.dependsOnTask', 'task')
      .where('dep.task_id = :taskId', { taskId })
      .andWhere('dep.dependency_type = :type', { type: TaskDependencyType.BLOCKS })
      .andWhere('task.status NOT IN (:...doneStatuses)', {
        doneStatuses: [TaskStatus.DONE, TaskStatus.ARCHIVED],
      })
      .orderBy('dep.createdAt', 'DESC')
      .take(MAX_DEPENDENCY_ROWS)
      .getMany();
    return deps.map((d) => this.toDependencyItem(d, 'dependsOnTask'));
  }

  /** 批量查询哪些任务有未完成的 blockers（用于看板卡片渲染） */
  async hasBlockers(taskIds: string[]): Promise<Record<string, boolean>> {
    if (taskIds.length === 0) return {};

    const blockedTaskIds = await findTaskIdsWithBlockers(this.depRepo, taskIds);
    return Object.fromEntries(taskIds.map((id) => [id, blockedTaskIds.has(id)]));
  }
}
