/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 收取已受理普通提名的终态，不推进或重发 Job。
 * [代码职责] 有界轮转，锁外只读 inspect v2，锁内复核和落账。
 * [权威文档] DocSpace docs/api-definition.md §19.12，docs/architecture.md §3.2.14，
 *   docs/spec.md §3.2.32，docs/database.md §4.36–4.37。
 * [关键不变量] GET 与启动恢复均不调用本服务。原回执与当前投影分离，alias 不持有 ID。
 *   不模拟用户、回取来源或外发正文。来源可见性仍由 MemoryAccessService 在读侧裁定。
 * [关联代码] MemoryReformationService 原归属与项目锁，MemoryFormationService 父请求落账。
 * [修改检查]
 *   □ 已读权威文档，确认设计意图
 *   □ 已核对不变量与关联代码
 *   □ 合同变化同步文档侧 AGENT-DOC-HOOK
 *   □ 修复前完成根因、影响面与验证
 * =============================================================================
 */
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, Repository } from 'typeorm';
import {
  MEMORY_FORMATION_OUTCOME,
  MEMORY_FORMATION_STATE,
  MEMORY_NOMINATION_STATUS,
  MEMORY_PROJECT_STATUS,
} from '@agent-chamber/shared';
import { MemoryFormationEvent } from '../../database/entities/memory-formation-event.entity';
import { MemoryNomination } from '../../database/entities/memory-nomination.entity';
import { MemoryProject } from '../../database/entities/memory-project.entity';
import { mapCompletedInspection } from './engines/formation-state.mapper';
import { MEMORY_ENGINE, type MemoryEngine } from './engines/memory-engine.interface';
import { effectiveAdmissionParentSql } from './memory-admission-proof';
import { MemoryProjectService } from './memory-project.service';
import { MemoryReformationService } from './memory-reformation.service';
import { MEMORY_PROJECTION_ACTION, MEMORY_RECOVERY_SCAN_LIMIT } from './memory.constants';

/** 定时器与启动恢复相互独立。多实例可以同时观察，只有锁内仍处于 submitted 的行能落账。 */
@Injectable()
export class MemoryProjectionCollector {
  private readonly logger = new Logger(MemoryProjectionCollector.name);
  /** UUID 全序翻页，不依赖 PG 微秒时间戳，也不让永久在途的首批占满每一轮。 */
  private cursor: string | null = null;
  /** 单进程不重叠，慢 Hub 不积压本地批次。 */
  private running = false;

  constructor(
    @InjectRepository(MemoryNomination) private readonly nominations: Repository<MemoryNomination>,
    private readonly projects: MemoryProjectService,
    private readonly reformation: MemoryReformationService,
    @Inject(MEMORY_ENGINE) private readonly engine: MemoryEngine | null,
  ) {}

  /** 每分钟最多一页，测试仅显式驱动。单行坏证据和暂时故障不阻塞下一行。 */
  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'memoryProjectionCollector',
    disabled: process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined,
  })
  async tick(): Promise<void> {
    if (!this.engine?.namespace || this.running) return;
    this.running = true;
    try {
      const page = this.submitted(this.nominations.manager);
      if (this.cursor) page.andWhere('n.id > :cursor', { cursor: this.cursor });
      const rows = await page.orderBy('n.id', 'ASC').limit(MEMORY_RECOVERY_SCAN_LIMIT).getMany();
      this.cursor = rows.length === MEMORY_RECOVERY_SCAN_LIMIT ? rows[rows.length - 1].id : null;
      for (const row of rows) {
        try {
          await this.collect(row);
        } catch {
          // 不记录 Hub 原响应、私有载荷或 TypeORM 的查询参数。
          this.logger.warn(`Skipped memory projection for ledger ${row.id}`);
        }
      }
    } catch {
      this.logger.error('Memory projection scan failed');
    } finally {
      this.running = false;
    }
  }

  /** 扫描和写入共用条件；显式操作一经预约，连同别名一起退出自动收取。 */
  private ordinary(manager: EntityManager) {
    return manager
      .getRepository(MemoryNomination)
      .createQueryBuilder('n')
      .addSelect(['n.content', 'n.rationale', 'n.admissionProof'])
      .where('n.status = :active AND n.deleted_at IS NULL AND n.correction_of IS NULL', {
        active: MEMORY_NOMINATION_STATUS.ACTIVE,
      })
      .andWhere('n.engine_nomination_id IS NOT NULL AND n.engine_job_id IS NOT NULL')
      .andWhere('n.admission_proof IS NOT NULL')
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM memory_reformation_executions ex
          WHERE ex.project_id = n.project_id AND
            (ex.canonical_ledger_id = n.id OR ex.canonical_parent_id = ${effectiveAdmissionParentSql('n')}))`,
      );
  }

  /** 项目和账本均有效的普通 submitted，明确不收 unknown、冲突或更正。 */
  private submitted(manager: EntityManager) {
    return this.ordinary(manager)
      .andWhere('n.formation_state = :submitted', { submitted: MEMORY_FORMATION_STATE.SUBMITTED })
      .andWhere(
        `EXISTS (SELECT 1 FROM memory_projects p
          WHERE p.id = n.project_id AND p.deleted_at IS NULL AND p.status = :projectStatus)`,
        { projectStatus: MEMORY_PROJECT_STATUS.ACTIVE },
      );
  }

  /** 无论请求行是 owner 还是 alias，必须在本项目定位到唯一可信、同源的原始 owner。 */
  private async uniqueOwner(
    manager: EntityManager,
    project: MemoryProject,
    receipt: Record<string, unknown>,
  ) {
    const owners = await this.ordinary(manager)
      .andWhere('n.project_id = :project AND n.engine_nomination_id = :parent', {
        project: project.id,
        parent: receipt.canonical_nomination_id ?? receipt.nomination_id,
      })
      .andWhere(
        `COALESCE(n.admission_proof->'wireObserved'->'receipt'->'duplicate',
                  n.admission_proof->'receipt'->'duplicate') = 'false'::jsonb`,
      )
      .setLock('pessimistic_write')
      .limit(2)
      .getMany();
    if (owners.length !== 1) return null;
    const owner = owners[0];
    const source = this.reformation.observedParent(project, owner);
    if (
      source?.duplicate !== false ||
      source.job_id !== receipt.job_id ||
      source.event_id !== receipt.event_id ||
      source.content_digest !== receipt.content_digest ||
      source.source_created_at !== receipt.source_created_at ||
      !isDeepStrictEqual(source.source_locators, receipt.source_locators)
    )
      return null;
    return owner;
  }

  /** alias 只镜像已落账的终态。即使投影 ID 相同也绝不复制 owner 的记忆 ID。 */
  private mirror(owner: MemoryNomination) {
    switch (owner.formationState) {
      case MEMORY_FORMATION_STATE.COMMITTED:
        return owner.engineMemoryIds?.length ? owner.formationState : null;
      case MEMORY_FORMATION_STATE.NO_MEMORY:
      case MEMORY_FORMATION_STATE.REJECTED:
        return owner.formationState;
      default:
        return null;
    }
  }

  /** HTTP 永远在锁外；项目、来源、原证明及账本状态在项目锁与行锁内再次核对。 */
  private async collect(row: MemoryNomination): Promise<void> {
    if (row.engineMemoryIds?.length) return;
    const project = await this.projects.findProjectOrThrow(row.projectId);
    if (
      project.status !== MEMORY_PROJECT_STATUS.ACTIVE ||
      !this.projects.engineAvailability(project).available
    )
      return;
    const receipt = this.reformation.observedParent(project, row);
    if (!receipt) return;
    const alias = receipt.duplicate === true;
    const started = Date.now();
    const value = alias ? null : await this.reformation.inspectSubmitted(project, row, receipt);
    const latencyMs = alias ? null : Date.now() - started;
    const mapping = value && mapCompletedInspection(value);
    if (!alias && !mapping) return;

    await this.nominations.manager.transaction('READ COMMITTED', async (manager) => {
      await this.reformation.lockProject(manager, project);
      const locked = await this.submitted(manager)
        .andWhere('n.id = :id', { id: row.id })
        .setLock('pessimistic_write')
        .getOne();
      if (!locked || !isDeepStrictEqual(locked, row)) return;
      const owner = await this.uniqueOwner(manager, project, receipt);
      if (!owner || owner.intent !== row.intent || (!alias && owner.id !== row.id)) return;
      const state = alias ? this.mirror(owner) : mapping?.formationState;
      if (!state) return;
      const ids = mapping?.memoryIds ?? [];
      // 不使用 save：保留原受理、来源、Job 和人工编辑时间，避免把 inspect 当作新提交。
      await manager.query(
        `UPDATE memory_nominations SET formation_state=$2, deferred=false,
          engine_memory_ids=$3::jsonb WHERE id=$1`,
        [row.id, state, ids.length ? JSON.stringify(ids) : null],
      );
      const events = manager.getRepository(MemoryFormationEvent);
      const rejected = state === MEMORY_FORMATION_STATE.REJECTED;
      await events.insert({
        projectId: project.id,
        ledgerId: row.id,
        category: row.category,
        actionKind: alias ? MEMORY_PROJECTION_ACTION.MIRROR : MEMORY_PROJECTION_ACTION.INSPECT,
        outcome: rejected
          ? MEMORY_FORMATION_OUTCOME.REJECTED
          : state === MEMORY_FORMATION_STATE.COMMITTED
            ? MEMORY_FORMATION_OUTCOME.MEMORY_COMMITTED
            : MEMORY_FORMATION_OUTCOME.NO_MEMORY,
        latencyMs,
        quotaConsumed: false,
        recoveryPath: rejected ? 'hub_manual_required' : 'inspect_backfill',
        diagnostics:
          rejected && value
            ? {
                engineReasonCode: value.reasonCode,
                errorDetail: value.errorDetail,
                failureClass: value.failureClass,
                requestId: value.requestId,
              }
            : null,
      });
    });
  }
}
