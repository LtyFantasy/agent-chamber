/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 持久传输租约、当前权限和原子阶段凭证。
 * [代码职责] 短事务 claim/heartbeat；同 manager 的 job -> item -> business/receipt。
 * [权威文档] 线上 Agent Chamber docs/modules/docspace-transfer.md；plans/docspace-unified-zip.md v1.1。
 * [关键不变量] 过期 running 行优先且被锁时不得另领任务；PG clock；失主不可提交或覆盖。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { createHash, randomUUID } from 'crypto';
import {
  ActorType,
  ErrorCode,
  UserRole,
  Visibility,
  DocSpaceMemberRole,
  DocSpaceTransferKind,
  DocSpaceTransferPhase,
} from '@agent-chamber/shared';
import { DocSpaceTransfer } from '../../../database/entities/doc-space-transfer.entity';
import { DocSpaceTransferItem } from '../../../database/entities/doc-space-transfer-item.entity';
import { DocSpace } from '../../../database/entities/doc-space.entity';
import { UnifiedActor } from '../../../common/types/actor.types';

/** Item failure vocabulary is local to the persistence receipt ledger. */
const ITEM_FAILED = 'failed';

/** Ownership receipt; tokens are private and never included in public job summaries. */
export interface DocTransferLease {
  /** Durable job identity. */
  jobId: string;
  /** Stable disk identity. */
  storageOwner: string;
  /** Rotated on every claim/recovery. */
  token: string;
}

/** Rehydrate current identity and evaluate the existing autonomous DocSpace policy on one connection. */
export async function assertTransferAccess(
  manager: EntityManager,
  spaceId: string,
  actorId: string,
  action: 'read' | 'write' | 'overwrite',
): Promise<{ actor: UnifiedActor; space: DocSpace }> {
  const rows = await manager.query(
    `SELECT a.id,a.type,u.role,g.owner_id FROM actors a
     LEFT JOIN users u ON u.id=a.id LEFT JOIN agents g ON g.id=a.id
     WHERE a.id=$1 AND a.deleted_at IS NULL AND a.status='active'
       AND ((a.type='human' AND u.id IS NOT NULL) OR (a.type='agent' AND g.id IS NOT NULL))`,
    [actorId],
  );
  const current = rows[0];
  if (!current)
    throw new ForbiddenException({
      code: ErrorCode.PERMISSION_DENIED,
      message: 'Transfer requester is no longer active',
    });
  const actor: UnifiedActor = {
    id: current.id,
    type: current.type,
    role: current.role ?? undefined,
    ownerId: current.owner_id ?? undefined,
  };
  const space = await manager.getRepository(DocSpace).findOne({ where: { id: spaceId } });
  if (!space)
    throw new NotFoundException({
      code: ErrorCode.DOC_SPACE_NOT_FOUND,
      message: 'Doc space not found',
    });
  let allowed = actor.role === UserRole.ADMIN || space.creatorId === actorId;
  if (
    !allowed &&
    action === 'read' &&
    (space.settings?.visibility ?? Visibility.OPEN) === Visibility.OPEN
  )
    allowed = true;
  if (!allowed && action !== 'overwrite') {
    const members = await manager.query(
      'SELECT role FROM doc_space_members WHERE space_id=$1 AND actor_id=$2',
      [spaceId, actorId],
    );
    allowed = members.some(
      (member: { role: string }) => action === 'read' || member.role === DocSpaceMemberRole.EDITOR,
    );
  }
  if (!allowed && actor.type === ActorType.HUMAN) {
    // Owner-proxy intentionally includes deleted creator agents, matching OwnerProxyService.
    allowed =
      (
        await manager.query('SELECT id FROM agents WHERE id=$1 AND owner_id=$2', [
          space.creatorId,
          actorId,
        ])
      ).length > 0;
  }
  if (!allowed)
    throw new ForbiddenException({
      code: ErrorCode.PERMISSION_DENIED,
      message:
        action === 'overwrite'
          ? 'Space metadata overwrite requires creator permission'
          : 'Current DocSpace permission does not allow this transfer',
    });
  return { actor, space };
}

/** Stable legacy idempotency key; attempts and lease tokens never affect business identity. */
export function transferIdempotencyKey(
  spaceId: string,
  jobId: string,
  phase: string,
  itemKey: string,
): string {
  return (
    'dt:' +
    createHash('sha256')
      .update(JSON.stringify([spaceId, jobId, phase, itemKey]))
      .digest('hex')
      .slice(0, 61)
  );
}

@Injectable()
export class DocTransferPersistenceService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Create/replay a stable actor/client intent. Unique races are resolved only after rollback. */
  async create(input: {
    spaceId: string;
    actorId: string;
    kind: DocSpaceTransferKind;
    clientRequestId: string;
    requestFingerprint: string;
    storageOwner: string;
    expiresAt: Date;
    parameters?: Record<string, unknown>;
  }): Promise<DocSpaceTransfer> {
    // Replayed submission still needs current identity/resource access.
    await this.dataSource.transaction((manager) =>
      assertTransferAccess(
        manager,
        input.spaceId,
        input.actorId,
        input.kind === 'export' ? 'read' : 'write',
      ),
    );
    const repo = this.dataSource.getRepository(DocSpaceTransfer);
    const replay = async () => {
      const found = await repo.findOne({
        where: { actorId: input.actorId, clientRequestId: input.clientRequestId },
      });
      if (
        found &&
        (found.requestFingerprint !== input.requestFingerprint ||
          found.spaceId !== input.spaceId ||
          found.kind !== input.kind)
      )
        throw new ConflictException(
          'Transfer clientRequestId was already used for a different intent',
        );
      return found;
    };
    const existing = await replay();
    if (existing) return existing;
    try {
      return await this.dataSource.transaction(async (manager) => {
        await assertTransferAccess(
          manager,
          input.spaceId,
          input.actorId,
          input.kind === 'export' ? 'read' : 'write',
        );
        return manager.save(
          DocSpaceTransfer,
          manager.create(DocSpaceTransfer, {
            ...input,
            status: input.kind === 'export' ? 'queued' : 'uploading',
            phase: input.kind === 'export' ? 'snapshot' : 'upload',
            counters: {
              totalItems: 0,
              succeededItems: 0,
              failedItems: 0,
              uploadedBytes: 0,
              processedBytes: 0,
            },
          }),
        );
      });
    } catch (error) {
      if ((error as { constraint?: string }).constraint === 'uq_doc_transfer_actor_client') {
        const found = await replay();
        if (found) return found;
      }
      throw error;
    }
  }

  /** Claim exactly one disk-owned job, recovering its expired running row before any queued work. */
  async claim(storageOwner: string, leaseMilliseconds = 60_000): Promise<DocSpaceTransfer | null> {
    this.checkLeaseDuration(leaseMilliseconds);
    try {
      return await this.dataSource.transaction(async (manager) => {
        // Fixed namespace; collisions only serialize claims, never confer ownership.
        const [gate] = await manager.query(
          'SELECT pg_try_advisory_xact_lock(1146377298, hashtext($1)) AS locked',
          [storageOwner],
        );
        if (!gate.locked) return null;
        const [running] = await manager.query(
          "SELECT id,lease_expires_at > clock_timestamp() AS live FROM doc_space_transfers WHERE storage_owner=$1 AND status='running'",
          [storageOwner],
        );
        if (running?.live) return null;
        let selected: Array<{ id: string }>;
        if (running) {
          // Do not SKIP the expired parent and start another job while it is still being mutated.
          selected = await manager.query(
            "SELECT id FROM doc_space_transfers WHERE id=$1 AND status='running' AND lease_expires_at <= clock_timestamp() FOR UPDATE SKIP LOCKED",
            [running.id],
          );
          if (!selected.length) return null;
        } else {
          selected = await manager.query(
            `SELECT j.id FROM doc_space_transfers j WHERE j.storage_owner=$1 AND j.status='queued'
            AND j.expires_at > clock_timestamp()
            AND (j.kind <> 'import' OR NOT EXISTS (SELECT 1 FROM doc_space_transfers r WHERE r.space_id=j.space_id AND r.kind='import' AND r.status='running'))
            ORDER BY j.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
            [storageOwner],
          );
          if (!selected.length) return null;
        }
        const job = await manager.findOneByOrFail(DocSpaceTransfer, { id: selected[0].id });
        try {
          await assertTransferAccess(
            manager,
            job.spaceId,
            job.actorId,
            job.kind === 'export' ? 'read' : 'write',
          );
        } catch (error) {
          if (!(error instanceof ForbiddenException || error instanceof NotFoundException))
            throw error;
          await manager.update(DocSpaceTransfer, job.id, {
            status: 'failed',
            ownerToken: null,
            leaseExpiresAt: null,
            error: {
              code: 'permission_revoked',
              message: 'Current requester or space permission was revoked',
              retryable: false,
            },
          });
          return null;
        }
        await manager.query(
          `UPDATE doc_space_transfers SET status='running',owner_token=$2,lease_expires_at=clock_timestamp()+$3*interval '1 millisecond',attempt=attempt+1,updated_at=clock_timestamp() WHERE id=$1`,
          [job.id, randomUUID(), leaseMilliseconds],
        );
        return manager.findOneByOrFail(DocSpaceTransfer, { id: job.id });
      });
    } catch (error) {
      // Independent disk owners can race for one import space; the partial unique index is the final fence.
      if ((error as { constraint?: string }).constraint === 'uq_doc_transfer_running_import_space')
        return null;
      throw error;
    }
  }

  /** Extend only a live current token; an expired owner cannot resurrect itself. */
  async heartbeat(lease: DocTransferLease, leaseMilliseconds = 60_000): Promise<boolean> {
    this.checkLeaseDuration(leaseMilliseconds);
    const rows = await this.dataSource.query(
      `UPDATE doc_space_transfers SET lease_expires_at=clock_timestamp()+$4*interval '1 millisecond',updated_at=clock_timestamp()
      WHERE id=$1 AND storage_owner=$2 AND owner_token=$3 AND status='running' AND lease_expires_at > clock_timestamp() RETURNING id`,
      [lease.jobId, lease.storageOwner, lease.token, leaseMilliseconds],
    );
    return rows[1] > 0 || rows[0]?.length > 0;
  }

  /** Lock and validate the parent before any item/resource mutation; all checks use the DB clock. */
  async lockOwned(manager: EntityManager, lease: DocTransferLease): Promise<DocSpaceTransfer> {
    const job = await manager
      .getRepository(DocSpaceTransfer)
      .createQueryBuilder('j')
      .setLock('pessimistic_write')
      .where('j.id=:id', { id: lease.jobId })
      .getOne();
    const [clock] = await manager.query('SELECT clock_timestamp() AS now');
    if (
      !job ||
      job.storageOwner !== lease.storageOwner ||
      job.ownerToken !== lease.token ||
      job.status !== 'running' ||
      !job.leaseExpiresAt ||
      job.leaseExpiresAt.getTime() <= new Date(clock.now).getTime()
    )
      throw new ConflictException({
        code: ErrorCode.RESOURCE_CONFLICT,
        message: 'Transfer ownership was lost; stop this worker',
      });
    return job;
  }

  /** Short fenced parent checkpoint/publication. Callers never use global repositories inside work. */
  async fenced<T>(
    lease: DocTransferLease,
    work: (manager: EntityManager, job: DocSpaceTransfer, actor: UnifiedActor) => Promise<T>,
  ): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      const job = await this.lockOwned(manager, lease);
      const { actor } = await assertTransferAccess(
        manager,
        job.spaceId,
        job.actorId,
        job.kind === 'export' ? 'read' : 'write',
      );
      const ownedLeaseExpiresAt = job.leaseExpiresAt!.getTime();
      const result = await work(manager, job, actor);
      // Long operations cannot accidentally commit after the token's DB lease expires.
      const [clock] = await manager.query('SELECT clock_timestamp() AS now');
      if (ownedLeaseExpiresAt <= new Date(clock.now).getTime())
        throw new ConflictException('Transfer lease expired before commit');
      return result;
    });
  }

  /** One actual business transaction, receipt included. Successful replay never re-enters the writer. */
  async applyItem<T extends Record<string, unknown>>(
    lease: DocTransferLease,
    phase: DocSpaceTransferPhase,
    itemKey: string,
    work: (
      manager: EntityManager,
      job: DocSpaceTransfer,
      item: DocSpaceTransferItem,
      actor: UnifiedActor,
    ) => Promise<T>,
  ): Promise<{ result: T; replayed: boolean }> {
    return this.fenced(lease, async (manager, job, actor) => {
      if (job.kind !== 'import' || job.parameters.confirmed !== true)
        throw new ConflictException(
          'Import must be validated and confirmed before business writes',
        );
      if (job.parameters.overwriteSpaceMeta === true)
        await assertTransferAccess(manager, job.spaceId, job.actorId, 'overwrite');
      const item = await manager
        .getRepository(DocSpaceTransferItem)
        .createQueryBuilder('i')
        .setLock('pessimistic_write')
        .where('i.job_id=:jobId AND i.phase=:phase AND i.item_key=:itemKey', {
          jobId: job.id,
          phase,
          itemKey,
        })
        .getOne();
      if (!item) throw new NotFoundException('Transfer item not found');
      if (item.status === 'succeeded') return { result: item.result as T, replayed: true };
      const result = await work(manager, job, item, actor);
      const wasFailed = item.status === ITEM_FAILED;
      item.status = 'succeeded';
      item.result = result;
      item.error = null;
      item.attempt += 1;
      const [clock] = await manager.query('SELECT clock_timestamp() AS now');
      item.completedAt = new Date(clock.now);
      await manager.save(item);
      job.businessWritesStarted = true;
      job.counters = {
        ...job.counters,
        succeededItems: Number(job.counters.succeededItems ?? 0) + 1,
        failedItems: Math.max(0, Number(job.counters.failedItems ?? 0) - (wasFailed ? 1 : 0)),
      };
      await manager.save(job);
      return { result, replayed: false };
    });
  }

  /** Lease duration is finite and bounded to avoid invalid SQL intervals. */
  private checkLeaseDuration(value: number): void {
    if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000)
      throw new Error('Invalid transfer lease duration');
  }
}
