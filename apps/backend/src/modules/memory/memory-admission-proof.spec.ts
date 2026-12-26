/** Immutable merge decisions: observed current outcomes may drift, original identity/payload/lineage may not. */
import { admissionSources, effectiveAdmissionParent, mergeAdmissionProof } from './memory-admission-proof';

/** Synthetic local bindings, without duplicating Hub opaque identity or digest derivation. */
const binding={key:'chamber-local-ledger',payloadDigest:'local-payload',engineNamespace:'owned-engine',workspaceId:'workspace',actorId:'actor'};
/** Published receipt evidence for a canonical source. */
const wire={...binding,receipt:{nomination_id:'parent',duplicate:false,replay:false,accepted:true,durable:true,content_digest:'a'.repeat(64),source_created_at:'2026-11-08T00:00:00Z',job_id:'job-parent'}};
/** Native stored proof is an independent original-key fact, never a fabricated submit replay. */
const stored={...binding,source:'engine-stored-admission',proof:{schema_version:'hument-memory-nomination-stored-admission-v1',nomination_id:'parent',canonical_nomination_id:'parent',admission_kind:'canonical',payload_digest:'b'.repeat(64),content_digest:'a'.repeat(64),created_at:'2026-11-08T00:00:00Z',payload_matches:true,producer:{binding_id:'producer',namespace_id:'namespace',workspace_id:'workspace',actor_id:'actor',scope:'actor_private',adapter:'fixture',adapter_version:'nomination-v1'}}};

describe('original admission dual sources',()=>{
  it('accepts old wire JSON and retains its first valid raw receipt across replay/job changes',()=>{
    const result=mergeAdmissionProof(wire,{...wire,receipt:{...wire.receipt,replay:true,job_id:'new-current-job'}})!;
    expect(admissionSources(result).wireObserved).toBe(wire);
  });
  it.each(['key','payloadDigest','engineNamespace','workspaceId','actorId'])('rejects immutable %s drift instead of replacing either source',key=>{
    expect(()=>mergeAdmissionProof(wire,{evidenceVersion:2,storedAdmission:{...stored,[key]:'foreign'}})).toThrow('admission_binding_conflict');
  });
  it('both source arrival orders retain exactly two sources and the same effective parent',()=>{
    for(const result of [mergeAdmissionProof(wire,{evidenceVersion:2,storedAdmission:stored}),mergeAdmissionProof({evidenceVersion:2,storedAdmission:stored},wire)]){
      expect(result).toMatchObject({evidenceVersion:2,wireObserved:wire,storedAdmission:stored});
      expect(effectiveAdmissionParent({engineNominationId:null,engineCanonicalNominationId:null,admissionProof:result})).toBe('parent');
    }
  });
  it('alias original ID/time need not equal the canonical projection ID/time',()=>{
    const aliasWire={...wire,receipt:{...wire.receipt,duplicate:true}};
    const aliasStored={...stored,proof:{...stored.proof,nomination_id:'original-alias',admission_kind:'alias',created_at:'2026-11-08T00:00:02Z'}};
    expect(mergeAdmissionProof(aliasWire,{evidenceVersion:2,storedAdmission:aliasStored})).toMatchObject({storedAdmission:aliasStored});
  });
  it('partial original Source evidence can coexist with a complete stored proof without filling or rewriting its raw receipt',()=>{
    const partial={...wire,receipt:{nomination_id:'parent',duplicate:false,replay:false,accepted:true,durable:true}};
    const result=mergeAdmissionProof(partial,{evidenceVersion:2,storedAdmission:stored})!;
    expect(admissionSources(result).wireObserved).toBe(partial);
    expect(admissionSources(result).storedAdmission).toBe(stored);
  });
  it('an explicit contradictory observed digest is rejected even when its Source time is missing',()=>{
    const partial={...wire,receipt:{nomination_id:'parent',duplicate:false,replay:false,accepted:true,durable:true,content_digest:'c'.repeat(64)}};
    expect(()=>mergeAdmissionProof(partial,{evidenceVersion:2,storedAdmission:stored})).toThrow('admission_lineage_conflict');
  });
  it('rejects conflicting original lineage and preserves admission kind',()=>{
    expect(()=>mergeAdmissionProof(wire,{evidenceVersion:2,storedAdmission:{...stored,proof:{...stored.proof,canonical_nomination_id:'foreign'}}})).toThrow('admission_lineage_conflict');
    expect(()=>mergeAdmissionProof(wire,{...wire,receipt:{...wire.receipt,duplicate:true}})).toThrow('admission_lineage_conflict');
  });
});
