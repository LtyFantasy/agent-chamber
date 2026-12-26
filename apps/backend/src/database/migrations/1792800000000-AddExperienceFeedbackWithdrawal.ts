import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AddExperienceFeedbackWithdrawal1792800000000 — 经验反馈撤销 tombstone（v1.x，2026-11-22）。
 *
 * 单一变更：`experience_feedback.withdrawn_at TIMESTAMPTZ NULL`。
 * - **无默认值、无回填**：存量行 NULL 即“现行反馈”，与加列前语义逐字一致（数据无损）。
 * - **无新索引 / CHECK**：撤销是点写（(experience_id, actor_type, actor_id) 已有唯一索引），
 *   过滤条件始终带该键；额外索引只会增加写放大。
 * - 普通列而非 TypeORM 软删列：幂等预检必须能读到已撤销行（否则旧 key 会被重放成 200）。
 *
 * 加列是 PG 11+ 元数据级变更，不重写表；`SET LOCAL lock_timeout` 沿用仓内先例，
 * 长事务占表锁时放弃而非无限排队。
 *
 * down()：DROP COLUMN，仅用于迁移往返测试与紧急回滚；不用于生产常态回退。
 */
export class AddExperienceFeedbackWithdrawal1792800000000 implements MigrationInterface {
  name = 'AddExperienceFeedbackWithdrawal1792800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `ALTER TABLE experience_feedback ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE experience_feedback DROP COLUMN IF EXISTS withdrawn_at`);
  }
}
