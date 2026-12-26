/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 快照、精确 preview 与同事务可恢复导入。
 * [代码职责] RR只读捕获→durable freeze→媒体→最终链接/ZIP；逐阶段调用实际业务门面。
 * [权威文档] 线上 Agent Chamber plans/docspace-unified-zip.md §4/§5；docs/modules/docspace-transfer.md。
 * [关键不变量] 未freeze必须全轮重捕获；source UUID只用于映射；最终正文只写一次；lease丢失不发布。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, IsNull } from 'typeorm';
import { randomUUID, createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { PassThrough, Readable } from 'stream';
import {
  DOC_SPACE_ARCHIVE_FORMAT,
  DOC_SPACE_ARCHIVE_VERSION,
  DocSpaceArchiveAttachment,
  DocSpaceArchiveDocument,
  DocSpaceArchiveManifest,
  DocSpaceTransferPhase,
  Visibility,
} from '@agent-chamber/shared';
import { Doc } from '../../../database/entities/doc.entity';
import { DocSection } from '../../../database/entities/doc-section.entity';
import { DocCategory } from '../../../database/entities/doc-category.entity';
import { DocRoute } from '../../../database/entities/doc-route.entity';
import { Attachment } from '../../../database/entities/attachment.entity';
import { DocSpaceTransfer } from '../../../database/entities/doc-space-transfer.entity';
import { DocSpaceTransferItem } from '../../../database/entities/doc-space-transfer-item.entity';
import { DocService, transferDocCurationFingerprint } from '../doc.service';
import { DocSpaceService } from '../docspace.service';
import { DocRouteService } from '../doc-route.service';
import { AttachmentService } from '../../attachments/attachment.service';
import {
  assertTransferAccess,
  DocTransferLease,
  DocTransferPersistenceService,
  transferIdempotencyKey,
} from './transfer-persistence.service';
import { DocTransferRuntime } from './transfer-runtime.service';
import { DocTransferError } from './transfer-error';
import { StoredTransferFile, hashTransferFile } from './transfer-file-store';
import { allocateDocumentEntryPaths, attachmentEntryPath } from './archive-paths';
import { rewriteArchiveLinks, restoreArchiveLinks } from './archive-links';
import { assertArchiveManifest } from './archive-manifest';
import { TransferDocumentTarget, TransferPackage, TransferPart } from './transfer-model';
import {
  normalizeLegacyTransfer,
  parseLegacyTransfer,
  assertTransferMetadata,
} from './legacy-transfer';
import { transferFailure } from './doc-transfer.service';

/** Snapshot carries original attachment identities only; actual byte descriptors are built after IO succeeds. */
interface FrozenSnapshot extends TransferPackage {
  /** Bounded candidates captured by the same database snapshot as documents. */
  candidates: Array<{
    id: string;
    docId: string;
    originalName: string;
    mimeType: string;
    thumb: boolean;
  }>;
}
/** Stable per-item key bounded independently of imported path or intent length. */
function itemKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Failed receipt status is separate from parent transfer status. */
const FAILED_ITEM_STATUS = 'failed';

@Injectable()
export class DocTransferPipeline {
  /** Observations are best-effort after commit; business receipts remain authoritative. */
  private readonly logger = new Logger(DocTransferPipeline.name);
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly persistence: DocTransferPersistenceService,
    private readonly runtime: DocTransferRuntime,
    private readonly docs: DocService,
    private readonly spaces: DocSpaceService,
    private readonly routes: DocRouteService,
    private readonly attachments: AttachmentService,
  ) {}

  /** Persist a bounded metadata file, never bodies/base64 in PG. */
  private async savePackage(
    job: DocSpaceTransfer,
    lease: DocTransferLease,
    name: string,
    value: TransferPackage | FrozenSnapshot,
  ): Promise<StoredTransferFile> {
    return this.runtime.store.writeArtifact(
      job.id,
      lease.token,
      name,
      Readable.from([JSON.stringify(value)]),
      this.runtime.limits.maxManifestBytes,
    );
  }

  /** Read private bounded metadata with an identity check before trusting its handles. */
  private async loadPackage(file: StoredTransferFile): Promise<TransferPackage> {
    const path = await this.runtime.store.localPath(file.handle);
    const actual = await hashTransferFile(path, this.runtime.limits.maxManifestBytes);
    if (actual.sha256 !== file.sha256 || actual.sizeBytes !== file.sizeBytes)
      throw new DocTransferError(
        'storage_unavailable',
        'Durable transfer metadata is unavailable or changed.',
      );
    return JSON.parse(await readFile(path, 'utf8'));
  }

  /** Change only small parent progress under the current lease. */
  private async phase(
    lease: DocTransferLease,
    phase: DocSpaceTransferPhase,
  ): Promise<DocSpaceTransfer> {
    return this.persistence.fenced(lease, async (manager, job) => {
      job.phase = phase;
      return manager.save(job);
    });
  }

  /** Capture the complete DB material in one read-only snapshot. An unfrozen previous attempt is never reused. */
  private async capture(
    job: DocSpaceTransfer,
    lease: DocTransferLease,
    alive: () => void,
  ): Promise<FrozenSnapshot> {
    const runner = this.db.createQueryRunner();
    await this.runtime.store.createAttempt(job.id, lease.token);
    await runner.connect();
    try {
      await runner.startTransaction('REPEATABLE READ');
      await runner.query('SET TRANSACTION READ ONLY');
      const { space } = await assertTransferAccess(
        runner.manager,
        job.spaceId,
        job.actorId,
        'read',
      );
      const categories = await runner.manager.find(DocCategory, {
        where: { spaceId: job.spaceId, deletedAt: IsNull() },
        order: { sortOrder: 'ASC', id: 'ASC' },
        take: this.runtime.limits.maxEntries + 1,
      });
      const routes = await runner.manager.find(DocRoute, {
        where: { spaceId: job.spaceId },
        order: { sortOrder: 'ASC', id: 'ASC' },
        take: this.runtime.limits.maxEntries + 1,
      });
      // Only bounded metadata is retained. Bodies/sections are read one document at a time below.
      const metadata: Doc[] = [];
      let cursor = '';
      for (;;) {
        alive();
        const query = runner.manager
          .getRepository(Doc)
          .createQueryBuilder('d')
          // Exclude derived linkHealth/renderMeta JSON; only bounded curation/source-index columns are retained.
          .select([
            'd.id',
            'd.path',
            'd.title',
            'd.summary',
            'd.docType',
            'd.tags',
            'd.categoryId',
            'd.contentHash',
          ])
          .where('d.space_id=:spaceId AND d.deleted_at IS NULL', { spaceId: job.spaceId });
        if (cursor) query.andWhere('d.path > :cursor', { cursor });
        const page = await query.orderBy('d.path', 'ASC').take(100).getMany();
        if (!page.length) break;
        metadata.push(...page);
        cursor = page[page.length - 1].path;
        if (metadata.length > this.runtime.limits.maxEntries)
          throw new DocTransferError(
            'limit_exceeded',
            'Too many documents for the configured archive entry cap.',
          );
      }
      const candidates = await runner.manager
        .getRepository(Attachment)
        .createQueryBuilder('a')
        .innerJoin(Doc, 'd', 'd.id=a.doc_id AND d.space_id=:spaceId AND d.deleted_at IS NULL', {
          spaceId: job.spaceId,
        })
        .where('a.topic_id IS NULL AND a.deleted_at IS NULL')
        .orderBy('a.id', 'ASC')
        .take(this.runtime.limits.maxEntries + 1)
        .getMany();
      if (
        categories.length > this.runtime.limits.maxEntries ||
        routes.length > this.runtime.limits.maxEntries ||
        candidates.length + metadata.length + 2 > this.runtime.limits.maxEntries
      )
        throw new DocTransferError(
          'limit_exceeded',
          'Snapshot exceeds the configured archive metadata/entry cap.',
        );
      const paths = allocateDocumentEntryPaths(
        metadata.map((doc) => ({
          sourceDocId: doc.id,
          logicalPath: doc.path,
          docType: doc.docType,
        })),
      );
      const categoryNames = new Map(categories.map((category) => [category.id, category.name]));
      const logicalPaths = new Map(metadata.map((doc) => [doc.id, doc.path]));
      const manifest: DocSpaceArchiveManifest = {
        format: DOC_SPACE_ARCHIVE_FORMAT,
        version: DOC_SPACE_ARCHIVE_VERSION,
        exportedAt: new Date().toISOString(),
        sourceSpaceId: job.spaceId,
        completeness: 'complete',
        space: {
          name: space.name,
          description: space.description,
          visibility: (space.settings?.visibility ?? Visibility.OPEN) as Visibility,
          settings: space.settings ?? {},
        },
        categories: categories.map((category) => ({
          name: category.name,
          slug: category.slug,
          description: category.description,
          sortOrder: category.sortOrder,
        })),
        routes: routes.map((route) => ({
          intent: route.intent,
          category: route.category,
          primaryDocPath: logicalPaths.get(route.primaryDocId) ?? null,
          primaryHeadingPath: route.primaryHeadingPath,
          secondaryDocPath: route.secondaryDocId
            ? (logicalPaths.get(route.secondaryDocId) ?? null)
            : null,
          secondaryHeadingPath: route.secondaryHeadingPath,
          codeEntry: route.codeEntry,
          codeEntryType: route.codeEntryType,
          codeEntryNote:
            typeof route.health?.codeEntryNote === 'string' ? route.health.codeEntryNote : null,
          sortOrder: route.sortOrder,
        })),
        documents: [],
        attachments: [],
        omitted: [],
        externalReferences: [],
      };
      const files: TransferPackage['files'] = {};
      let capturedBytes = 0;
      for (const doc of metadata) {
        alive();
        const sections = await runner.manager.find(DocSection, {
          where: { docId: doc.id },
          order: { position: 'ASC' },
        });
        const body = this.docs.reconstructContent(doc, sections, false);
        const entryPath = paths.get(doc.id)!;
        const file = await this.runtime.store.writeArtifact(
          job.id,
          lease.token,
          `raw_${doc.id}`,
          Readable.from([body]),
        );
        capturedBytes += file.sizeBytes;
        if (capturedBytes > this.runtime.limits.maxExpandedBytes)
          throw new DocTransferError(
            'limit_exceeded',
            'Snapshot exceeds the configured expanded byte cap.',
          );
        files[entryPath] = file;
        manifest.documents.push({
          sourceDocId: doc.id,
          logicalPath: doc.path,
          entryPath,
          title: doc.title,
          summary: doc.summary,
          docType: doc.docType,
          tags: doc.tags ?? [],
          category: doc.categoryId ? (categoryNames.get(doc.categoryId) ?? null) : null,
          sourceRevision: doc.contentHash,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
          links: [],
        });
      }
      const snapshot: FrozenSnapshot = {
        manifest,
        files,
        candidates: candidates.map((row) => ({
          id: row.id,
          docId: row.docId!,
          originalName: row.originalName,
          mimeType: row.mimeType,
          thumb: !!row.thumbKey,
        })),
      };
      const frozen = await this.savePackage(job, lease, 'snapshot', snapshot);
      await runner.commitTransaction();
      // Release the RR connection before the short current-permission fence; no source reads occur later.
      await runner.release();
      await this.persistence.fenced(lease, async (manager, current) => {
        current.freezeComplete = true;
        current.artifacts = { ...current.artifacts, snapshot: frozen };
        current.counters = {
          ...current.counters,
          totalItems: metadata.length + candidates.length,
          processedBytes: capturedBytes,
        };
        current.phase = 'attachments';
        await manager.save(current);
      });
      return snapshot;
    } finally {
      if (!runner.isReleased) {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
        await runner.release();
      }
    }
  }

  /** Freeze raw DB files first, copy available original bytes, then derive final linked files and stream ZIP. */
  async export(job: DocSpaceTransfer, lease: DocTransferLease, alive: () => void): Promise<void> {
    const snapshot =
      job.freezeComplete && job.artifacts.snapshot
        ? ((await this.loadPackage(
            job.artifacts.snapshot as unknown as StoredTransferFile,
          )) as FrozenSnapshot)
        : await this.capture(job, lease, alive);
    alive();
    await this.phase(lease, 'attachments');
    // Never mutate frozen raw metadata or reuse its immutable names for derived bytes.
    const manifest = structuredClone(snapshot.manifest);
    const files: TransferPackage['files'] = {};
    for (const candidate of snapshot.candidates) {
      alive();
      try {
        const original = await this.attachments.openTransferOriginal(
          candidate.id,
          job.spaceId,
          job.actorId,
        );
        const file = await this.runtime.store.writeArtifact(
          job.id,
          lease.token,
          `original_${candidate.id}`,
          original.stream,
          this.runtime.limits.maxEntryBytes,
        );
        alive();
        if (
          original.attachment.docId !== candidate.docId ||
          Number(original.attachment.sizeBytes) !== file.sizeBytes ||
          original.attachment.sha256 !== file.sha256
        )
          throw new DocTransferError(
            'invalid_archive',
            'Original attachment byte identity does not match its row.',
          );
        const entryPath = attachmentEntryPath(candidate.id, candidate.originalName);
        const descriptor: DocSpaceArchiveAttachment = {
          sourceAttachmentId: candidate.id,
          sourceDocId: candidate.docId,
          entryPath,
          originalName: candidate.originalName,
          mimeType: candidate.mimeType,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
        };
        files[entryPath] = file;
        if (candidate.thumb) {
          try {
            const thumbnail = await this.attachments.openTransferOriginal(
              candidate.id,
              job.spaceId,
              job.actorId,
              'thumbnail',
            );
            const thumb = await this.runtime.store.writeArtifact(
              job.id,
              lease.token,
              `thumb_${candidate.id}`,
              thumbnail.stream,
              this.runtime.limits.maxEntryBytes,
            );
            if (
              Number(thumbnail.attachment.thumbSizeBytes) !== thumb.sizeBytes ||
              thumbnail.attachment.thumbSha256 !== thumb.sha256
            )
              throw new DocTransferError(
                'invalid_archive',
                'Thumbnail byte identity does not match its row.',
              );
            const desired = `attachments/${candidate.id}/thumb-${candidate.id}.webp`;
            const thumbPath =
              desired === entryPath
                ? `attachments/${candidate.id}/thumb-${candidate.id}-preview.webp`
                : desired;
            files[thumbPath] = thumb;
            descriptor.thumbnail = {
              entryPath: thumbPath,
              sizeBytes: thumb.sizeBytes,
              sha256: thumb.sha256,
            };
          } catch (error) {
            alive();
            manifest.omitted.push({
              sourceDocId: candidate.docId,
              sourceAttachmentId: candidate.id,
              href: null,
              reason:
                error instanceof DocTransferError && error.code === 'invalid_archive'
                  ? 'thumbnail_integrity_mismatch'
                  : 'thumbnail_unavailable',
            });
          }
        }
        manifest.attachments.push(descriptor);
      } catch (error) {
        alive();
        manifest.omitted.push({
          sourceDocId: candidate.docId,
          sourceAttachmentId: candidate.id,
          href: null,
          reason:
            error instanceof DocTransferError && error.code === 'invalid_archive'
              ? 'original_integrity_mismatch'
              : 'original_unavailable',
        });
      }
    }
    await this.phase(lease, 'archive');
    for (const doc of manifest.documents) {
      alive();
      const raw = snapshot.files[doc.entryPath];
      const path = await this.runtime.store.localPath(raw.handle);
      const actual = await hashTransferFile(path, this.runtime.limits.maxEntryBytes);
      if (actual.sha256 !== raw.sha256 || actual.sizeBytes !== raw.sizeBytes)
        throw new DocTransferError(
          'storage_unavailable',
          'Frozen source document changed on disk.',
        );
      const rewritten = rewriteArchiveLinks(await readFile(path, 'utf8'), {
        document: doc,
        documents: manifest.documents,
        attachments: manifest.attachments,
        sourceSpaceId: manifest.sourceSpaceId,
        platformOrigin: this.runtime.origin,
        attachmentOrigin: new URL(this.runtime.apiBaseUrl).origin,
      });
      const file = await this.runtime.store.writeArtifact(
        job.id,
        lease.token,
        `derived_${doc.sourceDocId}`,
        Readable.from([rewritten.content]),
      );
      files[doc.entryPath] = file;
      doc.sha256 = file.sha256;
      doc.sizeBytes = file.sizeBytes;
      doc.links = rewritten.links;
      for (const reference of rewritten.unresolved)
        (reference.reason === 'external_reference'
          ? manifest.externalReferences
          : manifest.omitted
        ).push({
          sourceDocId: doc.sourceDocId,
          sourceAttachmentId: null,
          href: reference.href,
          reason: reference.reason,
        });
    }
    if (manifest.omitted.length) manifest.completeness = 'partial';
    const sourceFiles = new Map<string, string>();
    for (const [entry, file] of Object.entries(files))
      sourceFiles.set(entry, await this.runtime.store.localPath(file.handle));
    const output = new PassThrough();
    const stored = this.runtime.store.writeArtifact(
      job.id,
      lease.token,
      'archive',
      output,
      this.runtime.limits.maxArchiveBytes,
    );
    const zipped = this.runtime.codec.write(manifest, sourceFiles, output);
    const [file, identity] = await Promise.all([stored, zipped]);
    if (file.sha256 !== identity.sha256 || file.sizeBytes !== identity.sizeBytes)
      throw new DocTransferError('storage_unavailable', 'Final archive identity mismatch.');
    alive();
    await this.persistence.fenced(lease, async (manager, current) => {
      current.artifacts = { ...current.artifacts, output: file };
      current.status = 'completed';
      current.phase = 'done';
      current.error = null;
      current.counters = {
        ...current.counters,
        succeededItems: Number(current.counters.totalItems),
        processedBytes: file.sizeBytes,
      };
      await manager.save(current);
    });
  }

  /** Assemble registered immutable parts and validate once before any target mutation. */
  async validate(job: DocSpaceTransfer, lease: DocTransferLease, alive: () => void): Promise<void> {
    const input = await this.runtime.store.assembleParts(
      job.id,
      lease.token,
      (job.artifacts.parts ?? []) as TransferPart[],
    );
    if (input.sizeBytes !== Number(job.parameters.sizeBytes))
      throw new DocTransferError(
        'invalid_archive',
        'Registered upload size differs from the submitted file.',
      );
    alive();
    let pack: TransferPackage;
    if (String(job.parameters.fileName).toLowerCase().endsWith('.json'))
      pack = await normalizeLegacyTransfer(
        await parseLegacyTransfer(
          await this.runtime.store.localPath(input.handle),
          this.runtime.legacyPhysicalBytes,
          this.runtime.legacyCompactBytes,
        ),
        this.runtime.store,
        job.id,
        lease.token,
      );
    else {
      const attempt = await this.runtime.store.createAttempt(job.id, lease.token);
      const validated = await this.runtime.codec.validateAndSpool(
        await this.runtime.store.localPath(input.handle),
        await this.runtime.store.localPath(attempt),
      );
      const files: TransferPackage['files'] = {};
      for (const [entry, file] of validated.files)
        files[entry] = {
          handle: await this.runtime.store.handleForLocalPath(file.localPath),
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
          replayed: false,
        };
      pack = { manifest: validated.manifest, files };
    }
    assertArchiveManifest(pack.manifest, this.runtime.limits);
    await assertTransferMetadata(pack.manifest, pack.legacyPresence);
    const frozen = await this.savePackage(job, lease, 'validated', pack);
    alive();
    await this.persistence.fenced(lease, async (manager, current) => {
      // A crash before this commit leaves only unregistered private files; retry repeats validation as a whole.
      await manager.delete(DocSpaceTransferItem, { jobId: job.id });
      let existingDocuments = 0;
      const add = async (
        phase: string,
        key: string,
        sourceKey: string | null,
        metadata: Record<string, unknown>,
        targetId: string | null = null,
        inputHash: string | null = null,
      ) =>
        manager.save(
          DocSpaceTransferItem,
          manager.create(DocSpaceTransferItem, {
            jobId: job.id,
            phase,
            itemKey: itemKey(key),
            sourceKey,
            metadata,
            targetId,
            inputHash,
          }),
        );
      for (const category of pack.manifest.categories)
        await add('categories', category.name, category.name, { category });
      for (const name of pack.implicitCategoryNames ?? [])
        await add('categories', name, name, { implicitCategory: true });
      for (const doc of pack.manifest.documents) {
        const existing = await manager.findOne(Doc, {
          where: { spaceId: job.spaceId, path: doc.logicalPath, deletedAt: IsNull() },
        });
        const target: TransferDocumentTarget = {
          id: existing?.id ?? randomUUID(),
          expectedId: existing?.id ?? null,
          expectedContentHash: existing?.contentHash ?? null,
          expectedCurationFingerprint: existing ? transferDocCurationFingerprint(existing) : null,
        };
        if (existing) existingDocuments++;
        await add(
          'documents',
          doc.sourceDocId,
          doc.logicalPath,
          { sourceDocId: doc.sourceDocId, target, targetDocType: existing?.docType ?? null },
          target.id,
          doc.sha256,
        );
      }
      for (const attachment of pack.manifest.attachments) {
        await add('attachments', attachment.sourceAttachmentId, attachment.originalName, {
          sourceAttachmentId: attachment.sourceAttachmentId,
        });
        await add('bind_attachments', attachment.sourceAttachmentId, attachment.originalName, {
          sourceAttachmentId: attachment.sourceAttachmentId,
        });
      }
      for (const invalid of pack.invalidMedia ?? [])
        await add('attachments', invalid.key, invalid.sourceKey, { invalidMedia: true });
      for (let index = 0; index < pack.manifest.routes.length; index++)
        await add('routes', String(index), pack.manifest.routes[index].intent, { index });
      const totalItems =
        pack.manifest.categories.length +
        pack.manifest.documents.length +
        pack.manifest.attachments.length * 2 +
        pack.manifest.routes.length +
        (pack.invalidMedia?.length ?? 0) +
        (pack.implicitCategoryNames?.length ?? 0);
      current.artifacts = { ...current.artifacts, input, validated: frozen };
      current.freezeComplete = true;
      current.status = 'awaiting_confirmation';
      current.phase = 'validate';
      current.error = null;
      current.preview = {
        sourceSpaceId: String(current.parameters.fileName).toLowerCase().endsWith('.json')
          ? null
          : pack.manifest.sourceSpaceId,
        sourceSpaceName: pack.manifest.space.name,
        sourceVisibility: pack.manifest.space.visibility,
        categories: pack.manifest.categories.length,
        routes: pack.manifest.routes.length,
        newDocuments: pack.manifest.documents.length - existingDocuments,
        existingDocuments,
        attachments: pack.manifest.attachments.length + (pack.invalidMedia?.length ?? 0),
        omitted: pack.manifest.omitted.length,
        externalReferences: pack.manifest.externalReferences.length,
        partial: pack.manifest.completeness === 'partial',
      };
      current.counters = {
        ...current.counters,
        totalItems,
        succeededItems: 0,
        failedItems: 0,
        processedBytes: input.sizeBytes,
      };
      await manager.save(current);
    });
  }

  /** A safe per-item failure is recorded only by a still-current owner; committed receipts remain untouched. */
  private async failed(
    lease: DocTransferLease,
    item: DocSpaceTransferItem,
    error: unknown,
  ): Promise<void> {
    await this.persistence.fenced(lease, async (manager, job) => {
      const current = await manager.findOneByOrFail(DocSpaceTransferItem, { id: item.id });
      if (current.status === 'succeeded') return;
      if (current.status !== FAILED_ITEM_STATUS)
        job.counters = { ...job.counters, failedItems: Number(job.counters.failedItems) + 1 };
      current.status = 'failed';
      current.error = transferFailure(error);
      current.attempt++;
      await manager.save(current);
      await manager.save(job);
    });
  }

  /** Read a single immutable validated body and verify the bytes again before the final business write. */
  private async body(pack: TransferPackage, doc: DocSpaceArchiveDocument): Promise<string> {
    const file = pack.files[doc.entryPath];
    if (!file)
      throw new DocTransferError('storage_unavailable', 'Validated document file is missing.');
    const path = await this.runtime.store.localPath(file.handle);
    const actual = await hashTransferFile(path, this.runtime.limits.maxEntryBytes);
    if (actual.sha256 !== doc.sha256 || actual.sizeBytes !== doc.sizeBytes)
      throw new DocTransferError(
        'storage_unavailable',
        'Validated document file identity changed.',
      );
    return readFile(path, 'utf8');
  }

  /** Execute independent stable item receipts; missing dependencies are visible failed rows, never silent loss. */
  async import(job: DocSpaceTransfer, lease: DocTransferLease, alive: () => void): Promise<void> {
    const pack = await this.loadPackage(job.artifacts.validated as unknown as StoredTransferFile);
    const documentItems = await this.db.manager.find(DocSpaceTransferItem, {
      where: { jobId: job.id, phase: 'documents' },
    });
    const targets = new Map(
      documentItems.map((item) => [
        String(item.metadata.sourceDocId),
        item.metadata.target as unknown as TransferDocumentTarget,
      ]),
    );
    const docByPath = new Map(
      pack.manifest.documents.map((doc) => [doc.logicalPath, doc.sourceDocId]),
    );
    const categoryTargets = new Map<string, string>();
    const attachmentTargets = new Map<string, string>();
    // Pairing excludes every durable receipt, including later rows after an earlier item failed.
    const paired = await this.db.manager.find(DocSpaceTransferItem, {
      where: { jobId: job.id, phase: 'attachments', status: 'succeeded' },
    });
    for (const item of paired)
      attachmentTargets.set(String(item.metadata.sourceAttachmentId), String(item.result!.id));
    const successfulDocs = new Set<string>();
    for (const phase of [
      'categories',
      'attachments',
      'documents',
      'bind_attachments',
      'routes',
      'space_meta',
    ] as const) {
      alive();
      await this.phase(lease, phase);
      const items = await this.db.manager.find(DocSpaceTransferItem, {
        where: { jobId: job.id, phase },
        order: { createdAt: 'ASC', id: 'ASC' },
      });
      // New jobs have new ledger UUIDs. Use source order so duplicate-byte attachment pairing remains stable.
      if (phase === 'attachments')
        items.sort(
          (left, right) =>
            pack.manifest.attachments.findIndex(
              (entry) => entry.sourceAttachmentId === left.metadata.sourceAttachmentId,
            ) -
            pack.manifest.attachments.findIndex(
              (entry) => entry.sourceAttachmentId === right.metadata.sourceAttachmentId,
            ),
        );
      for (const item of items) {
        alive();
        try {
          if (phase === 'categories') {
            const category = pack.manifest.categories.find(
              (entry) => entry.name === item.sourceKey,
            );
            const receipt = await this.persistence.applyItem(
              lease,
              phase,
              item.itemKey,
              (manager, current, _item, actor) =>
                item.metadata.implicitCategory
                  ? this.spaces.resolveTransferCategory(
                      manager,
                      current.spaceId,
                      actor.id,
                      item.sourceKey!,
                    )
                  : this.spaces.restoreTransferCategory(
                      manager,
                      current.spaceId,
                      actor.id,
                      category!,
                    ),
            );
            categoryTargets.set(item.sourceKey!, receipt.result.id);
          } else if (phase === 'attachments') {
            if (item.metadata.invalidMedia)
              throw new BadRequestException('Legacy media has invalid ownership or byte metadata');
            const descriptor = pack.manifest.attachments.find(
              (entry) => entry.sourceAttachmentId === item.metadata.sourceAttachmentId,
            )!;
            if (item.status === 'succeeded') {
              attachmentTargets.set(descriptor.sourceAttachmentId, String(item.result!.id));
              continue;
            }
            const file = pack.files[descriptor.entryPath];
            const thumbnail = descriptor.thumbnail
              ? pack.files[descriptor.thumbnail.entryPath]
              : null;
            const prepared = await this.attachments.prepareTransferFile({
              localPath: await this.runtime.store.localPath(file.handle),
              originalName: descriptor.originalName,
              mimeType: descriptor.mimeType,
              sizeBytes: descriptor.sizeBytes,
              sha256: descriptor.sha256,
              ...(thumbnail
                ? {
                    thumbnail: {
                      localPath: await this.runtime.store.localPath(thumbnail.handle),
                      sizeBytes: thumbnail.sizeBytes,
                      sha256: thumbnail.sha256,
                    },
                  }
                : {}),
            });
            alive();
            // Do not discard uncertain objects: a transport failure can occur after a successful receipt commit.
            const receipt = await this.persistence.applyItem(
              lease,
              phase,
              item.itemKey,
              (manager, current, _item, actor) =>
                this.attachments.commitTransferFile(manager, {
                  spaceId: current.spaceId,
                  actorId: actor.id,
                  resolvedDocId: targets.get(descriptor.sourceDocId)!.id,
                  excludedRowIds: new Set(attachmentTargets.values()),
                  prepared,
                }),
            );
            attachmentTargets.set(descriptor.sourceAttachmentId, receipt.result.id);
            if (receipt.replayed || receipt.result.reused)
              await this.attachments.discardTransferFile(prepared).catch(() => undefined);
          } else if (phase === 'documents') {
            const doc = pack.manifest.documents.find(
              (entry) => entry.sourceDocId === item.metadata.sourceDocId,
            )!;
            const target = targets.get(doc.sourceDocId)!;
            if (item.status === 'succeeded') {
              successfulDocs.add(doc.sourceDocId);
              continue;
            }
            if (doc.category && !categoryTargets.has(doc.category))
              throw new Error('Required category did not succeed');
            // Complete target document map is fixed before this first write, including forward/circular links.
            const presence = pack.legacyPresence?.[doc.sourceDocId];
            const effectiveDocType =
              presence?.docType === false
                ? (item.metadata.targetDocType as string | null)
                : doc.docType;
            const rawBody = await this.body(pack, doc);
            // Private legacy bodies remain original until the inherited target format is known.
            const rewritten = presence
              ? rewriteArchiveLinks(rawBody, {
                  document: { ...doc, docType: effectiveDocType },
                  documents: pack.manifest.documents,
                  attachments: pack.manifest.attachments,
                  sourceSpaceId: pack.manifest.sourceSpaceId,
                  legacyAttachmentOrigins: true,
                })
              : { content: rawBody, links: doc.links };
            const content = restoreArchiveLinks(
              rewritten.content,
              rewritten.links,
              {
                documentHref: (id) => {
                  const mapped = targets.get(id);
                  if (!mapped) throw new BadRequestException('Document link target is missing');
                  return `${this.runtime.origin}/docs/${job.spaceId}?doc=${mapped.id}`;
                },
                attachmentHref: (id) => {
                  const mapped = attachmentTargets.get(id);
                  if (!mapped) throw new Error('Required attachment did not succeed');
                  return `${this.runtime.apiBaseUrl}/attachments/${mapped}/content`;
                },
              },
              effectiveDocType,
            );
            const receipt = await this.persistence.applyItem(
              lease,
              phase,
              item.itemKey,
              async (manager, current, _item, actor) => {
                const result = await this.docs.upsertForTransfer(
                  current.spaceId,
                  { path: doc.logicalPath, content },
                  actor,
                  {
                    manager,
                    legacyPresence: presence,
                    expectedId: target.expectedId,
                    expectedContentHash: target.expectedContentHash,
                    expectedCurationFingerprint: target.expectedCurationFingerprint,
                    preferredNewId: target.id,
                    idempotencyKey: transferIdempotencyKey(
                      current.spaceId,
                      current.id,
                      phase,
                      item.itemKey,
                    ),
                    curation: {
                      title: doc.title,
                      summary: doc.summary,
                      docType: doc.docType,
                      tags: doc.tags,
                      categoryId: doc.category ? categoryTargets.get(doc.category)! : null,
                    },
                  },
                );
                return { ...result };
              },
            );
            successfulDocs.add(doc.sourceDocId);
            // Post-commit observation cannot turn a committed item into another business write on retry.
            if (!receipt.replayed)
              await this.docs
                .observeTransferUpsert(
                  job.spaceId,
                  job.actorId,
                  receipt.result,
                  target.expectedCurationFingerprint,
                )
                .catch(() =>
                  this.logger.warn(`Transfer document observation failed for job ${job.id}`),
                );
          } else if (phase === 'bind_attachments') {
            const descriptor = pack.manifest.attachments.find(
              (entry) => entry.sourceAttachmentId === item.metadata.sourceAttachmentId,
            )!;
            if (
              !successfulDocs.has(descriptor.sourceDocId) ||
              !attachmentTargets.has(descriptor.sourceAttachmentId)
            )
              throw new Error('Required document or attachment did not succeed');
            await this.persistence.applyItem(
              lease,
              phase,
              item.itemKey,
              (manager, current, _item, actor) =>
                this.attachments.bindTransferFile(manager, {
                  attachmentId: attachmentTargets.get(descriptor.sourceAttachmentId)!,
                  docId: targets.get(descriptor.sourceDocId)!.id,
                  spaceId: current.spaceId,
                  actorId: actor.id,
                }),
            );
          } else if (phase === 'routes') {
            const route = pack.manifest.routes[Number(item.metadata.index)];
            const primary = route.primaryDocPath ? docByPath.get(route.primaryDocPath) : null;
            const secondary = route.secondaryDocPath ? docByPath.get(route.secondaryDocPath) : null;
            if (
              !primary ||
              !successfulDocs.has(primary) ||
              (route.secondaryDocPath && (!secondary || !successfulDocs.has(secondary)))
            )
              throw new BadRequestException(
                'Route refers to a document outside the package or a failed document',
              );
            const { primaryDocPath: _primary, secondaryDocPath: _secondary, ...curation } = route;
            await this.persistence.applyItem(
              lease,
              phase,
              item.itemKey,
              (manager, current, _item, actor) =>
                this.routes.restoreForTransfer(manager, current.spaceId, actor.id, {
                  ...curation,
                  primaryDocId: targets.get(primary)!.id,
                  secondaryDocId: secondary ? targets.get(secondary)!.id : null,
                }),
            );
          } else {
            await this.persistence.applyItem(
              lease,
              phase,
              item.itemKey,
              (manager, current, _item, actor) =>
                this.spaces.restoreTransferMeta(
                  manager,
                  current.spaceId,
                  actor.id,
                  pack.manifest.space,
                ),
            );
          }
        } catch (error) {
          await this.failed(lease, item, error);
        }
      }
    }
    alive();
    // Reconcile derived health only after all actual docs/routes exist, including forward references.
    await this.docs
      .reconcileTransferSpace(job.spaceId)
      .catch(() => this.logger.warn(`Transfer link reconciliation failed for job ${job.id}`));
    await this.persistence.fenced(lease, async (manager, current) => {
      const failed = await manager.find(DocSpaceTransferItem, {
        where: { jobId: job.id, status: 'failed' },
      });
      current.status = failed.length ? 'completed_with_errors' : 'completed';
      current.phase = 'done';
      current.error = failed.length
        ? {
            code: 'item_failures',
            message: 'Some items failed; inspect paginated item results',
            retryable: failed.some((item) => item.error?.retryable === true),
          }
        : null;
      await manager.save(current);
    });
  }
}
