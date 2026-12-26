/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有附件
 * [代码职责] 新增独立会话副本、命令绑定和回收索引。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§12.4
 * [关键不变量] ID 仅在会话内唯一。保留已关联过期副本的墓碑，禁止应用回退删除用户数据。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteAttachments1793400000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE remote_attachments (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        session_id uuid NOT NULL,
        attachment_id uuid NOT NULL,
        source text NOT NULL,
        command_id uuid,
        runtime_id text,
        turn_id text,
        message_id text,
        descriptor jsonb,
        object_key text,
        thumb_key text,
        size_bytes integer NOT NULL DEFAULT 0,
        digest varchar(64),
        expires_at timestamptz NOT NULL,
        CONSTRAINT fk_remote_attachments_session FOREIGN KEY(session_id) REFERENCES remote_sessions(id),
        CONSTRAINT chk_remote_attachments_source CHECK (source IN ('browser','device','fetch')),
        CONSTRAINT chk_remote_attachments_fetch CHECK (source<>'fetch' OR (command_id IS NOT NULL AND command_id=attachment_id))
      );
      CREATE UNIQUE INDEX uq_remote_attachments_scope ON remote_attachments(session_id,attachment_id);
      CREATE INDEX idx_remote_attachments_command ON remote_attachments(session_id,command_id) WHERE command_id IS NOT NULL;
      CREATE INDEX idx_remote_attachments_expiry ON remote_attachments(expires_at) WHERE descriptor IS NOT NULL;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_attachments IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_attachments)
        THEN RAISE EXCEPTION 'Remote attachments exist. Preserve table on application rollback.'; END IF;
      END $$;
      DROP TABLE remote_attachments;
    `);
  }
}
