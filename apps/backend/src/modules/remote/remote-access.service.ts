/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 人类一次性授权、设备显示名、设备凭据、连接租约和强制撤权。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.9、§12.18、§12.20、§12.34、§12.37
 * [关键不变量] 只向兑换方返回随机设备令牌，公开渠道与审计均不写凭据、路径或对话。
 *   工作区的可选新建权限随当前租约返回，不写入配对授权或 hello 快照。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import type {
  Credential,
  DiscoveryPolicy,
  EndpointUpdate,
  Pairing,
  RemoteEndpoint,
  RemoteWorkspace,
  RenameEndpoint,
} from '@agent-chamber/remote-protocol';
import { AuditAction } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import {
  addProjects,
  changePolicy,
  effectivePolicy,
  effectiveWorkspaces,
  initialDiscovery,
  type DiscoveryState,
} from './remote-discovery';
import { digest, RemoteStore, type Lease, type RemoteTransaction } from './remote.store';
import { RemoteSignals } from './remote.signals';
import { enrollOnHello, type DeviceProof } from './remote-identity';
import { checkInstallations } from './remote-recovery';
import { reconcileProjects, rotateScope } from './remote-collaboration.scope';

@Injectable()
export class RemoteAccessService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
  ) {}

  async issue(ownerId: string): Promise<Pairing> {
    const code = randomBytes(16).toString('base64url');
    const pairing = await this.store.transaction(async (tx) => {
      await tx.lockOwner(ownerId);
      await tx.rows('DELETE FROM remote_pairings WHERE expires_at<=clock_timestamp()');
      const [row] = await tx.rows<{ id: string; expires: Date }>(
        `INSERT INTO remote_pairings(owner_user_id,code_hash,expires_at)
        VALUES ($1,$2,clock_timestamp()+interval '5 minutes') RETURNING id,expires_at AS expires`,
        [ownerId, digest(code)],
      );
      return row;
    });
    await this.audit.log({
      actorId: ownerId,
      action: AuditAction.CREATE,
      entityType: 'remote_pairing',
      entityId: pairing.id,
    });
    return { code, expiresAt: pairing.expires.toISOString() };
  }

  async redeem(code: string, name: string): Promise<Credential> {
    const token = 'rh1_' + randomBytes(32).toString('base64url');
    const hash = digest(code);
    const { endpointId, ownerId } = await this.store.transaction(async (tx) => {
      const [owner] = await tx.rows(
        'SELECT owner_user_id AS id FROM remote_pairings WHERE code_hash=$1',
        [hash],
      );
      if (!owner) throw new UnauthorizedException('Invalid or expired pairing');
      await tx.lockOwner(owner.id);
      // Consume under the same owner lock as global revocation. Roll back the code on any insert failure.
      const [consumed] = await tx.rows(
        `DELETE FROM remote_pairings WHERE owner_user_id=$1 AND code_hash=$2
        AND expires_at>clock_timestamp() RETURNING id`,
        [owner.id, hash],
      );
      if (!consumed) throw new UnauthorizedException('Invalid or expired pairing');
      return { endpointId: await tx.createEndpoint(owner.id, name, token), ownerId: owner.id };
    });
    this.signals.refresh(ownerId, { endpointId });
    await this.audit.log({
      actorId: ownerId,
      action: AuditAction.CREATE,
      entityType: 'remote_endpoint',
      entityId: endpointId,
    });
    return { endpointId, token };
  }

  /** Authenticate before admitting any device frames. Hello rechecks this binding while taking the lock. */
  async authenticate(token: string, existingLease = false): Promise<Lease> {
    const [owner] = await this.store.transaction((tx) =>
      tx.rows<Omit<Lease, 'leaseId'> & { leaseId: string | null }>(
        `
      SELECT e.owner_user_id AS "ownerId", e.id AS "endpointId",e.lease_id AS "leaseId" FROM remote_endpoint_credentials c
      JOIN remote_endpoints e ON c.endpoint_id=e.id JOIN actors a ON a.id=e.owner_user_id
      WHERE c.token_hash=$1 AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()
      AND e.revoked_at IS NULL AND a.type='human' AND a.status='active' AND a.deleted_at IS NULL`,
        [digest(token)],
      ),
    );
    if (!owner || (existingLease && !owner.leaseId))
      throw new UnauthorizedException('Invalid device credential');
    return { ...owner, leaseId: existingLease ? owner.leaseId! : randomUUID() };
  }

  async hello(
    lease: Lease,
    token: string,
    workspaces: RemoteWorkspace[],
    capable = false,
    proof?: DeviceProof,
  ): Promise<DiscoveryPolicy | undefined> {
    return this.store.transaction(async (tx) => {
      await tx.lockEndpoint(lease.ownerId, lease.endpointId);
      const [row] = await tx.rows<{
        discovery: DiscoveryState | null;
        approved: RemoteWorkspace[] | null;
      }>('SELECT discovery,approved_workspaces AS approved FROM remote_endpoints WHERE id=$1', [
        lease.endpointId,
      ]);
      if (row.discovery && !capable) throw new ConflictException('Upgrade Connector');
      // Compare the immutable installation grants, never the filtered or dynamically learned list.
      const expected = row.discovery?.initial ?? row.approved;
      if (expected && !isDeepStrictEqual(expected, workspaces))
        throw new UnauthorizedException('Invalid device credential');
      const state = row.discovery ?? (capable ? initialDiscovery(workspaces) : null);
      if (!row.discovery) {
        if (state) {
          await this.project(tx, lease.endpointId, state);
          if (!expected) await this.withdraw(tx, lease.endpointId);
        } else {
          await tx.rows('UPDATE remote_endpoints SET workspaces=$2 WHERE id=$1', [
            lease.endpointId,
            JSON.stringify(workspaces),
          ]);
          if (!expected) await this.withdraw(tx, lease.endpointId);
        }
      }
      await tx.rows(
        'UPDATE remote_endpoints SET lease_id=$2,last_seen_at=clock_timestamp() WHERE id=$1',
        [lease.endpointId, lease.leaseId],
      );
      await tx.refreshCredential(lease.endpointId, token);
      if (proof) await enrollOnHello(tx, lease, token, proof);
      return state ? effectivePolicy(state) : undefined;
    });
  }

  /** Keep the existing database approval check and all consumers on the same effective projection. */
  private async project(tx: RemoteTransaction, id: string, state: DiscoveryState): Promise<void> {
    await tx.rows(
      'UPDATE remote_endpoints SET discovery=$2, workspaces=$3, approved_workspaces=$3 WHERE id=$1',
      [id, state, JSON.stringify(effectiveWorkspaces(state))],
    );
  }

  /** A removed workspace permanently loses its Agent grants. A native call already dispatched
   * may have run, so close pending commands as unknown without trying to stop or replay them. */
  private async withdraw(tx: RemoteTransaction, id: string): Promise<void> {
    await rotateScope(tx, id);
    await tx.rows(
      `DELETE FROM remote_session_bindings b USING remote_sessions s,remote_endpoints e
      WHERE e.id=$1 AND b.endpoint_id=e.id AND s.id=b.session_id AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(e.workspaces) w
        WHERE w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id)`,
      [id],
    );
    await tx.rows(
      `UPDATE remote_commands c SET state='unknown' FROM remote_endpoints e
      WHERE e.id=$1 AND c.endpoint_id=e.id AND c.state='pending' AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(e.workspaces) w
        LEFT JOIN remote_sessions s ON s.id=c.session_id AND s.endpoint_id=e.id
        WHERE w->>'installationId'=COALESCE(s.installation_id,c.creation_target->>'installationId')
        AND w->>'workspaceId'=COALESCE(s.workspace_id,c.creation_target->>'workspaceId'))`,
      [id],
    );
  }

  /** The endpoint row is already locked by hello, renew or owner update. Keep the (possibly large)
   * settings catalog out of normal heartbeats, command checks and session updates. */
  private async discovery(tx: RemoteTransaction, id: string): Promise<DiscoveryState | null> {
    const [row] = await tx.rows<{ discovery: DiscoveryState | null }>(
      'SELECT discovery FROM remote_endpoints WHERE id=$1',
      [id],
    );
    return row.discovery;
  }

  async catalog(lease: Lease, workspaces: RemoteWorkspace[]): Promise<void> {
    const changed = await this.store.transaction(async (tx) => {
      await tx.renew(lease);
      const current = await this.discovery(tx, lease.endpointId);
      const next = addProjects(current, workspaces);
      if (next === current) return false;
      await checkInstallations(tx, lease.endpointId, workspaces);
      if (current) await reconcileProjects(tx, lease.endpointId, current.catalog, next.catalog);
      await this.project(tx, lease.endpointId, next);
      return true;
    });
    if (changed) this.signals.refresh(lease.ownerId, { endpointId: lease.endpointId });
  }

  /** Display names are independent of discovery and leases, including on offline or legacy devices. */
  async rename(
    ownerId: string,
    endpointId: string,
    { name, expectedName }: RenameEndpoint,
  ): Promise<Pick<RemoteEndpoint, 'id' | 'name'>> {
    const changed = await this.store.transaction(async (tx) => {
      await tx.lockOwner(ownerId);
      await tx.lockEndpoint(ownerId, endpointId);
      const [current] = await tx.rows<{ name: string }>(
        'SELECT name FROM remote_endpoints WHERE id=$1',
        [endpointId],
      );
      // A retry after a lost response is a no-op, even if its original precondition is now stale.
      if (current.name === name) return false;
      if (current.name !== expectedName)
        throw new ConflictException('Remote endpoint name changed');
      await tx.rows('UPDATE remote_endpoints SET name=$2 WHERE id=$1', [endpointId, name]);
      return true;
    });
    if (changed) {
      this.signals.refresh(ownerId, { endpointId });
      await this.audit.log({
        actorId: ownerId,
        action: AuditAction.UPDATE,
        entityType: 'remote_endpoint',
        entityId: endpointId,
        newData: { renamed: true },
      });
    }
    return { id: endpointId, name };
  }

  async configure(
    ownerId: string,
    endpointId: string,
    request: DiscoveryPolicy,
    claudeAware = false,
  ): Promise<{ revision: number }> {
    const { policy, leaseId } = await this.store.transaction(async (tx) => {
      await tx.lockOwner(ownerId);
      const { leaseId } = await tx.lockEndpoint(ownerId, endpointId);
      const state = changePolicy(await this.discovery(tx, endpointId), request, claudeAware);
      await this.project(tx, endpointId, state);
      await this.withdraw(tx, endpointId);
      await tx.rows('UPDATE remote_endpoints SET lease_id=NULL WHERE id=$1', [endpointId]);
      return { policy: state.policy, leaseId };
    });
    this.signals.scopeChanged(ownerId, endpointId, leaseId);
    await this.audit.log({
      actorId: ownerId,
      action: AuditAction.UPDATE,
      entityType: 'remote_endpoint',
      entityId: endpointId,
      newData: {
        mode: policy.mode,
        revision: policy.revision,
        excludedHarnessCount: policy.excludedHarnesses.length,
        excludedProjectCount: policy.excludedProjects.length,
      },
    });
    return { revision: policy.revision };
  }

  async endpoints(ownerId: string): Promise<RemoteEndpoint[]> {
    const rows = await this.store.transaction((tx) =>
      tx.rows<
        Omit<RemoteEndpoint, 'online' | 'lastSeenAt' | 'discovery' | 'connectorUpdate'> & {
          connectorUpdate: EndpointUpdate | null;
          discovery: DiscoveryState | null;
          leaseId: string | null;
          lastSeenAt: Date | null;
        }
      >(
        `
      SELECT e.id,e.name,e.workspaces,e.discovery,e.last_seen_at AS "lastSeenAt",
        e.connector_update AS "connectorUpdate",
        CASE WHEN e.last_seen_at>clock_timestamp()-interval '60 seconds' AND
          EXISTS (SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
            AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()) THEN e.lease_id END AS "leaseId"
      FROM remote_endpoints e WHERE e.owner_user_id=$1 AND e.revoked_at IS NULL ORDER BY e.created_at,e.id`,
        [ownerId],
      ),
    );
    return rows.map(({ leaseId, lastSeenAt, discovery, connectorUpdate, ...endpoint }) => ({
      ...endpoint,
      ...(connectorUpdate && {
        connectorUpdate: {
          ...connectorUpdate,
          latest: this.signals.latestRelease(connectorUpdate.channel),
        },
      }),
      ...(discovery && {
        discovery: {
          ...effectivePolicy(discovery),
          catalog: discovery.catalog,
          hasSelection: discovery.initial.length > 0,
        },
      }),
      workspaces: endpoint.workspaces.map((workspace) =>
        this.signals.projectWorkspace(endpoint.id, leaseId, workspace),
      ),
      online: this.signals.online(endpoint.id, leaseId),
      lastSeenAt: lastSeenAt?.toISOString() ?? null,
    }));
  }

  /** Revoke access, never send a native stop. Delete unused codes as part of the global switch. */
  async revoke(ownerId: string, endpointId?: string): Promise<{ revoked: true }> {
    const changed = await this.store.transaction(async (tx) => {
      await tx.lockOwner(ownerId);
      // Lock order matches claim: owner, authorization, endpoint. Invalidate any replay receipt too.
      await tx.rows(
        'DELETE FROM remote_authorizations WHERE owner_user_id=$1 AND ($2::uuid IS NULL OR endpoint_id=$2)',
        [ownerId, endpointId ?? null],
      );
      if (endpointId) await tx.lockEndpoint(ownerId, endpointId);
      else await tx.rows('DELETE FROM remote_pairings WHERE owner_user_id=$1', [ownerId]);
      const rows = await tx.rows(
        `UPDATE remote_endpoints SET revoked_at=clock_timestamp(),lease_id=NULL
        WHERE owner_user_id=$1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id=$2) RETURNING id`,
        [ownerId, endpointId ?? null],
      );
      if (rows.length) {
        await tx.rows('DELETE FROM remote_session_bindings WHERE endpoint_id=ANY($1::uuid[])', [
          rows.map((r) => r.id),
        ]);
        await tx.rows(
          `UPDATE remote_endpoint_credentials SET revoked_at=clock_timestamp()
        WHERE endpoint_id=ANY($1::uuid[]) AND revoked_at IS NULL`,
          [rows.map((r) => r.id)],
        );
        // A disconnect does not prove whether the original native call ran. Never replay it.
        await tx.rows(
          `UPDATE remote_commands SET state='unknown' WHERE endpoint_id=ANY($1::uuid[]) AND state='pending'`,
          [rows.map((r) => r.id)],
        );
      }
      return rows;
    });
    this.signals.revoke(ownerId, endpointId);
    for (const row of changed)
      await this.audit.log({
        actorId: ownerId,
        action: AuditAction.UPDATE,
        entityType: 'remote_endpoint',
        entityId: row.id,
        newData: { revoked: true },
      });
    return { revoked: true };
  }
}
