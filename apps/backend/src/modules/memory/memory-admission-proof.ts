/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 原始准入双来源凭据与只读 effective parent。
 * [代码职责] 兼容旧 wire JSON，按不可变绑定合并 wire/stored 独立来源。
 * [权威文档] DocSpace docs/spec.md §3.2.32；docs/api-definition.md §19.12。
 * [关键不变量] 只补空槽；first-valid wire 保留；current inspect 绝非原始准入。
 * [关联代码] memory-{formation,reformation}.service.ts 共用 project→ledger 串行点。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import type { MemoryNomination } from '../../database/entities/memory-nomination.entity';

/** Only records can carry evidence; arrays and null never authorize ownership. */
export function admissionRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Source slots remain private JSON; legacy unversioned objects mean observed wire only. */
export function admissionSources(value: unknown): {
  wireObserved: Record<string, unknown> | null;
  storedAdmission: Record<string, unknown> | null;
} {
  if (!admissionRecord(value)) return { wireObserved: null, storedAdmission: null };
  if (value.evidenceVersion === 2)
    return {
      wireObserved: admissionRecord(value.wireObserved) ? value.wireObserved : null,
      storedAdmission: admissionRecord(value.storedAdmission) ? value.storedAdmission : null,
    };
  return { wireObserved: value, storedAdmission: null };
}

/** Resolve a canonical pointer without changing historical engine columns or performing HTTP. */
export function effectiveAdmissionParent(
  row: Pick<
    MemoryNomination,
    'admissionProof' | 'engineCanonicalNominationId' | 'engineNominationId'
  >,
): string | null {
  const { wireObserved, storedAdmission } = admissionSources(row.admissionProof);
  const stored = storedAdmission?.proof;
  const wire = wireObserved?.receipt;
  const value =
    row.engineCanonicalNominationId ??
    row.engineNominationId ??
    (admissionRecord(stored) ? stored.canonical_nomination_id : undefined) ??
    (admissionRecord(wire) ? (wire.canonical_nomination_id ?? wire.nomination_id) : undefined);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** SQL equivalent used only with trusted internal aliases, so scans and diagnostics share persisted parent semantics. */
export function effectiveAdmissionParentSql(alias: string): string {
  return `COALESCE(${alias}.engine_canonical_nomination_id,${alias}.engine_nomination_id,${alias}.admission_proof->'storedAdmission'->'proof'->>'canonical_nomination_id',${alias}.admission_proof->'wireObserved'->'receipt'->>'canonical_nomination_id',${alias}.admission_proof->'wireObserved'->'receipt'->>'nomination_id',${alias}.admission_proof->'receipt'->>'canonical_nomination_id',${alias}.admission_proof->'receipt'->>'nomination_id')`;
}

/** Compare immutable bindings only; replay, current job/outcome and alias projection timestamps may drift. */
export function mergeAdmissionProof(
  current: unknown,
  incoming: unknown,
): Record<string, unknown> | null {
  const old = admissionSources(current);
  const next = admissionSources(incoming);
  const all = [
    old.wireObserved,
    old.storedAdmission,
    next.wireObserved,
    next.storedAdmission,
  ].filter((entry): entry is Record<string, unknown> => !!entry);
  if (!all.length) return null;
  for (const entry of all.slice(1)) {
    for (const key of ['key', 'payloadDigest', 'engineNamespace', 'workspaceId', 'actorId']) {
      if (entry[key] !== all[0][key]) throw new Error('admission_binding_conflict');
    }
  }
  // Each source's immutable lineage is stable; the first valid observed result remains unchanged.
  if (
    old.wireObserved &&
    next.wireObserved &&
    admissionRecord(old.wireObserved.receipt) &&
    admissionRecord(next.wireObserved.receipt)
  ) {
    for (const key of [
      'nomination_id',
      'duplicate',
      'retry_of_nomination_id',
      'content_digest',
      'source_created_at',
    ]) {
      if (
        old.wireObserved.receipt[key] !== undefined &&
        next.wireObserved.receipt[key] !== undefined &&
        old.wireObserved.receipt[key] !== next.wireObserved.receipt[key]
      )
        throw new Error('admission_lineage_conflict');
    }
  }
  if (
    old.storedAdmission &&
    next.storedAdmission &&
    admissionRecord(old.storedAdmission.proof) &&
    admissionRecord(next.storedAdmission.proof)
  ) {
    for (const key of [
      'schema_version',
      'nomination_id',
      'canonical_nomination_id',
      'admission_kind',
      'retry_of_nomination_id',
      'payload_digest',
      'content_digest',
      'created_at',
      'payload_matches',
    ]) {
      if ((old.storedAdmission.proof[key] ?? null) !== (next.storedAdmission.proof[key] ?? null))
        throw new Error('admission_stored_conflict');
    }
    const left = old.storedAdmission.proof.producer,
      right = next.storedAdmission.proof.producer;
    if (
      !admissionRecord(left) ||
      !admissionRecord(right) ||
      [
        'binding_id',
        'namespace_id',
        'workspace_id',
        'actor_id',
        'scope',
        'adapter',
        'adapter_version',
      ].some((key) => left[key] !== right[key])
    )
      throw new Error('admission_stored_conflict');
  }
  // A wire alias names the canonical projection; stored proof names its immutable original alias row.
  const canonical = all.map((entry) => {
    const proof = entry.proof;
    const receipt = entry.receipt;
    if (admissionRecord(proof)) return proof.canonical_nomination_id;
    if (admissionRecord(receipt)) return receipt.canonical_nomination_id ?? receipt.nomination_id;
    return undefined;
  });
  if (canonical.some((value) => value !== canonical[0]))
    throw new Error('admission_lineage_conflict');
  const wire = old.wireObserved ?? next.wireObserved;
  const stored = old.storedAdmission ?? next.storedAdmission;
  if (wire && stored && admissionRecord(wire.receipt) && admissionRecord(stored.proof)) {
    if (
      (typeof wire.receipt.duplicate === 'boolean' &&
        (wire.receipt.duplicate === false) !== (stored.proof.admission_kind === 'canonical')) ||
      (wire.receipt.content_digest !== undefined &&
        wire.receipt.content_digest !== stored.proof.content_digest) ||
      (stored.proof.admission_kind === 'canonical' &&
        (wire.receipt.nomination_id !== stored.proof.nomination_id ||
          (wire.receipt.source_created_at !== undefined &&
            wire.receipt.source_created_at !== stored.proof.created_at)))
    )
      throw new Error('admission_lineage_conflict');
  }
  return { evidenceVersion: 2, wireObserved: wire, storedAdmission: stored };
}
