/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 统一 ZIP 的授权 HTTP 作业控制。
 * [代码职责] 意图重放、不可变分片、preview确认、同作业重试和安全投影。
 * [权威文档] 线上 Agent Chamber plans/docspace-unified-zip.md §2/§3/§5；docs/modules/docspace-transfer.md。
 * [关键不变量] 每次重新授权；磁盘 IO 不持有 PG 事务；分片发布后才登记；确认前无业务写。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { Readable } from 'stream';
import {
  DocSpaceTransferCounters,
  DocSpaceTransferKind,
  DocSpaceTransferPhase,
  DocSpaceTransferPreview,
  DocSpaceTransferStatus,
  DocSpaceTransferSummary,
  UserRole,
} from '@agent-chamber/shared';
import { DocSpaceTransfer } from '../../../database/entities/doc-space-transfer.entity';
import { DocSpaceTransferItem } from '../../../database/entities/doc-space-transfer-item.entity';
import { Doc } from '../../../database/entities/doc.entity';
import { UnifiedActor } from '../../../common/types/actor.types';
import { CreateDocImportDto, QueryDocTransferItemsDto } from '../dto/doc-transfer.dto';
import { buildPaginatedResponse } from '../../../common/utils/pagination';
import { transferDocCurationFingerprint } from '../doc.service';
import {
  assertTransferAccess,
  DocTransferPersistenceService,
} from './transfer-persistence.service';
import { DocTransferRuntime } from './transfer-runtime.service';
import { DocTransferError } from './transfer-error';
import { StoredTransferFile } from './transfer-file-store';
import { TransferDocumentTarget, TransferPart } from './transfer-model';

/** Safe domain error conversion; no raw filesystem/object/SQL values enter public status. */
export function transferFailure(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
} {
  if (error instanceof DocTransferError)
    return {
      code: error.code,
      message: error.message,
      retryable: error.code === 'storage_unavailable',
    };
  if (error instanceof ForbiddenException || error instanceof NotFoundException)
    return {
      code: 'permission_or_resource_unavailable',
      message: 'Current permission or required resource is unavailable',
      retryable: false,
    };
  if (error instanceof ConflictException)
    return {
      code: 'target_conflict',
      message: 'Target changed after preview; inspect failed items and create a new import preview',
      retryable: false,
    };
  if (error instanceof BadRequestException || error instanceof PayloadTooLargeException)
    return {
      code: 'invalid_input',
      message: 'Archive item is invalid; correct the source package and create a new import',
      retryable: false,
    };
  return {
    code: 'infrastructure_unavailable',
    message: 'Transfer could not finish; retry this job after storage or database recovery',
    retryable: true,
  };
}

/** Stable intent hash contains business input only, never tokens or attempt identity. */
function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

@Injectable()
export class DocTransferService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly persistence: DocTransferPersistenceService,
    private readonly runtime: DocTransferRuntime,
  ) {}

  /** Scope current actor+space+requester on the same short connection; admin still needs resource access. */
  async authorized(
    manager: EntityManager,
    spaceId: string,
    id: string,
    actor: UnifiedActor,
    lock = false,
  ): Promise<DocSpaceTransfer> {
    const query = manager
      .getRepository(DocSpaceTransfer)
      .createQueryBuilder('j')
      .where('j.id=:id AND j.space_id=:spaceId', { id, spaceId });
    if (lock) query.setLock('pessimistic_write');
    const job = await query.getOne();
    if (!job) throw new NotFoundException('Transfer job not found');
    const current = await assertTransferAccess(
      manager,
      spaceId,
      actor.id,
      job.kind === 'export' ? 'read' : 'write',
    );
    if (job.actorId !== actor.id && current.actor.role !== UserRole.ADMIN)
      throw new ForbiddenException('Transfer is visible only to its requester or an administrator');
    return job;
  }

  /** Local disk checks are additional to permission, never an authorization substitute. */
  private local(job: DocSpaceTransfer): void {
    if (job.storageOwner !== this.runtime.store.storageIdentity)
      throw new ServiceUnavailableException(
        'This job belongs to another transfer storage node; use its original node',
      );
    if (job.status === 'expired' || job.expiresAt.getTime() <= Date.now())
      throw new GoneException('Transfer expired; create a new transfer job');
  }

  /** Create/replay a read delivery without writing source business resources. */
  async createExport(
    spaceId: string,
    actor: UnifiedActor,
    clientRequestId: string,
  ): Promise<DocSpaceTransferSummary> {
    const job = await this.persistence.create({
      spaceId,
      actorId: actor.id,
      kind: 'export',
      clientRequestId,
      requestFingerprint: fingerprint(['export', spaceId]),
      storageOwner: this.runtime.store.storageIdentity,
      expiresAt: new Date(Date.now() + this.runtime.retentionMilliseconds),
    });
    return this.summary(job, actor);
  }

  /** Create an empty durable upload; real byte equality is verified at completion. */
  async createImport(
    spaceId: string,
    actor: UnifiedActor,
    dto: CreateDocImportDto,
  ): Promise<DocSpaceTransferSummary> {
    const maximum = dto.fileName.toLowerCase().endsWith('.json')
      ? this.runtime.legacyPhysicalBytes
      : this.runtime.limits.maxArchiveBytes;
    if (dto.sizeBytes > maximum)
      throw new PayloadTooLargeException(
        'Transfer file exceeds the configured physical file limit',
      );
    const job = await this.persistence.create({
      spaceId,
      actorId: actor.id,
      kind: 'import',
      clientRequestId: dto.clientRequestId,
      requestFingerprint: fingerprint(['import', spaceId, dto.fileName, dto.sizeBytes]),
      storageOwner: this.runtime.store.storageIdentity,
      expiresAt: new Date(Date.now() + this.runtime.retentionMilliseconds),
      parameters: { fileName: dto.fileName, sizeBytes: dto.sizeBytes },
    });
    return this.summary(job, actor);
  }

  /** Stream actual request bytes to an immutable slot, then register its exact identity under a fresh PG lock. */
  async uploadPart(
    spaceId: string,
    id: string,
    index: number,
    actor: UnifiedActor,
    stream: Readable,
  ): Promise<DocSpaceTransferSummary> {
    const initial = await this.db.transaction((manager) =>
      this.authorized(manager, spaceId, id, actor),
    );
    this.local(initial);
    if (initial.kind !== 'import' || initial.status !== 'uploading')
      throw new ConflictException('Job is not accepting upload parts');
    if (index > initial.nextPart || index >= this.runtime.limits.maxEntries)
      throw new ConflictException('Upload parts must be sequential; resume at nextPart');
    let file: StoredTransferFile;
    try {
      file = await this.runtime.store.writePart(id, index, stream);
    } catch (error) {
      if (error instanceof DocTransferError && error.code === 'file_conflict')
        throw new ConflictException(error.message);
      if (error instanceof DocTransferError && error.code === 'limit_exceeded')
        throw new PayloadTooLargeException(error.message);
      throw new ServiceUnavailableException(
        'Upload storage is unavailable; replay this same part after recovery',
      );
    }
    const job = await this.db.transaction(async (manager) => {
      const current = await this.authorized(manager, spaceId, id, actor, true);
      this.local(current);
      if (current.kind !== 'import' || current.status !== 'uploading')
        throw new ConflictException('Upload already completed');
      const parts = (current.artifacts.parts ?? []) as TransferPart[];
      if (index < current.nextPart) {
        const registered = parts[index];
        if (
          !registered ||
          registered.sha256 !== file.sha256 ||
          registered.sizeBytes !== file.sizeBytes
        )
          throw new ConflictException('Immutable upload part differs');
        return current;
      }
      if (index !== current.nextPart) throw new ConflictException('Upload part gap');
      const total = Number(current.counters.uploadedBytes ?? 0) + file.sizeBytes;
      if (
        total > Number(current.parameters.sizeBytes) ||
        total > this.runtime.limits.maxArchiveBytes
      )
        throw new PayloadTooLargeException('Actual upload exceeds its declared total');
      parts.push({ ...file, index });
      current.artifacts = { ...current.artifacts, parts };
      current.nextPart++;
      current.counters = { ...current.counters, uploadedBytes: total };
      return manager.save(current);
    });
    return this.summary(job, actor);
  }

  /** Queue validation only after every registered byte is complete. Assembly is worker-owned and streamed. */
  async completeUpload(
    spaceId: string,
    id: string,
    actor: UnifiedActor,
  ): Promise<DocSpaceTransferSummary> {
    const job = await this.db.transaction(async (manager) => {
      const current = await this.authorized(manager, spaceId, id, actor, true);
      this.local(current);
      if (current.kind !== 'import') throw new ConflictException('Only imports have uploads');
      if (current.status !== 'uploading') return current;
      if (
        !current.nextPart ||
        Number(current.counters.uploadedBytes) !== Number(current.parameters.sizeBytes)
      )
        throw new ConflictException('Upload is incomplete; resume sequential parts at nextPart');
      current.status = 'queued';
      current.phase = 'validate';
      return manager.save(current);
    });
    return this.summary(job, actor);
  }

  /** Recheck the entire frozen target map without writing target resources. */
  async checkTargets(manager: EntityManager, job: DocSpaceTransfer): Promise<void> {
    const items = await manager.find(DocSpaceTransferItem, {
      where: { jobId: job.id, phase: 'documents' },
    });
    for (const item of items) {
      const target = item.metadata.target as unknown as TransferDocumentTarget;
      const doc = await manager.findOne(Doc, {
        where: { spaceId: job.spaceId, path: item.sourceKey!, deletedAt: IsNull() },
      });
      if (
        (doc?.id ?? null) !== target.expectedId ||
        (doc?.contentHash ?? null) !== target.expectedContentHash ||
        (doc ? transferDocCurationFingerprint(doc) : null) !== target.expectedCurationFingerprint
      )
        throw new ConflictException(
          'Target path, content or curation changed after preview; create a new import preview',
        );
    }
  }

  /** Freeze exact options after current creator-equivalent authorization, before any business writes. */
  async confirm(
    spaceId: string,
    id: string,
    actor: UnifiedActor,
    overwriteSpaceMeta = false,
  ): Promise<DocSpaceTransferSummary> {
    const job = await this.db.transaction(async (manager) => {
      const current = await this.authorized(manager, spaceId, id, actor, true);
      this.local(current);
      if (current.kind !== 'import') throw new ConflictException('Only imports can be confirmed');
      if (overwriteSpaceMeta) await assertTransferAccess(manager, spaceId, actor.id, 'overwrite');
      if (current.parameters.confirmed === true) {
        if (current.parameters.overwriteSpaceMeta !== overwriteSpaceMeta)
          throw new ConflictException('Confirmation options are already frozen');
        return current;
      }
      if (current.status !== 'awaiting_confirmation')
        throw new ConflictException('Wait for a validated preview before confirming');
      await this.checkTargets(manager, current);
      // The worker operates as the requester, even when an administrator sends confirm.
      if (overwriteSpaceMeta)
        await assertTransferAccess(manager, spaceId, current.actorId, 'overwrite');
      current.parameters = { ...current.parameters, confirmed: true, overwriteSpaceMeta };
      if (overwriteSpaceMeta) {
        await manager.save(
          DocSpaceTransferItem,
          manager.create(DocSpaceTransferItem, {
            jobId: id,
            phase: 'space_meta',
            itemKey: 'space',
            sourceKey: null,
            metadata: {},
          }),
        );
        current.counters = {
          ...current.counters,
          totalItems: Number(current.counters.totalItems) + 1,
        };
      }
      current.status = 'queued';
      current.phase = 'categories';
      return manager.save(current);
    });
    return this.summary(job, actor);
  }

  /** Same job/receipts/files survive retries; successful business work is never reset. */
  async retry(
    spaceId: string,
    id: string,
    kind: DocSpaceTransferKind,
    actor: UnifiedActor,
  ): Promise<DocSpaceTransferSummary> {
    const job = await this.db.transaction(async (manager) => {
      const current = await this.authorized(manager, spaceId, id, actor, true);
      this.local(current);
      if (current.kind !== kind)
        throw new ConflictException('Transfer kind does not match this retry endpoint');
      if (['queued', 'running'].includes(current.status)) return current;
      if (
        !['failed', 'completed_with_errors'].includes(current.status) ||
        current.error?.retryable !== true
      )
        throw new ConflictException(
          'This job cannot be retried; inspect its error and create a new transfer if needed',
        );
      current.status = 'queued';
      current.error = null;
      current.ownerToken = null;
      current.leaseExpiresAt = null;
      return manager.save(current);
    });
    return this.summary(job, actor);
  }

  /** Latest own jobs are a recovery cursor for Web reloads, with bounded response size. */
  async recent(
    spaceId: string,
    actor: UnifiedActor,
  ): Promise<{ items: DocSpaceTransferSummary[] }> {
    const jobs = await this.db.transaction(async (manager) => {
      await assertTransferAccess(manager, spaceId, actor.id, 'read');
      return manager.find(DocSpaceTransfer, {
        where: { spaceId, actorId: actor.id },
        order: { createdAt: 'DESC' },
        take: 20,
      });
    });
    const visible: DocSpaceTransferSummary[] = [];
    for (const job of jobs) {
      try {
        await this.db.transaction((manager) => this.authorized(manager, spaceId, job.id, actor));
        visible.push(await this.summary(job, actor));
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
      }
    }
    return { items: visible };
  }

  /** Current status projection for a specifically authorized job. */
  async status(spaceId: string, id: string, actor: UnifiedActor): Promise<DocSpaceTransferSummary> {
    return this.summary(
      await this.db.transaction((manager) => this.authorized(manager, spaceId, id, actor)),
      actor,
    );
  }

  /** Paginated receipts exclude private metadata, artifact handles and file contents. */
  async items(spaceId: string, id: string, actor: UnifiedActor, query: QueryDocTransferItemsDto) {
    return this.db.transaction(async (manager) => {
      await this.authorized(manager, spaceId, id, actor);
      const [items, total] = await manager.findAndCount(DocSpaceTransferItem, {
        where: { jobId: id, ...(query.status ? { status: query.status } : {}) },
        order: { createdAt: 'ASC', id: 'ASC' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      });
      // 投影后的条目先落到局部变量：builder 只吃数组，乘法式 `page*pageSize < total`
      // 由 `page < ceil(total/pageSize)` 等价替代（整数 page/pageSize 下两者恒等，
      // 见 doc-transfer.service.spec 的等价矩阵）。
      const projected = items.map((item) => ({
        id: item.id,
        phase: item.phase,
        sourceKey: item.sourceKey,
        status: item.status,
        targetId: item.targetId ?? item.result?.id ?? null,
        error: item.error,
        attempt: item.attempt,
      }));
      return buildPaginatedResponse(projected, total, query.page, query.pageSize);
    });
  }

  /** Open only a fully published export, reauthorizing before any file delivery. */
  async content(spaceId: string, id: string, actor: UnifiedActor) {
    const job = await this.db.transaction((manager) =>
      this.authorized(manager, spaceId, id, actor),
    );
    this.local(job);
    if (job.kind !== 'export' || job.status !== 'completed' || !job.artifacts.output)
      throw new ConflictException('Export is not complete');
    const file = job.artifacts.output as unknown as StoredTransferFile;
    const path = await this.runtime.store.localPath(file.handle);
    try {
      if ((await stat(path)).size !== file.sizeBytes) throw new Error('Missing output');
    } catch {
      throw new GoneException('Export file is unavailable; create a new export');
    }
    return {
      stream: createReadStream(path),
      sizeBytes: file.sizeBytes,
      fileName: `docspace-${spaceId}-${job.createdAt.toISOString().slice(0, 10)}.zip`,
    };
  }

  /** Light parent projection; capabilities combine state, current privilege and actual local file presence. */
  private async summary(
    job: DocSpaceTransfer,
    actor: UnifiedActor,
  ): Promise<DocSpaceTransferSummary> {
    const expired = job.status === 'expired' || job.expiresAt.getTime() <= Date.now();
    let canOverwriteSpaceMeta = false;
    try {
      await this.db.transaction((manager) =>
        assertTransferAccess(manager, job.spaceId, actor.id, 'overwrite'),
      );
      canOverwriteSpaceMeta = true;
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
    }
    let canDownload = false;
    if (!expired && job.kind === 'export' && job.status === 'completed' && job.artifacts.output) {
      try {
        const output = job.artifacts.output as unknown as StoredTransferFile;
        canDownload =
          job.storageOwner === this.runtime.store.storageIdentity &&
          (await stat(await this.runtime.store.localPath(output.handle))).size === output.sizeBytes;
      } catch {
        /* Missing output is represented by capability and an actionable content 410. */
      }
    }
    return {
      id: job.id,
      spaceId: job.spaceId,
      kind: job.kind as DocSpaceTransferKind,
      status: expired ? 'expired' : (job.status as DocSpaceTransferStatus),
      phase: job.phase as DocSpaceTransferPhase,
      counters: job.counters as unknown as DocSpaceTransferCounters,
      preview: job.preview as unknown as DocSpaceTransferPreview | null,
      canConfirm: !expired && job.kind === 'import' && job.status === 'awaiting_confirmation',
      canRetry:
        !expired &&
        ['failed', 'completed_with_errors'].includes(job.status) &&
        job.error?.retryable === true,
      canDownload,
      canOverwriteSpaceMeta,
      nextPart: job.nextPart,
      maxPartBytes: this.runtime.limits.maxPartBytes,
      fileName: typeof job.parameters.fileName === 'string' ? job.parameters.fileName : null,
      sizeBytes: typeof job.parameters.sizeBytes === 'number' ? job.parameters.sizeBytes : null,
      businessWritesStarted: job.businessWritesStarted,
      error: job.error as DocSpaceTransferSummary['error'],
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
      expiresAt: job.expiresAt.toISOString(),
    };
  }
}
