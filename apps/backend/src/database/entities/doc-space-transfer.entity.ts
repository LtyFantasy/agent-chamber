/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 持久传输及同事务业务凭证。
 * [代码职责] 传输父作业模型。
 * [权威文档] 线上 Agent Chamber docs/modules/docspace-transfer.md；plans/docspace-unified-zip.md v1.1。
 * [关键不变量] PG 时钟租约；job -> item -> target 锁序；成功业务与 receipt 同提交；不存正文或 base64。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Check,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { DocSpace } from './doc-space.entity';
import { Actor } from './actor.entity';

@Entity('doc_space_transfers')
@Index('uq_doc_transfer_actor_client', ['actorId', 'clientRequestId'], { unique: true })
@Index('uq_doc_transfer_running_owner', ['storageOwner'], {
  unique: true,
  where: "status = 'running'",
})
@Index('uq_doc_transfer_running_import_space', ['spaceId'], {
  unique: true,
  where: "status = 'running' AND kind = 'import'",
})
@Index('idx_doc_transfer_claim', ['storageOwner', 'status', 'createdAt', 'id'])
@Index('idx_doc_transfer_space_actor', ['spaceId', 'actorId', 'createdAt'])
@Check('chk_doc_transfer_kind', "kind IN ('export','import')")
@Check(
  'chk_doc_transfer_status',
  "status IN ('uploading','queued','running','awaiting_confirmation','completed','completed_with_errors','failed','expired')",
)
@Check(
  'chk_doc_transfer_phase',
  "phase IN ('upload','validate','snapshot','attachments','archive','categories','documents','bind_attachments','routes','space_meta','done')",
)
@Check('chk_doc_transfer_progress', 'next_part >= 0 AND attempt >= 0')
@Check(
  'chk_doc_transfer_lease',
  "status <> 'running' OR (owner_token IS NOT NULL AND lease_expires_at IS NOT NULL)",
)
export class DocSpaceTransfer {
  /** Server generated job/item identity. */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Durable spaceId; private persistence, never a public file path. */
  @Column({ type: 'uuid', name: 'space_id' })
  spaceId: string;

  /** Durable actorId; private persistence, never a public file path. */
  @Column({ type: 'uuid', name: 'actor_id' })
  actorId: string;

  /** Durable kind; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'kind', length: 16 })
  kind: string;

  /** Durable status; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'status', length: 32 })
  status: string;

  /** Durable phase; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'phase', length: 32 })
  phase: string;

  /** Durable clientRequestId; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'client_request_id', length: 64 })
  clientRequestId: string;

  /** Durable requestFingerprint; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'request_fingerprint', length: 64 })
  requestFingerprint: string;

  /** Durable storageOwner; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'storage_owner', length: 128 })
  storageOwner: string;

  /** Durable parameters; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'parameters', default: {} })
  parameters: Record<string, unknown>;

  /** Durable counters; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'counters', default: {} })
  counters: Record<string, unknown>;

  /** Durable preview; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'preview', nullable: true })
  preview: Record<string, unknown> | null;

  /** Durable artifacts; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'artifacts', default: {} })
  artifacts: Record<string, unknown>;

  /** Durable nextPart; private persistence, never a public file path. */
  @Column({ type: 'int', name: 'next_part', default: 0 })
  nextPart: number;

  /** Durable attempt; private persistence, never a public file path. */
  @Column({ type: 'int', name: 'attempt', default: 0 })
  attempt: number;

  /** Durable ownerToken; private persistence, never a public file path. */
  @Column({ type: 'uuid', name: 'owner_token', nullable: true })
  ownerToken: string | null;

  /** Durable leaseExpiresAt; private persistence, never a public file path. */
  @Column({ type: 'timestamptz', name: 'lease_expires_at', nullable: true })
  leaseExpiresAt: Date | null;

  /** Durable freezeComplete; private persistence, never a public file path. */
  @Column({ type: 'boolean', name: 'freeze_complete', default: false })
  freezeComplete: boolean;

  /** Durable businessWritesStarted; private persistence, never a public file path. */
  @Column({ type: 'boolean', name: 'business_writes_started', default: false })
  businessWritesStarted: boolean;

  /** Durable error; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'error', nullable: true })
  error: Record<string, unknown> | null;

  /** Durable expiresAt; private persistence, never a public file path. */
  @Column({ type: 'timestamptz', name: 'expires_at' })
  expiresAt: Date;

  /** Real space FK, preserving all existing space rows. */
  @ManyToOne(() => DocSpace, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'space_id', foreignKeyConstraintName: 'fk_doc_transfer_space' })
  space: DocSpace;
  /** Actor identity survives soft deletion and is revalidated before work. */
  @ManyToOne(() => Actor, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'actor_id', foreignKeyConstraintName: 'fk_doc_transfer_actor' })
  actor: Actor;
  /** Creation time. */
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt: Date;
  /** Last durable mutation time. */
  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt: Date;
}
