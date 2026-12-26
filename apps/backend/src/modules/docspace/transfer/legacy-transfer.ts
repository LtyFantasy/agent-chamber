/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 历史 JSON v1/v2 转入统一的确认与持久恢复管线。
 * [代码职责] 固定 physical/BOM/compact 边界；复用 DTO 和媒体字节校验。
 * [权威文档] 线上 Agent Chamber plans/docspace-unified-zip.md §5；docs/api-definition.md §16.14b。
 * [关键不变量] 32MiB physical 不等于 10MiB compact；skipped 标记不占 included 32 份额度。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { readFile, stat } from 'fs/promises';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import {
  DOC_SPACE_ARCHIVE_FORMAT,
  DOC_SPACE_ARCHIVE_VERSION,
  Visibility,
} from '@agent-chamber/shared';
import { ImportDocBundleDto } from '../dto/import-doc-bundle.dto';
import { DOC_BUNDLE_ACCEPTED_FORMAT_VERSIONS } from '../doc-bundle.constants';
import {
  decodeAndVerifyBundleMedia,
  decodeAndVerifyBundleThumbnail,
} from '../../attachments/attachment-bundle-media';
import { DocTransferError } from './transfer-error';
import { DocTransferFileStore } from './transfer-file-store';
import { allocateDocumentEntryPaths, attachmentEntryPath } from './archive-paths';
import { rewriteArchiveLinks } from './archive-links';
import { TransferPackage } from './transfer-model';
import { slugify } from '../doc-slug.helper';
import { DocSpaceArchiveManifest } from '@agent-chamber/shared';

/** Parse at independently injectable physical/compact limits, without treating pretty whitespace as payload. */
export async function parseLegacyTransfer(
  path: string,
  physicalLimit = 32 * 1024 * 1024,
  compactLimit = 10 * 1024 * 1024,
): Promise<ImportDocBundleDto> {
  if ((await stat(path)).size > physicalLimit)
    throw new DocTransferError('limit_exceeded', 'Legacy JSON physical file exceeds 32MiB.');
  let value: unknown;
  try {
    value = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new DocTransferError('invalid_archive', 'Legacy JSON is not valid JSON.');
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > compactLimit)
    throw new DocTransferError(
      'limit_exceeded',
      'Legacy JSON compact payload exceeds 10MiB; re-export a unified ZIP.',
    );
  const dto = plainToInstance(ImportDocBundleDto, value);
  if (
    !dto ||
    typeof dto !== 'object' ||
    Array.isArray(dto) ||
    (
      await validate(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: true,
      })
    ).length
  )
    throw new DocTransferError('invalid_archive', 'Legacy JSON bundle shape is invalid.');
  if (!(DOC_BUNDLE_ACCEPTED_FORMAT_VERSIONS as readonly number[]).includes(dto.formatVersion))
    throw new DocTransferError(
      'unsupported_version',
      'Legacy JSON formatVersion must be 1 or 2; re-export from a compatible server.',
    );
  return dto;
}

/** Apply existing business field bounds before preview inserts path/item metadata; bodies remain on disk. */
export async function assertTransferMetadata(
  manifest: DocSpaceArchiveManifest,
  presence?: TransferPackage['legacyPresence'],
): Promise<void> {
  const metadata = plainToInstance(ImportDocBundleDto, {
    formatVersion: 1,
    space: manifest.space,
    categories: manifest.categories,
    routes: manifest.routes.map(({ codeEntryNote: _note, ...route }) => route),
    docs: manifest.documents.map((doc) => ({
      path: doc.logicalPath,
      content: '',
      title: presence?.[doc.sourceDocId]?.title === false ? undefined : doc.title,
      summary: doc.summary,
      docType: doc.docType,
      tags: doc.tags,
      category: doc.category,
    })),
  });
  if (
    (
      await validate(metadata, {
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: true,
      })
    ).length
  )
    throw new DocTransferError(
      'invalid_archive',
      'Archive curation exceeds the existing document, category or route field limits.',
    );
}

/** Convert a bounded historical JSON once to immutable files; no target business writes occur here. */
export async function normalizeLegacyTransfer(
  bundle: ImportDocBundleDto,
  store: DocTransferFileStore,
  jobId: string,
  attemptId: string,
): Promise<TransferPackage> {
  const sourceSpaceId = randomUUID();
  const docs = (bundle.docs ?? []).map((doc) => ({
    ...doc,
    sourceDocId: /^[a-f0-9-]{36}$/i.test(doc.docId ?? '') ? doc.docId! : randomUUID(),
  }));
  const entries = allocateDocumentEntryPaths(
    docs.map((doc) => ({
      sourceDocId: doc.sourceDocId,
      logicalPath: doc.path,
      docType: doc.docType ?? null,
    })),
  );
  const manifest: TransferPackage['manifest'] = {
    format: DOC_SPACE_ARCHIVE_FORMAT,
    version: DOC_SPACE_ARCHIVE_VERSION,
    exportedAt:
      bundle.exportedAt && Number.isFinite(Date.parse(bundle.exportedAt))
        ? bundle.exportedAt
        : new Date().toISOString(),
    sourceSpaceId,
    completeness: bundle.appliedFilters ? 'partial' : 'complete',
    space: {
      name: bundle.space.name,
      description: bundle.space.description ?? null,
      visibility: bundle.space.visibility ?? Visibility.OPEN,
      settings: bundle.space.settings ?? {},
    },
    categories: (bundle.categories ?? []).map((item) => ({
      name: item.name,
      slug: item.slug ?? slugify(item.name),
      description: item.description ?? null,
      sortOrder: item.sortOrder ?? 0,
    })),
    routes: (bundle.routes ?? []).map((item) => ({
      intent: item.intent,
      category: item.category ?? null,
      primaryDocPath: item.primaryDocPath ?? null,
      primaryHeadingPath: item.primaryHeadingPath ?? null,
      secondaryDocPath: item.secondaryDocPath ?? null,
      secondaryHeadingPath: item.secondaryHeadingPath ?? null,
      codeEntry: item.codeEntry ?? null,
      codeEntryType: item.codeEntryType ?? 'exact',
      codeEntryNote: null,
      sortOrder: item.sortOrder ?? 0,
    })),
    documents: [],
    attachments: [],
    omitted: [],
    externalReferences: [],
  };
  const files: TransferPackage['files'] = {};
  const legacyPresence: NonNullable<TransferPackage['legacyPresence']> = {};
  const invalidMedia: NonNullable<TransferPackage['invalidMedia']> = [];
  const sourceAttachmentIds = new Set<string>();
  for (const [index, media] of (bundle.formatVersion === 2 ? (bundle.media ?? []) : []).entries()) {
    const doc = docs.find((item) => item.path === media.docPath);
    if (media.skipped) {
      manifest.omitted.push({
        sourceDocId: doc?.sourceDocId ?? null,
        sourceAttachmentId: null,
        href: null,
        reason: media.skipped,
      });
      continue;
    }
    try {
      if (
        !doc ||
        !media.sourceAttachmentId ||
        !media.originalName ||
        !media.mimeType ||
        media.sizeBytes === undefined ||
        !media.sha256 ||
        !media.contentBase64
      )
        throw new DocTransferError(
          'invalid_archive',
          'Legacy included media is missing required ownership or byte metadata.',
        );
      const decoded = decodeAndVerifyBundleMedia({
        ...media,
        declaredMime: media.mimeType,
        sizeBytes: media.sizeBytes,
        sha256: media.sha256,
        contentBase64: media.contentBase64,
      });
      if (!decoded.ok)
        throw new DocTransferError(
          'invalid_archive',
          'Legacy media bytes do not match their declaration.',
        );
      const sourceAttachmentId = /^[a-f0-9-]{36}$/i.test(media.sourceAttachmentId)
        ? media.sourceAttachmentId
        : randomUUID();
      if (sourceAttachmentIds.has(sourceAttachmentId))
        throw new DocTransferError('invalid_archive', 'Legacy media pairing key is duplicated.');
      sourceAttachmentIds.add(sourceAttachmentId);
      const entryPath = attachmentEntryPath(sourceAttachmentId, media.originalName);
      const file = await store.writeArtifact(
        jobId,
        attemptId,
        `legacy_${randomUUID()}`,
        Readable.from([decoded.data]),
      );
      files[entryPath] = file;
      let thumbnail;
      if (media.thumbnail) {
        const decodedThumb = decodeAndVerifyBundleThumbnail(media.thumbnail);
        if (!decodedThumb.ok)
          throw new DocTransferError(
            'invalid_archive',
            'Legacy thumbnail bytes do not match their declaration.',
          );
        const entry = `attachments/${sourceAttachmentId}/thumbnail-${randomUUID()}.webp`;
        const thumb = await store.writeArtifact(
          jobId,
          attemptId,
          `legacy_${randomUUID()}`,
          Readable.from([decodedThumb.data]),
        );
        files[entry] = thumb;
        thumbnail = { entryPath: entry, sizeBytes: thumb.sizeBytes, sha256: thumb.sha256 };
      }
      manifest.attachments.push({
        sourceAttachmentId,
        sourceDocId: doc.sourceDocId,
        originalName: media.originalName,
        mimeType: media.mimeType,
        entryPath,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        ...(thumbnail ? { thumbnail } : {}),
      });
    } catch (error) {
      if (!(error instanceof DocTransferError) || error.code !== 'invalid_archive') throw error;
      invalidMedia.push({ key: `legacy-invalid-${index}`, sourceKey: media.docPath });
      manifest.omitted.push({
        sourceDocId: doc?.sourceDocId ?? null,
        sourceAttachmentId: null,
        href: null,
        reason: 'invalid_legacy_media',
      });
    }
  }
  const documentIndex = docs.map((doc) => ({
    sourceDocId: doc.sourceDocId,
    logicalPath: doc.path,
    entryPath: entries.get(doc.sourceDocId)!,
  }));
  for (const doc of docs) {
    const entryPath = entries.get(doc.sourceDocId)!;
    legacyPresence[doc.sourceDocId] = {
      title: doc.title !== undefined,
      summary: doc.summary !== undefined,
      docType: doc.docType !== undefined,
      tags: doc.tags !== undefined,
      categoryId: doc.category !== undefined,
    };
    // Legacy JSON never described its source space/origin. Keep unknown platform document URLs as external.
    const rewritten = rewriteArchiveLinks(doc.content, {
      document: {
        sourceDocId: doc.sourceDocId,
        logicalPath: doc.path,
        entryPath,
        docType: doc.docType ?? null,
      },
      documents: documentIndex,
      attachments: manifest.attachments,
      sourceSpaceId,
      legacyAttachmentOrigins: true,
    });
    const file = await store.writeArtifact(
      jobId,
      attemptId,
      `legacy_${randomUUID()}`,
      Readable.from([doc.content]),
    );
    files[entryPath] = file;
    manifest.documents.push({
      sourceDocId: doc.sourceDocId,
      logicalPath: doc.path,
      entryPath,
      title: doc.title ?? doc.path,
      summary: doc.summary ?? null,
      docType: doc.docType ?? null,
      tags: doc.tags ?? [],
      category: doc.category ?? null,
      sourceRevision: doc.contentHash ?? null,
      links: [],
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    });
    for (const reference of rewritten.unresolved)
      manifest.externalReferences.push({
        sourceDocId: doc.sourceDocId,
        sourceAttachmentId: null,
        href: reference.href,
        reason: reference.reason,
      });
  }
  for (const item of bundle.mediaOmitted ?? [])
    manifest.omitted.push({
      sourceDocId: docs.find((doc) => doc.path === item.docPath)?.sourceDocId ?? null,
      sourceAttachmentId: /^[a-f0-9-]{36}$/i.test(item.attachmentId) ? item.attachmentId : null,
      href: null,
      reason: item.reason,
    });
  if (manifest.omitted.length) manifest.completeness = 'partial';
  return {
    manifest,
    files,
    invalidMedia,
    legacyPresence,
    implicitCategoryNames: [
      ...new Set(
        docs
          .map((doc) => doc.category)
          .filter(
            (name): name is string =>
              !!name && !manifest.categories.some((category) => category.name === name),
          ),
      ),
    ],
  };
}
