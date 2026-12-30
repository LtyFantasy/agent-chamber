/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 专用 PG 事务与端点授权锁。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.9、§12.18、§12.34、§12.37、§12.42、§12.45、§12.46、§12.48
 * [关键不变量] 数据库日志不得包含正文；所有设备写入和控制派发都在同一端点行上串行化。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  ConflictException,
  Injectable,
  HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { createHash } from 'node:crypto';
import { initialDiscovery } from './remote-discovery';
import {
  initialCollaboration,
  type AuthorizationPreview,
  type ConnectorChannel,
  type ConnectorReport,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';

/** Random pairing and device secrets never go to pg or the ORM in plaintext. */
export function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Only the parameterized pg client of this QueryRunner. Never use a second pool under a lock. */
interface PgConnection {
  query<T>(sql: string, values: unknown[]): Promise<{ rows: T[] }>;
}

export interface Lease {
  /** Negotiated together with discovery and read-only history on this connection. */
  antigravity?: boolean;
  /** RH-57. Only this lease may advertise original-session input. */
  antigravityInput?: boolean;
  /** RH-65. Kept separate so file-only devices retain their existing contract. */
  antigravityMedia?: boolean;
  ownerId: string;
  endpointId: string;
  leaseId: string;
}

export interface LockedEndpoint {
  leaseId: string | null;
  workspaces: RemoteWorkspace[];
  streamId: string | null;
  ackThrough: string;
  live: boolean;
}

/** Remote is PostgreSQL-only. TypeORM's development logger prints bind values, including chat text.
 * Use the same transaction and pool, without logging parameters or driver error details. */
export class RemoteTransaction {
  constructor(private readonly connection: PgConnection) {}

  async rows<T = { id: string }>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await this.connection.query<T>(sql, values)).rows;
  }

  /** Serialize pairing and "revoke all" even when the owner has no endpoints yet. */
  async lockOwner(ownerId: string): Promise<void> {
    const [actor] = await this.rows(
      `SELECT id FROM actors WHERE id=$1 AND type='human'
      AND status='active' AND deleted_at IS NULL FOR UPDATE`,
      [ownerId],
    );
    if (!actor) throw new UnauthorizedException('Inactive remote owner');
  }

  /** Owner locked. A duplicate device token must roll back both the new endpoint and the claim. */
  async createEndpoint(
    ownerId: string,
    name: string,
    token: string,
    approved: RemoteWorkspace[],
    discovery?: AuthorizationPreview['discovery'] | null,
    enableCollaboration = true,
  ): Promise<string> {
    const [endpoint] = await this.rows(
      `INSERT INTO remote_endpoints(owner_user_id,name,workspaces,approved_workspaces,discovery,collaboration)
        VALUES ($1,$2,$3::jsonb,$3,$4,$5) RETURNING id`,
      [
        ownerId,
        name,
        JSON.stringify(approved),
        discovery ? initialDiscovery([], discovery) : null,
        initialCollaboration(enableCollaboration),
      ],
    );
    await this.issueCredential(endpoint.id, token);
    return endpoint.id;
  }

  /** Both a first claim and an owner-approved replacement start the same renewal period. */
  async issueCredential(endpointId: string, token: string): Promise<void> {
    const [credential] = await this.rows(
      `INSERT INTO remote_endpoint_credentials(endpoint_id,token_hash,expires_at)
        VALUES ($1,$2,clock_timestamp()+interval '90 days')
        ON CONFLICT (token_hash) DO NOTHING RETURNING id`,
      [endpointId, digest(token)],
    );
    if (!credential) throw new ConflictException('Device credential unavailable');
  }

  /** Only hello and authenticated ping reach here, under the same endpoint lock as revoke.
   * Keep the current token valid for older clients. Avoid a credential write on ordinary pings. */
  async refreshCredential(endpointId: string, token: string): Promise<void> {
    const [credential] = await this.rows<{ id: string; due: boolean }>(
      `SELECT id, expires_at<=clock_timestamp()+interval '30 days' AS due
       FROM remote_endpoint_credentials WHERE endpoint_id=$1 AND token_hash=$2
       AND revoked_at IS NULL AND expires_at>clock_timestamp()`,
      [endpointId, digest(token)],
    );
    if (!credential) throw new UnauthorizedException('Invalid device credential');
    if (credential.due) {
      const [extended] = await this.rows(
        `UPDATE remote_endpoint_credentials SET expires_at=clock_timestamp()+interval '90 days'
         WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,
        [credential.id],
      );
      if (!extended) throw new UnauthorizedException('Invalid device credential');
    }
  }

  /** All mutations take this lock before session/command rows. A revoked endpoint is invisible. */
  async lockEndpoint(ownerId: string, endpointId: string): Promise<LockedEndpoint> {
    const [row] = await this.rows<LockedEndpoint>(
      `SELECT e.lease_id AS "leaseId", e.workspaces,
      e.stream_id AS "streamId", e.ack_through AS "ackThrough",
      (e.last_seen_at > clock_timestamp() - interval '60 seconds' AND EXISTS (
        SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
        AND c.revoked_at IS NULL AND c.expires_at > clock_timestamp()
      )) IS TRUE AS live
      FROM remote_endpoints e JOIN actors a ON a.id=e.owner_user_id
      WHERE e.owner_user_id=$1 AND e.id=$2 AND e.revoked_at IS NULL
        AND a.type='human' AND a.status='active' AND a.deleted_at IS NULL FOR UPDATE OF e`,
      [ownerId, endpointId],
    );
    if (!row) throw new NotFoundException('Remote endpoint not found');
    return row;
  }

  /** RH-32. Called only after renew in the same transaction. Do not rewrite identical reports
   * or wake dashboard subscribers on ordinary heartbeats. The server owns the timestamp. */
  async reportConnector(
    lease: Lease,
    channel: ConnectorChannel,
    report: ConnectorReport,
  ): Promise<boolean> {
    const rows = await this.rows(
      `UPDATE remote_endpoints
          SET connector_update=$4::jsonb || jsonb_build_object('reportedAt',clock_timestamp())
        WHERE id=$1 AND owner_user_id=$2 AND lease_id=$3 AND revoked_at IS NULL
          AND (connector_update - 'reportedAt') IS DISTINCT FROM $4::jsonb
        RETURNING id`,
      [lease.endpointId, lease.ownerId, lease.leaseId, JSON.stringify({ ...report, channel })],
    );
    return rows.length > 0;
  }

  /** An expired lease cannot be revived with a late ping. */
  async renew(lease: Lease, pingToken?: string): Promise<LockedEndpoint> {
    const row = await this.lockEndpoint(lease.ownerId, lease.endpointId);
    // A replaced or timed-out lease requires another handshake. It is not a revoked credential.
    if (!row.live || row.leaseId !== lease.leaseId)
      throw new ConflictException('Stale remote lease');
    // Recheck after lock waits. Update/receipt traffic extends the lease only.
    const [heartbeat] = await this.rows(
      `UPDATE remote_endpoints SET last_seen_at=clock_timestamp()
        WHERE id=$1 AND lease_id=$2 AND last_seen_at>clock_timestamp()-interval '60 seconds'
        RETURNING id`,
      [lease.endpointId, lease.leaseId],
    );
    if (!heartbeat) throw new ConflictException('Stale remote lease');
    if (pingToken !== undefined) await this.refreshCredential(lease.endpointId, pingToken);
    return row;
  }
}

@Injectable()
export class RemoteStore {
  private readonly logger = new Logger(RemoteStore.name);
  constructor(private readonly db: DataSource) {}

  async transaction<T>(run: (tx: RemoteTransaction) => Promise<T>): Promise<T> {
    const runner = this.db.createQueryRunner();
    try {
      const connection: PgConnection = await runner.connect();
      await runner.startTransaction();
      const result = await run(new RemoteTransaction(connection));
      await runner.commitTransaction();
      return result;
    } catch (err) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      if (err instanceof HttpException) throw err;
      // pg.detail can echo a full private row. Keep only the SQLSTATE for diagnosis.
      const code = (err as { code?: unknown })?.code;
      this.logger.error(
        `Remote transaction failed (${typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? code : 'unknown'})`,
      );
      throw new InternalServerErrorException('Remote transaction failed');
    } finally {
      await runner.release();
    }
  }
}
