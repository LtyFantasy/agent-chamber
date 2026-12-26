/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 按实例倒序读取明确终态，覆盖尚无消息就停止的轮次。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §5、§6、§12.4
 * [关键不变量] 仅增加索引，历史 unknown 不回填。回滚保留全部业务数据。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { MigrationInterface, QueryRunner } from 'typeorm';

export class IndexRemoteTurnOutcomes1793300000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE INDEX idx_remote_turns_outcomes ON remote_turns(session_id,runtime_id,updated_at,turn_id)
      WHERE phase IN ('completed','failed','interrupted')`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP INDEX idx_remote_turns_outcomes');
  }
}
