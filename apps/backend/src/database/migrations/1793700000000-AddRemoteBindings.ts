/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Agent 状态共享
 * [代码职责] 建立绑定及独立状态授权。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.2、§3.3、§8.2、§12.14
 * [关键不变量] 只新增空表，绑定代次变化即废弃旧授权。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteBindings1793700000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE remote_session_bindings (
        version uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        owner_user_id uuid NOT NULL,
        endpoint_id uuid NOT NULL,
        session_id uuid NOT NULL UNIQUE,
        agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        is_primary boolean NOT NULL,
        FOREIGN KEY (owner_user_id, endpoint_id) REFERENCES remote_endpoints(owner_user_id,id) ON DELETE CASCADE,
        FOREIGN KEY (endpoint_id, session_id) REFERENCES remote_sessions(endpoint_id,id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX uq_remote_primary_per_agent ON remote_session_bindings(agent_id) WHERE is_primary;
      CREATE INDEX idx_remote_binding_device ON remote_session_bindings(endpoint_id);
      CREATE TABLE remote_presence_grants (
        binding_version uuid NOT NULL REFERENCES remote_session_bindings(version) ON DELETE CASCADE,
        reader_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        PRIMARY KEY (reader_id, binding_version)
      );
      CREATE INDEX idx_remote_presence_binding ON remote_presence_grants(binding_version);
    `);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('LOCK TABLE remote_session_bindings IN ACCESS EXCLUSIVE MODE');
    const existing = await runner.query('SELECT 1 FROM remote_session_bindings LIMIT 1');
    if (existing.length)
      throw new Error('Remote session bindings exist, preserve sharing decisions');
    await runner.query('DROP TABLE remote_presence_grants, remote_session_bindings');
  }
}
