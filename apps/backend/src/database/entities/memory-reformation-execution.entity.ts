/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 显式、确认潜在费用的 unknown/rejected parent → child 执行。
 * [代码职责] 保存唯一 operation、稳定 key、不可变父证据及最后采纳的 child。
 * [权威文档] DocSpace docs/api-definition.md §19.12；docs/spec.md §3.2.32。
 * [关键不变量] 不保存正文/凭据值；身份唯一不含 project/ref/生命周期；遥测弱关联。
 * [修改检查]
 *   □ 已读权威文档，确认设计意图
 *   □ 已核对不变量与 memory-reformation.service.ts
 *   □ 合同变化同步文档侧 AGENT-DOC-HOOK
 *   □ 修复前完成根因、影响面与验证
 * =============================================================================
 */
import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** 最后采纳的执行快照；来源/body/凭据不会进入此公开结构。 */
export interface MemoryExecutionSnapshot {
  /** 引擎提名 ID。 */
  nominationId: string;
  /** 本执行 job ID，绝不把父 job 替成 child。 */
  jobId: string;
  /** 引擎 admission 事件 ID（不同于本地遥测 ID）。 */
  eventId?: string;
  /** 原冻结 Source 的时间。 */
  sourceCreatedAt: string;
  /** 引擎公开内容摘要，不在本地复制 opaque ID 算法。 */
  contentDigest?: string;
  /** Immutable original parent outcome; missing/invalid historical evidence never defaults to unknown. */
  formationState?: 'unknown' | 'rejected';
  /** Child 的精确 lineage。 */
  retryOfNominationId?: string;
  /** 引擎 job 原态。 */
  jobState?: string;
  /** 此执行 admission 时间。 */
  admittedAt?: string;
  /** 只有经过严格验读的 canonical child 可以非空。 */
  memoryIds?: string[];
  /** 安全门过滤后的诊断字段。 */
  diagnostics?: Record<string, string>;
  /** 父执行未观测用量不伪造零值。 */
  inputTokens?: null;
  /** 父执行未观测用量不伪造零值。 */
  outputTokens?: null;
  /** 未知费用保留 unknown。 */
  costStatus?: 'unknown';
}

/** 单 parent 的独立耐久操作；不以生命周期谓词释放唯一位。 */
@Entity('memory_reformation_executions')
@Index(
  'uq_memory_reformation_parent',
  ['engineNamespace', 'workspaceId', 'actorId', 'scope', 'canonicalParentId'],
  { unique: true },
)
@Index('uq_memory_reformation_key', ['operationKey'], { unique: true })
@Index('uq_memory_reformation_child', ['engineNamespace', 'childNominationId'], {
  unique: true,
  where: 'child_nomination_id IS NOT NULL',
})
@Check(
  'chk_memory_reformation_child_not_parent',
  'child_nomination_id IS NULL OR child_nomination_id <> canonical_parent_id',
)
export class MemoryReformationExecution {
  /** 独立操作 ID，由服务端生成。 */
  @PrimaryGeneratedColumn('uuid') id: string;
  /** 当前项目；不参与全局 parent 唯一域。 */
  @Column({ type: 'uuid', name: 'project_id' }) projectId: string;
  /** 唯一 canonical owner；无 FK，保留资产追踪。 */
  @Column({ type: 'uuid', name: 'canonical_ledger_id' }) canonicalLedgerId: string;
  /** 配置的引擎实例 namespace，不含认证材料。 */
  @Column({ type: 'varchar', length: 512, name: 'engine_namespace' }) engineNamespace: string;
  /** 冻结 workspace 身份。 */
  @Column({ type: 'varchar', length: 128, name: 'workspace_id' }) workspaceId: string;
  /** 冻结 producer actor 身份。 */
  @Column({ type: 'varchar', length: 128, name: 'actor_id' }) actorId: string;
  /** 固定 actor_private 作用域。 */
  @Column({ type: 'varchar', length: 32 }) scope: string;
  /** 精确 canonical parent；不得被 child 覆盖。 */
  @Column({ type: 'varchar', length: 128, name: 'canonical_parent_id' }) canonicalParentId: string;
  /** 独立且稳定的 child admission key；先落库再 HTTP。 */
  @Column({ type: 'varchar', length: 128, name: 'operation_key' }) operationKey: string;
  /** 内部可用引用，仅存引用名，不进入公开快照。 */
  @Column({ type: 'varchar', length: 128, name: 'credential_ref', select: false })
  credentialRef: string;
  /** 显式确认者，用于费用授权审计。 */
  @Column({ type: 'uuid', name: 'confirmed_by' }) confirmedBy: string;
  /** 确认时刻，不因重放刷新。 */
  @Column({ type: 'timestamptz', name: 'confirmed_at' }) confirmedAt: Date;
  /** Hument 公开 namespace，用于严格正文归属校验。 */
  @Column({ type: 'varchar', length: 128, name: 'memory_namespace_id' }) memoryNamespaceId: string;
  /** 阶段仅由同事务 CAS 采纳。 */
  @Column({ type: 'varchar', length: 32 }) phase: string;
  /** 每次采纳递增，迟到请求不能覆盖新版本。 */
  @Column({ type: 'int', default: 0 }) version: number;
  /** 不可变原父结果与未观测费用。 */
  @Column({ type: 'jsonb', name: 'parent_snapshot' }) parentSnapshot: MemoryExecutionSnapshot;
  /** 来源集合摘要；不储存原正文。 */
  @Column({ type: 'varchar', length: 64, name: 'source_digest' }) sourceDigest: string;
  /** 预约时冻结的原 admission 证明（兼容旧 wire 与 v2 双来源）；select:false 显式读取，永不回写。 */
  @Column({ type: 'jsonb', name: 'admission_proof', select: false }) admissionProof: Record<
    string,
    unknown
  >;
  /** 预约时的原本地事件指针，历史不改写。 */
  @Column({ type: 'uuid', nullable: true, name: 'parent_event_id' }) parentEventId: string | null;
  /** Child ID 非空后不可替换；迁移 trigger 也强制。 */
  @Column({ type: 'varchar', length: 128, nullable: true, name: 'child_nomination_id' })
  childNominationId: string | null;
  /** 当前 child 的 job。 */
  @Column({ type: 'varchar', length: 128, nullable: true, name: 'child_job_id' }) childJobId:
    | string
    | null;
  /** 最后采纳 child 快照，prepared 为 null。 */
  @Column({ type: 'jsonb', nullable: true, name: 'child_snapshot' })
  childSnapshot: MemoryExecutionSnapshot | null;
  /** 当前诊断的唯一指针；prepared 不能伪造事件。 */
  @Column({ type: 'uuid', nullable: true, name: 'accepted_event_id' }) acceptedEventId:
    | string
    | null;
  /** Last adopted attempt for durable next-action guidance; distinct from accepted child evidence. */
  @Column({ type: 'uuid', nullable: true, name: 'latest_attempt_event_id' }) latestAttemptEventId:
    | string
    | null;
  /** Safe failure scalars only; no upstream message, body or credential value. Cleared by a later accepted child. */
  @Column({ type: 'jsonb', nullable: true, name: 'latest_attempt' }) latestAttempt: Record<
    string,
    unknown
  > | null;
  /** 操作预约时刻。 */
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
}
