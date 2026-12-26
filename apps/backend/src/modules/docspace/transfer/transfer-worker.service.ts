/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] PG 租约驱动的单进程传输恢复。
 * [代码职责] 默认启用轮询；一件在途；heartbeat与到期私有文件回收。
 * [权威文档] 线上 Agent Chamber plans/docspace-unified-zip.md §2；docs/modules/docspace-transfer.md。
 * [关键不变量] 不持有会话连接；失去token后不mark-failed、不删除、不发布；只领本磁盘作业。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { rm } from 'fs/promises';
import { dirname } from 'path';
import { DocSpaceTransfer } from '../../../database/entities/doc-space-transfer.entity';
import { DocTransferRuntime } from './transfer-runtime.service';
import { DocTransferPersistenceService, DocTransferLease } from './transfer-persistence.service';
import { DocTransferPipeline } from './transfer-pipeline.service';
import { transferFailure } from './doc-transfer.service';

@Injectable()
export class DocTransferWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  /** One timer and one in-flight promise per process. PG arbitrates other processes. */
  private timer: NodeJS.Timeout | null = null;
  /** Shutdown lets the current token expire rather than declaring uncommitted work failed. */
  private stopped = false;
  /** Prevent local concurrent claim/cleanup loops. */
  private busy = false;
  /** Safe operational logs never include paths or archive text. */
  private readonly logger = new Logger(DocTransferWorker.name);
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly persistence: DocTransferPersistenceService,
    private readonly runtime: DocTransferRuntime,
    private readonly pipeline: DocTransferPipeline,
  ) {}

  /** Polling is default-on when the private store initialized successfully. */
  onApplicationBootstrap(): void {
    if (!this.runtime.workerEnabled) return;
    try {
      if (!this.runtime.store.storageIdentity) return;
    } catch {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick().catch(() =>
        this.logger.warn('Transfer worker poll failed; it will recover on the next poll'),
      );
    }, 1000);
    this.timer.unref();
  }

  /** Stop claiming immediately; stale owner publication is still rejected by PG. */
  onApplicationShutdown(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** One deterministic poll, public for small recovery tests without starting a server. */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    let pulse: NodeJS.Timeout | null = null;
    try {
      await this.cleanup();
      const job = await this.persistence.claim(this.runtime.store.storageIdentity);
      if (!job) return;
      const lease: DocTransferLease = {
        jobId: job.id,
        token: job.ownerToken!,
        storageOwner: job.storageOwner,
      };
      let lost = false;
      let pulsing = false;
      const alive = () => {
        if (lost || this.stopped) throw new Error('Transfer ownership stopped');
      };
      pulse = setInterval(() => {
        if (pulsing || lost) return;
        pulsing = true;
        void this.persistence
          .heartbeat(lease)
          .then((valid) => {
            if (!valid) lost = true;
          })
          .catch(() => {
            lost = true;
          })
          .finally(() => {
            pulsing = false;
          });
      }, 10000);
      pulse.unref();
      try {
        if (job.kind === 'export') await this.pipeline.export(job, lease, alive);
        else if (job.parameters.confirmed === true) await this.pipeline.import(job, lease, alive);
        else await this.pipeline.validate(job, lease, alive);
      } catch (error) {
        // Heartbeat is a read of current PG ownership as well as an extension. Never mark a stale job failed.
        if (lost || this.stopped || !(await this.persistence.heartbeat(lease))) return;
        await this.persistence.fenced(lease, async (manager, current) => {
          current.status = 'failed';
          current.error = transferFailure(error);
          await manager.save(current);
        });
      }
    } finally {
      if (pulse) clearInterval(pulse);
      this.busy = false;
    }
  }

  /** Expire under PG row locks first, then remove only permanently unclaimable local job namespaces. */
  private async cleanup(): Promise<void> {
    const expired = await this.db.transaction(async (manager) => {
      const rows: Array<{ id: string }> = await manager.query(
        `SELECT id FROM doc_space_transfers WHERE storage_owner=$1 AND expires_at<=clock_timestamp() AND COALESCE(artifacts->>'cleaned','false')<>'true' AND (status<>'running' OR lease_expires_at<=clock_timestamp()) ORDER BY expires_at FOR UPDATE SKIP LOCKED LIMIT 10`,
        [this.runtime.store.storageIdentity],
      );
      for (const row of rows)
        await manager.update(DocSpaceTransfer, row.id, {
          status: 'expired',
          ownerToken: null,
          leaseExpiresAt: null,
        });
      return rows;
    });
    for (const row of expired) {
      try {
        await rm(dirname(await this.runtime.store.localPath(`jobs/${row.id}/attempts`)), {
          recursive: true,
          force: true,
        });
        await this.db.query(
          "UPDATE doc_space_transfers SET artifacts=$2::jsonb WHERE id=$1 AND status='expired'",
          [row.id, JSON.stringify({ cleaned: true })],
        );
      } catch {
        this.logger.warn(`Transfer cleanup will retry for job ${row.id}`);
      }
    }
  }
}
