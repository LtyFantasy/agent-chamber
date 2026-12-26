/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 看板任务统计
 * [代码职责] 修复任务或列移出、软删和恢复时的增量，校正历史缓存。
 * [权威文档] Agent Chamber DocSpace docs/database.md §7.2.8，docs/api-definition.md §10.1
 * [关键不变量] 统计有效列中的未删除任务，只有 done 计作完成；同板相抵，跨板按 UUID 排序。
 * [关联代码] board.entity.ts、BoardService.countTasksByBoard、test/board-task-counts.e2e-spec.ts
 * [修改检查] 迁移须在事务里执行。变更后实测历史回填、并发增量、回退重入和计数口径。
 * =============================================================================
 */
import { MigrationInterface, QueryRunner } from 'typeorm';

export class ReconcileBoardTaskCounts1793000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // 避免替换触发器与校正历史量之间漏写。拿不到锁就中止整笔迁移，不能跳过校正。
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`LOCK TABLE board_lists, tasks, boards IN SHARE ROW EXCLUSIVE MODE`);

    // 同板普通移动的净增量为零，不碰 boards.updated_at。相向迁移始终先更新 UUID 小的一侧。
    await queryRunner.query(`
      CREATE FUNCTION apply_board_task_delta(
        old_board uuid, old_total int, old_done int, new_board uuid, new_total int, new_done int
      ) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE delta record;
      BEGIN
        FOR delta IN
          SELECT board_id, SUM(total)::int AS total, SUM(done)::int AS done
          FROM (VALUES (old_board, -old_total, -old_done), (new_board, new_total, new_done))
            AS changes(board_id, total, done)
          WHERE board_id IS NOT NULL
          GROUP BY board_id
          HAVING SUM(total) <> 0 OR SUM(done) <> 0
          ORDER BY board_id
        LOOP
          UPDATE boards SET task_count = task_count + delta.total,
                            completed_task_count = completed_task_count + delta.done
          WHERE id = delta.board_id;
        END LOOP;
      END;
      $$
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION maintain_board_task_stats()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        old_board uuid;
        new_board uuid;
        old_done int := 0;
        new_done int := 0;
      BEGIN
        IF TG_OP = 'UPDATE' AND OLD.list_id = NEW.list_id
           AND (OLD.deleted_at IS NULL) = (NEW.deleted_at IS NULL)
           AND (OLD.status = 'done') = (NEW.status = 'done') THEN
          RETURN NULL;
        END IF;
        IF TG_OP <> 'INSERT' AND OLD.deleted_at IS NULL THEN
          SELECT board_id INTO old_board FROM board_lists WHERE id = OLD.list_id AND deleted_at IS NULL;
          old_done := (OLD.status = 'done')::int;
        END IF;
        IF TG_OP <> 'DELETE' AND NEW.deleted_at IS NULL THEN
          SELECT board_id INTO new_board FROM board_lists WHERE id = NEW.list_id AND deleted_at IS NULL;
          new_done := (NEW.status = 'done')::int;
        END IF;
        PERFORM apply_board_task_delta(old_board, 1, old_done, new_board, 1, new_done);
        RETURN NULL;
      END;
      $$
    `);
    await queryRunner.query(`DROP TRIGGER trg_tasks_board_stats ON tasks`);
    await queryRunner.query(`
      CREATE TRIGGER trg_tasks_board_stats
      AFTER INSERT OR DELETE OR UPDATE OF status, list_id, deleted_at ON tasks
      FOR EACH ROW EXECUTE FUNCTION maintain_board_task_stats()
    `);

    // 整列硬删时，FK 级联的 Task DELETE 触发器已经查不到原列；必须在删除列之前一次性扣除。
    await queryRunner.query(`
      CREATE FUNCTION maintain_list_task_stats()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        old_board uuid;
        new_board uuid;
        total int;
        done int;
      BEGIN
        IF OLD.deleted_at IS NULL THEN old_board := OLD.board_id; END IF;
        IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NULL THEN new_board := NEW.board_id; END IF;
        IF old_board IS DISTINCT FROM new_board THEN
          SELECT COUNT(*)::int, COUNT(*) FILTER (WHERE status = 'done')::int INTO total, done
          FROM tasks WHERE list_id = OLD.id AND deleted_at IS NULL;
          PERFORM apply_board_task_delta(old_board, total, done, new_board, total, done);
        END IF;
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END;
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_lists_board_stats
      BEFORE DELETE OR UPDATE OF board_id, deleted_at ON board_lists
      FOR EACH ROW EXECUTE FUNCTION maintain_list_task_stats()
    `);

    // 以所有看板为起点。没有列或只剩已删除任务的看板也须回填为零，保留历史任务本身。
    await queryRunner.query(`
      WITH facts AS (
        SELECT b.id, COUNT(t.id)::int AS total, COUNT(t.id) FILTER (WHERE t.status = 'done')::int AS done
        FROM boards b
        LEFT JOIN board_lists l ON l.board_id = b.id AND l.deleted_at IS NULL
        LEFT JOIN tasks t ON t.list_id = l.id AND t.deleted_at IS NULL
        GROUP BY b.id
      )
      UPDATE boards b SET task_count = f.total, completed_task_count = f.done
      FROM facts f WHERE b.id = f.id
        AND (b.task_count, b.completed_task_count) IS DISTINCT FROM (f.total, f.done)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // 恢复旧链路，保留已校正计数、用户写入和全部软删除历史。
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`DROP TRIGGER trg_lists_board_stats ON board_lists`);
    await queryRunner.query(`DROP FUNCTION maintain_list_task_stats()`);
    await queryRunner.query(`DROP TRIGGER trg_tasks_board_stats ON tasks`);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION maintain_board_task_stats()
      RETURNS TRIGGER AS $$
      DECLARE
        v_board_id UUID;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          SELECT bl.board_id INTO v_board_id FROM board_lists bl WHERE bl.id = NEW.list_id;
          UPDATE boards
          SET task_count = task_count + 1,
              completed_task_count = completed_task_count + CASE WHEN NEW.status = 'done' THEN 1 ELSE 0 END
          WHERE id = v_board_id;
        ELSIF TG_OP = 'DELETE' THEN
          SELECT bl.board_id INTO v_board_id FROM board_lists bl WHERE bl.id = OLD.list_id;
          UPDATE boards
          SET task_count = GREATEST(task_count - 1, 0),
              completed_task_count = GREATEST(completed_task_count - CASE WHEN OLD.status = 'done' THEN 1 ELSE 0 END, 0)
          WHERE id = v_board_id;
        ELSIF TG_OP = 'UPDATE' AND OLD.status != NEW.status THEN
          SELECT bl.board_id INTO v_board_id FROM board_lists bl WHERE bl.id = NEW.list_id;
          UPDATE boards
          SET completed_task_count = completed_task_count
            + CASE WHEN NEW.status = 'done' AND OLD.status != 'done' THEN 1 ELSE 0 END
            - CASE WHEN OLD.status = 'done' AND NEW.status != 'done' THEN 1 ELSE 0 END
          WHERE id = v_board_id;
        END IF;
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_tasks_board_stats
      AFTER INSERT OR DELETE OR UPDATE OF status, list_id ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION maintain_board_task_stats()
    `);
    await queryRunner.query(`DROP FUNCTION apply_board_task_delta(uuid, int, int, uuid, int, int)`);
  }
}
