/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 会话控制
 * [代码职责] 关联控制命令与原始运行实例。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§12.4
 * [关键不变量] 旧命令与旧应用没有实例字段，不推断归属。已有记录时应用回退保留新列。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteCommandRuntime1793500000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE remote_commands ADD COLUMN runtime_id text');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_commands IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_commands WHERE runtime_id IS NOT NULL)
        THEN RAISE EXCEPTION 'Remote runtime bindings exist. Keep the column on application rollback.'; END IF;
      END $$;
      ALTER TABLE remote_commands DROP COLUMN runtime_id;
    `);
  }
}
