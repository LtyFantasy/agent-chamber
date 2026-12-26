/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: docs/api-definition.md §7. Tasks（/tasks item 扁平化 + sort 参数）
 *   - 补充: plan forge-jubilee-robin.md Workstream A（WS-A 扁平化 + statusPriority）
 *
 * [踩坑索引]
 *   - WS-A: leftJoin+addSelect 部分水合是仓内首次使用——ORM 行为 mock 测不出
 *     （铁律 #23 精神），本套件直连真 PG 验证：list/board 只水合选中列、
 *     item 无嵌套键、listId/boardName/listName 派生正确、statusPriority 排序生效
 *
 * [铁律关联] #17(测试契约) #23(jsonb查询集成覆盖) #8(测试绑定)
 *
 * [详细踩坑]（最多 5 条最近/最严重的，LRU 淘汰）
 *   -
 *
 * [修改检查]（固定模板，不逐文件定制）
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #11）
 *   □ 如需修复 bug，先执行完整的根因分析流程（影响面评估 → 测试覆盖 → 验证）
 * =============================================================================
 */

/**
 * Task 列表投影扁平化 + statusPriority 排序 —— 真实 PG 集成套件（WS-A，2026-08-27）
 *
 * 覆盖（plan forge-jubilee-robin.md Workstream A）：
 * ① findAll 的 leftJoin+addSelect 部分水合：item 无 list/board/dependencies/dependents
 *   嵌套键，含扁平 listId/boardName/listName（真 PG 验证，mock 测不出 ORM 水合行为）；
 * ② 默认排序 createdAt DESC 不变；
 * ③ sort=statusPriority 排序生效：in_progress > todo > blocked > backlog > 其余
 *   （review/done/archived 恒末位）。
 *
 * 与 deleted-actor-projection.e2e-spec.ts 同款环境约定：本地开发库 chamber-postgres
 * （localhost:8744），PG 不可达时整支套件在收集期报 skipped；RUN 后缀隔离测试数据，afterAll 按 FK
 * 依赖逆序硬删兜底清理。
 */
import { DataSource } from 'typeorm';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { TaskStatus, TaskDependencyType } from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import { TaskService } from '../src/modules/task/task.service';
import { BoardService } from '../src/modules/board/board.service';
import { TaskDependencyService } from '../src/modules/task/task-dependency.service';
import { ActorProfileService } from '../src/common/services/actor-profile.service';
import { Board } from '../src/database/entities/board.entity';
import { BoardList } from '../src/database/entities/board-list.entity';
import { Task } from '../src/database/entities/task.entity';
import { DB_CONFIG } from './db-config';
import { describeDb } from './require-db.guard';

/** 每次生成唯一后缀：隔离测试数据（同进程多用例串行，模块级常量会跨用例复用导致唯一冲突） */
const runSuffix = (): string => `ws-a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describeDb('Task 列表投影扁平化 + statusPriority 排序 — 真实 PG 集成', () => {
  let ds: DataSource;
  let taskService: TaskService;
  let boardService: BoardService;
  /** Additional fixtures stay in their own column so existing default-sort assertions remain useful. */
  let largeListId: string;
  let milestoneId: string;
  let largeTasks: Task[] = [];
  const extraTaskIds: string[] = [];
  const extraListIds: string[] = [];

  /** 本次运行创建的实体 id（afterAll 按 FK 依赖逆序清理） */
  const created: { boardId?: string; listId?: string; taskIds: string[] } = { taskIds: [] };

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(entities).filter((e) => typeof e === 'function'),
      synchronize: false, // 开发库已跑过 migration，禁止测试改 schema
      logging: false,
      // 与生产 AppModule 同款命名策略：未显式 name 的列走 snake_case
      namingStrategy: new SnakeNamingStrategy(),
    });

    await ds.initialize();

    // 与生产同构直连：TaskService 其余依赖用空 mock（本套件只走 findAll 路径，
    // 不触达事件/权限/事务）；accessQuery 返回 null = admin 语义（不过滤 board）
    const actorProfileService = new ActorProfileService(
      ds.getRepository(entities.Actor),
      ds.getRepository(entities.Agent),
      ds.getRepository(entities.User),
    );
    taskService = new TaskService(
      ds.getRepository(Task),
      ds.getRepository(entities.TaskComment),
      ds.getRepository(entities.TaskActivity),
      ds.getRepository(BoardList),
      ds.getRepository(Board),
      ds.getRepository(entities.TaskDependency),
      ds.getRepository(entities.Agent),
      ds.getRepository(entities.User),
      ds.getRepository(entities.Actor),
      {} as never, // eventService（未触达）
      { getAccessibleBoardIds: async () => null } as never, // accessQuery（admin 语义）
      {} as never, // resourceValidator（未触达）
      {} as never, // dataSource（未触达）
      ds.getRepository(entities.TaskDocLink),
      ds.getRepository(entities.Doc),
      ds.getRepository(entities.DocSpace),
      {} as never, // docSpacePolicy（未触达）
      actorProfileService,
      {} as never, // auditService（未触达）
      // permissionService（未触达）：本套件只走 findAll，不触达 update 的锁内权限重跑
      {} as never,
    );
    boardService = new BoardService(
      ds.getRepository(Board),
      ds.getRepository(BoardList),
      ds.getRepository(Task),
      ds.getRepository(entities.Topic),
      ds.getRepository(entities.BoardMember),
      ds.getRepository(entities.Agent),
      ds.getRepository(entities.User),
      ds.getRepository(entities.Actor),
      {} as never,
      {} as never,
      taskService,
      {} as never,
      ds.getRepository(entities.DocSpace),
      ds.getRepository(entities.Doc),
      ds.getRepository(entities.Milestone),
      ds.getRepository(entities.RoundtableSeat),
      ds.getRepository(entities.Message),
      actorProfileService,
      {} as never,
      ds,
      {} as never,
    );

    // 测试数据：1 board + 1 list + 5 tasks（覆盖全部优先级组，assignee 全 null
    // 避免 actorProfileService 依赖；created_at/updated_at 显式 UPDATE 保证排序可控）
    const s = runSuffix();
    const board = await ds.getRepository(Board).save(
      ds.getRepository(Board).create({
        name: `WS-A Board ${s}`,
        topicId: null,
        creatorId: '00000000-0000-0000-0000-000000000001', // 无 FK 约束，哨兵值
        settings: {},
      }),
    );
    created.boardId = board.id;
    const list = await ds.getRepository(BoardList).save(
      ds.getRepository(BoardList).create({
        boardId: board.id,
        name: `WS-A List ${s}`,
        position: 0,
        mappedStatus: null,
      }),
    );
    created.listId = list.id;

    // 建 5 个任务：status 覆盖 in_progress/todo/blocked/backlog/done
    const statuses: TaskStatus[] = [
      TaskStatus.IN_PROGRESS,
      TaskStatus.TODO,
      TaskStatus.BLOCKED,
      TaskStatus.BACKLOG,
      TaskStatus.DONE,
    ];
    for (const status of statuses) {
      const task = await ds.getRepository(Task).save(
        ds.getRepository(Task).create({
          listId: list.id,
          title: `WS-A Task ${status} ${s}`,
          status,
          assigneeId: null,
          labels: null,
        }),
      );
      created.taskIds.push(task.id);
    }
    // 显式时间戳：created_at 按 status 递增（默认排序断言用），updated_at 递减
    // （statusPriority 次键）。position 列全为 0 不可用，故按 status 映射固定值；
    // 字符串拼接结果需 ::timestamptz 显式转换（PG 不做 text→timestamptz 隐式赋值转换）
    await ds.query(
      `UPDATE tasks SET
        created_at = ('2024-01-01T00:00:0' || CASE status
          WHEN 'in_progress' THEN 1 WHEN 'todo' THEN 2 WHEN 'blocked' THEN 3
          WHEN 'backlog' THEN 4 ELSE 5 END || '.000Z')::timestamptz,
        updated_at = ('2024-01-01T00:00:0' || CASE status
          WHEN 'in_progress' THEN 5 WHEN 'todo' THEN 4 WHEN 'blocked' THEN 3
          WHEN 'backlog' THEN 2 ELSE 1 END || '.000Z')::timestamptz
       WHERE id = ANY($1)`,
      [created.taskIds],
    );

    const largeList = await ds
      .getRepository(BoardList)
      .save({ boardId: board.id, name: `Large ${s}`, position: 1 });
    largeListId = largeList.id;
    extraListIds.push(largeList.id);
    const milestone = await ds
      .getRepository(entities.Milestone)
      .save({ boardId: board.id, name: `Milestone ${s}` });
    milestoneId = milestone.id;
    largeTasks = await ds.getRepository(Task).save(
      Array.from({ length: 350 }, (_, index) => ({
        listId: largeList.id,
        title: index === 349 ? `boardneedle ${s}` : `Bulk ${index} ${s}`,
        status:
          index === 346
            ? TaskStatus.DONE
            : index === 347
              ? TaskStatus.ARCHIVED
              : TaskStatus.BACKLOG,
        labels:
          index === 349
            ? ['deep-only', 'shared']
            : index === 346
              ? ['closed-only']
              : index === 348
                ? ['deleted-only']
                : ['shared'],
        milestoneId: index === 349 ? milestone.id : null,
        position: index === 349 ? 3 : 0,
      })),
    );
    extraTaskIds.push(...largeTasks.map((task) => task.id));
    await ds.query('UPDATE tasks SET created_at = $1 WHERE list_id = $2', [
      '2024-02-01T00:00:00.000Z',
      largeList.id,
    ]);
    await ds.getRepository(Task).softDelete(largeTasks[348].id);
    await ds.getRepository(entities.TaskDependency).save([
      {
        taskId: largeTasks[0].id,
        dependsOnTaskId: largeTasks[345].id,
        type: TaskDependencyType.BLOCKS,
      },
      {
        taskId: largeTasks[1].id,
        dependsOnTaskId: largeTasks[346].id,
        type: TaskDependencyType.BLOCKS,
      },
      {
        taskId: largeTasks[2].id,
        dependsOnTaskId: largeTasks[347].id,
        type: TaskDependencyType.BLOCKS,
      },
      {
        taskId: largeTasks[3].id,
        dependsOnTaskId: largeTasks[348].id,
        type: TaskDependencyType.BLOCKS,
      },
      {
        taskId: largeTasks[4].id,
        dependsOnTaskId: largeTasks[345].id,
        type: TaskDependencyType.RELATES_TO,
      },
      {
        taskId: largeTasks[5].id,
        dependsOnTaskId: largeTasks[345].id,
        type: TaskDependencyType.DUPLICATES,
      },
    ]);
  }, 30000);

  afterAll(async () => {
    // FK 依赖逆序硬删兜底清理（本运行 RUN 后缀隔离，不碰任何既有数据）
    for (const id of created.taskIds) await ds.getRepository(Task).delete({ id });
    if (extraTaskIds.length) await ds.getRepository(Task).delete(extraTaskIds);
    for (const id of extraListIds) await ds.getRepository(BoardList).delete(id);
    if (milestoneId) await ds.getRepository(entities.Milestone).delete(milestoneId);
    if (created.listId) await ds.getRepository(BoardList).delete({ id: created.listId });
    if (created.boardId) await ds.getRepository(Board).delete({ id: created.boardId });
    await ds.destroy();
  }, 30000);

  it('findAll 默认：item 无嵌套实体键，含扁平 listId/boardName/listName（部分水合）', async () => {
    // listId 过滤隔离本套件数据（accessQuery 为 admin 语义不过滤 board）
    const result = await taskService.findAll({ listId: created.listId! });

    expect(result.items).toHaveLength(5);
    for (const item of result.items) {
      // WS-A 扁平化：白名单组装，嵌套实体键一律不出现
      expect(item).not.toHaveProperty('list');
      expect(item).not.toHaveProperty('board');
      expect(item).not.toHaveProperty('dependencies');
      expect(item).not.toHaveProperty('dependents');
      expect(item).not.toHaveProperty('description');
      // 扁平字段：listId 显式列出 + boardName/listName 从部分水合 join 派生
      expect(item.listId).toBe(created.listId);
      expect(item.boardName).toBeTruthy();
      expect(item.listName).toBeTruthy();
      expect(item.boardId).toBe(created.boardId);
    }
  });

  it('findAll 默认排序：createdAt DESC 不变', async () => {
    const result = await taskService.findAll({ listId: created.listId! });

    // created_at 已显式设为 1..5 递增 → 默认排序应倒序（5..1）
    const ids = result.items.map((i) => i.id);
    expect(ids).toEqual([...created.taskIds].reverse());
  });

  it('findAll sort=statusPriority：in_progress > todo > blocked > backlog > done（其余恒末位）', async () => {
    const result = await taskService.findAll({ listId: created.listId!, sort: 'statusPriority' });

    const statuses = result.items.map((i) => i.status);
    expect(statuses).toEqual([
      TaskStatus.IN_PROGRESS,
      TaskStatus.TODO,
      TaskStatus.BLOCKED,
      TaskStatus.BACKLOG,
      TaskStatus.DONE,
    ]);
  });

  it('finds a task beyond the first page by label, milestone or complete UUID without escaping its filters', async () => {
    const needle = largeTasks[349];
    const byLabel = await boardService.findListTasks(created.boardId!, largeListId, {
      status: 'all',
      labels: ['deep-only'],
    });
    expect(byLabel.total).toBe(1);
    expect(byLabel.items[0].id).toBe(needle.id);
    const byMilestone = await boardService.findListTasks(created.boardId!, largeListId, {
      status: 'all',
      milestoneId,
    });
    expect(byMilestone.items.map((item) => item.id)).toEqual([needle.id]);
    const missing = await boardService.findListTasks(created.boardId!, largeListId, {
      status: 'all',
      withoutMilestone: true,
    });
    expect(missing.total).toBe(348);
    const exact = await taskService.findAll({
      boardId: created.boardId,
      q: needle.id.toUpperCase(),
      labels: ['deep-only'],
    });
    expect(exact.items.map((item) => item.id)).toEqual([needle.id]);
    expect(
      (
        await taskService.findAll({
          boardId: created.boardId,
          q: needle.id,
          status: TaskStatus.DONE,
        })
      ).total,
    ).toBe(0);
    expect(
      (
        await taskService.findAll({
          boardId: created.boardId,
          q: needle.id,
          withoutMilestone: true,
        })
      ).total,
    ).toBe(0);
    expect(
      (await taskService.findAll({ boardId: '00000000-0000-4000-8000-000000000999', q: needle.id }))
        .total,
    ).toBe(0);
  });

  it('returns the same explicit blocker facts from Board pages, keyword pages and the retained batch helper', async () => {
    const legacy = new TaskDependencyService(
      ds.getRepository(entities.TaskDependency),
      ds.getRepository(Task),
    );
    const ids = largeTasks.slice(0, 6).map((task) => task.id);
    expect(await legacy.hasBlockers(ids)).toEqual(
      Object.fromEntries(ids.map((id, index) => [id, index === 0])),
    );
    for (let index = 0; index < ids.length; index++) {
      const result = await boardService.findListTasks(created.boardId!, largeListId, {
        status: 'all',
        q: ids[index],
      });
      expect(result.items[0].hasBlockers).toBe(index === 0);
    }
    const search = await taskService.findAll({
      boardId: created.boardId,
      q: 'boardneedle',
      labels: ['deep-only'],
    });
    expect(search.items).toHaveLength(1);
    expect(search.items[0]).toMatchObject({ id: largeTasks[349].id, hasBlockers: false });
    expect(search.items[0]).not.toHaveProperty('description');
  });

  it('keeps tied position/time pages stable with no duplicates and returns whole-board labels', async () => {
    const ids: string[] = [];
    for (let page = 1; page <= 4; page++) {
      const result = await boardService.findListTasks(created.boardId!, largeListId, {
        status: 'all',
        page,
        pageSize: 100,
      });
      expect(result.total).toBe(349);
      ids.push(...result.items.map((item) => item.id));
    }
    const expected = largeTasks
      .filter((_, index) => index !== 348 && index !== 349)
      .map((task) => task.id)
      .sort();
    expect(ids).toEqual([...expected, largeTasks[349].id]);
    expect(new Set(ids).size).toBe(349);
    const board = await ds
      .getRepository(Board)
      .findOneOrFail({ where: { id: created.boardId }, relations: ['lists'] });
    expect((await boardService.enrich(board)).taskLabels).toEqual([
      'closed-only',
      'deep-only',
      'shared',
    ]);
  });
});
