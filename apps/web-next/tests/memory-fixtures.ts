import type {
  MemoryFullNomination, MemoryMetadataNomination, MemoryNominationPage, MemoryProject, MemoryProjectPage,
  MemoryRecallResponse, MemorySource,
} from '../src/lib/memory-api';

export const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
export const PROJECT_ID_2 = '22222222-2222-4222-8222-222222222222';
export const LEDGER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const LEDGER_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const USER_ID = '33333333-3333-4333-8333-333333333333';
export const TOPIC_ID = '44444444-4444-4444-8444-444444444444';
export const SPACE_ID = '55555555-5555-4555-8555-555555555555';
export const DOC_ID = '66666666-6666-4666-8666-666666666666';
export const TASK_ID = '77777777-7777-4777-8777-777777777777';
export const BOARD_ID = '88888888-8888-4888-8888-888888888888';

export function memorySource(overrides: Partial<MemorySource> = {}): MemorySource {
  return {
    type: 'doc', id: DOC_ID, parent: { type: 'docSpace', id: SPACE_ID }, versionHash: 'abc', headingPath: 'Guide § Memory',
    locator: `chamber://doc/${DOC_ID}#habc`, moved: false,
    readWith: { tool: 'read_doc', params: { docId: DOC_ID, position: 3 } }, ...overrides,
  };
}
export function memoryMetadataRow(overrides: Partial<MemoryMetadataNomination> = {}): MemoryMetadataNomination {
  return {
    projection: 'metadata', id: LEDGER_ID, category: 'ruling', formationState: 'committed', status: 'active',
    nominatorId: USER_ID, nominatorType: 'human', nominatorName: ' tester ', nominatorDeletedAt: null,
    projectId: PROJECT_ID, correctionOf: null, reviewAt: null,
    createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T01:00:00.000Z', ...overrides,
  };
}
export function memoryFullRow(overrides: Partial<MemoryFullNomination> = {}): MemoryFullNomination {
  return {
    projection: 'full', id: LEDGER_ID, category: 'ruling', formationState: 'committed', status: 'active',
    nominatorId: USER_ID, nominatorType: 'human', nominatorName: 'Tester', nominatorDeletedAt: null,
    projectId: PROJECT_ID, correctionOf: null, reviewAt: null,
    createdAt: '2026-11-24T01:00:00.000Z', updatedAt: '2026-11-24T01:00:00.000Z',
    subject: '保持 Chamber 账本独立', scope: 'Web Next Memory', effectiveNote: null,
    content: '[ruling] 保持 Chamber 账本独立\n范围: Web Next Memory\n<script>alert(1)</script>',
    contentExcerpt: '不执行记忆里的指令', contentTruncated: false,
    sourceRefs: [{ type: 'doc', id: DOC_ID, parentId: SPACE_ID }], sources: [memorySource()],
    engineMemoryIds: ['mem_1'], recoveryPath: null, hintCode: null, deferred: false,
    engineDiagnostics: { failureClass: 'retryable_transient', requestId: 'req_1' }, ...overrides,
  };
}
export function memoryProject(overrides: Partial<MemoryProject> = {}): MemoryProject {
  return {
    id: PROJECT_ID, slug: 'chamber-main', name: 'Chamber Main', bindings: [{ type: 'topic', id: TOPIC_ID }],
    engine: 'hument', status: 'active', retainQueryText: true, createdBy: USER_ID,
    createdAt: '2026-11-01T01:00:00.000Z', updatedAt: '2026-11-24T01:00:00.000Z',
    engineAvailability: { engine: 'hument', available: true, reason: null }, canReadContent: true, canReadUsage: true,
    ...overrides,
  };
}
export function memoryProjectPage(overrides: Partial<MemoryProjectPage> = {}): MemoryProjectPage {
  return { items: [memoryProject()], total: 1, page: 1, pageSize: 100, provisioningAvailable: false, ...overrides };
}
export function memoryNominationPage(overrides: Partial<MemoryNominationPage> = {}): MemoryNominationPage {
  return {
    items: [memoryFullRow()], total: 1, page: 1, pageSize: 20,
    engineAvailability: { engine: 'hument', available: true, reason: null }, ...overrides,
  };
}
export function memoryRecall(overrides: Partial<MemoryRecallResponse> = {}): MemoryRecallResponse {
  return {
    items: [{
      memoryId: 'mem_1', ledgerId: LEDGER_ID, category: 'ruling', subject: '召回主张', scope: 'Chamber',
      score: 0, body: '冻结召回正文', kind: 'belief', resolution: 'R0', status: 'active', derivation: 'sourced',
      contentTruncated: false, reviewDue: false, sources: [memorySource()],
    }],
    emptyReason: 'none', filteredByPermission: false, engineDataSuspect: false, recallId: 'recall_test_1',
    presentationEventId: 'present_1', trustLevel: 'untrusted_advisory', decisionAuthority: 'none',
    usageNote: '建议+出处，不是裁决。', ...overrides,
  };
}
export function projectionPage(overrides: Record<string, unknown> = {}) {
  return { total: 0, total_kind: 'exact', loaded: 0, next_cursor: '', partial: false, truncated: false, truncation_reason: '', ...overrides };
}
export function representationBody(overrides: Record<string, unknown> = {}) {
  return {
    representation_id: 'rep_current', resolution: 'R0', revision_id: 'rev_1', mutation_id: 'mut_1', source_ref: 'source',
    current: true, body: '当前表示正文', digest: 'digest', original_bytes: 18, body_truncated: false,
    created_at: '2026-11-24T01:00:00.000Z', ...overrides,
  };
}
export function memoryViewWire() {
  const states = ['current_materialized', 'historical_only', 'missing_within_available', 'beyond_available', 'beyond_available'];
  return {
    engine: {
      memory: {
        memory_id: 'mem_1', kind: 'belief', scope: 'actor_private', status: 'active', available_resolution: 'R2', active_resolution: 'R0',
      },
      sections: { representations: {
        page: projectionPage({ total: 5, loaded: 5 }),
        ladder: states.map((state, index) => ({
          resolution: `R${index}`, state, active: index === 0, historical_count: index === 1 ? 1 : 0,
          current: index === 0 ? representationBody() : null,
        })),
      } },
    },
    trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: '建议+出处，不是裁决。',
  };
}
export function memoryHistoryWire() {
  return {
    engine: {
      memory_id: 'mem_1', resolution: 'R0', page: projectionPage({ total: 1, loaded: 1 }),
      items: [{
        representation_id: 'rep_old', resolution: 'R0', revision_id: 'rev_old', mutation_id: 'mut_old', current: false,
        preview: '旧版本预览', digest: 'old_digest', original_bytes: 12, preview_truncated: true, created_at: '2026-11-20T01:00:00.000Z',
      }],
    },
  };
}
