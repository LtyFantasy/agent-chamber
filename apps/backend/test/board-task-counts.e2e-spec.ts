/** Real PostgreSQL. The isolated schema rollback exercises both migration directions without touching app tables. */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { TaskStatus } from '@agent-chamber/shared';
import { Board } from '../src/database/entities/board.entity';
import { BoardList } from '../src/database/entities/board-list.entity';
import { Task } from '../src/database/entities/task.entity';
import * as entities from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { ReconcileBoardTaskCounts1793000000000 } from '../src/database/migrations/1793000000000-ReconcileBoardTaskCounts';
import { DB_CONFIG } from './db-config';

describe('Board task counts — real PG', () => {
  let ds: DataSource;
  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      synchronize: false,
      namingStrategy: new SnakeNamingStrategy(),
      entities: Object.values(entities).filter((entity) => typeof entity === 'function'),
    }).initialize();
    console.log('[board-task-counts e2e] dbAvailable=true (real PG)');
  }, 30000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('backfills stale and empty boards, handles list visibility and preserves rows on down/up', async () => {
    const runner = ds.createQueryRunner();
    await runner.connect();
    const schema = 'board_counts_' + randomUUID().replace(/-/g, '');
    const [a, b, c, first, second, id, hidden] = Array.from({ length: 7 }, () => randomUUID());
    try {
      await runner.startTransaction();
      await runner.query(`CREATE SCHEMA "${schema}"`);
      await runner.query(`SET LOCAL search_path TO "${schema}"`);
      await runner.query(`
        CREATE TABLE boards (id uuid PRIMARY KEY, task_count int NOT NULL, completed_task_count int NOT NULL);
        CREATE TABLE board_lists (id uuid PRIMARY KEY, board_id uuid NOT NULL REFERENCES boards, deleted_at timestamptz);
        CREATE TABLE tasks (id uuid PRIMARY KEY, list_id uuid NOT NULL REFERENCES board_lists ON DELETE CASCADE,
                            status text NOT NULL, deleted_at timestamptz);
        CREATE FUNCTION maintain_board_task_stats() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$;
        CREATE TRIGGER trg_tasks_board_stats AFTER INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION maintain_board_task_stats();
      `);
      await runner.query('INSERT INTO boards VALUES ($1,8,7), ($2,4,2), ($3,1,1)', [a, b, c]);
      await runner.query('INSERT INTO board_lists VALUES ($1,$2,NULL), ($3,$4,now())', [
        first,
        a,
        second,
        b,
      ]);
      await runner.query(
        "INSERT INTO tasks VALUES ($1,$2,'done',NULL), ($3,$2,'todo',now()), ($4,$5,'done',NULL)",
        [id, first, randomUUID(), hidden, second],
      );
      const assertBoard = async (board: string, total: number, done: number) => {
        expect(
          await runner.query('SELECT task_count, completed_task_count FROM boards WHERE id=$1', [
            board,
          ]),
        ).toEqual([{ task_count: total, completed_task_count: done }]);
      };
      const migration = new ReconcileBoardTaskCounts1793000000000();
      await migration.up(runner);
      await assertBoard(a, 1, 1);
      await assertBoard(b, 0, 0);
      await assertBoard(c, 0, 0);
      await runner.query('UPDATE board_lists SET deleted_at=NULL WHERE id=$1', [second]);
      await assertBoard(b, 1, 1);
      await runner.query('UPDATE board_lists SET board_id=$1 WHERE id=$2', [a, second]);
      await assertBoard(a, 2, 2);
      await assertBoard(b, 0, 0);
      await runner.query('UPDATE board_lists SET deleted_at=now() WHERE id=$1', [second]);
      await assertBoard(a, 1, 1);
      await runner.query('UPDATE board_lists SET deleted_at=NULL WHERE id=$1', [second]);
      await runner.query('DELETE FROM board_lists WHERE id=$1', [second]);
      await assertBoard(a, 1, 1);
      const history = await runner.query('SELECT * FROM tasks ORDER BY id');
      expect(history).toHaveLength(2);
      await migration.down(runner);
      await assertBoard(a, 1, 1);
      await runner.query('UPDATE tasks SET deleted_at=now() WHERE id=$1', [id]);
      await assertBoard(a, 1, 1); // 旧触发器遗漏软删除。
      await migration.up(runner);
      await assertBoard(a, 0, 0);
      await runner.query('UPDATE tasks SET deleted_at=NULL WHERE id=$1', [id]);
      await assertBoard(a, 1, 1);
      expect(await runner.query('SELECT * FROM tasks ORDER BY id')).toEqual(history);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  }, 30000);

  it('counts live tasks once across moves, soft deletes, restores, stale board saves and opposing transfers', async () => {
    const boards = ds.getRepository(Board);
    const lists = ds.getRepository(BoardList);
    const tasks = ds.getRepository(Task);
    const creatorId = randomUUID();
    const a = randomUUID();
    const b = randomUUID();
    const left = randomUUID();
    const right = randomUUID();
    const extra = randomUUID();
    const id = randomUUID();
    const other = randomUUID();
    const expectCounts = async (boardId: string, taskCount: number, completedTaskCount: number) => {
      expect(await boards.findOneByOrFail({ id: boardId })).toMatchObject({
        taskCount,
        completedTaskCount,
      });
    };
    try {
      await boards.insert([
        { id: a, creatorId, name: 'counter A' },
        { id: b, creatorId, name: 'counter B' },
      ]);
      await lists.insert([
        { id: left, boardId: a, name: 'first', position: 0 },
        { id: extra, boardId: a, name: 'next', position: 1 },
        { id: right, boardId: b, name: 'other', position: 0 },
      ]);
      const stale = await boards.findOneByOrFail({ id: a });
      await tasks.insert({ id, listId: left, title: 'done', status: TaskStatus.DONE });
      await expectCounts(a, 1, 1);
      await boards.save({ ...stale, name: 'changed elsewhere' });
      await expectCounts(a, 1, 1);
      await tasks.update(id, { listId: extra });
      await expectCounts(a, 1, 1);
      await tasks.softDelete(id);
      await expectCounts(a, 0, 0);
      await tasks.update(id, { listId: right, status: TaskStatus.TODO });
      await expectCounts(b, 0, 0);
      await tasks.restore(id);
      await expectCounts(b, 1, 0);
      await tasks.update(id, { listId: left, status: TaskStatus.DONE });
      await expectCounts(a, 1, 1);
      await expectCounts(b, 0, 0);
      await tasks.insert({ id: other, listId: right, title: 'todo', status: TaskStatus.TODO });
      // 两个事务各自占有不同的任务，再同时跨板，验证计数没有读改写丢失。
      let ready = 0;
      let release!: () => void;
      const bothLocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const transfer = (rowId: string, target: string) =>
        ds
          .transaction(async (manager) => {
            await manager.query("SET LOCAL lock_timeout = '5s'");
            await manager.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [rowId]);
            if (++ready === 2) release();
            await bothLocked;
            await manager.update(Task, rowId, { listId: target });
          })
          .finally(release);
      const moves = await Promise.allSettled([transfer(id, right), transfer(other, left)]);
      for (const move of moves) if (move.status === 'rejected') throw move.reason;
      await expectCounts(a, 1, 0);
      await expectCounts(b, 1, 1);
      await tasks.softDelete(id);
      await tasks.delete(id);
      await tasks.delete(other);
      await expectCounts(a, 0, 0);
      await expectCounts(b, 0, 0);
    } finally {
      await tasks.delete([id, other]);
      await lists.delete([left, extra, right]);
      await boards.delete([a, b]);
    }
  }, 30000);
});
