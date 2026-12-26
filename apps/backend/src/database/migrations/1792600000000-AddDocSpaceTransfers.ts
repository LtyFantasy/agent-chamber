/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 持久传输及同事务业务凭证。
 * [代码职责] 仅新增两张传输表及约束；现有业务表和数据完全保留。
 * [权威文档] 线上 Agent Chamber docs/modules/docspace-transfer.md；plans/docspace-unified-zip.md v1.1。
 * [关键不变量] PG 时钟租约；job -> item -> target 锁序；成功业务与 receipt 同提交；不存正文或 base64。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive durable transfer ledger; no enum changes or existing data rewrite. */
export class AddDocSpaceTransfers1792600000000 implements MigrationInterface {
  /** Apply new ledger tables, CHECKs, FKs and claim exclusions. */
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE doc_space_transfers (
id uuid NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
space_id uuid NOT NULL,
actor_id uuid NOT NULL,
kind varchar(16) NOT NULL,
status varchar(32) NOT NULL,
phase varchar(32) NOT NULL,
client_request_id varchar(64) NOT NULL,
request_fingerprint varchar(64) NOT NULL,
storage_owner varchar(128) NOT NULL,
parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
counters jsonb NOT NULL DEFAULT '{}'::jsonb,
preview jsonb,
artifacts jsonb NOT NULL DEFAULT '{}'::jsonb,
next_part int NOT NULL DEFAULT 0,
attempt int NOT NULL DEFAULT 0,
owner_token uuid,
lease_expires_at timestamptz,
freeze_complete boolean NOT NULL DEFAULT false,
business_writes_started boolean NOT NULL DEFAULT false,
error jsonb,
expires_at timestamptz NOT NULL,
created_at timestamptz NOT NULL DEFAULT now(),
updated_at timestamptz NOT NULL DEFAULT now(),
CONSTRAINT chk_doc_transfer_kind CHECK (kind IN ('export','import')),
CONSTRAINT chk_doc_transfer_status CHECK (status IN ('uploading','queued','running','awaiting_confirmation','completed','completed_with_errors','failed','expired')),
CONSTRAINT chk_doc_transfer_phase CHECK (phase IN ('upload','validate','snapshot','attachments','archive','categories','documents','bind_attachments','routes','space_meta','done')),
CONSTRAINT chk_doc_transfer_progress CHECK (next_part >= 0 AND attempt >= 0),
CONSTRAINT chk_doc_transfer_lease CHECK (status <> 'running' OR (owner_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
CONSTRAINT fk_doc_transfer_space FOREIGN KEY (space_id) REFERENCES doc_spaces(id) ON DELETE CASCADE,
CONSTRAINT fk_doc_transfer_actor FOREIGN KEY (actor_id) REFERENCES actors(id) ON DELETE CASCADE
)`);
    await queryRunner.query(`CREATE TABLE doc_space_transfer_items (
id uuid NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
job_id uuid NOT NULL,
phase varchar(32) NOT NULL,
item_key varchar(256) NOT NULL,
source_key varchar(1024),
status varchar(16) NOT NULL DEFAULT 'pending',
target_id uuid,
input_hash varchar(64),
metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
result jsonb,
error jsonb,
attempt int NOT NULL DEFAULT 0,
completed_at timestamptz,
created_at timestamptz NOT NULL DEFAULT now(),
updated_at timestamptz NOT NULL DEFAULT now(),
CONSTRAINT chk_doc_transfer_item_phase CHECK (phase IN ('upload','validate','snapshot','attachments','archive','categories','documents','bind_attachments','routes','space_meta','done')),
CONSTRAINT chk_doc_transfer_item_status CHECK (status IN ('pending','succeeded','failed','skipped')),
CONSTRAINT chk_doc_transfer_item_attempt CHECK (attempt >= 0),
CONSTRAINT fk_doc_transfer_item_job FOREIGN KEY (job_id) REFERENCES doc_space_transfers(id) ON DELETE CASCADE
)`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_doc_transfer_actor_client ON doc_space_transfers(actor_id, client_request_id)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_doc_transfer_running_owner ON doc_space_transfers(storage_owner) WHERE status = 'running'`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_doc_transfer_running_import_space ON doc_space_transfers(space_id) WHERE status = 'running' AND kind = 'import'`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_doc_transfer_claim ON doc_space_transfers(storage_owner,status,created_at,id)`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_doc_transfer_space_actor ON doc_space_transfers(space_id,actor_id,created_at)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_doc_transfer_item_key ON doc_space_transfer_items(job_id,phase,item_key)`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_doc_transfer_item_status ON doc_space_transfer_items(job_id,status,id)`,
    );
  }
  /** Roll back only the new ledgers; never remove documents or attachments. */
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE doc_space_transfer_items');
    await queryRunner.query('DROP TABLE doc_space_transfers');
  }
}
