/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace ZIP transfer foundations
 * =============================================================================
 * [功能概念] Bounded portable archives and durable private artifacts, without business mutations.
 * [代码职责] Own safe portable entry allocation independently of original logical paths.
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
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { DocTransferError } from './transfer-error';

/** Strict ZIP paths are distinct from original logical paths; reject ambiguous host paths. */
export function assertArchiveEntryPath(value: string): void {
  if (
    !value ||
    Buffer.byteLength(value) > 1024 ||
    /[<>:"|?*\\\x00-\x1f\x7f]/.test(value) ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value
      .split('/')
      .some(
        (p) =>
          !p ||
          Buffer.byteLength(p) > 255 ||
          p === '.' ||
          p === '..' ||
          /[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  ) {
    throw new DocTransferError('invalid_archive', 'Unsafe archive entry path.');
  }
}
/** Sanitize archive-only segments while preserving the separate original logical path. */
function safeSegment(value: string): string {
  const cleaned = value
    .normalize('NFC')
    .replace(/[<>:"|?*\\\x00-\x1f\x7f]/g, '_')
    .replace(/[. ]+$/g, '_');
  const safe = !cleaned || cleaned === '.' || cleaned === '..' ? '_' : cleaned;
  const portable = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) ? `_${safe}` : safe;
  if (Buffer.byteLength(portable) <= 240) return portable;
  const extension = posix.extname(portable);
  return (
    Array.from(portable).slice(0, 40).join('') +
    '~' +
    createHash('sha256').update(portable).digest('hex').slice(0, 16) +
    (Buffer.byteLength(extension) <= 20 ? extension : '')
  );
}
/** Reserve bytes for the final collision suffix and extension, trimming only the archive basename. */
function fitArchiveBasename(stem: string, suffix: string, extension: string): string {
  const budget = 255 - Buffer.byteLength(suffix) - Buffer.byteLength(extension);
  if (budget < 1)
    throw new DocTransferError(
      'invalid_archive',
      'Archive filename suffix exceeds its byte budget.',
    );
  let prefix = '';
  let bytes = 0;
  for (const char of stem) {
    const width = Buffer.byteLength(char);
    if (bytes + width > budget) break;
    prefix += char;
    bytes += width;
  }
  return prefix + suffix + extension;
}
/** Allocate deterministic readable document paths; case/Unicode/sanitization collisions get source-ID suffixes. */
export function allocateDocumentEntryPaths(
  documents: ReadonlyArray<{ sourceDocId: string; logicalPath: string; docType: string | null }>,
): Map<string, string> {
  const candidates = new Map<string, string>();
  const groups = new Map<string, string[]>();
  const ids = new Set<string>();
  for (const doc of documents) {
    if (ids.has(doc.sourceDocId.toLowerCase()))
      throw new DocTransferError('invalid_archive', 'Duplicate source document ID.');
    ids.add(doc.sourceDocId.toLowerCase());
    let path = 'documents/' + doc.logicalPath.split('/').map(safeSegment).join('/');
    if (doc.docType === 'diagram' && !path.toLowerCase().endsWith('.json')) path += '.json';
    const key = path.normalize('NFC').toLowerCase();
    candidates.set(doc.sourceDocId, path);
    groups.set(key, [...(groups.get(key) ?? []), doc.sourceDocId]);
  }
  const directories = new Set<string>();
  for (const path of candidates.values()) {
    const segments = path.normalize('NFC').toLowerCase().split('/');
    for (let index = 1; index < segments.length; index++)
      directories.add(segments.slice(0, index).join('/'));
  }
  const out = new Map<string, string>();
  const occupied = new Set<string>();
  for (const id of [...candidates.keys()].sort()) {
    let path = candidates.get(id)!;
    if (
      (groups.get(path.normalize('NFC').toLowerCase())?.length ?? 0) > 1 ||
      directories.has(path.normalize('NFC').toLowerCase())
    ) {
      const ext = posix.extname(path);
      const directory = posix.dirname(path);
      const stem = posix.basename(path, ext);
      const suffix = createHash('sha256').update(id).digest('hex').slice(0, 16);
      let counter = 0;
      do {
        path = posix.join(
          directory,
          fitArchiveBasename(stem, `~${suffix}${counter ? '-' + counter : ''}`, ext),
        );
        counter++;
      } while (
        groups.has(path.normalize('NFC').toLowerCase()) ||
        directories.has(path.normalize('NFC').toLowerCase()) ||
        occupied.has(path.normalize('NFC').toLowerCase())
      );
    }
    const finalExtension = posix.extname(path);
    path = posix.join(
      posix.dirname(path),
      fitArchiveBasename(posix.basename(path, finalExtension), '', finalExtension),
    );
    assertArchiveEntryPath(path);
    const key = path.normalize('NFC').toLowerCase();
    if (occupied.has(key))
      throw new DocTransferError('invalid_archive', 'Archive filename collision.');
    occupied.add(key);
    out.set(id, path);
  }
  return out;
}
/** Preserve attachment source identity in the directory; sanitize only the displayed filename. */
export function attachmentEntryPath(sourceAttachmentId: string, originalName: string): string {
  if (!/^[a-f0-9-]{36}$/i.test(sourceAttachmentId))
    throw new DocTransferError('invalid_archive', 'Invalid attachment source ID.');
  const path = `attachments/${sourceAttachmentId}/${safeSegment(originalName.replace(/\//g, '_'))}`;
  assertArchiveEntryPath(path);
  return path;
}
/** Encode each relative href segment, including spaces, parentheses and Unicode. */
export function relativeArchiveHref(sourceEntry: string, targetEntry: string, anchor = ''): string {
  const relative = posix.relative(posix.dirname(sourceEntry), targetEntry);
  return (
    relative
      .split('/')
      .map((segment) =>
        encodeURIComponent(segment).replace(
          /[!'()*]/g,
          (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
        ),
      )
      .join('/') + anchor
  );
}
