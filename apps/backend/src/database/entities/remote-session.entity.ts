/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 会话、轮次、消息、命令与待办 ORM 映射，与 AddRemoteSessions 对应。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§3.6、§5、§6、§12.4、§12.15、§12.34
 * [关键不变量] 原生身份不跨安装，命令 UUID 按用户查找，私有数据不进入事件总线。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Generated,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type {
  DeviceSession,
  RemoteAction,
  RemoteAttachment,
  RemoteApproval,
  RemoteCapabilities,
  RemoteCommandResult,
  RemoteMessage,
  RemotePhase,
  RemoteTurnOutcome,
  RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { RemoteEndpointRecord } from './remote-endpoint.entity';

@Entity('remote_sessions')
@Index('idx_remote_directory_activity', ['endpointId', 'lastActivityAt', 'id'], {
  where: 'cleared_at IS NULL AND NOT scope_blocked',
})
@Index('uq_remote_sessions_native', ['endpointId', 'installationId', 'nativeId'], { unique: true })
@Index('uq_remote_sessions_endpoint', ['endpointId', 'id'], { unique: true })
@Index('idx_remote_sessions_activity', ['endpointId', 'updatedAt', 'id'], {
  where: 'cleared_at IS NULL',
})
@Check('chk_remote_archive', 'archived_workspace IS NULL OR retired')
export class RemoteSessionRecord {
  /** Replaced installations cannot update, resume or grant access to these sessions. */
  @Column('boolean', { default: false }) retired: boolean;
  /** Only the previously visible, uncleared owner's projection receives a frozen label. */
  @Column('jsonb', { name: 'archived_workspace', nullable: true, select: false })
  archivedWorkspace: RemoteWorkspace | null;
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteEndpointRecord, { name: 'fk_remote_sessions_endpoint' })
  @Column('uuid', { name: 'endpoint_id' })
  endpointId: string;
  @Column('text', { name: 'installation_id' }) installationId: string;
  @Column('text', { name: 'native_id' }) nativeId: string;
  @Column('text', { name: 'workspace_id' }) workspaceId: string;
  @Column('text', { name: 'runtime_id' }) runtimeId: string;
  /** An old session snapshot is readable after reconnect but cannot authorize an active turn. */
  @Column('uuid', { name: 'lease_id' }) leaseId: string;
  @Column('text') title: string;
  /** RH-21. Nullable observations intentionally preserve unknowns on older clients. */
  @Column('jsonb', { nullable: true, select: false }) directory: NonNullable<
    DeviceSession['directory']
  > | null;
  @Column('timestamptz', { name: 'synced_at', nullable: true }) syncedAt: Date | null;
  @Column('timestamptz', { name: 'last_activity_at', nullable: true }) lastActivityAt: Date | null;
  @Generated('uuid')
  @Column('uuid', { name: 'scope_version' })
  scopeVersion: string;
  @Column('timestamptz', { name: 'scope_since', default: () => 'clock_timestamp()' })
  scopeSince: Date;
  /** Prevent mixed historical ownership after a native id moves projects. */
  @Column('boolean', { name: 'scope_blocked', default: false }) scopeBlocked: boolean;
  @Column('text') phase: RemotePhase;
  @Column('text', { name: 'turn_id', nullable: true }) turnId: string | null;
  @Column('jsonb') capabilities: RemoteCapabilities;
  /** Never included in the public directory. Cleared with the current turn. */
  @Column('jsonb', { nullable: true }) activity: NonNullable<DeviceSession['activity']> | null;
  @Column('boolean') incomplete: boolean;
  @Column('timestamptz', { name: 'updated_at' }) updatedAt: Date;
  /** Persistent tombstone for this installation/native ID, even on a later lease. */
  @Column('timestamptz', { name: 'cleared_at', nullable: true }) clearedAt: Date | null;
}

@Entity('remote_turns')
@Index('uq_remote_turns_native', ['sessionId', 'runtimeId', 'turnId'], { unique: true })
@Index('idx_remote_turns_outcomes', ['sessionId', 'runtimeId', 'updatedAt', 'turnId'], {
  where: "phase IN ('completed','failed','interrupted')",
})
export class RemoteTurnRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteSessionRecord, { name: 'fk_remote_turns_session' })
  @Column('uuid', { name: 'session_id' })
  sessionId: string;
  @Column('text', { name: 'runtime_id' }) runtimeId: string;
  @Column('text', { name: 'turn_id' }) turnId: string;
  /** A terminal result requires explicit evidence from this runtime, even for an empty turn. */
  @Column('text') phase: RemotePhase | RemoteTurnOutcome['status'];
  @Column('timestamptz', { name: 'updated_at' }) updatedAt: Date;
}

@Entity('remote_messages')
@Index('uq_remote_messages_native', ['sessionId', 'messageId'], { unique: true })
@Index('idx_remote_messages_history', ['sessionId', 'sentAt', 'firstSeq', 'frameOffset'])
export class RemoteMessageRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteSessionRecord, { name: 'fk_remote_messages_session' })
  @Column('uuid', { name: 'session_id' })
  sessionId: string;
  @Column('text', { name: 'message_id' }) messageId: string;
  @Column('timestamptz', { name: 'sent_at' }) sentAt: Date;
  /** Stable tie breakers, unchanged by later streaming deltas. */
  @Column('bigint', { name: 'first_seq' }) firstSeq: string;
  @Column('smallint', { name: 'frame_offset' }) frameOffset: number;
  @Column('jsonb') message: RemoteMessage;
}

/** Copies have session-local wire IDs. Only generated private object keys reach MinIO. */
@Entity('remote_attachments')
@Index('uq_remote_attachments_scope', ['sessionId', 'attachmentId'], { unique: true })
@Index('idx_remote_attachments_command', ['sessionId', 'commandId'], {
  where: 'command_id IS NOT NULL',
})
@Index('idx_remote_attachments_expiry', ['expiresAt'], { where: 'descriptor IS NOT NULL' })
@Check('chk_remote_attachments_source', "source IN ('browser','device','fetch')")
@Check(
  'chk_remote_attachments_fetch',
  "source<>'fetch' OR (command_id IS NOT NULL AND command_id=attachment_id)",
)
export class RemoteAttachmentRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteSessionRecord, { name: 'fk_remote_attachments_session' })
  @Column('uuid', { name: 'session_id' })
  sessionId: string;
  @Column('uuid', { name: 'attachment_id' }) attachmentId: string;
  @Column('text') source: 'browser' | 'device' | 'fetch';
  /** Delivery is fenced to the runtime and native turn selected before the upload. */
  @Column('text', { name: 'runtime_id', nullable: true }) runtimeId: string | null;
  @Column('text', { name: 'turn_id', nullable: true }) turnId: string | null;
  @Column('uuid', { name: 'command_id', nullable: true }) commandId: string | null;
  @Column('text', { name: 'message_id', nullable: true }) messageId: string | null;
  /** A fetch reservation starts with the source reference. Null marks a retired copy. */
  @Column('jsonb', { nullable: true }) descriptor: RemoteAttachment | null;
  @Column('text', { name: 'object_key', nullable: true }) objectKey: string | null;
  @Column('text', { name: 'thumb_key', nullable: true }) thumbKey: string | null;
  /** Quota includes both variants. */
  @Column('integer', { name: 'size_bytes', default: 0 }) sizeBytes: number;
  @Column('varchar', { length: 64, nullable: true }) digest: string | null;
  @Column('timestamptz', { name: 'expires_at' }) expiresAt: Date;
}

@Entity('remote_session_events')
@Index('uq_remote_events_position', ['endpointId', 'seq'], { unique: true })
export class RemoteSessionEvent {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteEndpointRecord, { name: 'fk_remote_events_endpoint' })
  @Column('uuid', { name: 'endpoint_id' })
  endpointId: string;
  @Column('uuid', { name: 'stream_id' }) streamId: string;
  @Column('bigint') seq: string;
  /** Rolling replay detector; no duplicate copy of conversation text. */
  @Column('varchar', { length: 64 }) digest: string;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
}

@Entity('remote_commands')
@Index('uq_remote_commands_owner', ['ownerUserId', 'commandId'], { unique: true })
@Index('idx_remote_commands_session', ['endpointId', 'sessionId'])
@ForeignKey(() => RemoteEndpointRecord, ['ownerUserId', 'endpointId'], ['ownerUserId', 'id'], {
  name: 'fk_remote_commands_owner',
})
@ForeignKey(() => RemoteSessionRecord, ['endpointId', 'sessionId'], ['endpointId', 'id'], {
  name: 'fk_remote_commands_session',
})
@Check('chk_remote_command_target', "kind='create' OR session_id IS NOT NULL")
@Check(
  'chk_remote_command_state',
  "state IN ('pending','accepted','applied','queued','rejected','unknown')",
)
export class RemoteCommandRecord {
  /** Retain idempotency without ever dispatching the original request on a new installation. */
  @Column('boolean', { default: false }) retired: boolean;
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid', { name: 'owner_user_id' }) ownerUserId: string;
  @Column('uuid', { name: 'endpoint_id' }) endpointId: string;
  @Column('uuid', { name: 'command_id' }) commandId: string;
  @Column('uuid', { name: 'session_id', nullable: true }) sessionId: string | null;
  @Column('uuid', { name: 'lease_id' }) leaseId: string;
  /** Null for creation and legacy records. Never infer it from the current session on replay. */
  @Column('text', { name: 'runtime_id', nullable: true }) runtimeId: string | null;
  @Column('text') kind: RemoteAction['kind'];
  /** Compare canonical normalized requests without retaining submitted prose. */
  @Column('varchar', { length: 64 }) digest: string;
  @Column('jsonb', { name: 'creation_target', nullable: true }) creationTarget: Extract<
    RemoteAction,
    { kind: 'create' }
  > | null;
  @Column('text') state: RemoteCommandResult['state'];
  @Column('jsonb', { nullable: true }) result: RemoteCommandResult | null;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
  @Column('timestamptz', { name: 'expires_at' }) expiresAt: Date;
}

@Entity('remote_approvals')
@Index('uq_remote_approvals_native', ['sessionId', 'runtimeId', 'turnId', 'requestId'], {
  unique: true,
})
@Index('idx_remote_approvals_pending', ['sessionId'], { where: 'closed_at IS NULL' })
export class RemoteApprovalRecord {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteSessionRecord, { name: 'fk_remote_approvals_session' })
  @Column('uuid', { name: 'session_id' })
  sessionId: string;
  @Column('text', { name: 'runtime_id' }) runtimeId: string;
  @Column('text', { name: 'turn_id' }) turnId: string;
  @Column('text', { name: 'request_id' }) requestId: string;
  @Column('jsonb') request: RemoteApproval;
  /** Exclusive decision claim. An unknown native outcome never frees this for another click. */
  @Column('uuid', { name: 'command_id', nullable: true }) commandId: string | null;
  @Column('timestamptz', { name: 'closed_at', nullable: true }) closedAt: Date | null;
}
