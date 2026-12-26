import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { TaskDependencyService } from './task-dependency.service';
import { TaskDependency } from '../../database/entities/task-dependency.entity';
import { Task } from '../../database/entities/task.entity';
import { ErrorCode, TaskDependencyType, TaskStatus } from '@agent-chamber/shared';

describe('TaskDependencyService', () => {
  let service: TaskDependencyService;
  let depRepo: jest.Mocked<Repository<TaskDependency>>;
  let taskRepo: jest.Mocked<Repository<Task>>;

  const query = jest.fn();
  const transaction = jest.fn();
  beforeEach(async () => {
    query.mockReset().mockResolvedValue([]);
    transaction.mockImplementation(async (_level: string, run: (manager: unknown) => unknown) =>
      run({
        query,
        getRepository: (entity: unknown) => (entity === Task ? taskRepo : depRepo),
      }),
    );
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TaskDependencyService,
        {
          provide: getRepositoryToken(TaskDependency),
          useValue: {
            find: jest.fn(),
            findOne: jest.fn(),
            create: jest.fn(),
            save: jest.fn(),
            remove: jest.fn(),
            createQueryBuilder: jest.fn(() => ({
              leftJoinAndSelect: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              andWhere: jest.fn().mockReturnThis(),
              getMany: jest.fn(),
            })),
          },
        },
        {
          provide: getRepositoryToken(Task),
          useValue: {
            manager: { transaction },
            findOne: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<TaskDependencyService>(TaskDependencyService);
    depRepo = module.get(getRepositoryToken(TaskDependency));
    taskRepo = module.get(getRepositoryToken(Task));
  });

  afterEach(() => jest.clearAllMocks());

  describe('addDependency', () => {
    it('should add a dependency successfully', async () => {
      const taskId = 'task-a';
      const dto = { dependsOnTaskId: 'task-b', type: TaskDependencyType.BLOCKS };
      taskRepo.findOne.mockResolvedValue({ id: 'task-b' } as Task);
      depRepo.findOne.mockResolvedValue(null);
      depRepo.create.mockReturnValue({ id: 'dep-1', ...dto, taskId } as TaskDependency);
      depRepo.save.mockResolvedValue({ id: 'dep-1', ...dto, taskId } as TaskDependency);

      const result = await service.addDependency(taskId, dto);

      expect(result.taskId).toBe(taskId);
      expect(result.dependsOnTaskId).toBe(dto.dependsOnTaskId);
      expect(result.type).toBe(dto.type);
    });

    it('should reject self-dependency', async () => {
      const taskId = 'task-a';
      const dto = { dependsOnTaskId: 'task-a' };

      await expect(service.addDependency(taskId, dto)).rejects.toThrow(BadRequestException);
      await expect(service.addDependency(taskId, dto)).rejects.toMatchObject({
        response: { code: ErrorCode.TASK_DEPENDENCY_SELF },
      });
    });

    it('should reject when target task not found', async () => {
      const taskId = 'task-a';
      const dto = { dependsOnTaskId: 'task-b' };
      taskRepo.findOne.mockResolvedValue(null);

      await expect(service.addDependency(taskId, dto)).rejects.toThrow(NotFoundException);
    });

    it('should reject duplicate dependency', async () => {
      const taskId = 'task-a';
      const dto = { dependsOnTaskId: 'task-b' };
      taskRepo.findOne.mockResolvedValue({ id: 'task-b' } as Task);
      depRepo.findOne.mockResolvedValue({ id: 'dep-1' } as TaskDependency);

      await expect(service.addDependency(taskId, dto)).rejects.toThrow(BadRequestException);
      await expect(service.addDependency(taskId, dto)).rejects.toMatchObject({
        response: { code: ErrorCode.TASK_ALREADY_DEPENDS },
      });
    });

    it('rejects a path back to the source before saving', async () => {
      taskRepo.findOne.mockResolvedValue({ id: 'task-b' } as Task);
      depRepo.findOne.mockResolvedValue(null);
      query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'task-a' }]);
      await expect(
        service.addDependency('task-a', { dependsOnTaskId: 'task-b' }),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.TASK_DEPENDENCY_CYCLE },
      });
      expect(transaction).toHaveBeenCalledWith('READ COMMITTED', expect.any(Function));
      expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('pg_advisory_xact_lock'));
      expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('WITH RECURSIVE'), [
        'task-b',
        'task-a',
      ]);
      expect(depRepo.save).not.toHaveBeenCalled();
    });

    it('treats differently cased UUIDs as the same endpoint', async () => {
      const id = '00000000-0000-4000-8000-00000000000a';
      await expect(
        service.addDependency(id, { dependsOnTaskId: id.toUpperCase() }),
      ).rejects.toMatchObject({
        response: { code: ErrorCode.TASK_DEPENDENCY_SELF },
      });
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  describe('removeDependency', () => {
    it('should remove a dependency', async () => {
      depRepo.findOne.mockResolvedValue({ id: 'dep-1', taskId: 'task-a' } as TaskDependency);

      const result = await service.removeDependency('task-a', 'dep-1');

      expect(result).toBe(true);
      expect(depRepo.remove).toHaveBeenCalled();
    });

    it('should throw when dependency not found', async () => {
      depRepo.findOne.mockResolvedValue(null);

      await expect(service.removeDependency('task-a', 'dep-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('findBlockers', () => {
    it('should return only incomplete blocks dependencies (status filter in SQL)', async () => {
      // findBlockers 走 createQueryBuilder（status NOT IN 下沉 SQL 再 take），
      // mock 返回未完成 blocker；SQL 层已过滤 DONE/ARCHIVED，JS 不再过滤
      const mockGetMany = jest.fn().mockResolvedValue([
        {
          id: 'dep-1',
          taskId: 'task-a',
          dependsOnTaskId: 'task-b',
          type: TaskDependencyType.BLOCKS,
          createdAt: new Date('2026-08-01T00:00:00.000Z'),
          dependsOnTask: { id: 'task-b', title: 'B', status: TaskStatus.IN_PROGRESS },
        } as TaskDependency,
      ]);
      depRepo.createQueryBuilder.mockReturnValue({
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getMany: mockGetMany,
      } as unknown as SelectQueryBuilder<TaskDependency>);

      const result = await service.findBlockers('task-a');

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe(TaskDependencyType.BLOCKS);
      // 嵌套恰为 {id,title,status} 摘要（无完整 Task 实体泄漏）
      expect(result[0].dependsOnTask).toEqual({
        id: 'task-b',
        title: 'B',
        status: TaskStatus.IN_PROGRESS,
      });
      expect(result[0]).not.toHaveProperty('description');
      // 行字段投影：与 findOne 内嵌行一致（blockers 行无 task 键）
      expect(Object.keys(result[0]).sort()).toEqual([
        'createdAt',
        'dependsOnTask',
        'dependsOnTaskId',
        'id',
        'taskId',
        'type',
      ]);
    });
  });

  describe('hasBlockers', () => {
    it('should return blockers map for multiple tasks', async () => {
      const mockGetRawMany = jest
        .fn()
        .mockResolvedValue([
          { taskId: 'task-a' } as TaskDependency,
          { taskId: 'task-c' } as TaskDependency,
        ]);
      depRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawMany: mockGetRawMany,
      } as unknown as SelectQueryBuilder<TaskDependency>);

      const result = await service.hasBlockers(['task-a', 'task-b', 'task-c']);

      expect(result['task-a']).toBe(true);
      expect(result['task-b']).toBe(false);
      expect(result['task-c']).toBe(true);
    });

    it('should return empty map for empty input', async () => {
      const result = await service.hasBlockers([]);
      expect(result).toEqual({});
    });
  });
});
