/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 事件游标提交顺序
 * [代码职责] 在 PostgreSQL 计算 INSERT 默认值之前为事件写入排队。
 * [权威文档] DocSpace Agent Chamber docs/database.md §4.13.1、docs/api-definition.md §8.1a
 * [关键不变量] 保留历史游标、裸序列与列 default。事件 INSERT 必须放在业务事务尾部。
 * [修改检查]
 *   □ 已读权威文档并确认设计意图
 *   □ 核对关键不变量与关联代码
 *   □ 合同或归属变化时同步 AGENT-DOC-HOOK
 *   □ 缺陷修复先分析根因、影响面，再补回归与验证
 * =============================================================================
 */
import { MigrationInterface, QueryRunner } from 'typeorm';

export class OrderEventAppends1792900000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    // 每个后端进程预取一组序号会破坏跨连接分配顺序。发现元数据漂移时拒绝假成功。
    const [sequence] = await queryRunner.query(`
      SELECT seqcache = 1 AND seqincrement = 1 AND NOT seqcycle AS compatible
      FROM pg_sequence WHERE seqrelid = 'seq_events_cursor'::regclass
    `);
    if (sequence?.compatible !== true) {
      throw new Error('seq_events_cursor requires CACHE 1, INCREMENT 1 and NO CYCLE');
    }
    // 行级触发器看到的 NEW.cursor 已经取过号。必须在语句开始、nextval 之前排队，
    // 且锁只在事务结束时释放。回滚允许序列留空洞，无需重写既有事件或游标。
    await queryRunner.query(`
      CREATE FUNCTION order_event_appends() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('agent-chamber'), hashtext('events.cursor'));
        RETURN NULL;
      END;
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_events_order_appends BEFORE INSERT ON events
      FOR EACH STATEMENT EXECUTE FUNCTION order_event_appends()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query('DROP TRIGGER trg_events_order_appends ON events');
    await queryRunner.query('DROP FUNCTION order_event_appends()');
  }
}
