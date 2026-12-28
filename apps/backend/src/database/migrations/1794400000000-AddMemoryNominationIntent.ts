/**
 * AGENT-CODE-HOOK | docs/database.md §4.36，docs/api-definition.md §19.9
 * 历史请求的隐式意图始终是 remember。保留原文记录出现后禁止丢列，
 * 否则同键续跑会把 preserve 改成 remember，破坏既有受理证明。
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMemoryNominationIntent1794400000000 implements MigrationInterface {
  /** 常量默认值兼容旧行和旧写入端，不重装配内容或重算受理摘要。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query(`ALTER TABLE memory_nominations
      ADD COLUMN intent varchar(16) NOT NULL DEFAULT 'remember',
      ADD CONSTRAINT chk_memory_nominations_intent CHECK (
        intent = 'remember' OR (intent = 'preserve' AND correction_of IS NULL AND NOT content_truncated)
      )`);
  }

  /** 锁内判定避免在检查历史与 DROP 之间出现新 preserve 受理。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query('LOCK TABLE memory_nominations IN ACCESS EXCLUSIVE MODE');
    await runner.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM memory_nominations WHERE intent <> 'remember') THEN
        RAISE EXCEPTION 'preserve nomination history exists, refusing destructive down';
      END IF;
    END $$`);
    await runner.query('ALTER TABLE memory_nominations DROP COLUMN intent');
  }
}
