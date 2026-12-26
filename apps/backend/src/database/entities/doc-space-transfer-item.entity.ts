/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 持久传输及同事务业务凭证。
 * [代码职责] 稳定阶段条目与业务提交凭证。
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
import { DocSpaceTransfer } from './doc-space-transfer.entity';

@Entity('doc_space_transfer_items')
@Index('uq_doc_transfer_item_key', ['jobId', 'phase', 'itemKey'], { unique: true })
@Index('idx_doc_transfer_item_status', ['jobId', 'status', 'id'])
@Check(
  'chk_doc_transfer_item_phase',
  "phase IN ('upload','validate','snapshot','attachments','archive','categories','documents','bind_attachments','routes','space_meta','done')",
)
@Check('chk_doc_transfer_item_status', "status IN ('pending','succeeded','failed','skipped')")
@Check('chk_doc_transfer_item_attempt', 'attempt >= 0')
export class DocSpaceTransferItem {
  /** Server generated job/item identity. */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Durable jobId; private persistence, never a public file path. */
  @Column({ type: 'uuid', name: 'job_id' })
  jobId: string;

  /** Durable phase; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'phase', length: 32 })
  phase: string;

  /** Durable itemKey; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'item_key', length: 256 })
  itemKey: string;

  /** Durable sourceKey; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'source_key', length: 1024, nullable: true })
  sourceKey: string | null;

  /** Durable status; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'status', length: 16, default: 'pending' })
  status: string;

  /** Durable targetId; private persistence, never a public file path. */
  @Column({ type: 'uuid', name: 'target_id', nullable: true })
  targetId: string | null;

  /** Durable inputHash; private persistence, never a public file path. */
  @Column({ type: 'varchar', name: 'input_hash', length: 64, nullable: true })
  inputHash: string | null;

  /** Durable metadata; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'metadata', default: {} })
  metadata: Record<string, unknown>;

  /** Durable result; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'result', nullable: true })
  result: Record<string, unknown> | null;

  /** Durable error; private persistence, never a public file path. */
  @Column({ type: 'jsonb', name: 'error', nullable: true })
  error: Record<string, unknown> | null;

  /** Durable attempt; private persistence, never a public file path. */
  @Column({ type: 'int', name: 'attempt', default: 0 })
  attempt: number;

  /** Durable completedAt; private persistence, never a public file path. */
  @Column({ type: 'timestamptz', name: 'completed_at', nullable: true })
  completedAt: Date | null;

  /** Receipts live and expire with their parent job. */
  @ManyToOne(() => DocSpaceTransfer, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'job_id', foreignKeyConstraintName: 'fk_doc_transfer_item_job' })
  job: DocSpaceTransfer;
  /** Creation time. */
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt: Date;
  /** Last durable mutation time. */
  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt: Date;
}
