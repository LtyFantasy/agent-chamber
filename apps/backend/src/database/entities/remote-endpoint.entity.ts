/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 配对、授权申请、设备及验证材料，与 AddRemoteEndpoints 和 AddRemoteAuthorizations 对应。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.9、§12.18、§12.34、§12.37、§12.42
 * [关键不变量] 用户是授权根；leaseId 和 streamId 不能互换。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  initialCollaboration,
  type RemoteWorkspace,
  type CollaborationPolicy,
  type EndpointUpdate,
} from '@agent-chamber/remote-protocol';
import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  Generated,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from './user.entity';

@Entity('remote_pairings')
@Index('uq_remote_pairings_hash', ['codeHash'], { unique: true })
@Index('idx_remote_pairings_owner', ['ownerUserId'])
@Index('idx_remote_pairings_expiry', ['expiresAt'])
export class RemotePairing {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => User, { name: 'fk_remote_pairings_owner' })
  @Column('uuid', { name: 'owner_user_id' })
  ownerUserId: string;
  @Column('varchar', { name: 'code_hash', length: 64, select: false }) codeHash: string;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
  @Column('timestamptz', { name: 'expires_at' }) expiresAt: Date;
}

@Entity('remote_endpoints')
@Index('uq_remote_owner_identity', ['ownerUserId', 'identityKey'], {
  unique: true,
  where: 'identity_key IS NOT NULL AND revoked_at IS NULL',
})
@Index('idx_remote_endpoints_owner', ['ownerUserId', 'revokedAt'])
@Index('uq_remote_endpoints_owner_id', ['ownerUserId', 'id'], { unique: true })
@Check(
  'chk_remote_endpoint_approval',
  'approved_workspaces IS NULL OR approved_workspaces = workspaces',
)
@Check(
  'chk_remote_endpoint_cursor',
  'ack_through >= 0 AND (stream_id IS NOT NULL OR ack_through = 0)',
)
@Check('chk_remote_connector_update', "jsonb_typeof(connector_update) = 'object'")
export class RemoteEndpointRecord {
  /** Only the owner directory reads this device's most recent report. Cleared on replacement. */
  @Column('jsonb', { name: 'connector_update', nullable: true, select: false })
  connectorUpdate: Omit<EndpointUpdate, 'latest'> | null;
  /** Public identity for this API origin. Never expose it in directory responses. */
  @Column('varchar', { name: 'identity_key', length: 43, nullable: true, select: false })
  identityKey: string | null;
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => User, { name: 'fk_remote_endpoints_owner' })
  @Column('uuid', { name: 'owner_user_id' })
  ownerUserId: string;
  @Column('varchar', { length: 96 }) name: string;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
  @Column('timestamptz', { name: 'last_seen_at', nullable: true }) lastSeenAt: Date | null;
  @Column('timestamptz', { name: 'revoked_at', nullable: true }) revokedAt: Date | null;
  /** Random fencing token for one socket. Last seen alone never grants control. */
  @Column('uuid', { name: 'lease_id', nullable: true }) leaseId: string | null;
  @Column('uuid', { name: 'stream_id', nullable: true }) streamId: string | null;
  @Column('bigint', { name: 'ack_through', default: 0 }) ackThrough: string;
  /** Only installations and workspaces explicitly advertised by the current device. */
  @Column('jsonb', { default: [] }) workspaces: RemoteWorkspace[];
  /** RH-21. Read access for the same owner's Agents, separate from human discovery. */
  @Column('jsonb', { select: false, default: initialCollaboration() })
  collaboration: Omit<CollaborationPolicy, 'version'>;
  @Generated('uuid')
  @Column('uuid', { name: 'collaboration_version' })
  collaborationVersion: string;
  /** Owner policy, pinned initial consent and discovered catalog. Never an access check. */
  @Column('jsonb', { nullable: true, select: false }) discovery: Record<string, unknown> | null;
  /** Mirrors effective access for negotiated devices. Legacy pairings may have no approved list. */
  @Column('jsonb', { name: 'approved_workspaces', nullable: true, select: false })
  approvedWorkspaces: RemoteWorkspace[] | null;
}

/** Tombstones isolate old native installations, including those with no session rows. */
@Entity('remote_retired_installations')
export class RemoteRetiredInstallation {
  @ForeignKey(() => RemoteEndpointRecord, {
    name: 'remote_retired_installations_endpoint_id_fkey',
    onDelete: 'CASCADE',
  })
  @PrimaryColumn('uuid', { name: 'endpoint_id' })
  endpointId: string;
  @PrimaryColumn('text', { name: 'installation_id' })
  installationId: string;
}

@Entity('remote_authorizations')
@Check(
  'chk_remote_collaboration_choice',
  "enable_collaboration IS NULL OR status IN ('approved','claimed')",
)
@Check(
  'chk_remote_create_another',
  "NOT create_another OR (identity_key IS NOT NULL AND status IN ('approved','claimed') AND replacement_revision IS NULL)",
)
@Check(
  'chk_remote_replacement',
  `replacement_revision IS NULL OR
          (identity_key IS NOT NULL AND status IN ('approved','claimed') AND endpoint_id IS NOT NULL)`,
)
@Index('uq_remote_authorizations_link', ['linkHash'], { unique: true })
@Index('uq_remote_authorizations_code', ['userCode'], { unique: true })
@Index('uq_remote_authorizations_device', ['deviceCodeHash'], { unique: true })
@Index('idx_remote_authorizations_owner', ['ownerUserId', 'endpointId'])
@Index('idx_remote_authorizations_expiry', ['expiresAt'])
@ForeignKey(() => RemoteEndpointRecord, ['ownerUserId', 'endpointId'], ['ownerUserId', 'id'], {
  name: 'fk_remote_authorizations_endpoint',
})
@Check(
  'chk_remote_authorization_state',
  `((status='pending' AND owner_user_id IS NULL)
      OR (status IN ('approved','denied','claimed') AND owner_user_id IS NOT NULL))
    AND (approval_id IS NOT NULL) = (status IN ('approved','claimed'))
    AND (endpoint_id IS NOT NULL) = (status='claimed' OR (status='approved' AND replacement_revision IS NOT NULL))
    AND (NOT confirm_on_device OR approval_id IS NOT NULL)`,
)
export class RemoteAuthorization {
  /** Only a successful human preview discloses this decision target. */
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar', { name: 'link_hash', length: 64, select: false }) linkHash: string;
  /** Displayed to both sides as a cross-check. Not a device claim secret. */
  @Column('varchar', { name: 'user_code', length: 6, select: false }) userCode: string;
  @Column('varchar', { name: 'device_code_hash', length: 64, select: false })
  deviceCodeHash: string;
  @Column('varchar', { length: 96 }) name: string;
  @Column('jsonb') workspaces: RemoteWorkspace[];
  /** Null means a fixed, nonempty set of workspaces. */
  @Column('jsonb', { nullable: true, select: false }) discovery: Record<string, unknown> | null;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
  @Column('timestamptz', { name: 'expires_at' }) expiresAt: Date;
  @Column('text', { default: 'pending' }) status: 'pending' | 'approved' | 'denied' | 'claimed';
  /** Preview does not bind the account. Only an atomic decision does. */
  @ForeignKey(() => User, { name: 'fk_remote_authorizations_owner' })
  @Column('uuid', { name: 'owner_user_id', nullable: true })
  ownerUserId: string | null;
  @Column('uuid', { name: 'approval_id', nullable: true, select: false }) approvalId: string | null;
  @Column('boolean', { name: 'confirm_on_device', default: false }) confirmOnDevice: boolean;
  /** New enrollments must prove possession of the same key at redemption. */
  @Column('varchar', { name: 'identity_key', length: 43, nullable: true, select: false })
  identityKey: string | null;
  /** Pins a replacement to the version the owner reviewed. */
  @Column('varchar', { name: 'replacement_revision', length: 64, nullable: true, select: false })
  replacementRevision: string | null;
  /** Consent for this one signed request to register a separate, similarly named device. */
  @Column('boolean', { name: 'create_another', default: false, select: false })
  createAnother: boolean;
  /** RH-38. Only the owner's approval can set this. A legacy recovery stays paused. */
  @Column('boolean', { name: 'enable_collaboration', nullable: true, select: false })
  enableCollaboration: boolean | null;
  /** Approved replacement target, or a completed claim receipt until request expiry. */
  @Column('uuid', { name: 'endpoint_id', nullable: true }) endpointId: string | null;
}

@Entity('remote_endpoint_credentials')
@Index('uq_remote_credentials_hash', ['tokenHash'], { unique: true })
@Index('uq_remote_credentials_current', ['endpointId'], {
  unique: true,
  where: 'revoked_at IS NULL',
})
export class RemoteEndpointCredential {
  @PrimaryGeneratedColumn('uuid') id: string;
  @ForeignKey(() => RemoteEndpointRecord, { name: 'fk_remote_credentials_endpoint' })
  @Column('uuid', { name: 'endpoint_id' })
  endpointId: string;
  @Column('varchar', { name: 'token_hash', length: 64, select: false }) tokenHash: string;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
  @Column('timestamptz', { name: 'expires_at' }) expiresAt: Date;
  @Column('timestamptz', { name: 'revoked_at', nullable: true }) revokedAt: Date | null;
}
