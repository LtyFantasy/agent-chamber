/** Real PG placement contract: isolated rows, real permissions, and post-commit effect doubles. */
import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Event } from '../src/database/entities/event.entity';
import { EventService } from '../src/modules/event/event.service';
import { DataSource } from 'typeorm';
import {
  ActorType,
  ErrorCode,
  AgentStatus,
  BoardMemberRole,
  TaskStatus,
  UserRole,
  Visibility,
} from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { Task } from '../src/database/entities/task.entity';
import { Board } from '../src/database/entities/board.entity';
import { BoardList } from '../src/database/entities/board-list.entity';
import { Actor } from '../src/database/entities/actor.entity';
import { MilestoneService } from '../src/modules/task/milestone.service';
import { TaskDependencyService } from '../src/modules/task/task-dependency.service';
import { TaskService } from '../src/modules/task/task.service';
import { BoardService } from '../src/modules/board/board.service';
import { ActorProfileService } from '../src/common/services/actor-profile.service';
import { OwnerProxyService } from '../src/common/services/owner-proxy.service';
import { BoardPolicy } from '../src/common/policies/board.policy';
import { TaskPolicy } from '../src/common/policies/task.policy';
import { PermissionService } from '../src/common/services/permission.service';
import { ResourceValidator } from '../src/common/resource-validator';
import type { UnifiedActor } from '../src/common/types/actor.types';
import { DB_CONFIG } from './db-config';

/** This suite must fail when PG is unavailable: a skipped lock test proves nothing. */
describe('Task positions — real PG', () => {
  let ds: DataSource;
  let service: TaskService;
  let milestones: MilestoneService;
  let boards: BoardService;
  let owner: UnifiedActor;
  let boardId: string;
  let source: string;
  let destination: string;
  const run = `position-${Date.now()}`;
  const boardIds: string[] = [];
  const actorIds: string[] = [];
  let effects: EventService;
  const activities = { save: jest.fn(async (value: unknown) => value) };
  const audit = { log: jest.fn(async () => undefined) };
  const baseline = new Date('2020-01-01T00:00:00.000Z');

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(entities).filter((entity) => typeof entity === 'function'),
      synchronize: false,
      namingStrategy: new SnakeNamingStrategy(),
    });
    await ds.initialize();
    const actor = await ds
      .getRepository(Actor)
      .save({ type: ActorType.HUMAN, displayName: run, status: AgentStatus.ACTIVE });
    actorIds.push(actor.id);
    owner = { id: actor.id, type: ActorType.HUMAN };
    const profiles = new ActorProfileService(
      ds.getRepository(Actor),
      ds.getRepository(entities.Agent),
      ds.getRepository(entities.User),
    );
    const proxy = new OwnerProxyService(ds.getRepository(entities.Agent));
    const boardPolicy = new BoardPolicy(ds.getRepository(entities.BoardMember), proxy);
    const taskPolicy = new TaskPolicy(ds.getRepository(BoardList), boardPolicy, proxy);
    const permission = new PermissionService(
      {} as never,
      boardPolicy,
      {} as never,
      taskPolicy,
      {} as never,
    );
    effects = new EventService(
      ds.getRepository(Event),
      { emit: jest.fn() } as never,
      {
        getAccessibleBoardIds: async () => [],
        getAccessibleTopicIds: async () => [],
        getAccessibleDocSpaceIds: async () => [],
      } as never,
      new EventEmitter2(),
    );
    jest.spyOn(effects, 'create');
    jest.spyOn(effects, 'publish');
    milestones = new MilestoneService(
      ds.getRepository(entities.Milestone),
      ds.getRepository(Task),
      ds.getRepository(Board),
      {} as never,
      new ResourceValidator(),
      permission,
      audit as never,
    );
    service = new TaskService(
      ds.getRepository(Task),
      ds.getRepository(entities.TaskComment),
      activities as never,
      ds.getRepository(BoardList),
      ds.getRepository(Board),
      ds.getRepository(entities.TaskDependency),
      ds.getRepository(entities.Agent),
      ds.getRepository(entities.User),
      ds.getRepository(Actor),
      effects,
      { getAccessibleBoardIds: async () => null } as never,
      new ResourceValidator(),
      ds,
      ds.getRepository(entities.TaskDocLink),
      ds.getRepository(entities.Doc),
      ds.getRepository(entities.DocSpace),
      {} as never,
      profiles,
      audit as never,
      permission,
    );
    // Only construction scaffolding is omitted; the actual Board methods and repositories are real.
    boards = Object.assign(Object.create(BoardService.prototype), {
      dataSource: ds,
      taskRepo: ds.getRepository(Task),
      listRepo: ds.getRepository(BoardList),
      taskService: service,
    }) as BoardService;
    console.log('[task-position e2e] dbAvailable=true (real PG)');
  }, 30000);

  beforeEach(async () => {
    const board = await ds.getRepository(Board).save({
      name: `${run}-${boardIds.length}`,
      creatorId: owner.id,
      topicId: null,
      settings: { visibility: Visibility.PRIVATE },
    });
    boardId = board.id;
    boardIds.push(boardId);
    const lists = await ds.getRepository(BoardList).save([
      { boardId, name: 'Source', position: 0, mappedStatus: null },
      { boardId, name: 'Done', position: 1, mappedStatus: TaskStatus.DONE },
    ]);
    source = lists[0].id;
    destination = lists[1].id;
    jest.mocked(effects.create).mockClear();
    jest.mocked(effects.publish).mockClear();
    activities.save.mockClear();
    audit.log.mockClear();
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await ds
      .getRepository(entities.IdempotencyRecord)
      .createQueryBuilder()
      .delete()
      .where('actor_id IN (:...actorIds)', { actorIds })
      .execute();
    for (const id of boardIds) {
      await ds.getRepository(Event).delete({ boardId: id });
      const lists = await ds.getRepository(BoardList).find({ where: { boardId: id } });
      for (const list of lists) await ds.getRepository(Task).delete({ listId: list.id });
      await ds.getRepository(entities.Milestone).delete({ boardId: id });
      await ds.getRepository(BoardList).delete({ boardId: id });
      await ds.getRepository(Board).delete(id);
    }
    for (const id of actorIds) {
      await ds.getRepository(entities.TaskComment).delete({ authorId: id });
      await ds.getRepository(entities.TaskActivity).delete({ actorId: id });
      await ds.getRepository(Actor).delete(id);
    }
    await ds.destroy();
  }, 30000);

  /** Bulk seed a complete column without exercising the placement implementation itself. */
  async function seed(count: number, listId = source) {
    const result = await ds.getRepository(Task).insert(
      Array.from({ length: count }, (_, position) => ({
        listId,
        title: `${run}-${position}`,
        position,
        status: TaskStatus.BACKLOG,
        createdAt: baseline,
        updatedAt: baseline,
      })),
    );
    return result.identifiers.map((item) => item.id as string);
  }
  /** Actual canonical order from the DB; response-only assertions could hide a persistence defect. */
  async function order(listId: string) {
    return ds
      .getRepository(Task)
      .find({ where: { listId }, order: { position: 'ASC', createdAt: 'DESC', id: 'ASC' } });
  }

  it('places one task among 350 hidden rows and returns the moved subject DB token', async () => {
    const ids = await seed(350);
    const result = await service.move(
      ids[0],
      { listId: source.toUpperCase(), beforeTaskId: ids[250].toUpperCase() },
      owner.id,
      owner.type,
      owner,
    );
    const rows = await order(source);
    const expected = ids.slice(1);
    expected.splice(249, 0, ids[0]);
    expect(rows.map((row) => row.id)).toEqual(expected);
    expect(rows.map((row) => row.position)).toEqual(rows.map((_, index) => index));
    const subject = rows.find((row) => row.id === ids[0])!;
    expect(subject.updatedAt.getTime()).toBeGreaterThan(baseline.getTime());
    expect(new Date(result.updatedAt).toISOString()).toBe(subject.updatedAt.toISOString());
  });

  it('serializes opposite cross-column moves through the same ordered list lock set', async () => {
    const left = await seed(2);
    const right = await seed(2, destination);
    // A normal editor exercises actual board_members reads rather than Admin's early bypass.
    const editorRow = await ds
      .getRepository(Actor)
      .save({ type: ActorType.HUMAN, displayName: `${run}-editor`, status: AgentStatus.ACTIVE });
    actorIds.push(editorRow.id);
    const editor: UnifiedActor = { id: editorRow.id, type: ActorType.HUMAN, role: UserRole.EDITOR };
    await ds
      .getRepository(entities.BoardMember)
      .save({ boardId, actorId: editor.id, role: BoardMemberRole.EDITOR, invitedBy: null });
    await Promise.all([
      service.move(
        left[0],
        { listId: destination.toUpperCase(), appendToEnd: true },
        editor.id,
        editor.type,
        editor,
      ),
      service.move(right[0], { listId: source, appendToEnd: true }, editor.id, editor.type, editor),
    ]);
    const leftRows = await order(source);
    const rightRows = await order(destination);
    expect(leftRows.map((row) => row.id)).toEqual([left[1], right[0]]);
    expect(rightRows.map((row) => row.id)).toEqual([right[1], left[0]]);
    expect(leftRows.map((row) => row.position)).toEqual([0, 1]);
    expect(rightRows.map((row) => row.position)).toEqual([0, 1]);
  });

  it('appends beyond unloaded target rows and retains mapped status/time invariants', async () => {
    const [id] = await seed(1);
    const targets = await seed(350, destination);
    const moved = await service.move(
      id,
      { listId: destination, appendToEnd: true },
      owner.id,
      owner.type,
      owner,
    );
    expect((await order(destination)).map((row) => row.id)).toEqual([...targets, id]);
    expect(moved.status).toBe(TaskStatus.DONE);
    expect(moved.completedAt).toBeInstanceOf(Date);
    const undone = await service.move(id, { listId: source }, owner.id, owner.type, owner);
    expect(undone.status).toBe(TaskStatus.DONE); // An unmapped list changes no status.
    await ds.getRepository(BoardList).update(source, { mappedStatus: TaskStatus.IN_PROGRESS });
    const active = await service.move(
      id,
      { listId: source, position: 0, order: 1 },
      owner.id,
      owner.type,
      owner,
    );
    expect(active.status).toBe(TaskStatus.IN_PROGRESS);
    expect(active.completedAt).toBeNull();
    expect(active.startedAt).toBeInstanceOf(Date);
  });

  it('uses the same placement transaction for PATCH mapping, report, explicit listId and creation', async () => {
    const [id] = await seed(1);
    const before = (await ds.getRepository(Task).findOneByOrFail({ id })).updatedAt.toISOString();
    const patched = await service.update(
      id,
      { status: TaskStatus.DONE, expectedUpdatedAt: before },
      owner.id,
      owner.type,
      owner,
    );
    expect(patched.listId).toBe(destination);
    await ds.getRepository(BoardList).update(source, { mappedStatus: TaskStatus.IN_PROGRESS });
    const report = await service.reportResult(id, { status: TaskStatus.IN_PROGRESS }, owner);
    expect(report.task.listId).toBe(source);
    const explicit = await service.update(id, { listId: destination }, owner.id, owner.type, owner);
    expect(explicit.listId).toBe(destination);
    const created = await service.create(
      { listId: destination, title: `${run}-created` },
      owner.id,
      owner.type,
      owner,
    );
    expect((await order(destination))[0].id).toBe(created.id);
    const key = `${run}-create`;
    const first = await service.create(
      { listId: destination, title: `${run}-idempotent`, clientRequestId: key },
      owner.id,
      owner.type,
      owner,
    );
    const positions = (await order(destination)).map((row) => [row.id, row.position]);
    const replay = await service.create(
      { listId: destination, title: `${run}-idempotent`, clientRequestId: key },
      owner.id,
      owner.type,
      owner,
    );
    expect(replay.id).toBe(first.id);
    expect((await order(destination)).map((row) => [row.id, row.position])).toEqual(positions);
  });

  it('prepends without rewriting neighbours or invalidating an unrelated content edit', async () => {
    const original = await seed(120);
    const tasks = Array.from({ length: 15 }, (_, index) => ({
      listId: source,
      title: run + '-batch-' + index,
      clientRequestId: run + '-batch-' + index,
    }));
    const batch = await service.batchCreate({ tasks }, owner.id, owner.type, owner);
    const replay = await service.batchCreate({ tasks }, owner.id, owner.type, owner);
    const ids = batch.items.map((task) => task.id);
    expect(replay.items.map((task) => task.id)).toEqual(ids);
    const rows = await order(source);
    expect(rows.map((task) => task.id)).toEqual([...ids].reverse().concat(original));
    expect(rows.slice(0, 15).map((task) => task.position)).toEqual(ids.map((_, i) => i - 15));
    expect(
      rows
        .slice(15)
        .every((row, i) => row.position === i && row.updatedAt.getTime() === baseline.getTime()),
    ).toBe(true);
    const patch = (title: string) =>
      service.update(
        original[0],
        { title, expectedUpdatedAt: baseline.toISOString() },
        owner.id,
        owner.type,
        owner,
      );
    await expect(patch(run + '-edit')).resolves.toMatchObject({ title: run + '-edit' });
    await expect(patch(run + '-stale')).rejects.toMatchObject({
      status: 409,
      response: { code: ErrorCode.RESOURCE_CONFLICT },
    });
  }, 30000);

  it('serializes concurrent prepends, rebalances only at the integer minimum and accepts absolute moves', async () => {
    const make = (title: string) =>
      service.create({ listId: source, title }, owner.id, owner.type, owner);
    const first = await make(run + '-first');
    expect(first.position).toBe(0);
    const next = await Promise.all([make('a'), make('b'), make('c'), make('d')]);
    const previous = await order(source);
    expect(previous.map((row) => row.position)).toEqual([-4, -3, -2, -1, 0]);
    expect(new Set(previous.slice(0, 4).map((row) => row.id))).toEqual(
      new Set(next.map((row) => row.id)),
    );
    await ds.getRepository(Task).update(previous[0].id, { position: -2147483648 });
    const newHead = await make('Rebalanced');
    const rebalanced = await order(source);
    expect(rebalanced.map((row) => row.id)).toEqual([newHead.id, ...previous.map((row) => row.id)]);
    expect(rebalanced.map((row) => row.position)).toEqual([0, 1, 2, 3, 4, 5]);
    const newest = await make('Previous head');
    await service.move(first.id, { listId: source, position: 1 }, owner.id, owner.type, owner);
    expect((await order(source)).slice(0, 3).map((row) => row.id)).toEqual([
      newest.id,
      first.id,
      newHead.id,
    ]);
  });

  it('retains a successful prefix when a batch fails, without duplicating it on retry', async () => {
    const left = { listId: source, title: run + '-left', clientRequestId: run + '-left' };
    const right = { listId: source, title: run + '-right', clientRequestId: run + '-right' };
    await expect(
      service.batchCreate(
        { tasks: [left, { ...right, milestoneId: randomUUID() }] },
        owner.id,
        owner.type,
        owner,
      ),
    ).rejects.toMatchObject({ status: 404 });
    const committed = await order(source);
    expect(committed).toHaveLength(1);
    await service.batchCreate({ tasks: [left, right] }, owner.id, owner.type, owner);
    const rows = await order(source);
    expect(rows.map((row) => row.title)).toEqual([right.title, left.title]);
    expect(rows[1]).toMatchObject({
      id: committed[0].id,
      position: committed[0].position,
      updatedAt: committed[0].updatedAt,
    });
  });

  it('commits one description, activity, receipt and event across failures and retries', async () => {
    const [id] = await seed(1);
    await ds.getRepository(Task).update(id, { description: 'alpha' });
    const clientRequestId = `${run}-patch`;
    const patch = () =>
      service.patchDescription(
        id,
        { oldString: 'alpha', newString: 'omega', clientRequestId },
        owner,
      );
    const state = async () => [
      (await ds.getRepository(Task).findOneByOrFail({ id })).description,
      await ds.getRepository(entities.TaskActivity).countBy({ taskId: id }),
      await ds
        .getRepository(entities.IdempotencyRecord)
        .countBy({ actorId: owner.id, clientRequestId }),
      await ds.getRepository(Event).countBy({ resourceId: id }),
    ];
    jest.spyOn(effects, 'persist').mockRejectedValueOnce(new Error('event unavailable'));
    await expect(patch()).rejects.toThrow('event unavailable');
    expect(await state()).toEqual(['alpha', 0, 0, 0]);
    expect(effects.publish).not.toHaveBeenCalled();
    const results = await Promise.all([patch(), patch()]);
    expect(results.filter((r) => r.idempotentReplay)).toHaveLength(1);
    expect((await patch()).idempotentReplay).toBe(true);
    expect(await state()).toEqual(['omega', 1, 1, 1]);
    expect(effects.publish).toHaveBeenCalledTimes(1);
  });

  it('rolls back the entire create on event failure and commits one identity under overlapping retries', async () => {
    const clientRequestId = `${run}-retry`;
    const create = () =>
      service.create({ listId: source, title: run, clientRequestId }, owner.id, owner.type, owner);
    const persist = effects.persist.bind(effects);
    const activitiesRepo = ds.getRepository(entities.TaskActivity);
    const idem = ds.getRepository(entities.IdempotencyRecord);
    const events = ds.getRepository(Event);
    const before = await seed(2);
    const failure = jest.spyOn(effects, 'persist').mockImplementationOnce(async (manager, dto) => {
      await persist(manager, dto);
      // 真实入库后、提交前失败。所有写入必须还在同一连接，另一连接只能看到旧状态。
      expect(
        await manager.getRepository(entities.TaskActivity).countBy({ taskId: dto.resourceId }),
      ).toBe(1);
      expect(await events.countBy({ boardId })).toBe(0);
      throw new Error('event unavailable');
    });
    try {
      await expect(create()).rejects.toThrow('event unavailable');
    } finally {
      failure.mockRestore();
    }
    expect((await order(source)).map((t) => [t.id, t.position])).toEqual(
      before.map((id, i) => [id, i]),
    );
    expect(await idem.countBy({ actorId: owner.id, clientRequestId })).toBe(0);
    expect(await events.countBy({ boardId })).toBe(0);
    expect(effects.publish).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();

    const results = await Promise.all([create(), create(), create()]);
    const id = results[0].id;
    expect(new Set(results.map((t) => t.id))).toEqual(new Set([id]));
    expect(results.filter((t) => 'idempotentReplay' in t && t.idempotentReplay)).toHaveLength(2);
    expect(await idem.countBy({ actorId: owner.id, clientRequestId })).toBe(1);
    expect(await activitiesRepo.countBy({ taskId: id, action: 'created' })).toBe(1);
    const rows = await events.findBy({ boardId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resourceId: id,
      actorId: owner.id,
      payload: { action: 'created', taskId: id },
    });
    expect(effects.publish).toHaveBeenCalledTimes(1);
    expect(effects.publish).toHaveBeenCalledWith(
      expect.objectContaining({ id: rows[0].id, cursor: rows[0].cursor }),
    );
    expect(audit.log).toHaveBeenCalledTimes(1);
    const visible = await effects.poll({ cursor: '0' }, owner);
    expect(visible.events.map((e) => e.id)).toContain(rows[0].id);
    const hidden = await effects.poll({ cursor: '0' }, { ...owner, id: randomUUID() });
    expect(hidden.events.some((e) => e.id === rows[0].id)).toBe(false);
  });

  it('serializes the report key before writing a comment, activity, status or notification', async () => {
    const [id] = await seed(1);
    const dto = { status: TaskStatus.DONE, comment: 'submitted', clientRequestId: randomUUID() };
    const report = () => service.reportResult(id, dto, owner);
    const responses = await Promise.all(Array.from({ length: 6 }, report));
    expect(new Set(responses.map((r) => (r.comment as { id: string }).id)).size).toBe(1);
    expect(responses.filter((r) => r.idempotentReplay)).toHaveLength(5);
    expect(await ds.getRepository(entities.TaskComment).countBy({ taskId: id })).toBe(1);
    const activitiesRepo = ds.getRepository(entities.TaskActivity);
    expect(await activitiesRepo.countBy({ taskId: id, action: 'commented' })).toBe(1);
    expect(await activitiesRepo.countBy({ taskId: id, action: 'updated' })).toBe(1);
    const task = await ds.getRepository(Task).findOneByOrFail({ id });
    expect(task).toMatchObject({ listId: destination, status: TaskStatus.DONE });
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(await ds.getRepository(Event).countBy({ resourceId: id })).toBe(1);
    expect(effects.publish).toHaveBeenCalledTimes(1);
    await expect(
      service.reportResult(id, { ...dto, comment: 'different' }, owner),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 9002 },
    });
    expect(await ds.getRepository(entities.TaskComment).countBy({ taskId: id })).toBe(1);
    expect((await report()).idempotentReplay).toBe(true);
    expect(audit.log).toHaveBeenCalledTimes(2);
  });

  it('commits a comment checkpoint independently and resumes a rolled-back status step once', async () => {
    const [id] = await seed(1);
    const dto = { status: TaskStatus.DONE, comment: 'ready', clientRequestId: randomUUID() };
    const report = () => service.reportResult(id, dto, owner);
    const persist = effects.persist.bind(effects);
    const failure = jest
      .spyOn(effects, 'persist')
      .mockImplementationOnce(async (manager, event) => {
        await persist(manager, event);
        throw new Error('abort after event');
      });
    try {
      await expect(report()).rejects.toThrow('abort after event');
    } finally {
      failure.mockRestore();
    }
    const key = { actorId: owner.id, clientRequestId: dto.clientRequestId };
    const records = ds.getRepository(entities.IdempotencyRecord);
    const checkpoint = (await records.findOneByOrFail(key)).responseSnapshot;
    const comments = ds.getRepository(entities.TaskComment);
    const comment = await comments.findOneByOrFail({ taskId: id });
    expect(checkpoint).toEqual({ comment: expect.objectContaining({ id: comment.id }) });
    const original = await ds.getRepository(Task).findOneByOrFail({ id });
    expect(original).toMatchObject({
      listId: source,
      status: TaskStatus.BACKLOG,
      completedAt: null,
    });
    expect(await ds.getRepository(entities.TaskActivity).countBy({ taskId: id })).toBe(1);
    expect(await ds.getRepository(Event).countBy({ resourceId: id })).toBe(0);
    expect(effects.publish).not.toHaveBeenCalled();

    const results = await Promise.all([report(), report()]);
    for (const r of results) expect(r.comment).toMatchObject({ id: comment.id });
    expect(await comments.countBy({ taskId: id })).toBe(1);
    expect((await records.findOneByOrFail(key)).responseSnapshot).toMatchObject({
      task: { id, status: TaskStatus.DONE, listId: destination },
      comment: { id: comment.id },
    });
    expect(effects.publish).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-board milestone drift on all placement paths and accepts explicit repair', async () => {
    const other = await ds
      .getRepository(Board)
      .save({ name: run + '-transfer', creatorId: owner.id });
    boardIds.push(other.id);
    const list = await ds
      .getRepository(BoardList)
      .save({ boardId: other.id, name: 'Inbox', position: 0 });
    const repo = ds.getRepository(entities.Milestone);
    const origin = await repo.save({ boardId, name: 'Original', creatorId: owner.id });
    const otherOrigin = await repo.save({ boardId, name: 'Original 2', creatorId: owner.id });
    const target = await repo.save({ boardId: other.id, name: 'Target', creatorId: owner.id });
    const [one, two, free] = await seed(3);
    await ds.getRepository(Task).update(one, { milestoneId: origin.id });
    await ds.getRepository(Task).update(two, { milestoneId: otherOrigin.id });
    const move = (id: string) =>
      service.move(id, { listId: list.id, order: 0 }, owner.id, owner.type, owner);
    const patch = (id: string, milestoneId?: string | null) =>
      service.update(id, { listId: list.id, milestoneId }, owner.id, owner.type, owner);
    const conflict = { status: 409, response: { code: ErrorCode.RESOURCE_CONFLICT } };
    await expect(move(one)).rejects.toMatchObject(conflict);
    await expect(patch(one)).rejects.toMatchObject(conflict);
    await expect(
      boards.reorderTasks(
        list.id,
        {
          tasks: [
            { id: free, position: 0 },
            { id: one, position: 1 },
          ],
        },
        owner,
      ),
    ).rejects.toMatchObject(conflict);
    await expect(boards.removeList(source, list.id, owner)).rejects.toMatchObject(conflict);
    await expect(
      service.create(
        { title: run, boardId, listId: list.id, milestoneId: origin.id },
        owner.id,
        owner.type,
        owner,
      ),
    ).rejects.toMatchObject(conflict);
    expect((await order(source)).map((row) => row.id)).toEqual([one, two, free]);
    expect(await order(list.id)).toEqual([]);
    expect(await ds.getRepository(Task).findOneByOrFail({ id: one })).toMatchObject({
      milestoneId: origin.id,
    });
    expect(effects.publish).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
    await patch(one, target.id);
    await patch(two, null);
    await move(free);
    expect(await ds.getRepository(Task).findOneByOrFail({ id: one })).toMatchObject({
      listId: list.id,
      milestoneId: target.id,
    });
    expect(await ds.getRepository(Task).findOneByOrFail({ id: two })).toMatchObject({
      listId: list.id,
      milestoneId: null,
    });
    expect(await order(list.id)).toHaveLength(3);
  });

  it('keeps legacy IDs on edit and assignment, withholds foreign notes and permits explicit repair', async () => {
    const other = await ds
      .getRepository(Board)
      .save({ name: run + '-legacy', creatorId: owner.id });
    boardIds.push(other.id);
    const repo = ds.getRepository(entities.Milestone);
    const foreign = await repo.save({
      boardId: other.id,
      name: 'Foreign',
      body: 'Other board only',
      creatorId: owner.id,
    });
    const local = await repo.save({
      boardId,
      name: 'Local',
      body: 'Local notes',
      creatorId: owner.id,
    });
    const [id] = await seed(1);
    const tasks = ds.getRepository(Task);
    await tasks.update(id, { milestoneId: foreign.id, description: run });
    const projected = { milestoneId: foreign.id, milestone: null, description: run };
    expect(await service.findOne(id, owner)).toMatchObject(projected);
    expect(
      await service.update(id, { title: run + '-edit' }, owner.id, owner.type, owner),
    ).toMatchObject(projected);
    expect(await service.assign(id, { assigneeId: owner.id }, owner.id, owner.type)).toMatchObject(
      projected,
    );
    expect(await tasks.findOneByOrFail({ id })).toMatchObject({
      milestoneId: foreign.id,
      assigneeId: owner.id,
    });
    await service.update(id, { milestoneId: local.id }, owner.id, owner.type, owner);
    expect((await service.findOne(id, owner)).milestone?.body).toBe('Local notes');

    // 普通字段写入读到旧实体后，另一次操作已解绑。不得把旧关联写回。
    const original = service.findById.bind(service);
    const stale = jest.spyOn(service, 'findById').mockImplementationOnce(async (taskId) => {
      const snapshot = await original(taskId);
      await service.update(id, { milestoneId: null }, owner.id, owner.type, owner);
      return snapshot;
    });
    try {
      await service.update(id, { title: run + '-late' }, owner.id, owner.type, owner);
    } finally {
      stale.mockRestore();
    }
    expect(await tasks.findOneByOrFail({ id })).toMatchObject({
      title: run + '-late',
      milestoneId: null,
    });
  });

  it('serializes a milestone transfer against task binding even when neither side has a version token', async () => {
    const other = await ds.getRepository(Board).save({ name: run + '-race', creatorId: owner.id });
    boardIds.push(other.id);
    const repo = ds.getRepository(entities.Milestone);
    const milestone = await repo.save({ boardId, name: 'Race', creatorId: owner.id });
    const [id] = await seed(1);
    const results = await Promise.allSettled([
      service.update(id, { milestoneId: milestone.id }, owner.id, owner.type, owner),
      milestones.update(milestone.id, { boardId: other.id }, owner),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { status: 409, response: { code: ErrorCode.RESOURCE_CONFLICT } },
    });
    const storedTask = await ds.getRepository(Task).findOneByOrFail({ id });
    const storedMilestone = await repo.findOneByOrFail({ id: milestone.id });
    if (results[0].status === 'fulfilled') {
      expect(storedTask.milestoneId).toBe(milestone.id);
      expect(storedMilestone.boardId).toBe(boardId);
    } else {
      expect(storedTask.milestoneId).toBeNull();
      expect(storedMilestone.boardId).toBe(other.id);
    }
  });

  it('refuses all back edges and terminates on pre-existing cycles without dropping history', async () => {
    const repo = ds.getRepository(entities.TaskDependency);
    const deps = new TaskDependencyService(repo, ds.getRepository(Task));
    const ids = await seed(206);
    await repo.insert(
      ids.slice(0, 200).map((taskId, i) => ({ taskId, dependsOnTaskId: ids[i + 1] })),
    );
    for (const depth of [1, 2, 49, 50, 51, 200]) {
      await expect(
        deps.addDependency(ids[depth], { dependsOnTaskId: ids[0] }),
      ).rejects.toMatchObject({ response: { code: ErrorCode.TASK_DEPENDENCY_CYCLE } });
    }
    const link = await deps.addDependency(ids[201], { dependsOnTaskId: ids[0] });
    expect(link.dependsOnTaskId).toBe(ids[0]);
    const legacy = await repo.save({ taskId: ids[200], dependsOnTaskId: ids[0] });
    // 已有闭环不会引发无穷递归，合法的入边仍允许。只删除已知的错误边即可恢复。
    await deps.addDependency(ids[202], { dependsOnTaskId: ids[0] });
    await expect(deps.addDependency(ids[5], { dependsOnTaskId: ids[202] })).rejects.toMatchObject({
      response: { code: ErrorCode.TASK_DEPENDENCY_CYCLE },
    });
    await deps.removeDependency(ids[200], legacy.id);
    await deps.addDependency(ids[200], { dependsOnTaskId: ids[203] });
    expect(await repo.countBy({ taskId: ids[200] })).toBe(1);
  }, 30000);

  it('serializes reversed, duplicate and disjoint-endpoint additions', async () => {
    const repo = ds.getRepository(entities.TaskDependency);
    const deps = new TaskDependencyService(repo, ds.getRepository(Task));
    const [a, b, c, d, e, f, g, h] = await seed(8);
    const add = (taskId: string, dependsOnTaskId: string) =>
      deps.addDependency(taskId, { dependsOnTaskId });
    const race = async (left: Promise<unknown>, right: Promise<unknown>, code: ErrorCode) => {
      const results = await Promise.allSettled([left, right]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({
        reason: { response: { code } },
      });
    };
    await race(add(a, b), add(b, a), ErrorCode.TASK_DEPENDENCY_CYCLE);
    await race(add(c, d), add(c, d), ErrorCode.TASK_ALREADY_DEPENDS);
    await add(e, f);
    await add(g, h);
    await race(add(f, g), add(h, e), ErrorCode.TASK_DEPENDENCY_CYCLE);
  });

  it('keeps hidden tasks in legacy absolute subset reorder and transfers a deleted column atomically', async () => {
    const ids = await seed(350);
    await boards.reorderTasks(source, { tasks: [{ id: ids[250], position: 0 }] }, owner);
    const reordered = await order(source);
    expect(reordered.map((row) => row.id)).toEqual([
      ids[250],
      ...ids.filter((id) => id !== ids[250]),
    ]);
    const target = await seed(2, destination);
    await expect(boards.removeList(source, source.toUpperCase(), owner)).rejects.toMatchObject({
      status: 400,
    });
    expect(await ds.getRepository(BoardList).findOneBy({ id: source })).not.toBeNull();
    await boards.removeList(source, destination, owner);
    expect(await ds.getRepository(BoardList).findOneBy({ id: source })).toBeNull();
    expect((await order(destination)).map((row) => row.id)).toEqual([
      ...target,
      ...reordered.map((row) => row.id),
    ]);
  });

  it('checks current permission before reporting source drift; failed placements have no effects', async () => {
    const [id] = await seed(1);
    const foreign = await ds.getRepository(Board).save({
      name: `${run}-foreign`,
      creatorId: '00000000-0000-4000-8000-0000000b0b0b',
      settings: { visibility: Visibility.PRIVATE },
    });
    boardIds.push(foreign.id);
    const foreignList = await ds
      .getRepository(BoardList)
      .save({ name: 'Foreign', boardId: foreign.id });
    const original = service.findById.bind(service);
    jest.spyOn(service, 'findById').mockImplementationOnce(async (taskId) => {
      const old = await original(taskId);
      await ds.getRepository(Task).update(id, { listId: foreignList.id });
      return old;
    });
    await expect(
      service.move(id, { listId: destination, appendToEnd: true }, owner.id, owner.type, owner),
    ).rejects.toMatchObject({ status: 403 });
    expect(effects.create).not.toHaveBeenCalled();
    expect(activities.save).not.toHaveBeenCalled();
    const [other] = await seed(1);
    jest.spyOn(service, 'findById').mockImplementationOnce(async (taskId) => {
      const old = await original(taskId);
      await ds.getRepository(Task).update(other, { listId: destination });
      return old;
    });
    await expect(
      service.move(other, { listId: source }, owner.id, owner.type, owner),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      service.move(
        other,
        { listId: destination, beforeTaskId: other },
        owner.id,
        owner.type,
        owner,
      ),
    ).rejects.toMatchObject({ status: 409 });
    const current = await ds.getRepository(Task).findOneByOrFail({ id: other });
    await expect(
      service.update(
        other,
        { status: TaskStatus.DONE, expectedUpdatedAt: baseline.toISOString() },
        owner.id,
        owner.type,
        owner,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await ds.getRepository(Task).findOneByOrFail({ id: other })).updatedAt).toEqual(
      current.updatedAt,
    );
  });
});
