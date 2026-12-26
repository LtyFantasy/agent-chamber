/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 私有持久传输存储与统一限额。
 * [代码职责] 初始化跨发布存活的磁盘身份；不授予作业租约。
 * [权威文档] 线上 Agent Chamber docs/modules/docspace-transfer.md；plans/docspace-unified-zip.md §2。
 * [关键不变量] 身份首次创建后持久化；不可用磁盘不领作业；状态不公开本地路径。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { DOC_SPACE_TRANSFER_LIMITS, DocSpaceTransferLimits } from '@agent-chamber/shared';
import { DocTransferFileStore, transferLimits } from './transfer-file-store';
import { DocSpaceArchiveCodec } from './archive-codec';

/** Positive integer env parsing; reject bad configuration instead of disabling caps. */
function integer(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
    throw new Error(`Invalid ${name}`);
  return Number(value);
}

/** Environment names are shared by store and codec through this one object. */
export function configuredTransferLimits(): DocSpaceTransferLimits {
  return transferLimits(
    Object.fromEntries(
      Object.entries(DOC_SPACE_TRANSFER_LIMITS).map(([key, value]) => [
        key,
        integer(
          `DOC_TRANSFER_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`,
          value,
        ),
      ]),
    ),
  );
}

@Injectable()
export class DocTransferRuntime implements OnModuleInit {
  /** One cap set for ZIP validation, upload and export. */
  readonly limits = configuredTransferLimits();
  /** Independent bounded legacy physical/compact semantics. */
  readonly legacyPhysicalBytes = 32 * 1024 * 1024;
  /** Maximum compact UTF-8 JSON bytes. */
  readonly legacyCompactBytes = 10 * 1024 * 1024;
  /** Stable state directory deliberately outside cwd, dist and release artifacts. */
  readonly root = resolve(
    process.env.DOC_TRANSFER_DIR || join(homedir(), '.local/state/agent-chamber/doc-transfers'),
  );
  /** Complete target origin used to restore HTTP(S) autolinks. */
  readonly origin = new URL(
    process.env.DOC_TRANSFER_PUBLIC_ORIGIN || process.env.FRONTEND_URL || 'http://localhost:8742',
  ).origin;
  /** Separate public API base supports local Web/API ports and deployments without a Web reverse proxy. */
  readonly apiBaseUrl = new URL(
    process.env.DOC_TRANSFER_PUBLIC_API_BASE_URL || '/api/v1',
    this.origin,
  )
    .toString()
    .replace(/\/+$/, '');
  /** Jobs retain private files for one day by default. */
  readonly retentionMilliseconds = integer('DOC_TRANSFER_RETENTION_SECONDS', 86400) * 1000;
  /** Default-on worker can be disabled for deterministic tests or dedicated API processes. */
  readonly workerEnabled = process.env.DOC_TRANSFER_WORKER_ENABLED !== 'false';
  /** Streaming archive codec; contains no business writes. */
  readonly codec = new DocSpaceArchiveCodec(this.limits);
  /** Available only after durable initialization. */
  private initializedStore: DocTransferFileStore | null = null;
  /** Initialization failure stays local and does not disable ordinary document APIs. */
  private readonly logger = new Logger(DocTransferRuntime.name);

  /** Recover the existing identity; the first creation uses the store's exclusive file protocol. */
  async onModuleInit(): Promise<void> {
    try {
      let identity = process.env.DOC_TRANSFER_STORAGE_OWNER;
      if (!identity) {
        try {
          identity = await readFile(join(this.root, '.storage-identity'), 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const store = new DocTransferFileStore(this.root, identity || randomUUID(), this.limits);
      try {
        await store.initialize();
      } catch (error) {
        // Another process may have won first initialization. Re-read the durable identity, never replace it.
        if (identity) throw error;
        const winner = new DocTransferFileStore(
          this.root,
          await readFile(join(this.root, '.storage-identity'), 'utf8'),
          this.limits,
        );
        await winner.initialize();
        this.initializedStore = winner;
        return;
      }
      this.initializedStore = store;
    } catch {
      this.logger.error(
        'DocSpace transfer storage unavailable; configure a persistent DOC_TRANSFER_DIR',
      );
    }
  }

  /** Throw a safe actionable 503; no path/underlying filesystem error leaks to clients. */
  get store(): DocTransferFileStore {
    if (!this.initializedStore)
      throw new ServiceUnavailableException(
        'Transfer storage unavailable; ask the administrator to configure DOC_TRANSFER_DIR',
      );
    return this.initializedStore;
  }
}
