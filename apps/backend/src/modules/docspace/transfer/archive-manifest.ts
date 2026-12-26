/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace ZIP transfer foundations
 * =============================================================================
 * [功能概念] Bounded portable archives and durable private artifacts, without business mutations.
 * [代码职责] Own runtime manifest v1 schema, references and human-readable README.
 * [权威文档] DocSpace plans/docspace-unified-zip.md §1/§2/§5;
 *   docs/modules/docspace-transfer.md (DocSpace 大空间导入导出, 2fbe45ee-f019-4240-b148-d0620118e2a3).
 * [关键不变量] No whole-archive Buffer; source revisions and file checksums are different identities.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与当前归档/文件存储/链接消费者的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复先核根因、影响面与风险匹配测试，再验证实际结果
 * =============================================================================
 */
import {
  DOC_SPACE_ARCHIVE_FORMAT,
  DOC_SPACE_ARCHIVE_VERSION,
  DOC_ROUTE_CODE_ENTRY_TYPES,
  Visibility,
  type DocSpaceArchiveManifest,
  type DocSpaceArchiveFile,
  type DocSpaceTransferLimits,
} from '@agent-chamber/shared';
import { assertArchiveEntryPath, relativeArchiveHref } from './archive-paths';
import { transferLimits } from './transfer-file-store';
import { DocTransferError } from './transfer-error';

/** Fail closed without reflecting untrusted archive values. */
function invalid(): never {
  throw new DocTransferError(
    'invalid_archive',
    'Archive manifest schema or references are invalid.',
  );
}
/** JSON object guard (arrays/null are not records). */
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
/** Nonempty bounded semantic identifier/string; content itself is always a file. */
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 65536;
}
/** Nullable curation fields distinguish explicit clearing from absent keys. */
function nullable(value: unknown): boolean {
  return value === null || typeof value === 'string';
}
/** Exact source UUID, not a target identity allocation. */
function uuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  );
}
/** Check root/nested required key sets, rejecting payload-bearing unknown fields. */
function keys(value: Record<string, unknown>, required: string[], optional: string[] = []): void {
  if (
    required.some((key) => !Object.prototype.hasOwnProperty.call(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    invalid();
}
/** Validate an exact file descriptor and reserve its portable case-insensitive entry namespace. */
function file(
  value: unknown,
  prefix: string,
  entries: Set<string>,
  directories: Set<string>,
  limits: DocSpaceTransferLimits,
): asserts value is Record<string, unknown> & DocSpaceArchiveFile {
  if (
    !record(value) ||
    !text(value.entryPath) ||
    !value.entryPath.startsWith(prefix) ||
    !Number.isSafeInteger(value.sizeBytes) ||
    (value.sizeBytes as number) < 0 ||
    (value.sizeBytes as number) > limits.maxEntryBytes ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  )
    invalid();
  assertArchiveEntryPath(value.entryPath);
  const key = value.entryPath.normalize('NFC').toLowerCase();
  if (entries.has(key) || directories.has(key)) invalid();
  const segments = key.split('/');
  for (let index = 1; index < segments.length; index++) {
    const parent = segments.slice(0, index).join('/');
    if (entries.has(parent)) invalid();
    directories.add(parent);
  }
  entries.add(key);
}
/** Runtime validation for the independent ZIP v1 manifest, before any business write. */
export function assertArchiveManifest(
  value: unknown,
  overrides: Partial<DocSpaceTransferLimits> = {},
): asserts value is DocSpaceArchiveManifest {
  const limits = transferLimits(overrides);
  if (!record(value)) invalid();
  if (value.format !== DOC_SPACE_ARCHIVE_FORMAT)
    throw new DocTransferError(
      'invalid_archive',
      'This ZIP is not restorable. Import the old JSON backup or export a new ZIP from the source space.',
    );
  if (value.version !== DOC_SPACE_ARCHIVE_VERSION)
    throw new DocTransferError('unsupported_version', 'Unsupported DocSpace archive version.');
  keys(value, [
    'format',
    'version',
    'exportedAt',
    'sourceSpaceId',
    'completeness',
    'space',
    'categories',
    'routes',
    'documents',
    'attachments',
    'omitted',
    'externalReferences',
  ]);
  if (
    !text(value.exportedAt) ||
    !Number.isFinite(Date.parse(value.exportedAt)) ||
    !uuid(value.sourceSpaceId) ||
    !['complete', 'partial'].includes(value.completeness as string) ||
    !record(value.space)
  )
    invalid();
  keys(value.space, ['name', 'description', 'visibility', 'settings']);
  if (
    !text(value.space.name) ||
    !nullable(value.space.description) ||
    !Object.values(Visibility).includes(value.space.visibility as Visibility) ||
    !record(value.space.settings)
  )
    invalid();
  for (const key of [
    'categories',
    'routes',
    'documents',
    'attachments',
    'omitted',
    'externalReferences',
  ])
    if (!Array.isArray(value[key]) || (value[key] as unknown[]).length > limits.maxEntries)
      invalid();
  const documents = value.documents as unknown[];
  const attachments = value.attachments as unknown[];
  const entries = new Set(['manifest.json', 'readme.md']);
  const directories = new Set<string>();
  const docs = new Map<string, Record<string, unknown>>();
  const logicalPaths = new Set<string>();
  for (const doc of documents) {
    file(doc, 'documents/', entries, directories, limits);
    keys(doc, [
      'entryPath',
      'sizeBytes',
      'sha256',
      'sourceDocId',
      'logicalPath',
      'title',
      'summary',
      'docType',
      'tags',
      'category',
      'sourceRevision',
      'links',
    ]);
    if (
      !uuid(doc.sourceDocId) ||
      docs.has(doc.sourceDocId.toLowerCase()) ||
      !text(doc.logicalPath) ||
      logicalPaths.has(doc.logicalPath) ||
      !text(doc.title) ||
      !nullable(doc.summary) ||
      !nullable(doc.docType) ||
      !nullable(doc.category) ||
      !Array.isArray(doc.tags) ||
      !doc.tags.every((tag) => typeof tag === 'string') ||
      !(
        doc.sourceRevision === null ||
        (typeof doc.sourceRevision === 'string' && /^[a-f0-9]{64}$/.test(doc.sourceRevision))
      ) ||
      !Array.isArray(doc.links)
    )
      invalid();
    if (doc.docType === 'diagram' && doc.links.length !== 0) invalid();
    docs.set(doc.sourceDocId.toLowerCase(), doc);
    logicalPaths.add(doc.logicalPath);
  }
  const media = new Map<string, Record<string, unknown>>();
  for (const attachment of attachments) {
    file(attachment, 'attachments/', entries, directories, limits);
    keys(
      attachment,
      [
        'entryPath',
        'sizeBytes',
        'sha256',
        'sourceAttachmentId',
        'sourceDocId',
        'originalName',
        'mimeType',
      ],
      ['thumbnail'],
    );
    if (
      !uuid(attachment.sourceAttachmentId) ||
      media.has(attachment.sourceAttachmentId.toLowerCase()) ||
      !uuid(attachment.sourceDocId) ||
      !docs.has(attachment.sourceDocId.toLowerCase()) ||
      !attachment.entryPath.startsWith(`attachments/${attachment.sourceAttachmentId}/`) ||
      !text(attachment.originalName) ||
      !text(attachment.mimeType)
    )
      invalid();
    media.set(attachment.sourceAttachmentId.toLowerCase(), attachment);
    if (attachment.thumbnail !== undefined) {
      file(
        attachment.thumbnail,
        `attachments/${attachment.sourceAttachmentId}/`,
        entries,
        directories,
        limits,
      );
      keys(attachment.thumbnail, ['entryPath', 'sizeBytes', 'sha256']);
    }
  }
  if (entries.size > limits.maxEntries)
    throw new DocTransferError(
      'limit_exceeded',
      'Archive entry count exceeds the configured limit.',
    );
  for (const doc of docs.values()) {
    const occurrences = new Set<number>();
    for (const link of doc.links as unknown[]) {
      if (!record(link)) invalid();
      keys(
        link,
        [
          'occurrence',
          'originalHref',
          'archiveHref',
          'targetType',
          'sourceTargetId',
          'style',
          'anchor',
        ],
        ['sourceSyntax'],
      );
      if (
        !Number.isSafeInteger(link.occurrence) ||
        (link.occurrence as number) < 0 ||
        occurrences.has(link.occurrence as number) ||
        !text(link.originalHref) ||
        !text(link.archiveHref) ||
        !uuid(link.sourceTargetId) ||
        !['document', 'attachment'].includes(link.targetType as string) ||
        !['platform', 'logical-relative'].includes(link.style as string) ||
        (link.sourceSyntax !== undefined && link.sourceSyntax !== 'autolink') ||
        (link.sourceSyntax === 'autolink' && link.style !== 'platform') ||
        typeof link.anchor !== 'string' ||
        (link.anchor !== '' && !link.anchor.startsWith('#'))
      )
        invalid();
      if (link.style === 'logical-relative' && link.targetType !== 'document') invalid();
      occurrences.add(link.occurrence as number);
      const target = (link.targetType === 'document' ? docs : media).get(
        link.sourceTargetId.toLowerCase(),
      );
      if (
        !target ||
        link.archiveHref !==
          relativeArchiveHref(doc.entryPath as string, target.entryPath as string, link.anchor)
      )
        invalid();
    }
  }
  const categories = new Set<string>();
  for (const category of value.categories as unknown[]) {
    if (!record(category)) invalid();
    keys(category, ['name', 'slug', 'description', 'sortOrder']);
    if (
      !text(category.name) ||
      categories.has(category.name) ||
      typeof category.slug !== 'string' ||
      category.slug.length > 128 ||
      !nullable(category.description) ||
      !Number.isSafeInteger(category.sortOrder)
    )
      invalid();
    categories.add(category.name);
  }
  for (const route of value.routes as unknown[]) {
    if (!record(route)) invalid();
    keys(route, [
      'intent',
      'category',
      'primaryDocPath',
      'primaryHeadingPath',
      'secondaryDocPath',
      'secondaryHeadingPath',
      'codeEntry',
      'codeEntryType',
      'codeEntryNote',
      'sortOrder',
    ]);
    if (
      !text(route.intent) ||
      !Number.isSafeInteger(route.sortOrder) ||
      !DOC_ROUTE_CODE_ENTRY_TYPES.includes(route.codeEntryType as never)
    )
      invalid();
    for (const key of [
      'category',
      'primaryDocPath',
      'primaryHeadingPath',
      'secondaryDocPath',
      'secondaryHeadingPath',
      'codeEntry',
      'codeEntryNote',
    ])
      if (!nullable(route[key])) invalid();
  }
  for (const reference of [
    ...(value.omitted as unknown[]),
    ...(value.externalReferences as unknown[]),
  ]) {
    if (!record(reference)) invalid();
    keys(reference, ['sourceDocId', 'sourceAttachmentId', 'href', 'reason']);
    if (
      !(
        reference.sourceDocId === null ||
        (uuid(reference.sourceDocId) && docs.has(reference.sourceDocId.toLowerCase()))
      ) ||
      !(reference.sourceAttachmentId === null || uuid(reference.sourceAttachmentId)) ||
      !nullable(reference.href) ||
      !text(reference.reason)
    )
      invalid();
  }
  if (value.completeness === 'complete' && (value.omitted as unknown[]).length) invalid();
}
/** Referenced payload files only; root manifest/README are handled by the codec itself. */
export function archivePayloadFiles(manifest: DocSpaceArchiveManifest): DocSpaceArchiveFile[] {
  return [
    ...manifest.documents,
    ...manifest.attachments.flatMap((file) => (file.thumbnail ? [file, file.thumbnail] : [file])),
  ];
}
/** Human-readable usage and omissions, kept bounded separately from the small manifest. */
export function archiveReadme(manifest: DocSpaceArchiveManifest): string {
  return `# ${manifest.space.name}\n\nThis is an Agent Chamber DocSpace archive (version 1).\nRead documents/ locally; import the complete ZIP into a writable target space to restore metadata and references.\nDo not rename files or edit manifest.json. Source revision tokens are not file checksums.\n\nCompleteness: ${manifest.completeness}\nDocuments: ${manifest.documents.length}\nAttachments: ${manifest.attachments.length}\nOmitted: ${manifest.omitted.length}\nExternal references: ${manifest.externalReferences.length}\n\nSee manifest.json for individual omission reasons and original references. External resources are not fetched during import.\n`;
}
