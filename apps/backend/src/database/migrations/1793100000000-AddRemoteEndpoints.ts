/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 增量创建一次性授权、设备及凭据表。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4
 * [关键不变量] 只存随机凭据的摘要；撤销独立于删除，保留原有数据。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteEndpoints1793100000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE remote_pairings (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        owner_user_id uuid NOT NULL,
        code_hash varchar(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        CONSTRAINT fk_remote_pairings_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)
      );
      CREATE UNIQUE INDEX uq_remote_pairings_hash ON remote_pairings(code_hash);
      CREATE INDEX idx_remote_pairings_owner ON remote_pairings(owner_user_id);
      CREATE INDEX idx_remote_pairings_expiry ON remote_pairings(expires_at);

      CREATE TABLE remote_endpoints (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        owner_user_id uuid NOT NULL,
        name varchar(96) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz,
        revoked_at timestamptz,
        lease_id uuid,
        stream_id uuid,
        ack_through bigint NOT NULL DEFAULT 0,
        workspaces jsonb NOT NULL DEFAULT '[]'::jsonb,
        CONSTRAINT fk_remote_endpoints_owner FOREIGN KEY (owner_user_id) REFERENCES users(id),
        CONSTRAINT chk_remote_endpoint_cursor CHECK (ack_through >= 0 AND (stream_id IS NOT NULL OR ack_through = 0))
      );
      CREATE INDEX idx_remote_endpoints_owner ON remote_endpoints(owner_user_id, revoked_at);
      CREATE UNIQUE INDEX uq_remote_endpoints_owner_id ON remote_endpoints(owner_user_id, id);

      CREATE TABLE remote_endpoint_credentials (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        endpoint_id uuid NOT NULL,
        token_hash varchar(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        CONSTRAINT fk_remote_credentials_endpoint FOREIGN KEY (endpoint_id) REFERENCES remote_endpoints(id)
      );
      CREATE UNIQUE INDEX uq_remote_credentials_hash ON remote_endpoint_credentials(token_hash);
      CREATE UNIQUE INDEX uq_remote_credentials_current ON remote_endpoint_credentials(endpoint_id)
        WHERE revoked_at IS NULL;
    `);
  }

  /** Application rollback keeps these tables. Explicit migration reversal requires an empty ledger. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_pairings, remote_endpoints, remote_endpoint_credentials IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_endpoints) OR EXISTS (SELECT FROM remote_pairings)
        THEN RAISE EXCEPTION 'Remote data exists. Preserve tables on application rollback.'; END IF;
      END $$;
      DROP TABLE remote_endpoint_credentials, remote_endpoints, remote_pairings;
    `);
  }
}
