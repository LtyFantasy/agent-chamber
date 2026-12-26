/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 浏览器与跨设备授权
 * [代码职责] 创建临时授权申请，为新设备保存人类核准的工作区。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §12.4、§12.9
 * [关键不变量] 兼容旧设备，已核准的范围在申请过期、应用回退后仍生效。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteAuthorizations1793600000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE remote_endpoints ADD COLUMN approved_workspaces jsonb,
        ADD CONSTRAINT chk_remote_endpoint_approval
          CHECK (approved_workspaces IS NULL OR approved_workspaces = workspaces);

      CREATE TABLE remote_authorizations (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        link_hash varchar(64) NOT NULL,
        user_code varchar(6) NOT NULL,
        device_code_hash varchar(64) NOT NULL,
        name varchar(96) NOT NULL,
        workspaces jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        status text NOT NULL DEFAULT 'pending',
        owner_user_id uuid,
        approval_id uuid,
        confirm_on_device boolean NOT NULL DEFAULT false,
        endpoint_id uuid,
        CONSTRAINT fk_remote_authorizations_owner FOREIGN KEY (owner_user_id) REFERENCES users(id),
        CONSTRAINT fk_remote_authorizations_endpoint FOREIGN KEY (owner_user_id,endpoint_id)
          REFERENCES remote_endpoints(owner_user_id,id),
        CONSTRAINT chk_remote_authorization_state CHECK (
          ((status='pending' AND owner_user_id IS NULL)
            OR (status IN ('approved','denied','claimed') AND owner_user_id IS NOT NULL))
          AND (approval_id IS NOT NULL) = (status IN ('approved','claimed'))
          AND (endpoint_id IS NOT NULL) = (status='claimed')
          AND (NOT confirm_on_device OR approval_id IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX uq_remote_authorizations_link ON remote_authorizations(link_hash);
      CREATE UNIQUE INDEX uq_remote_authorizations_code ON remote_authorizations(user_code);
      CREATE UNIQUE INDEX uq_remote_authorizations_device ON remote_authorizations(device_code_hash);
      CREATE INDEX idx_remote_authorizations_owner ON remote_authorizations(owner_user_id,endpoint_id);
      CREATE INDEX idx_remote_authorizations_expiry ON remote_authorizations(expires_at);
    `);
  }

  /** Losing even a revoked scope or an in-flight decision requires a deliberate data migration. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_authorizations, remote_endpoints IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_authorizations)
           OR EXISTS (SELECT FROM remote_endpoints WHERE approved_workspaces IS NOT NULL)
        THEN RAISE EXCEPTION 'Remote authorizations exist. Preserve scopes on application rollback.'; END IF;
      END $$;
      DROP TABLE remote_authorizations;
      ALTER TABLE remote_endpoints DROP CONSTRAINT chk_remote_endpoint_approval,
        DROP COLUMN approved_workspaces;
    `);
  }
}
