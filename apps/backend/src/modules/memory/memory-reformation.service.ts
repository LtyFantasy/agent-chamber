/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 显式 unknown/rejected parent → sole child；只读收取与严格正文验收。
 * [代码职责] 原 admission/来源归属证明、短事务预约、稳定 key、CAS 采纳与公开历史。
 * [权威文档] DocSpace docs/api-definition.md §19.12；docs/spec.md §3.2.32。
 * [关键不变量] 锁序 project→owner→operation；HTTP/Source I/O 锁外；绝不自动 ack/串代。
 * [关联代码] memory-formation.service.ts 与 memory-projection-collector.service.ts 共用项目锁和原受理证明。
 * [修改检查]
 *   □ 已读权威文档，确认设计意图
 *   □ 已核对不变量与关联代码
 *   □ 合同变化同步文档侧 AGENT-DOC-HOOK
 *   □ 修复前完成根因、影响面与验证
 * =============================================================================
 */
import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, In, IsNull, Not, Repository } from 'typeorm';
import {
  MEMORY_FORMATION_OUTCOME,
  MEMORY_FORMATION_STATE,
  MEMORY_NOMINATION_INTENT,
  MEMORY_NOMINATION_STATUS,
  MEMORY_PROJECT_STATUS,
} from '@agent-chamber/shared';
import { MemoryProject } from '../../database/entities/memory-project.entity';
import { MemoryNomination } from '../../database/entities/memory-nomination.entity';
import { MemoryFormationEvent } from '../../database/entities/memory-formation-event.entity';
import {
  MemoryReformationExecution,
  type MemoryExecutionSnapshot,
} from '../../database/entities/memory-reformation-execution.entity';
import type { UnifiedActor } from '../../common/types/actor.types';
import {
  MEMORY_ENGINE,
  type MemoryEngine,
  type MemoryEngineTarget,
  type MemoryEngineFailure,
  type MemoryNominationResult,
} from './engines/memory-engine.interface';
import { MemoryAccessService } from './memory-access.service';
import { MemoryProjectService, sameMemoryProjectBindings } from './memory-project.service';
import { buildSourceLocator } from './memory-content.assembler';
import {
  buildFormationHint,
  MEMORY_HINT,
  MEMORY_PROJECTION_ACTION,
  memoryNominationConflict,
  memoryProjectConflict,
  memorySourceRefForbidden,
  memoryUnavailable,
} from './memory.constants';
import { buildNominationIdempotencyKey, decodeStoredAdmissionProof } from './engines/hument.engine';
import {
  admissionSources,
  effectiveAdmissionParent,
  mergeAdmissionProof,
} from './memory-admission-proof';
import { mapFormationState } from './engines/formation-state.mapper';
import type { MemoryCurrentExecution } from './dto/memory-contract';
import type { RetryMemoryNominationDto } from './dto/nomination.dto';
import type { FormationHttpResult } from './memory-formation.service';

/** Public explicit modes share one durable execution but never exchange parent kinds. */
type ExplicitRetryMode = Exclude<NonNullable<RetryMemoryNominationDto['mode']>, 'continue'>;

/** Stable local payload binding, deliberately unrelated to Hument's opaque nomination ID algorithm. */
export function admissionPayloadDigest(
  project: MemoryProject,
  row: MemoryNomination,
  payload: { content: string; rationale: string; sourceLocators: string[] },
): string {
  return digest([
    project.engineWorkspaceId,
    project.engineActorId,
    // 旧 remember 的六元组与字节序列不变。新 preserve 增加意图，禁止同正文跨意图认领证明。
    ...(row.intent === MEMORY_NOMINATION_INTENT.PRESERVE ? [row.intent] : []),
    row.category,
    payload.content,
    payload.rationale,
    payload.sourceLocators,
  ]);
}

/** Hash only the supplied frozen evidence; never log or expose the input. */
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
/** String evidence must be bounded, nonempty and retain exact bytes. */
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}
/** Accept objects only, never arrays/prototype-coerced values. */
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** Preserve locator multiplicity and compare the complete public set without treating unverified as verification. */
function locators(receipt: Record<string, unknown>): string[] | null {
  if (!Array.isArray(receipt.source_locators) || receipt.source_locators.length > 4) return null;
  const values: string[] = [];
  for (const entry of receipt.source_locators) {
    if (!object(entry) || typeof entry.locator !== 'string' || entry.state !== 'unverified')
      return null;
    values.push(entry.locator);
  }
  return values.sort();
}

/** Partial literal wire observations remain history, but cannot alone authorize canonical Source ownership. */
function completeWireSource(receipt: Record<string, unknown>): boolean {
  return (
    locators(receipt) !== null &&
    typeof receipt.content_digest === 'string' &&
    /^[a-f0-9]{64}$/.test(receipt.content_digest) &&
    text(receipt.source_created_at) &&
    Number.isFinite(Date.parse(receipt.source_created_at))
  );
}

/** Engine-port diagnostics have already passed the Hument allowlist/shape gates; no raw receipt is copied. */
function diagnostics(value: MemoryNominationResult | null): Record<string, string> | null {
  if (!value) return null;
  const result = Object.fromEntries(
    Object.entries({
      engineReasonCode: value.reasonCode,
      errorDetail: value.errorDetail,
      failureClass: value.failureClass,
      requestId: value.requestId,
    }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  return Object.keys(result).length ? result : null;
}

/** Explicit operations are absent from legacy rows; historical ownership gaps fail closed. */
@Injectable()
export class MemoryReformationService {
  constructor(
    @InjectRepository(MemoryNomination) private readonly nominations: Repository<MemoryNomination>,
    private readonly access: MemoryAccessService,
    private readonly projects: MemoryProjectService,
    @Inject(MEMORY_ENGINE) private readonly engine: MemoryEngine | null,
  ) {}

  /** Pure snapshot classification: malformed persisted history never defaults to an unknown parent. */
  private operationMode(operation: MemoryReformationExecution): ExplicitRetryMode | null {
    return operation.parentSnapshot?.formationState === 'unknown'
      ? 'reform'
      : operation.parentSnapshot?.formationState === MEMORY_FORMATION_STATE.REJECTED
        ? 'retry_rejected'
        : null;
  }

  /** Current exact parent state selects an action, without certifying final Hub admission eligibility. */
  private currentParentMode(parent: MemoryNominationResult): ExplicitRetryMode | null {
    if (parent.outcome === 'unknown' && parent.jobState === 'provider_outcome_unknown')
      return 'reform';
    // Hub settlement permits only provider_rejected as a retry parent; validation rejection is terminal only for child collection.
    if (
      parent.outcome === MEMORY_FORMATION_OUTCOME.REJECTED &&
      parent.jobState === 'provider_rejected'
    )
      return 'retry_rejected';
    return null;
  }

  /** Pending actions and DB-only projections share this mode-specific instruction; the private key is never exposed. */
  private confirmationHint(mode: ExplicitRetryMode) {
    return {
      hintCode:
        mode === 'reform'
          ? MEMORY_HINT.REFORM_CONFIRMATION_REQUIRED
          : MEMORY_HINT.RETRY_REJECTED_CONFIRMATION_REQUIRED,
      hint:
        `Send {"mode":"${mode}","confirmPotentialProviderCost":true} ` +
        'to recover this SAME persisted operation key; do not create a new operation or nomination.',
    };
  }

  /** Recheck immutable winner evidence after races, before marking intent and before HTTP dispatch. */
  private assertOperationMode(
    row: MemoryNomination,
    operation: MemoryReformationExecution,
    dto: RetryMemoryNominationDto,
    requireConfirmation = false,
  ): void {
    const required = this.operationMode(operation);
    if (!required)
      this.fail(
        row,
        MEMORY_HINT.REFORM_EVIDENCE_INVALID,
        'parent_snapshot_state_invalid',
        operation,
      );
    if (dto.mode && dto.mode !== 'continue' && dto.mode !== required)
      this.fail(
        row,
        MEMORY_HINT.EXPLICIT_RETRY_MODE_MISMATCH,
        'frozen_parent_mode_mismatch',
        operation,
        required!,
      );
    if (requireConfirmation && !operation.childNominationId && dto.mode !== required)
      this.fail(row, this.confirmationHint(required!).hintCode, undefined, operation);
  }

  /** Server-owned instance identity is mandatory; no guessed namespace can authorize a new operation. */
  private namespace(): string {
    return this.engine?.namespace ?? '';
  }
  /** Only registered project identity may reach the original producer. */
  private target(project: MemoryProject): MemoryEngineTarget {
    if (!project.engineWorkspaceId || !project.engineActorId || !project.engineCredentialRef)
      throw memoryUnavailable('project_engine_unbound');
    return {
      workspaceId: project.engineWorkspaceId,
      actorId: project.engineActorId,
      credentialRef: project.engineCredentialRef,
    };
  }

  /** Existing operation lookup contains no HTTP and never reveals a cross-project winner. */
  async find(
    project: MemoryProject,
    row: MemoryNomination,
  ): Promise<MemoryReformationExecution | null> {
    if (row.correctionOf) return null;
    const owned = await this.nominations.manager
      .getRepository(MemoryReformationExecution)
      .find({ where: { projectId: project.id, canonicalLedgerId: row.id } });
    if (owned.length > 1)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_ambiguous');
    if (owned.length === 1) return owned[0];
    // Proof is select:false; navigation loads no private content and never calls the Hub.
    const persisted = await this.nominations
      .createQueryBuilder('entry')
      .addSelect('entry.admissionProof')
      .where('entry.id = :id', { id: row.id })
      .getOne();
    if (persisted) row.admissionProof = persisted.admissionProof;
    const parent = effectiveAdmissionParent(row);
    if (!parent) return null;
    const repository = this.nominations.manager.getRepository(MemoryReformationExecution);
    // History belongs to the original operation even when process configuration points at another Hub.
    const local = await repository.find({
      where: { projectId: project.id, canonicalParentId: parent },
    });
    if (local.length > 1)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_ambiguous');
    if (local.length === 1) return local[0];
    if (!this.namespace()) return null;
    const operation = await repository.findOne({
      where: {
        engineNamespace: this.namespace(),
        workspaceId: project.engineWorkspaceId!,
        actorId: project.engineActorId!,
        scope: 'actor_private',
        canonicalParentId: parent,
      },
    });
    if (operation && operation.projectId !== project.id)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_ambiguous');
    return operation;
  }

  /** Dual source gates protect alias execution details independently of the alias's own content. */
  async readable(
    actor: UnifiedActor | null,
    project: MemoryProject,
    row: MemoryNomination,
    operation: MemoryReformationExecution,
  ): Promise<boolean> {
    if (operation.projectId !== project.id) return false;
    const owner =
      operation.canonicalLedgerId === row.id
        ? row
        : await this.nominations.findOne({
            where: { id: operation.canonicalLedgerId, projectId: project.id },
          });
    if (!owner || owner.status !== MEMORY_NOMINATION_STATUS.ACTIVE) return false;
    const verdicts = await this.access.evaluateSourceRefs(actor, [
      ...(row.sourceRefs ?? []),
      ...(owner.sourceRefs ?? []),
    ]);
    return verdicts.every((value) => value.visible);
  }

  /** Bounded DB-only projection; no sources, provider bodies or credential references are included. */
  project(operation: MemoryReformationExecution, alias = false): MemoryCurrentExecution {
    const child = operation.childSnapshot
      ? {
          ...operation.childSnapshot,
          memoryIds: alias ? [] : (operation.childSnapshot.memoryIds ?? []),
        }
      : null;
    if (child) {
      delete child.contentDigest;
    }
    return {
      operationId: operation.id,
      canonicalLedgerId: operation.canonicalLedgerId,
      phase: this.operationMode(operation) ? operation.phase : 'evidence_invalid',
      parent: {
        ...operation.parentSnapshot,
        // Omit malformed optional state rather than falsifying the historical parent as unknown.
        ...(!this.operationMode(operation) ? { formationState: undefined } : {}),
      },
      child,
      acceptedEventId: operation.acceptedEventId,
    };
  }

  /** Batch operation/owner/source reads keep list GET bounded and free of Hub calls. */
  async projections(
    actor: UnifiedActor | null,
    project: MemoryProject,
    rows: MemoryNomination[],
  ): Promise<Map<string, MemoryReformationExecution>> {
    if (!rows.length) return new Map();
    const operations = await this.nominations.manager
      .getRepository(MemoryReformationExecution)
      .find({ where: { projectId: project.id } });
    if (!operations.length) return new Map();
    const owners = await this.nominations.find({
      where: {
        id: In([...new Set(operations.map((entry) => entry.canonicalLedgerId))]),
        projectId: project.id,
      },
    });
    const ownersById = new Map(
      owners
        .filter((owner) => owner.status === MEMORY_NOMINATION_STATUS.ACTIVE)
        .map((owner) => [owner.id, owner]),
    );
    const proofRows = await this.nominations
      .createQueryBuilder('entry')
      .select('entry.id')
      .addSelect('entry.admissionProof')
      .where('entry.id IN (:...ids)', { ids: rows.map((row) => row.id) })
      .getMany();
    const proofs = new Map(proofRows.map((entry) => [entry.id, entry.admissionProof]));
    for (const row of rows) row.admissionProof = proofs.get(row.id) ?? null;
    const candidates = rows
      .filter((row) => !row.correctionOf)
      .map((row) => ({
        row,
        operation: operations.find(
          (entry) =>
            entry.canonicalLedgerId === row.id ||
            entry.canonicalParentId === effectiveAdmissionParent(row),
        ),
      }))
      .filter(
        (entry): entry is { row: MemoryNomination; operation: MemoryReformationExecution } =>
          !!entry.operation && ownersById.has(entry.operation.canonicalLedgerId),
      );
    const refs = candidates.flatMap(({ row, operation }) => [
      ...(row.sourceRefs ?? []),
      ...(ownersById.get(operation.canonicalLedgerId)!.sourceRefs ?? []),
    ]);
    const verdicts = await this.access.evaluateSourceRefs(actor, refs);
    let cursor = 0;
    const result = new Map<string, MemoryReformationExecution>();
    for (const { row, operation } of candidates) {
      const count =
        (row.sourceRefs ?? []).length +
        (ownersById.get(operation.canonicalLedgerId)!.sourceRefs ?? []).length;
      if (verdicts.slice(cursor, cursor + count).every((entry) => entry.visible))
        result.set(row.id, operation);
      cursor += count;
    }
    return result;
  }

  /** One source of current phase semantics serves action, full detail and full list. */
  decorate(
    row: MemoryNomination,
    dto: import('./dto/memory-contract').MemoryNominationDto,
    operation: MemoryReformationExecution,
  ): void {
    const mode = this.operationMode(operation);
    if (!mode) {
      // Corrupt evidence must not turn a pure GET/full-list projection into an HTTP failure.
      dto.formationState = 'submitted';
      dto.deferred = false;
      dto.engineMemoryIds = [];
      dto.currentExecution = this.project(operation, row.id !== operation.canonicalLedgerId);
      dto.recoveryPath = 'hub_manual_required';
      dto.hintCode = MEMORY_HINT.REFORM_EVIDENCE_INVALID;
      dto.hint =
        'Stop retries; the immutable parent outcome is missing or invalid. Contact the maintainer.';
      delete dto.engineDiagnostics;
      return;
    }
    const confirmation = this.confirmationHint(mode);
    const state =
      operation.phase === 'committed'
        ? 'committed'
        : operation.phase === 'no_memory'
          ? 'no_memory'
          : operation.phase === 'unknown'
            ? 'unknown'
            : operation.phase === MEMORY_FORMATION_STATE.REJECTED
              ? 'rejected'
              : 'submitted';
    dto.formationState = state;
    dto.deferred = operation.phase === 'observing';
    dto.engineMemoryIds =
      row.id === operation.canonicalLedgerId && state === 'committed'
        ? (operation.childSnapshot?.memoryIds ?? [])
        : [];
    dto.currentExecution = this.project(operation, row.id !== operation.canonicalLedgerId);
    dto.recoveryPath = ['unknown', 'rejected', 'evidence_invalid'].includes(operation.phase)
      ? 'hub_manual_required'
      : ['committed', 'no_memory'].includes(operation.phase)
        ? null
        : 'same_key_resend';
    const hint = buildFormationHint({
      formationState: state,
      recoveryPath: dto.recoveryPath,
      ledgerId: row.id,
    });
    dto.hintCode =
      operation.phase === 'evidence_invalid'
        ? MEMORY_HINT.REFORM_EVIDENCE_INVALID
        : !operation.childNominationId
          ? confirmation.hintCode
          : operation.phase === MEMORY_FORMATION_STATE.REJECTED
            ? MEMORY_HINT.EXPLICIT_RETRY_CHILD_REJECTED
            : hint.hintCode;
    dto.hint =
      operation.phase === 'evidence_invalid'
        ? 'Stop retries; execution evidence is inconsistent. Contact the maintainer.'
        : !operation.childNominationId
          ? confirmation.hint
          : operation.phase === MEMORY_FORMATION_STATE.REJECTED
            ? 'The existing child was rejected. Stop new execution requests; preserve this operation and contact the operator. No grandchild is created.'
            : operation.phase === 'unknown'
              ? 'The existing child outcome is unknown. Stop new execution requests and contact the operator; no grandchild is created.'
              : ['observing', 'verifying'].includes(operation.phase)
                ? 'Send an empty body or mode=continue to collect and verify the EXISTING child; no new admission.'
                : hint.hint;
    if (operation.childSnapshot?.diagnostics)
      dto.engineDiagnostics = operation.childSnapshot.diagnostics;
    else delete dto.engineDiagnostics;
    if (operation.latestAttempt && operation.phase !== 'evidence_invalid') {
      const failure = this.savedFailure(operation);
      const action = this.failureData(row, operation, failure);
      dto.hint = action.hint;
      dto.hintCode = action.hintCode;
      dto.engineDiagnostics = action.engineDiagnostics;
      dto.recoveryPath =
        action.hintCode === MEMORY_HINT.CONFIG_INVALID
          ? 'config_invalid'
          : action.hintCode === MEMORY_HINT.PARAM_INVALID
            ? 'param_invalid'
            : failure.httpStatus === 409
              ? null
              : 'same_key_resend';
    }
  }

  /** Existing operation response is also used after a stale parent request returns. */
  async response(
    actor: UnifiedActor,
    project: MemoryProject,
    row: MemoryNomination,
  ): Promise<FormationHttpResult | null> {
    if (row.correctionOf) return null;
    const operation = await this.find(project, row);
    if (!operation) return null;
    await this.requireSources(actor, project, row, operation);
    return this.result(project, row, operation);
  }

  /** Validate explicit inputs before any potentially paid verb, even for direct internal callers. */
  validate(dto: RetryMemoryNominationDto): void {
    if (
      !object(dto) ||
      Object.keys(dto).some((key) => !['mode', 'confirmPotentialProviderCost'].includes(key)) ||
      (dto.mode !== undefined &&
        (typeof dto.mode !== 'string' ||
          !['continue', 'reform', 'retry_rejected'].includes(dto.mode))) ||
      (dto.mode === 'reform' || dto.mode === 'retry_rejected'
        ? dto.confirmPotentialProviderCost !== true
        : dto.confirmPotentialProviderCost !== undefined)
    ) {
      throw new BadRequestException(
        'Use empty/continue, or mode=reform/retry_rejected with confirmPotentialProviderCost=true; identity, source and key overrides are forbidden.',
      );
    }
  }

  /** All network return branches share the final live publication gate, including errors and CAS losers. */
  async retry(
    actor: UnifiedActor,
    project: MemoryProject,
    row: MemoryNomination,
    dto: RetryMemoryNominationDto,
  ): Promise<FormationHttpResult | null> {
    try {
      const result = await this.run(actor, project, row, dto);
      if (result?.body.currentExecution) {
        const operation = await this.find(project, row);
        if (operation) await this.requireSources(actor, project, row, operation);
      }
      return result;
    } catch (error) {
      const response = (
        error as { response?: { data?: { currentExecution?: unknown; ledgerId?: string } } }
      ).response;
      if (response?.data?.ledgerId) response.data.ledgerId = row.id;
      if (response?.data?.currentExecution) {
        const operation = await this.find(project, row);
        if (operation) await this.requireSources(actor, project, row, operation);
      }
      throw error;
    }
  }

  /** Returns null only when legacy continue remains the correct path. */
  private async run(
    actor: UnifiedActor,
    project: MemoryProject,
    row: MemoryNomination,
    dto: RetryMemoryNominationDto,
  ): Promise<FormationHttpResult | null> {
    this.validate(dto);
    const explicit = dto.mode === 'reform' || dto.mode === 'retry_rejected';
    if (row.correctionOf && !explicit) return null;
    if (row.correctionOf)
      this.fail(
        row,
        dto.mode === 'reform'
          ? MEMORY_HINT.REFORM_OWNER_UNPROVEN
          : MEMORY_HINT.EXPLICIT_RETRY_PARENT_INELIGIBLE,
        'correction_not_supported',
      );
    let operation = await this.find(project, row);
    if (!operation && !explicit) return null;
    if (!this.engine?.reformNomination || !this.engine.inspectFormation || !this.namespace())
      throw memoryUnavailable('not_configured');
    if (operation) {
      await this.requireSources(actor, project, row, operation);
      if (row.id !== operation.canonicalLedgerId)
        this.assertStoredNamespace(row, operation.memoryNamespaceId, operation);
      if (
        operation.engineNamespace !== this.namespace() ||
        operation.workspaceId !== project.engineWorkspaceId ||
        operation.actorId !== project.engineActorId ||
        operation.scope !== 'actor_private'
      ) {
        throw memoryUnavailable('engine_error', {
          ledgerId: row.id,
          hintCode: MEMORY_HINT.CONFIG_INVALID,
          hint: 'Restore the original engine deployment and producer configuration before resuming this SAME operation. No Hub request was sent; never retarget its key or identity.',
          currentExecution: this.project(operation, row.id !== operation.canonicalLedgerId),
        });
      }
      this.assertOperationMode(row, operation, dto);
      if (
        ['committed', 'no_memory', 'unknown', 'rejected', 'evidence_invalid'].includes(
          operation.phase,
        )
      )
        return this.result(project, row, operation);
      if (!operation.childNominationId && !explicit) {
        if (
          operation.latestAttempt &&
          !['timeout', 'unreachable'].includes(String(operation.latestAttempt.kind))
        )
          this.throwFailure(project, row, operation, this.savedFailure(operation));
        this.fail(
          row,
          this.confirmationHint(this.operationMode(operation)!).hintCode,
          undefined,
          operation,
        );
      }
    }
    const target = this.target(project);
    if (!operation) row = await this.ensureAdmission(actor, project, row);
    else operation = await this.reload(operation.id, row.id);
    // Every call re-proves producer access to the exact parent, including a credential rotation.
    const parentId = operation?.canonicalParentId ?? effectiveAdmissionParent(row);
    if (!parentId)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_admission_unproven');
    const inspected = await this.engine.inspectNomination(target, { nominationId: parentId! });
    if (!inspected.ok) {
      if (operation) {
        const owner = await this.nominations.findOneBy({ id: operation.canonicalLedgerId });
        if (!owner) this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_missing');
        const recorded = await this.appendFailure(
          project,
          owner,
          operation,
          inspected.failure,
          MEMORY_PROJECTION_ACTION.INSPECT,
        );
        if (!recorded.adopted) return this.result(project, row, recorded.current);
        operation = recorded.current;
      }
      this.throwFailure(
        project,
        row,
        operation,
        inspected.failure,
        explicit ? (dto.mode as ExplicitRetryMode) : undefined,
      );
    }
    if (!inspected.ok) throw new Error('unreachable');
    const parent = inspected.value;
    let owner: MemoryNomination;
    if (operation) {
      const frozenOwner = await this.privateRow(actor, project, operation.canonicalLedgerId);
      // The operation's immutable evidence is authoritative, not rediscovery or a later ledger cache.
      frozenOwner.admissionProof = operation.admissionProof;
      if (
        !this.validAdmission(project, frozenOwner) ||
        effectiveAdmissionParent(frozenOwner) !== operation.canonicalParentId
      )
        this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'frozen_admission_invalid', operation);
      this.assertCurrentOwner(project, frozenOwner, parent, operation);
      owner = frozenOwner;
    } else owner = await this.proveOwner(actor, project, row, parent);
    if (!operation) {
      const required = this.currentParentMode(parent);
      if (!parent.jobId || !required)
        this.fail(
          row,
          MEMORY_HINT.EXPLICIT_RETRY_PARENT_INELIGIBLE,
          'original_parent_not_unknown_or_rejected',
        );
      if (dto.mode !== required)
        this.fail(
          row,
          MEMORY_HINT.EXPLICIT_RETRY_MODE_MISMATCH,
          'current_parent_mode_mismatch',
          undefined,
          required!,
        );
      const inspection = await this.engine.inspectFormation(target, parent.jobId!);
      if (required === 'reform') {
        if (!inspection.ok || !this.acknowledged(inspection.value, parent.jobId!, target))
          this.fail(row, MEMORY_HINT.REFORM_ACK_REQUIRED);
      } else {
        if (!inspection.ok) this.throwFailure(project, row, null, inspection.failure, required!);
        if (inspection.ok && !this.rejectedParentEvidence(inspection.value, parent))
          this.fail(
            row,
            MEMORY_HINT.REFORM_EVIDENCE_INVALID,
            'rejected_parent_projection_mismatch',
          );
      }
      if (!inspection.ok) throw new Error('unreachable');
      // These reads bind identity; the authorized Hub transaction checks settlement/no-Mutation/prefix/quota.
      this.assertStoredNamespace(row, String(inspection.value.namespace_id));
      this.assertStoredNamespace(owner, String(inspection.value.namespace_id));
      operation = await this.reserve(actor, project, owner, parent, inspection.value, required!);
    }
    if (operation.canonicalLedgerId !== owner.id)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_ambiguous');
    // Concurrent reservation may already have collected a child; never dispatch admission after that.
    operation = await this.reload(operation.id, row.id);
    this.assertOperationMode(row, operation, dto, true);
    if (!operation.childNominationId)
      operation = await this.markPending(project, owner, operation, dto);
    this.assertOperationMode(row, operation, dto, true);
    if (
      ['committed', 'no_memory', 'unknown', 'rejected', 'evidence_invalid'].includes(
        operation.phase,
      )
    )
      return this.result(project, row, operation);
    const admission = !operation.childNominationId;
    const result = admission
      ? await this.engine.reformNomination(target, {
          nominationId: operation.canonicalParentId,
          operationKey: operation.operationKey,
        })
      : await this.engine.inspectNomination(target, { nominationId: operation.childNominationId! });
    if (!result.ok) {
      const recorded = await this.appendFailure(
        project,
        owner,
        operation,
        result.failure,
        admission ? 'child_admission' : 'child_inspect',
      );
      if (!recorded.adopted) return this.result(project, row, recorded.current);
      this.throwFailure(project, row, recorded.current, result.failure);
    }
    const value = result.value;
    if (!this.validChild(operation, value)) {
      return this.persistThenPublish(
        actor,
        project,
        row,
        owner,
        operation,
        null,
        'evidence_invalid',
        [],
      );
    }
    let phase = 'observing';
    let ids: string[] = [];
    if (value.outcome === 'unknown' || value.jobState === 'provider_outcome_unknown')
      phase = 'unknown';
    else if (
      value.outcome === MEMORY_FORMATION_OUTCOME.REJECTED ||
      value.jobState === 'provider_rejected' ||
      value.jobState === 'validation_rejected'
    )
      phase = 'rejected';
    else if (value.outcome === 'no_memory' || value.outcome === 'no_change_validated')
      phase = 'no_memory';
    else if (value.jobState === 'committed') {
      phase = 'verifying';
      if (value.memoryIds.length > 0) {
        const evidence = await this.verify(target, operation, value.memoryIds);
        if (evidence === 'valid') {
          phase = 'committed';
          ids = value.memoryIds;
        } else if (evidence === 'invalid') phase = 'evidence_invalid';
      }
    }
    return this.persistThenPublish(actor, project, row, owner, operation, value, phase, ids);
  }

  /** The required v1 inspection binds the exact Job/namespace without fabricating unknown acknowledgement evidence. */
  private rejectedParentEvidence(
    value: Record<string, unknown>,
    parent: MemoryNominationResult,
  ): boolean {
    return (
      value.schema_version === 'hument-memory-formation-inspection-v1' &&
      value.job_id === parent.jobId &&
      value.state === parent.jobState &&
      text(value.namespace_id) &&
      /^[a-f0-9]{64}$/.test(String(value.membership_digest))
    );
  }

  /** Exact immutable acknowledgement and absence of local mutation are both required. */
  private acknowledged(
    value: Record<string, unknown>,
    job: string,
    target: MemoryEngineTarget,
  ): boolean {
    const receipt = value.recovery_receipt;
    return (
      value.job_id === job &&
      value.state === 'provider_outcome_unknown' &&
      value.local_commit_state === 'not_started' &&
      text(value.namespace_id) &&
      /^[a-f0-9]{64}$/.test(String(value.membership_digest)) &&
      object(receipt) &&
      receipt.job_id === job &&
      receipt.action === 'acknowledge_unknown_and_skip' &&
      receipt.original_state === value.state &&
      receipt.membership_digest === value.membership_digest &&
      receipt.workspace_id === target.workspaceId &&
      receipt.actor_id === target.actorId &&
      receipt.scope === 'actor_private' &&
      receipt.namespace_id === value.namespace_id &&
      text(receipt.recovery_id)
    );
  }

  /** Authorize the public Source row before selecting private frozen payload or contacting the Hub. */
  private async privateRow(
    actor: UnifiedActor,
    project: MemoryProject,
    id: string,
  ): Promise<MemoryNomination> {
    const visible = await this.nominations.findOneBy({ id, projectId: project.id });
    if (!visible)
      this.fail(
        { id } as MemoryNomination,
        MEMORY_HINT.REFORM_OWNER_UNPROVEN,
        'canonical_owner_missing',
      );
    const verdicts = await this.access.evaluateSourceRefs(actor, visible.sourceRefs ?? []);
    const denied = verdicts.findIndex((value) => !value.visible);
    if (denied >= 0) throw memorySourceRefForbidden(denied, 'source');
    const row = await this.nominations
      .createQueryBuilder('entry')
      .addSelect(['entry.content', 'entry.rationale', 'entry.admissionProof'])
      .where('entry.id = :id AND entry.project_id = :project', { id, project: project.id })
      .getOne();
    if (!row || row.status !== MEMORY_NOMINATION_STATUS.ACTIVE || row.correctionOf)
      this.fail(
        visible,
        MEMORY_HINT.REFORM_OWNER_UNPROVEN,
        'canonical_owner_inactive_or_correction',
      );
    return row;
  }

  /** Reconstruct only the fields actually sent by the existing ordinary nomination sender. */
  private frozenInput(row: MemoryNomination) {
    return {
      ledgerId: row.id,
      intent: row.intent,
      category: row.category,
      content: row.content,
      rationale: row.rationale,
      sourceLocators: (row.sourceRefs ?? []).map(buildSourceLocator),
    };
  }

  /** Independently validate either origin against the original key, frozen payload and project identity. */
  private validAdmission(project: MemoryProject, row: MemoryNomination, wireOnly = false): boolean {
    const sources = admissionSources(row.admissionProof);
    const bound = (record: Record<string, unknown>): boolean =>
      record.key === buildNominationIdempotencyKey(row.id) &&
      record.engineNamespace === this.namespace() &&
      record.workspaceId === project.engineWorkspaceId &&
      record.actorId === project.engineActorId &&
      record.payloadDigest === admissionPayloadDigest(project, row, this.frozenInput(row));
    const wire = sources.wireObserved;
    if (
      wire &&
      bound(wire) &&
      object(wire.receipt) &&
      typeof wire.receipt.duplicate === 'boolean' &&
      typeof wire.receipt.replay === 'boolean' &&
      wire.receipt.durable === true &&
      wire.receipt.accepted === true &&
      text(wire.receipt.nomination_id) &&
      completeWireSource(wire.receipt) &&
      !wire.receipt.retry_of_nomination_id &&
      (wire.receipt.duplicate === true ||
        !wire.receipt.canonical_nomination_id ||
        wire.receipt.canonical_nomination_id === wire.receipt.nomination_id)
    )
      return true;
    if (wireOnly) return false;
    const stored = sources.storedAdmission;
    const proof = stored?.proof;
    return !!(
      stored &&
      bound(stored) &&
      decodeStoredAdmissionProof(proof) !== null &&
      object(proof) &&
      proof.payload_matches === true &&
      !proof.retry_of_nomination_id &&
      object(proof.producer) &&
      proof.producer.workspace_id === project.engineWorkspaceId &&
      proof.producer.actor_id === project.engineActorId &&
      proof.producer.scope === 'actor_private' &&
      proof.producer.adapter_version === 'nomination-v1' &&
      ['binding_id', 'namespace_id', 'adapter'].every((key) =>
        text(proof.producer && (proof.producer as Record<string, unknown>)[key]),
      ) &&
      (proof.admission_kind === 'alias' ||
        (proof.admission_kind === 'canonical' &&
          proof.nomination_id === proof.canonical_nomination_id))
    );
  }

  /**
   * 自动收取只接受原 key 的实收回执。历史缺证不补查，不以当前投影反推原归属；
   * alias 的 nomination_id 可以与 canonical 相同，必须看原回执的 duplicate。
   */
  observedParent(project: MemoryProject, row: MemoryNomination): Record<string, unknown> | null {
    const wire = admissionSources(row.admissionProof).wireObserved;
    const receipt = wire?.receipt;
    if (
      !this.namespace() ||
      wire?.credentialRef !== project.engineCredentialRef ||
      !object(receipt) ||
      !text(receipt.event_id) ||
      !text(receipt.job_id) ||
      receipt.job_id !== row.engineJobId ||
      receipt.nomination_id !== row.engineNominationId ||
      (receipt.canonical_nomination_id ?? receipt.nomination_id) !==
        effectiveAdmissionParent(row) ||
      (receipt.duplicate === true && !text(receipt.canonical_nomination_id)) ||
      (receipt.duplicate === false &&
        digest(locators(receipt)) !== digest(this.frozenInput(row).sourceLocators.sort())) ||
      !this.validAdmission(project, row, true)
    )
      return null;
    return receipt;
  }

  /** 只按原 ID 读当前 parent。绝不携带冻结正文、幂等键或启动显式操作。 */
  async inspectSubmitted(
    project: MemoryProject,
    row: MemoryNomination,
    receipt: Record<string, unknown>,
  ): Promise<MemoryNominationResult | null> {
    if (!this.engine || receipt.duplicate !== false || !row.engineNominationId) return null;
    const result = await this.engine.inspectNomination(this.target(project), {
      nominationId: row.engineNominationId,
    });
    if (!result.ok) return null;
    const value = result.value;
    const raw = value.currentEvidence;
    if (
      !raw ||
      raw.accepted !== true ||
      raw.durable !== true ||
      raw.duplicate !== false ||
      raw.deferred !== false ||
      raw.completeIds !== true ||
      raw.retry_of_nomination_id ||
      raw.event_id !== receipt.event_id ||
      value.jobId !== row.engineJobId ||
      (value.canonicalNominationId && value.canonicalNominationId !== row.engineNominationId)
    )
      return null;
    this.assertCurrentOwner(project, row, value);
    return value;
  }

  /** Canonical is an admission fact; alias projection IDs never promote an alias to owner. */
  private canonicalAdmission(row: MemoryNomination): boolean {
    const { wireObserved, storedAdmission } = admissionSources(row.admissionProof);
    if (
      wireObserved &&
      object(wireObserved.receipt) &&
      completeWireSource(wireObserved.receipt) &&
      typeof wireObserved.receipt.duplicate === 'boolean'
    )
      return wireObserved.receipt.duplicate === false;
    return object(storedAdmission?.proof) && storedAdmission.proof.admission_kind === 'canonical';
  }

  /** Read-only lookup failures describe only a lookup, never a nonexistent operation or new paid admission. */
  private lookupFailure(row: MemoryNomination, failure: MemoryEngineFailure): never {
    if (failure.httpStatus === 404)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'original_admission_missing');
    if (failure.kind === 'invalid_response')
      this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'stored_admission_invalid');
    const config = failure.httpStatus === 401 || failure.httpStatus === 403;
    const param = failure.httpStatus === 400;
    const retry =
      failure.kind === 'timeout' ||
      failure.kind === 'unreachable' ||
      failure.httpStatus === 429 ||
      (!!failure.httpStatus &&
        failure.httpStatus >= 500 &&
        failure.httpStatus <= 599 &&
        failure.retryable === true);
    throw memoryUnavailable('engine_error', {
      ledgerId: row.id,
      ...(failure.engineCode ? { engineCode: failure.engineCode } : {}),
      ...(failure.requestId ? { engineDiagnostics: { requestId: failure.requestId } } : {}),
      ...(config || param
        ? { hintCode: config ? MEMORY_HINT.CONFIG_INVALID : MEMORY_HINT.PARAM_INVALID }
        : {}),
      hint: config
        ? 'Stop and repair the original producer configuration before the original-key read-only lookup.'
        : param
          ? 'Stop and repair the server inspect-v2 contract/configuration; no v1 fallback or new nomination is allowed.'
          : retry
            ? 'Retry only this row’s original-key read-only proof lookup. No operation or child was created; do not submit a new nomination or key.'
            : 'Stop and ask the maintainer to investigate this read-only proof lookup failure; do not retry or submit a new nomination.',
    });
  }

  /** Supplement one missing source under the same project→ledger serial point as late ordinary wire writes. */
  private async ensureAdmission(
    actor: UnifiedActor,
    project: MemoryProject,
    request: MemoryNomination,
  ): Promise<MemoryNomination> {
    const row = await this.privateRow(actor, project, request.id);
    if (this.validAdmission(project, row)) return row;
    const sources = admissionSources(row.admissionProof);
    if (
      [sources.wireObserved, sources.storedAdmission].some(
        (source) =>
          source &&
          (source.engineNamespace !== this.namespace() ||
            source.workspaceId !== project.engineWorkspaceId ||
            source.actorId !== project.engineActorId),
      )
    )
      this.lookupFailure(row, {
        kind: 'http',
        httpStatus: 403,
        engineCode: 'original_identity_changed',
        message: 'Original identity changed.',
        latencyMs: 0,
      });
    if (sources.storedAdmission)
      this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'stored_binding_invalid');
    const result = await this.engine!.inspectStoredAdmission(
      this.target(project),
      this.frozenInput(row),
    );
    if (!result.ok) this.lookupFailure(row, result.failure);
    if (!result.ok) throw new Error('unreachable');
    const proof = result.value;
    // Hub authenticates the current binding/adapter against the immutable row (0967c274 app/formation.go263–264,
    // sqlite/formation_nomination_admission_proof.go22–47). CredentialRef and the ACK initiator are not producer proof.
    if (!proof.payload_matches)
      this.fail(row, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'frozen_payload_mismatch');
    if (
      proof.retry_of_nomination_id ||
      proof.producer.workspace_id !== project.engineWorkspaceId ||
      proof.producer.actor_id !== project.engineActorId ||
      proof.producer.scope !== 'actor_private' ||
      proof.producer.adapter_version !== 'nomination-v1' ||
      (proof.admission_kind === 'canonical' &&
        proof.nomination_id !== proof.canonical_nomination_id) ||
      (effectiveAdmissionParent(row) &&
        effectiveAdmissionParent(row) !== proof.canonical_nomination_id)
    )
      this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'stored_identity_or_lineage_invalid');
    const incoming = {
      evidenceVersion: 2,
      wireObserved: null,
      storedAdmission: {
        source: 'engine-stored-admission',
        key: buildNominationIdempotencyKey(row.id),
        payloadDigest: admissionPayloadDigest(project, row, this.frozenInput(row)),
        engineNamespace: this.namespace(),
        workspaceId: project.engineWorkspaceId,
        actorId: project.engineActorId,
        credentialRef: project.engineCredentialRef,
        proof,
      },
    };
    const live = await this.projects.findProjectOrThrow(project.id);
    if (live.status !== MEMORY_PROJECT_STATUS.ACTIVE)
      throw memoryProjectConflict('Project is no longer active.');
    await this.access.assertProjectWrite(actor, live);
    await this.privateRow(actor, project, row.id);
    return this.nominations.manager.transaction('READ COMMITTED', async (manager) => {
      await this.lockProject(manager, project);
      const fresh = await manager
        .getRepository(MemoryNomination)
        .createQueryBuilder('entry')
        .addSelect(['entry.content', 'entry.rationale', 'entry.admissionProof'])
        .where('entry.id=:id', { id: row.id })
        .setLock('pessimistic_write')
        .getOne();
      if (
        !fresh ||
        fresh.status !== MEMORY_NOMINATION_STATUS.ACTIVE ||
        fresh.correctionOf ||
        admissionPayloadDigest(project, fresh, this.frozenInput(fresh)) !==
          admissionPayloadDigest(project, row, this.frozenInput(row))
      )
        this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'frozen_ledger_changed');
      try {
        fresh.admissionProof = mergeAdmissionProof(fresh.admissionProof, incoming);
      } catch {
        this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'admission_binding_conflict');
      }
      await manager.query('UPDATE memory_nominations SET admission_proof=$2::jsonb WHERE id=$1', [
        fresh.id,
        JSON.stringify(fresh.admissionProof),
      ]);
      return fresh;
    });
  }

  /** Current Source/digest/time must match canonical evidence; alias/child timestamps have different roles. */
  private assertCurrentOwner(
    project: MemoryProject,
    owner: MemoryNomination,
    parent: MemoryNominationResult,
    operation?: MemoryReformationExecution,
  ): void {
    const raw = parent.currentEvidence;
    const sources = admissionSources(owner.admissionProof);
    const wire = sources.wireObserved?.receipt;
    const stored = sources.storedAdmission?.proof;
    const parentId = operation?.canonicalParentId ?? effectiveAdmissionParent(owner);
    if (
      !raw ||
      parent.engineNominationId !== parentId ||
      raw.nomination_id !== parentId ||
      !text(raw.source_created_at) ||
      typeof raw.content_digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(raw.content_digest) ||
      !locators(raw) ||
      digest(locators(raw)) !== digest((owner.sourceRefs ?? []).map(buildSourceLocator).sort())
    )
      this.fail(owner, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_source_mismatch', operation);
    if (operation) {
      if (
        raw.source_created_at !== operation.parentSnapshot.sourceCreatedAt ||
        raw.content_digest !== operation.parentSnapshot.contentDigest ||
        parent.jobId !== operation.parentSnapshot.jobId
      )
        this.fail(owner, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'frozen_parent_mismatch', operation);
    } else if (
      object(wire) &&
      (wire.nomination_id !== parentId ||
        (wire.content_digest !== undefined && wire.content_digest !== raw.content_digest) ||
        (wire.source_created_at !== undefined &&
          wire.source_created_at !== raw.source_created_at) ||
        (wire.source_locators !== undefined && digest(locators(wire)) !== digest(locators(raw))))
    )
      this.fail(owner, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_source_mismatch');
    if (
      object(stored) &&
      (stored.admission_kind !== 'canonical' ||
        stored.nomination_id !== parentId ||
        stored.canonical_nomination_id !== parentId ||
        stored.retry_of_nomination_id ||
        stored.content_digest !== raw.content_digest ||
        stored.created_at !== raw.source_created_at)
    )
      this.fail(
        owner,
        MEMORY_HINT.REFORM_EVIDENCE_INVALID,
        'canonical_stored_source_mismatch',
        operation,
      );
  }

  /** A stored alias proves only a pointer within the same exact namespace as the selected canonical parent. */
  private assertStoredNamespace(
    row: MemoryNomination,
    namespace: string,
    operation?: MemoryReformationExecution,
  ): void {
    const proof = admissionSources(row.admissionProof).storedAdmission?.proof;
    if (object(proof) && object(proof.producer) && proof.producer.namespace_id !== namespace)
      this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'producer_namespace_mismatch', operation);
  }

  /** Enumerate the complete local owner set, including legacy canonical rows with no proof or engine IDs. */
  private async proveOwner(
    actor: UnifiedActor,
    project: MemoryProject,
    request: MemoryNomination,
    parent: MemoryNominationResult,
  ): Promise<MemoryNomination> {
    const parentId = effectiveAdmissionParent(request);
    if (parent.engineNominationId !== parentId || !parent.currentEvidence)
      this.fail(request, MEMORY_HINT.REFORM_EVIDENCE_INVALID, 'canonical_projection_mismatch');
    if (this.canonicalAdmission(request)) this.assertCurrentOwner(project, request, parent);
    const candidates = await this.nominations
      .createQueryBuilder('entry')
      .addSelect('entry.admissionProof')
      .where('entry.project_id=:project AND entry.status=:status', {
        project: project.id,
        status: MEMORY_NOMINATION_STATUS.ACTIVE,
      })
      .getMany();
    const owners: MemoryNomination[] = [];
    for (const candidate of candidates) {
      if (candidate.correctionOf) continue;
      // Source equality narrows candidates only; original admission proof still decides ownership.
      if (
        digest((candidate.sourceRefs ?? []).map(buildSourceLocator).sort()) !==
        digest(locators(parent.currentEvidence!))
      )
        continue;
      const verdicts = await this.access.evaluateSourceRefs(actor, candidate.sourceRefs ?? []);
      if (verdicts.some((value) => !value.visible)) {
        if (candidate.id === request.id || effectiveAdmissionParent(candidate) === parentId)
          throw memorySourceRefForbidden(0, 'source');
        continue;
      }
      const privateCandidate = await this.privateRow(actor, project, candidate.id);
      const known = effectiveAdmissionParent(privateCandidate);
      if (known && known !== parentId) continue;
      let proven: MemoryNomination;
      try {
        proven = this.validAdmission(project, privateCandidate)
          ? privateCandidate
          : await this.ensureAdmission(actor, project, privateCandidate);
      } catch (error) {
        const data = (error as { response?: { data?: { hintCode?: string } } }).response?.data;
        if (candidate.id !== request.id && data?.hintCode === MEMORY_HINT.REFORM_OWNER_UNPROVEN)
          continue;
        throw error;
      }
      if (effectiveAdmissionParent(proven) === parentId && this.canonicalAdmission(proven))
        owners.push(proven);
    }
    if (owners.length !== 1)
      this.fail(
        request,
        MEMORY_HINT.REFORM_OWNER_UNPROVEN,
        owners.length > 1 ? 'canonical_owner_ambiguous' : 'canonical_admission_unproven',
      );
    const owner = owners[0];
    if (owner.intent !== request.intent)
      this.fail(request, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_intent_mismatch');
    this.assertCurrentOwner(project, owner, parent);
    const verdicts = await this.access.evaluateSourceRefs(actor, [
      ...(request.sourceRefs ?? []),
      ...(owner.sourceRefs ?? []),
    ]);
    if (verdicts.some((value) => !value.visible)) throw memorySourceRefForbidden(0, 'source');
    return owner;
  }

  /** Lock and compare the exact prepared project before any mutation; all calls use one manager. */
  async lockProject(manager: EntityManager, snapshot: MemoryProject): Promise<void> {
    const fresh = await manager
      .getRepository(MemoryProject)
      .findOne({ where: { id: snapshot.id }, lock: { mode: 'pessimistic_write' } });
    if (
      !fresh ||
      fresh.status !== MEMORY_PROJECT_STATUS.ACTIVE ||
      fresh.engine !== snapshot.engine ||
      fresh.engineWorkspaceId !== snapshot.engineWorkspaceId ||
      fresh.engineActorId !== snapshot.engineActorId ||
      fresh.engineCredentialRef !== snapshot.engineCredentialRef ||
      !sameMemoryProjectBindings(fresh.bindings, snapshot.bindings)
    )
      throw memoryProjectConflict(
        'Project configuration/permissions changed; re-read before retrying this same operation.',
      );
  }

  /** Reserve the sole operation before dispatch; uniqueness arbitrates independent processes and aliases. */
  private async reserve(
    actor: UnifiedActor,
    project: MemoryProject,
    owner: MemoryNomination,
    parent: MemoryNominationResult,
    formation: Record<string, unknown>,
    mode: ExplicitRetryMode,
  ): Promise<MemoryReformationExecution> {
    try {
      return await this.nominations.manager.transaction('READ COMMITTED', async (manager) => {
        await this.lockProject(manager, project);
        const locked = await manager
          .getRepository(MemoryNomination)
          .createQueryBuilder('entry')
          .addSelect('entry.admissionProof')
          .where('entry.id=:id', { id: owner.id })
          .setLock('pessimistic_write')
          .getOne();
        if (!locked || locked.status !== MEMORY_NOMINATION_STATUS.ACTIVE || locked.correctionOf)
          this.fail(
            owner,
            MEMORY_HINT.REFORM_OWNER_UNPROVEN,
            'canonical_owner_inactive_or_correction',
          );
        const repository = manager.getRepository(MemoryReformationExecution);
        const existing = await repository.findOne({
          where: {
            engineNamespace: this.namespace(),
            workspaceId: project.engineWorkspaceId!,
            actorId: project.engineActorId!,
            scope: 'actor_private',
            canonicalParentId: parent.engineNominationId,
          },
          lock: { mode: 'pessimistic_write' },
        });
        if (existing) {
          if (existing.projectId !== project.id || existing.canonicalLedgerId !== owner.id)
            this.fail(owner, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_ambiguous');
          return existing;
        }
        const previous = await manager.getRepository(MemoryFormationEvent).findOne({
          // 不拿已被收取终态取代的迟到回执作为显式操作的父快照。兼容旧 action_kind=NULL。
          where: [
            { ledgerId: owner.id, actionKind: Not(MEMORY_PROJECTION_ACTION.LATE) },
            { ledgerId: owner.id, actionKind: IsNull() },
          ],
          order: { createdAt: 'DESC', retryCount: 'DESC', id: 'DESC' },
        });
        const raw = parent.currentEvidence!;
        return repository.save(
          repository.create({
            projectId: project.id,
            canonicalLedgerId: owner.id,
            engineNamespace: this.namespace(),
            workspaceId: project.engineWorkspaceId!,
            actorId: project.engineActorId!,
            scope: 'actor_private',
            canonicalParentId: parent.engineNominationId,
            operationKey: `chamber-reform-${randomUUID()}`,
            credentialRef: project.engineCredentialRef!,
            confirmedBy: actor.id,
            confirmedAt: new Date(),
            memoryNamespaceId: String(formation.namespace_id),
            phase: 'prepared',
            version: 0,
            parentSnapshot: {
              nominationId: parent.engineNominationId,
              jobId: parent.jobId!,
              eventId: String(raw.event_id),
              formationState: mode === 'reform' ? 'unknown' : 'rejected',
              sourceCreatedAt: String(raw.source_created_at),
              contentDigest: String(raw.content_digest),
              ...(previous?.diagnostics
                ? { diagnostics: previous.diagnostics as Record<string, string> }
                : {}),
              inputTokens: null,
              outputTokens: null,
              costStatus: 'unknown',
            },
            sourceDigest: digest(locators(raw)),
            admissionProof: locked!.admissionProof!,
            parentEventId: previous?.id ?? null,
            childNominationId: null,
            childJobId: null,
            childSnapshot: null,
            acceptedEventId: null,
            latestAttemptEventId: null,
            latestAttempt: null,
          }),
        );
      });
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error;
      const existing = await this.find(project, owner);
      if (!existing || existing.canonicalLedgerId !== owner.id)
        this.fail(owner, MEMORY_HINT.REFORM_OWNER_UNPROVEN, 'canonical_owner_ambiguous');
      return existing!;
    }
  }

  /** Mark dispatch intention durably. Concurrent callers retain one key; network remains outside locks. */
  private async markPending(
    project: MemoryProject,
    owner: MemoryNomination,
    operation: MemoryReformationExecution,
    dto: RetryMemoryNominationDto,
  ): Promise<MemoryReformationExecution> {
    return this.nominations.manager.transaction('READ COMMITTED', async (manager) => {
      await this.lockProject(manager, project);
      const lockedOwner = await manager
        .getRepository(MemoryNomination)
        .findOne({ where: { id: owner.id }, lock: { mode: 'pessimistic_write' } });
      if (
        !lockedOwner ||
        lockedOwner.status !== MEMORY_NOMINATION_STATUS.ACTIVE ||
        lockedOwner.correctionOf
      )
        this.fail(
          owner,
          MEMORY_HINT.REFORM_OWNER_UNPROVEN,
          'canonical_owner_inactive_or_correction',
        );
      const repository = manager.getRepository(MemoryReformationExecution);
      const fresh = await this.reload(operation.id, owner.id, manager, true);
      this.assertOperationMode(owner, fresh, dto, true);
      if (fresh.phase === 'prepared') {
        await repository.update(
          { id: fresh.id, version: fresh.version },
          { phase: 'admission_pending', version: fresh.version + 1 },
        );
        fresh.phase = 'admission_pending';
        fresh.version += 1;
      }
      return fresh;
    });
  }

  /** Exact child lineage is checked before any foreign child IDs can enter public history. */
  private validChild(
    operation: MemoryReformationExecution,
    value: MemoryNominationResult,
  ): boolean {
    const raw = value.currentEvidence ?? value.admissionEvidence;
    return (
      !!raw &&
      text(value.engineNominationId) &&
      value.engineNominationId !== operation.canonicalParentId &&
      text(value.jobId) &&
      (!operation.childNominationId || operation.childNominationId === value.engineNominationId) &&
      (!operation.childJobId || operation.childJobId === value.jobId) &&
      raw.retry_of_nomination_id === operation.canonicalParentId &&
      raw.content_digest === operation.parentSnapshot.contentDigest &&
      raw.source_created_at === operation.parentSnapshot.sourceCreatedAt &&
      text(raw.admitted_at) &&
      text(raw.event_id) &&
      raw.durable === true &&
      raw.accepted === true &&
      typeof raw.replay === 'boolean' &&
      raw.duplicate === false &&
      digest(locators(raw)) === operation.sourceDigest
    );
  }

  /** Read engine directly before publishing mappings, avoiding get_memory's mapping prerequisite cycle. */
  private async verify(
    target: MemoryEngineTarget,
    operation: MemoryReformationExecution,
    ids: string[],
  ): Promise<'valid' | 'pending' | 'invalid'> {
    for (const id of ids) {
      const result = await this.engine!.readMemory(target, id);
      if (!result.ok) return 'pending';
      const value = result.value;
      const expected = {
        memory_id: id,
        namespace_id: operation.memoryNamespaceId,
        workspace_id: target.workspaceId,
        actor_id: target.actorId,
        scope: operation.scope,
      };
      // Contradictory identity is stronger than incomplete evidence and must stop ordinary retries.
      if (
        Object.entries(expected).some(
          ([key, wanted]) =>
            value.memory[key as keyof typeof value.memory] !== undefined &&
            value.memory[key as keyof typeof value.memory] !== wanted,
        )
      )
        return 'invalid';
      // Preserve explicit contradictions even if a different representation is malformed.
      const representations = value.representations.filter((entry: unknown) => object(entry));
      if (
        representations.some(
          (entry) =>
            (entry.memory_id !== undefined && entry.memory_id !== id) ||
            (entry.namespace_id !== undefined &&
              entry.namespace_id !== operation.memoryNamespaceId),
        )
      )
        return 'invalid';
      if (representations.length !== value.representations.length) return 'pending';
      if (
        value.partialExplicit !== true ||
        value.partial !== false ||
        Object.entries(expected).some(
          ([key, wanted]) => value.memory[key as keyof typeof value.memory] !== wanted,
        ) ||
        !value.representations.some(
          (entry) =>
            entry.current === true &&
            entry.memory_id === id &&
            entry.namespace_id === operation.memoryNamespaceId &&
            typeof entry.body === 'string' &&
            entry.body.trim().length > 0,
        )
      )
        return 'pending';
    }
    return 'valid';
  }

  /** Retain an already-sent operation receipt before denying a stale or revoked caller its projection. */
  private async persistThenPublish(
    actor: UnifiedActor,
    project: MemoryProject,
    request: MemoryNomination,
    owner: MemoryNomination,
    operation: MemoryReformationExecution,
    value: MemoryNominationResult | null,
    phase: string,
    ids: string[],
  ): Promise<FormationHttpResult> {
    let publicationError: unknown;
    try {
      await this.requireSources(actor, project, request, operation);
    } catch (error) {
      publicationError = error;
    }
    const accepted = await this.accept(
      project,
      owner,
      operation,
      value,
      phase,
      ids,
      publicationError === undefined,
    );
    if (publicationError) throw publicationError;
    return this.result(project, request, accepted);
  }

  /** Parent→owner→operation lock order; telemetry, CAS pointer and public ledger mapping commit together. */
  private async accept(
    project: MemoryProject,
    owner: MemoryNomination,
    operation: MemoryReformationExecution,
    value: MemoryNominationResult | null,
    phase: string,
    ids: string[],
    publishMapping = true,
  ): Promise<MemoryReformationExecution> {
    return this.nominations.manager.transaction('READ COMMITTED', async (manager) => {
      const freshProject = await manager
        .getRepository(MemoryProject)
        .findOne({ where: { id: project.id }, lock: { mode: 'pessimistic_write' } });
      const snapshotMatches =
        freshProject &&
        freshProject.status === MEMORY_PROJECT_STATUS.ACTIVE &&
        freshProject.engine === project.engine &&
        freshProject.engineWorkspaceId === project.engineWorkspaceId &&
        freshProject.engineActorId === project.engineActorId &&
        freshProject.engineCredentialRef === project.engineCredentialRef &&
        sameMemoryProjectBindings(freshProject.bindings, project.bindings);
      publishMapping = publishMapping && !!snapshotMatches;
      const locked = await manager
        .getRepository(MemoryNomination)
        .findOne({ where: { id: owner.id }, lock: { mode: 'pessimistic_write' } });
      publishMapping =
        publishMapping &&
        !!locked &&
        locked.status === MEMORY_NOMINATION_STATUS.ACTIVE &&
        !locked.correctionOf;
      const repository = manager.getRepository(MemoryReformationExecution);
      const fresh = await this.reload(operation.id, owner.id, manager, true);
      const events = manager.getRepository(MemoryFormationEvent);
      const event = await events.save(
        events.create({
          projectId: project.id,
          ledgerId: owner.id,
          category: owner.category,
          executionId: operation.id,
          actionKind: operation.childNominationId ? 'child_inspect' : 'child_admission',
          outcome:
            value?.outcome === 'memory_committed'
              ? 'memory_committed'
              : value?.outcome === 'no_memory' || value?.outcome === 'no_change_validated'
                ? 'no_memory'
                : value?.outcome === MEMORY_FORMATION_OUTCOME.REJECTED
                  ? 'rejected'
                  : value?.outcome === 'unknown'
                    ? 'unknown'
                    : 'deferred',
          reasonCode:
            phase === 'evidence_invalid' ? 'reform_evidence_invalid' : (value?.engineCode ?? null),
          latencyMs: null,
          quotaConsumed: true,
          inputTokens: null,
          outputTokens: null,
          retryCount: await events.count({ where: { ledgerId: owner.id } }),
          recoveryPath: ['unknown', 'rejected', 'evidence_invalid'].includes(phase)
            ? 'hub_manual_required'
            : phase === 'committed' || phase === 'no_memory'
              ? null
              : 'same_key_resend',
          diagnostics: diagnostics(value),
        }),
      );
      // A slower HTTP result remains append-only history and never replaces a more recent accepted execution.
      if (
        fresh.version !== operation.version ||
        ['committed', 'no_memory', 'unknown', 'rejected', 'evidence_invalid'].includes(fresh.phase)
      )
        return fresh;
      if (!publishMapping && phase === 'committed') {
        phase = 'verifying';
        ids = [];
      }
      const raw = value?.currentEvidence ?? value?.admissionEvidence;
      const child: MemoryExecutionSnapshot | null =
        value && raw
          ? {
              nominationId: value.engineNominationId,
              jobId: value.jobId!,
              eventId: String(raw.event_id),
              retryOfNominationId: operation.canonicalParentId,
              jobState: value.jobState,
              sourceCreatedAt: String(raw.source_created_at),
              admittedAt: String(raw.admitted_at),
              contentDigest: String(raw.content_digest),
              memoryIds: ids,
              ...(diagnostics(value) ? { diagnostics: diagnostics(value)! } : {}),
            }
          : fresh.childSnapshot;
      const updated = await repository.update(
        { id: fresh.id, version: operation.version },
        {
          phase,
          version: fresh.version + 1,
          childNominationId: value?.engineNominationId ?? fresh.childNominationId,
          childJobId: value?.jobId ?? fresh.childJobId,
          childSnapshot: child,
          acceptedEventId: value ? event.id : fresh.acceptedEventId,
          latestAttemptEventId: event.id,
          latestAttempt: null,
          credentialRef: project.engineCredentialRef!,
        },
      );
      if (updated.affected !== 1) return this.reload(fresh.id, owner.id, manager);
      const state =
        phase === 'committed'
          ? 'committed'
          : phase === 'no_memory'
            ? 'no_memory'
            : phase === 'unknown'
              ? 'unknown'
              : phase === MEMORY_FORMATION_STATE.REJECTED
                ? 'rejected'
                : 'submitted';
      if (publishMapping)
        await manager.query(
          `UPDATE memory_nominations SET formation_state=$2, deferred=$3, engine_memory_ids=$4::jsonb WHERE id=$1`,
          [
            owner.id,
            state,
            phase === 'observing',
            phase === 'committed' ? JSON.stringify(ids) : null,
          ],
        );
      return this.reload(fresh.id, owner.id, manager);
    });
  }

  /** A transport failure is history only: it must not overwrite an accepted child or pretend zero cost. */
  private async appendFailure(
    project: MemoryProject,
    owner: MemoryNomination,
    operation: MemoryReformationExecution,
    failure: MemoryEngineFailure,
    actionKind: string,
  ): Promise<{ current: MemoryReformationExecution; adopted: boolean }> {
    return this.nominations.manager.transaction('READ COMMITTED', async (manager) => {
      // Weak telemetry survives missing subjects: lock them when present, but never discard a sent attempt.
      await manager
        .getRepository(MemoryProject)
        .findOne({ where: { id: project.id }, lock: { mode: 'pessimistic_write' } });
      await manager
        .getRepository(MemoryNomination)
        .findOne({ where: { id: owner.id }, lock: { mode: 'pessimistic_write' } });
      const operations = manager.getRepository(MemoryReformationExecution);
      const current = await this.reload(operation.id, owner.id, manager, true);
      const config =
        failure.httpStatus === 403 ||
        failure.httpStatus === 401 ||
        ['binding_not_found', 'scope_denied'].includes(failure.engineCode ?? '');
      const param = failure.httpStatus === 400 || failure.httpStatus === 422;
      const events = manager.getRepository(MemoryFormationEvent);
      const event = await events.save(
        events.create({
          projectId: project.id,
          ledgerId: owner.id,
          category: owner.category,
          executionId: operation.id,
          actionKind,
          outcome: 'unknown',
          reasonCode: failure.engineCode ?? null,
          latencyMs: failure.latencyMs,
          quotaConsumed: failure.kind !== 'timeout' && failure.kind !== 'unreachable',
          inputTokens: null,
          outputTokens: null,
          retryCount: await events.count({ where: { ledgerId: owner.id } }),
          recoveryPath: config
            ? 'config_invalid'
            : param
              ? 'param_invalid'
              : failure.httpStatus === 409
                ? null
                : 'same_key_resend',
          diagnostics: {
            ...(failure.admissionCause ? { admissionCause: failure.admissionCause } : {}),
            ...(failure.requestId ? { requestId: failure.requestId } : {}),
          },
        }),
      );
      if (
        current.version !== operation.version ||
        ['committed', 'no_memory', 'unknown', 'rejected', 'evidence_invalid'].includes(
          current.phase,
        )
      )
        return { current, adopted: false };
      const safe = Object.fromEntries(
        [
          'kind',
          'httpStatus',
          'engineCode',
          'retryable',
          'requestId',
          'admissionCause',
          'latencyMs',
        ]
          .filter((key) => failure[key as keyof MemoryEngineFailure] !== undefined)
          .map((key) => [key, failure[key as keyof MemoryEngineFailure]]),
      );
      const changed = await operations.update(
        { id: current.id, version: operation.version },
        {
          latestAttemptEventId: event.id,
          latestAttempt: safe,
          version: current.version + 1,
          ...(failure.kind === 'invalid_response' ? { phase: 'evidence_invalid' } : {}),
        },
      );
      return {
        current: await this.reload(current.id, owner.id, manager),
        adopted: changed.affected === 1,
      };
    });
  }

  /** Reconstruct only the whitelisted engine-port failure, never an upstream message/body. */
  private savedFailure(operation: MemoryReformationExecution): MemoryEngineFailure {
    return {
      ...(operation.latestAttempt as unknown as MemoryEngineFailure),
      message: 'Preserved engine attempt failure.',
    };
  }

  /** Reuse legacy failure mapping and safe diagnostics without suggesting a new key or a new operation. */
  private failureData(
    row: MemoryNomination,
    operation: MemoryReformationExecution | null,
    failure: MemoryEngineFailure,
    requestedMode?: ExplicitRetryMode,
  ) {
    const mode = operation ? this.operationMode(operation) : requestedMode;
    const confirmation = mode ? this.confirmationHint(mode) : null;
    const mapped = mapFormationState({
      duplicate: false,
      deferred: false,
      failureKind: failure.kind,
      httpStatus: failure.httpStatus,
      engineCode: failure.engineCode,
      retryable: failure.retryable,
      requestId: failure.requestId,
    });
    const evidence = {
      ...(failure.admissionCause ? { admissionCause: failure.admissionCause } : {}),
      ...(failure.requestId ? { requestId: failure.requestId } : {}),
    };
    const config =
      failure.httpStatus === 403 ||
      failure.httpStatus === 401 ||
      mapped.recoveryPath === 'config_invalid';
    const param =
      failure.httpStatus === 400 ||
      failure.httpStatus === 422 ||
      mapped.recoveryPath === 'param_invalid';
    const hint = buildFormationHint({
      formationState: mapped.formationState ?? 'unknown',
      recoveryPath: config ? 'config_invalid' : param ? 'param_invalid' : mapped.recoveryPath,
      engineCode: failure.engineCode,
      ledgerId: row.id,
      engineDiagnostics: evidence,
    });
    const temporary = !config && !param && failure.httpStatus !== 409;
    /** A 409's cause-specific stop/backoff instruction must survive the additional durable-operation context. */
    let conflictGuidance: string | undefined;
    if (!config && !param && failure.httpStatus === 409) {
      const stopForReview =
        hint.hintCode === MEMORY_HINT.CONFLICT_EXACT_CONTENT ||
        hint.hintCode === MEMORY_HINT.CONFLICT_MANUAL;
      const context = !operation
        ? `No operation or child was reserved; no persisted operation key exists. The requested mode=${requestedMode} does not authorize resubmission before the cause-specific guidance permits it. Any permitted future preparation must use that same mode with confirmPotentialProviderCost=true; no existing key is being resumed.`
        : stopForReview
          ? `Preserve this SAME operation and its ${operation.childNominationId ? 'existing child' : 'pending key; no child has been accepted'}. Its frozen parent mode=${mode} identifies the operation only and does not authorize resubmission. Stop automatic retries and follow the cause-specific read/operator guidance.`
          : operation.childNominationId
            ? 'Only after the reported condition is resolved, use an empty body or mode=continue to collect the SAME existing child; never admit another generation.'
            : `This operation has no accepted child; its frozen parent mode=${mode}. Only after the reported condition is resolved, ` +
              confirmation!.hint;
      conflictGuidance = `${hint.hint ?? ''} ${context}`;
    }
    const data = {
      ledgerId: row.id,
      engineCode: failure.engineCode,
      engineDiagnostics: evidence,
      ...(operation
        ? { currentExecution: this.project(operation, row.id !== operation.canonicalLedgerId) }
        : {}),
      ...(!operation && requestedMode ? { requestedMode } : {}),
      hintCode: config
        ? MEMORY_HINT.CONFIG_INVALID
        : param
          ? MEMORY_HINT.PARAM_INVALID
          : temporary
            ? !operation
              ? MEMORY_HINT.EXPLICIT_RETRY_PREPARE_FAILED
              : operation.childNominationId
                ? MEMORY_HINT.SAME_KEY_RESEND
                : confirmation!.hintCode
            : hint.hintCode,
      hint: config
        ? operation
          ? 'Fix the original producer registration/credential configuration, then resume this SAME operation; do not borrow another identity.'
          : 'Fix the original producer registration/credential configuration before repeating the same explicit request. No operation or child was reserved; do not borrow another identity.'
        : param
          ? operation
            ? 'Stop retries and fix the server-side Hub contract/configuration. Preserve this operation and its key; do not nominate a new claim or change clientRequestId.'
            : 'Stop and fix the server-side Hub contract/configuration. No operation or child was reserved; do not nominate a new claim or change clientRequestId.'
          : (conflictGuidance ??
            (!operation
              ? `Parent inspection failed before any operation or child was reserved. Retry preparation using mode=${requestedMode} with explicit cost confirmation after the reported issue is resolved; no persisted operation key exists yet.`
              : operation.childNominationId
                ? 'Retry with an empty body or mode=continue to inspect the SAME existing child; never admit another generation.'
                : confirmation!.hint +
                  ' Resolve the reported Hub admission condition before retrying; preserve its original failure evidence.')),
    };
    return data;
  }

  /** Throw the same durable next-action contract that GET presents. */
  private throwFailure(
    _project: MemoryProject,
    row: MemoryNomination,
    operation: MemoryReformationExecution | null,
    failure: MemoryEngineFailure,
    requestedMode?: ExplicitRetryMode,
  ): never {
    if (operation?.phase === 'evidence_invalid')
      this.fail(row, MEMORY_HINT.REFORM_EVIDENCE_INVALID, undefined, operation);
    const data = this.failureData(row, operation, failure, requestedMode);
    if (failure.httpStatus === 409)
      throw memoryNominationConflict(
        'Hub conflict on the existing reformation operation; follow hintCode.',
        data,
      );
    throw memoryUnavailable(
      failure.kind === 'timeout'
        ? 'engine_timeout'
        : failure.kind === 'unreachable'
          ? 'engine_unreachable'
          : 'engine_error',
      data,
    );
  }

  /** Permission I/O stays outside transaction locks, and is repeated after network waits. */
  private async requireSources(
    actor: UnifiedActor,
    project: MemoryProject,
    row: MemoryNomination,
    operation: MemoryReformationExecution,
  ): Promise<void> {
    const fresh = await this.projects.findProjectOrThrow(project.id);
    if (
      fresh.status !== MEMORY_PROJECT_STATUS.ACTIVE ||
      fresh.engine !== project.engine ||
      fresh.engineWorkspaceId !== project.engineWorkspaceId ||
      fresh.engineActorId !== project.engineActorId ||
      fresh.engineCredentialRef !== project.engineCredentialRef ||
      !sameMemoryProjectBindings(fresh.bindings, project.bindings)
    )
      throw memoryProjectConflict(
        'Project configuration changed; preserve this operation and re-read permissions.',
      );
    await this.access.assertProjectWrite(actor, fresh);
    if (!(await this.readable(actor, fresh, row, operation)))
      throw memorySourceRefForbidden(0, 'source');
  }

  /** Re-read after CAS loss rather than returning a stale Hub receipt. */
  private async reload(
    id: string,
    ledgerId: string,
    manager: EntityManager = this.nominations.manager,
    locked = false,
  ): Promise<MemoryReformationExecution> {
    const query = manager
      .getRepository(MemoryReformationExecution)
      .createQueryBuilder('execution')
      .addSelect('execution.admissionProof')
      .where('execution.id = :id', { id });
    if (locked) query.setLock('pessimistic_write');
    const operation = await query.getOne();
    if (!operation) {
      throw memoryNominationConflict(
        'Durable execution evidence is missing; stop and contact the maintainer.',
        {
          ledgerId,
          hintCode: MEMORY_HINT.REFORM_EVIDENCE_INVALID,
          reformReason: 'operation_missing',
          hint: 'Stop retries. The saved operation could not be read; preserve the ledger and ask the maintainer to restore its evidence. No replacement operation was created.',
        },
      );
    }
    return operation;
  }

  /** Explicit operation hints retain the existing dynamic HTTP response classes. */
  private result(
    project: MemoryProject,
    request: MemoryNomination,
    operation: MemoryReformationExecution,
  ): FormationHttpResult {
    this.assertOperationMode(request, operation, {});
    const currentExecution = this.project(operation, request.id !== operation.canonicalLedgerId);
    if (operation.phase === 'evidence_invalid')
      this.fail(request, MEMORY_HINT.REFORM_EVIDENCE_INVALID, undefined, operation);
    if (operation.latestAttempt)
      this.throwFailure(project, request, operation, this.savedFailure(operation));
    const state =
      operation.phase === 'committed'
        ? 'committed'
        : operation.phase === 'no_memory'
          ? 'no_memory'
          : operation.phase === 'unknown'
            ? 'unknown'
            : operation.phase === MEMORY_FORMATION_STATE.REJECTED
              ? 'rejected'
              : 'submitted';
    const hint = buildFormationHint({
      formationState: state,
      recoveryPath: ['unknown', 'rejected'].includes(operation.phase)
        ? 'hub_manual_required'
        : 'same_key_resend',
      ledgerId: request.id,
    });
    const message =
      operation.childNominationId && ['observing', 'verifying'].includes(operation.phase)
        ? 'Send an empty body or mode=continue to collect and verify the EXISTING child. Do not request another admission.'
        : operation.phase === 'unknown'
          ? 'The child is unknown. Stop new execution requests; inspect this child or contact the engine operator. No grandchild is created.'
          : hint.hint;
    if (state === MEMORY_FORMATION_STATE.REJECTED)
      throw memoryNominationConflict('Child rejected; stop and contact the engine operator.', {
        ledgerId: request.id,
        hintCode: MEMORY_HINT.EXPLICIT_RETRY_CHILD_REJECTED,
        hint: 'The existing child was rejected. Stop new execution requests; preserve this operation and contact the operator. No grandchild is created.',
        formationState: state,
        currentExecution,
      });
    return {
      httpStatus: state === 'committed' ? 201 : state === 'no_memory' ? 200 : 202,
      body: {
        ledgerId: request.id,
        projectId: project.id,
        formationState: state,
        status: request.status,
        deferred: operation.phase === 'observing',
        engineNominationId: request.engineNominationId,
        engineCanonicalNominationId: request.engineCanonicalNominationId,
        engineJobId: request.engineJobId,
        engineMemoryIds:
          request.id === operation.canonicalLedgerId && state === 'committed'
            ? (operation.childSnapshot?.memoryIds ?? [])
            : [],
        contentTruncated: request.contentTruncated,
        engineAvailability: this.projects.engineAvailability(project),
        hint: message,
        hintCode: hint.hintCode,
        replay: false,
        ...(operation.childSnapshot?.diagnostics
          ? { engineDiagnostics: operation.childSnapshot.diagnostics }
          : {}),
        currentExecution,
      },
    };
  }

  /** Sanitized proof failures never include a winning foreign operation or unverified child ID. */
  private fail(
    row: MemoryNomination,
    code:
      | 'reform_ack_required'
      | 'reform_owner_unproven'
      | 'reform_confirmation_required'
      | 'reform_evidence_invalid'
      | 'retry_rejected_confirmation_required'
      | 'explicit_retry_mode_mismatch'
      | 'explicit_retry_parent_ineligible',
    reason?: string,
    operation?: MemoryReformationExecution | null,
    requiredMode?: ExplicitRetryMode,
  ): never {
    const hint =
      code === MEMORY_HINT.REFORM_ACK_REQUIRED
        ? 'The exact unknown parent needs operational acknowledge_unknown_and_skip; platform does not acknowledge it.'
        : code === MEMORY_HINT.REFORM_CONFIRMATION_REQUIRED ||
            code === MEMORY_HINT.RETRY_REJECTED_CONFIRMATION_REQUIRED
          ? this.confirmationHint(
              code === MEMORY_HINT.REFORM_CONFIRMATION_REQUIRED ? 'reform' : 'retry_rejected',
            ).hint
          : code === MEMORY_HINT.EXPLICIT_RETRY_MODE_MISMATCH
            ? `The explicit mode contradicts this parent. Use mode=${requiredMode} with explicit cost confirmation for this SAME parent/operation; no Hub write was sent.`
            : code === MEMORY_HINT.EXPLICIT_RETRY_PARENT_INELIGIBLE
              ? 'Stop new execution requests: this is not an eligible original unknown/rejected nomination parent. No Hub write was sent; read its current state.'
              : code === MEMORY_HINT.REFORM_OWNER_UNPROVEN
                ? 'Stop retries. Give project/ledger/canonical parent to the maintainer for original admission/source proof; do not change key/body or call nominate to guess proof.'
                : 'Stop retries and give the preserved ledger and evidence to the maintainer; receipt/lineage/read evidence is inconsistent.';
    throw memoryNominationConflict('Explicit reformation needs attention; follow hintCode.', {
      ledgerId: row.id,
      hintCode: code,
      hint,
      ...(requiredMode ? { requiredMode } : {}),
      ...(reason ? { reformReason: reason } : {}),
      ...(operation
        ? { currentExecution: this.project(operation, row.id !== operation.canonicalLedgerId) }
        : {}),
    });
  }
}
