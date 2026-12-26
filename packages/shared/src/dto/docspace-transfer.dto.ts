/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace transfer interchange contracts
 * =============================================================================
 * [功能概念] Portable ZIP manifests and bounded job projections, independent of legacy JSON v1/v2.
 * [代码职责] Shared manifest, limits and closed parent kind/status/phase definitions for backend and Web.
 * [权威文档] DocSpace plans/docspace-unified-zip.md §1/§2/Closed shared job state contract;
 *   docs/modules/docspace-transfer.md (DocSpace 大空间导入导出, 2fbe45ee-f019-4240-b148-d0620118e2a3).
 * [关键不变量] sourceRevision identifies source payload; sha256 identifies archived file bytes.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 backend manifest validation 与后续 DB CHECK/API 消费方
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复先核根因、影响面与风险匹配测试，再验证实际结果
 * =============================================================================
 */
import type { Visibility } from '../enums';
import type { DocRouteCodeEntryType } from './docspace-response.dto';

/** Independent archive identifier; never reuse the legacy JSON formatVersion. */
export const DOC_SPACE_ARCHIVE_FORMAT = 'agent-chamber-docspace-archive' as const;
/** First portable ZIP contract. Unknown versions must be rejected rather than guessed. */
export const DOC_SPACE_ARCHIVE_VERSION = 1 as const;
/** Server-owned transfer kinds, also used by future database CHECK constraints. */
export const DOC_SPACE_TRANSFER_KINDS = ['export', 'import'] as const;
/** Closed parent states; failed items cannot produce a completed parent. */
export const DOC_SPACE_TRANSFER_STATUSES = [
  'uploading',
  'queued',
  'running',
  'awaiting_confirmation',
  'completed',
  'completed_with_errors',
  'failed',
  'expired',
] as const;
/** Closed stages shared by persistence and light status consumers. */
export const DOC_SPACE_TRANSFER_PHASES = [
  'upload',
  'validate',
  'snapshot',
  'attachments',
  'archive',
  'categories',
  'documents',
  'bind_attachments',
  'routes',
  'space_meta',
  'done',
] as const;
/** Transfer kind. */
export type DocSpaceTransferKind = (typeof DOC_SPACE_TRANSFER_KINDS)[number];
/** Transfer status. */
export type DocSpaceTransferStatus = (typeof DOC_SPACE_TRANSFER_STATUSES)[number];
/** Transfer stage. */
export type DocSpaceTransferPhase = (typeof DOC_SPACE_TRANSFER_PHASES)[number];

/** All archive limits travel together; tests may supply smaller positive thresholds. */
export interface DocSpaceTransferLimits {
  /** Compressed ZIP/upload physical bytes. */
  maxArchiveBytes: number;
  /** Sum of actual expanded entry bytes, including manifest and README. */
  maxExpandedBytes: number;
  /** Maximum bytes for any ordinary document/attachment/README entry. */
  maxEntryBytes: number;
  /** Small bounded root JSON manifest; the only archive metadata buffered in memory. */
  maxManifestBytes: number;
  /** Includes root manifest and README. */
  maxEntries: number;
  /** Raw immutable upload part bytes. */
  maxPartBytes: number;
}
/** Explicit safety caps, not a measured capacity or performance promise. */
export const DOC_SPACE_TRANSFER_LIMITS: Readonly<DocSpaceTransferLimits> = Object.freeze({
  maxArchiveBytes: 256 * 1024 * 1024,
  maxExpandedBytes: 512 * 1024 * 1024,
  maxEntryBytes: 32 * 1024 * 1024,
  maxManifestBytes: 16 * 1024 * 1024,
  maxEntries: 10000,
  maxPartBytes: 5 * 1024 * 1024,
});

/** Archive file identity. It never describes the original source revision. */
export interface DocSpaceArchiveFile {
  /** Safe, unique ZIP entry path. */
  entryPath: string;
  /** Exact UTF-8 or binary file byte length. */
  sizeBytes: number;
  /** Lowercase SHA-256 of the archived bytes after link rewriting. */
  sha256: string;
}
/** One rewritten href occurrence, not a global string replacement rule. */
export interface DocSpaceArchiveLink {
  /** Source autolinks need a real offline Markdown wrapper and whole-token restoration; absent for ordinary hrefs. */
  sourceSyntax?: 'autolink';
  /** Zero-based ordinal amongst recognized href occurrences in the document. */
  occurrence: number;
  /** Exact source href, excluding Markdown delimiters. */
  originalHref: string;
  /** Exact relative href written to this archived document. */
  archiveHref: string;
  /** Included target type. */
  targetType: 'document' | 'attachment';
  /** Original source target ID; target UUIDs are allocated by import, never reused. */
  sourceTargetId: string;
  /** Ordinary logical .md links restore as logical links, platform URLs via target ID mapping. */
  style: 'platform' | 'logical-relative';
  /** Original fragment, including #; empty string means no fragment. */
  anchor: string;
}
/** Document metadata and content file reference; diagram files contain valid IR JSON. */
export interface DocSpaceArchiveDocument extends DocSpaceArchiveFile {
  /** Source-only identity. */
  sourceDocId: string;
  /** Exact platform path restored on import, independent of archive sanitization. */
  logicalPath: string;
  /** Document title. */
  title: string;
  /** Explicit null means no summary. */
  summary: string | null;
  /** Explicit null means no custom type; diagram keeps its IR content unmodified. */
  docType: string | null;
  /** Exact tags. */
  tags: string[];
  /** Portable category name, null means uncategorized. */
  category: string | null;
  /** Original payload revision token, not a checksum for reconstructed files. */
  sourceRevision: string | null;
  /** Href rewrites for this exact archived file. */
  links: DocSpaceArchiveLink[];
}
/** Original doc-bound attachment; ordinary binary files are first-class entries. */
export interface DocSpaceArchiveAttachment extends DocSpaceArchiveFile {
  /** Source-only attachment identity. */
  sourceAttachmentId: string;
  /** Source document owner. */
  sourceDocId: string;
  /** Unsanitized original filename for restoration/display. */
  originalName: string;
  /** Original MIME type. */
  mimeType: string;
  /** Optional independent thumbnail file identity. */
  thumbnail?: DocSpaceArchiveFile;
}
/** Portable category curation. */
export interface DocSpaceArchiveCategory {
  /** Category name. */
  name: string;
  /** Original slug. */
  slug: string;
  /** Explicit nullable description. */
  description: string | null;
  /** Stable display order. */
  sortOrder: number;
}
/** Portable route uses logical paths rather than source UUIDs. */
export interface DocSpaceArchiveRoute {
  /** Consumer intent. */
  intent: string;
  /** Route category. */
  category: string | null;
  /** Source logical path or explicit null for an unresolved source route. */
  primaryDocPath: string | null;
  /** Exact primary heading locator. */
  primaryHeadingPath: string | null;
  /** Optional secondary logical path. */
  secondaryDocPath: string | null;
  /** Exact secondary heading locator. */
  secondaryHeadingPath: string | null;
  /** Portable code entry. */
  codeEntry: string | null;
  /** Existing closed platform code-entry semantics. */
  codeEntryType: DocRouteCodeEntryType;
  /** Optional explanatory note. */
  codeEntryNote: string | null;
  /** Stable order. */
  sortOrder: number;
}
/** Explicit omission/external reference; import must not fetch it automatically. */
export interface DocSpaceArchiveReference {
  /** Source owner where known. */
  sourceDocId: string | null;
  /** Source attachment identity where known. */
  sourceAttachmentId: string | null;
  /** Exact original URL, or null for a non-URL omission. */
  href: string | null;
  /** Stable or descriptive reason, not silent loss. */
  reason: string;
}
/** Root manifest.json; no wrapper directory and no inline/base64 payloads. */
export interface DocSpaceArchiveManifest {
  /** Independent format identifier. */
  format: typeof DOC_SPACE_ARCHIVE_FORMAT;
  /** Explicit archive contract version. */
  version: typeof DOC_SPACE_ARCHIVE_VERSION;
  /** ISO export timestamp. */
  exportedAt: string;
  /** Source space identity, never target authorization. */
  sourceSpaceId: string;
  /** Partial describes filtering or missing assets; external URLs are listed separately. */
  completeness: 'complete' | 'partial';
  /** Portable source space curation. */
  space: {
    /** Space name. */
    name: string;
    /** Nullable space legend. */
    description: string | null;
    /** Explicit source visibility; import opt-in remains a business decision. */
    visibility: Visibility;
    /** Portable settings JSON. */
    settings: Record<string, unknown>;
  };
  /** Portable categories. */
  categories: DocSpaceArchiveCategory[];
  /** Portable routes. */
  routes: DocSpaceArchiveRoute[];
  /** Documents and their exact file identities. */
  documents: DocSpaceArchiveDocument[];
  /** Included originals and optional thumbnails. */
  attachments: DocSpaceArchiveAttachment[];
  /** Explicit missing/unavailable entries. */
  omitted: DocSpaceArchiveReference[];
  /** External references, never fetched during import. */
  externalReferences: DocSpaceArchiveReference[];
}
/** Small parent counters, never a per-item result array. */
export interface DocSpaceTransferCounters {
  /** Scheduled items. */
  totalItems: number;
  /** Durable successful phase receipts. */
  succeededItems: number;
  /** Failed items retained in the denominator. */
  failedItems: number;
  /** Registered immutable upload bytes. */
  uploadedBytes: number;
  /** Actual processed bytes. */
  processedBytes: number;
}
/** Exact server-generated target-path preview. */
export interface DocSpaceTransferPreview {
  /** Source identity, null when a historical JSON did not describe its source space. */
  sourceSpaceId: string | null;
  /** Bounded source display name, never the complete manifest. */
  sourceSpaceName: string;
  /** Source visibility for explicit overwrite confirmation. */
  sourceVisibility: Visibility;
  /** Portable category count. */
  categories: number;
  /** Portable route count. */
  routes: number;
  /** Paths not present in the target. */
  newDocuments: number;
  /** Paths already present in the target. */
  existingDocuments: number;
  /** Included attachment count. */
  attachments: number;
  /** Explicit omission count. */
  omitted: number;
  /** External references count. */
  externalReferences: number;
  /** Partial source package. */
  partial: boolean;
}
/** Light parent projection shared by future REST and Web consumers; no disk paths or content. */
export interface DocSpaceTransferSummary {
  /** Job UUID. */
  id: string;
  /** Target/source authorized space UUID. */
  spaceId: string;
  /** Export/import kind. */
  kind: DocSpaceTransferKind;
  /** Server-owned state. */
  status: DocSpaceTransferStatus;
  /** Server-owned stage. */
  phase: DocSpaceTransferPhase;
  /** Bounded numeric counters. */
  counters: DocSpaceTransferCounters;
  /** Validated import preview, absent before validation. */
  preview: DocSpaceTransferPreview | null;
  /** Server capability, never inferred by the client from status alone. */
  canConfirm: boolean;
  /** Same-job recovery capability. */
  canRetry: boolean;
  /** Completed export file is currently available. */
  canDownload: boolean;
  /** Current creator-equivalent privilege for the explicit metadata overwrite option. */
  canOverwriteSpaceMeta: boolean;
  /** Next sequential upload part; enables a client to resume after a lost response. */
  nextPart: number;
  /** Actual configured raw part cap. */
  maxPartBytes: number;
  /** Submitted display name for upload recovery, null for exports. */
  fileName: string | null;
  /** Submitted physical byte count, null for exports. */
  sizeBytes: number | null;
  /** Business mutation has begun; not equivalent to validation or upload writes. */
  businessWritesStarted: boolean;
  /** Safe bounded error summary, not raw archive content. */
  error: { code: string; message: string; retryable: boolean } | null;
  /** Creation timestamp. */
  createdAt: string;
  /** Latest checkpoint timestamp. */
  updatedAt: string;
  /** Artifact expiry timestamp. */
  expiresAt: string;
}
