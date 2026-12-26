/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace ZIP transfer foundations
 * =============================================================================
 * [功能概念] Bounded portable archives and durable private artifacts, without business mutations.
 * [代码职责] Expose safe internal failures without choosing public HTTP/API error semantics.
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
/** Stable internal failures; stage B maps them to the appropriate HTTP/job response. */
export class DocTransferError extends Error {
  /** Machine-readable reason without paths, credentials or archive content. */
  readonly code:
    | 'invalid_archive'
    | 'unsupported_version'
    | 'limit_exceeded'
    | 'file_conflict'
    | 'storage_unavailable';
  /** Construct a bounded safe failure. */
  constructor(code: DocTransferError['code'], message: string) {
    super(message);
    this.name = 'DocTransferError';
    this.code = code;
  }
}
