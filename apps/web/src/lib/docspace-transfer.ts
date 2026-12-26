/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace file transfer client
 * =============================================================================
 * [功能概念] Original-file upload checkpoints and authenticated ZIP delivery.
 * [代码职责] Bounded File.slice uploads; no browser whole-package parsing/compression.
 * [权威文档] Agent Chamber docs/api-definition.md §16.25; plans/docspace-unified-zip.md §3.
 * [关键不变量] uploadedBytes is the offset; nextPart is only an index. Lost replies require a fresh checkpoint.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import type { DocSpaceTransferSummary, DocSpaceTransferPhase } from '@agent-chamber/shared';
import { Api } from './api';

/** Public item projection; deliberately excludes internal artifacts/manifest/content. */
export interface TransferItem {
  /** Receipt identity. */
  id: string;
  /** Business/validation phase. */
  phase: DocSpaceTransferPhase;
  /** Source display key, not a filesystem path. */
  sourceKey: string | null;
  /** Receipt status from the server. */
  status: 'pending' | 'succeeded' | 'failed' | 'skipped';
  /** Actual target identity when present. */
  targetId: string | null;
  /** Safe failure projection. */
  error: { code: string; message: string; retryable?: boolean } | null;
  /** Server attempt counter. */
  attempt: number;
}
/** Bounded item response with ordinary pagination. */
export interface TransferItemsPage {
  /** Current page receipts. */
  items: TransferItem[];
  /** Full matching receipt denominator. */
  total: number;
  /** Current one-based page. */
  page: number;
  /** Server page size. */
  pageSize: number;
  /** Full matching page count. */
  totalPages: number;
  /** Next page is available. */
  hasNext: boolean;
  /** Previous page is available. */
  hasPrev: boolean;
}

/** Resume only after the user reselects the original named/size-matched File. */
export async function uploadTransferFile(
  spaceId: string,
  jobId: string,
  file: File,
  signal: AbortSignal,
  onCheckpoint: (job: DocSpaceTransferSummary) => void,
): Promise<DocSpaceTransferSummary> {
  // A lost part response may already have committed. Never reuse a guessed client cursor.
  let job = await Api.docs.transfers.get(spaceId, jobId, signal);
  if (job.fileName !== file.name || job.sizeBytes !== file.size) {
    throw new Error('fileMismatch');
  }
  onCheckpoint(job);
  while (job.status === 'uploading' && job.counters.uploadedBytes < file.size) {
    signal.throwIfAborted();
    const offset = job.counters.uploadedBytes;
    if (offset < 0 || !Number.isSafeInteger(offset) || job.maxPartBytes <= 0) {
      throw new Error('invalidCheckpoint');
    }
    const part = file.slice(offset, Math.min(file.size, offset + job.maxPartBytes));
    const next = await Api.docs.transfers.uploadPart(spaceId, jobId, job.nextPart, part, signal);
    if (next.counters.uploadedBytes <= offset || next.counters.uploadedBytes > file.size) {
      throw new Error('invalidCheckpoint');
    }
    job = next;
    onCheckpoint(job);
  }
  signal.throwIfAborted();
  // Only the server's registered bytes authorize upload-complete, including exact-size recovery.
  if (job.status === 'uploading' && job.counters.uploadedBytes === file.size) {
    job = await Api.docs.transfers.completeUpload(spaceId, jobId, signal);
    onCheckpoint(job);
  }
  return job;
}

/** Trigger one download and always release the temporary browser URL, including click errors. */
export function downloadTransferBlob(blob: Blob, jobId: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  try {
    anchor.href = url;
    anchor.download = `docspace-${jobId}.zip`;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    // Let the browser begin the click-triggered download before releasing its backing Blob.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
