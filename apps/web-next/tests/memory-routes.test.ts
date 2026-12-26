import {
  buildMemoryCorrectionChain, memoryDetailHref, memoryLiteralMatch, memoryMergeByCreatedAt, memoryPagination,
  memoryRecallScoresInformative, memoryTabForRow, memoryWorkbenchHref, parseMemoryDetailFrom, parseMemoryDetailVersion, parseMemoryWorkbenchQuery,
} from '../src/lib/memory-routes';
import { memoryDirectSourceHref, memorySourceTaskId } from '../src/lib/memory-source-routes';
import { DOC_ID, LEDGER_ID, LEDGER_ID_2, memoryFullRow, memoryMetadataRow, memoryRecall, memorySource, PROJECT_ID, SPACE_ID, TASK_ID, TOPIC_ID } from './memory-fixtures';

describe('Memory URL and derived views', () => {
  it('round-trips project/tab/mode/page/query/formation and detail versions', () => {    const query = parseMemoryWorkbenchQuery('?project=p1&tab=nominations&mode=literal&q=hello&page=9&formation=failed');
    expect(query).toEqual({ project: 'p1', tab: 'nominations', q: 'hello', mode: 'literal', view: 'ledger', page: 1, formation: 'failed' });
    const href = memoryWorkbenchHref(query);
    expect(parseMemoryWorkbenchQuery(href)).toEqual(query);
    expect(memoryWorkbenchHref({ ...query, tab: 'committed', page: 3, formation: 'all' })).toContain('page=3');
    expect(memoryWorkbenchHref({ ...query, tab: 'committed', page: 3, formation: 'all' })).not.toContain('formation=');
    expect(memoryDetailHref(LEDGER_ID, PROJECT_ID, LEDGER_ID_2)).toBe(`/memory/${LEDGER_ID}?project=${PROJECT_ID}&v=${LEDGER_ID_2}`);
    expect(parseMemoryWorkbenchQuery('?tab=invalid&mode=invalid&page=-1&formation=invalid')).toMatchObject({ tab: 'committed', mode: 'semantic', page: 1, formation: 'all' });
  });

  it.each(['graph', 'usage'])('keeps the %s view in the URL without disturbing search state', (view) => {
    const query = parseMemoryWorkbenchQuery(`?project=${PROJECT_ID}&view=${view}&q=owner&mode=literal&page=4`);
    expect(query).toMatchObject({ view, q: 'owner', mode: 'literal', page: 4 });
    expect(memoryWorkbenchHref(query)).toContain(`view=${view}`);
    expect(parseMemoryWorkbenchQuery(memoryWorkbenchHref(query))).toEqual(query);
    expect(memoryWorkbenchHref({ ...query, view: 'ledger' })).not.toContain('view=');
    expect(parseMemoryWorkbenchQuery('?view=unknown').view).toBe('ledger');
  });

  it('keeps all three tabs mutually exclusive with inactive status taking priority', () => {
    expect(memoryTabForRow(memoryFullRow())).toBe('committed');
    expect(memoryTabForRow(memoryFullRow({ formationState: 'failed' }))).toBe('nominations');
    expect(memoryTabForRow(memoryFullRow({ status: 'withdrawn', formationState: 'failed' }))).toBe('inactive');
    expect(memoryTabForRow(memoryFullRow({ status: 'superseded', formationState: 'committed' }))).toBe('inactive');
  });

  it('filters only the visible fields of the current loaded row', () => {
    expect(memoryLiteralMatch(memoryFullRow(), 'chamber 账本')).toBe(true);
    expect(memoryLiteralMatch(memoryFullRow(), '指令')).toBe(true);
    expect(memoryLiteralMatch(memoryFullRow(), '冻结正文')).toBe(false);
    expect(memoryLiteralMatch(memoryMetadataRow(), 'ruling')).toBe(true);
    expect(memoryLiteralMatch(memoryMetadataRow(), 'subject')).toBe(false);
  });

  it('merges routes deterministically and deduplicates IDs', () => {
    const older = memoryFullRow({ id: LEDGER_ID, createdAt: '2026-11-20T00:00:00.000Z' });
    const newer = memoryFullRow({ id: LEDGER_ID_2, createdAt: '2026-11-24T00:00:00.000Z' });
    expect(memoryMergeByCreatedAt([[older], [newer, older]]).map((row) => row.id)).toEqual([LEDGER_ID_2, LEDGER_ID]);
    expect(memoryPagination(21, 2, 20)).toEqual({ totalPages: 2, hasPrev: true, hasNext: false });
  });

  it('suppresses missing and all-equal scores without hiding recall items', () => {
    const response = memoryRecall();
    expect(memoryRecallScoresInformative(response.items)).toBe(false);
    expect(memoryRecallScoresInformative([{ ...response.items[0], score: undefined }])).toBe(false);
    expect(memoryRecallScoresInformative([response.items[0], { ...response.items[0], ledgerId: LEDGER_ID_2, score: 2 }])).toBe(true);
    expect(response.items).toHaveLength(1);
  });

  it('builds bounded correction components with orphan roots, withdrawn attempts and a current head', () => {
    const root = memoryFullRow({ id: LEDGER_ID, correctionOf: null, createdAt: '2026-11-20T00:00:00.000Z', status: 'superseded' });
    const current = memoryFullRow({ id: LEDGER_ID_2, correctionOf: LEDGER_ID, createdAt: '2026-11-24T00:00:00.000Z' });
    const withdrawn = memoryFullRow({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', correctionOf: LEDGER_ID, status: 'withdrawn', engineMemoryIds: [], createdAt: '2026-11-22T00:00:00.000Z' });
    const chain = buildMemoryCorrectionChain([root, current, withdrawn], LEDGER_ID, LEDGER_ID_2, true);
    expect(chain.nodes.map((row) => row.id)).toEqual([LEDGER_ID, LEDGER_ID_2]);
    expect(chain.withdrawn.map((row) => row.id)).toEqual([withdrawn.id]);
    expect(chain.currentId).toBe(LEDGER_ID_2);
    expect(chain.truncated).toBe(true);
    const orphan = buildMemoryCorrectionChain([{ ...current, correctionOf: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }], LEDGER_ID_2, LEDGER_ID_2, false);
    expect(orphan.nodes.map((row) => row.id)).toEqual([LEDGER_ID_2]);
  });
});

describe('Memory safe source routes', () => {
  it('uses parent docSpace and section position for documents', () => {
    expect(memoryDirectSourceHref(memorySource())).toBe(`/docs/${SPACE_ID}/${DOC_ID}#section-3`);
    expect(memoryDirectSourceHref(memorySource({ parent: null }))).toBeNull();
    expect(memoryDirectSourceHref(memorySource({ readWith: { tool: 'read_doc', params: { docId: 'different' } } }))).toBeNull();
  });

  it('uses topic message deep links and never invents task/comment board links', () => {
    const message = memorySource({ type: 'message', id: LEDGER_ID, parent: { type: 'topic', id: TOPIC_ID }, readWith: { tool: 'get_topic_digest', params: {} } });
    expect(memoryDirectSourceHref(message)).toBe(`/topics/${TOPIC_ID}?message=${LEDGER_ID}`);
    const task = memorySource({ type: 'task', id: TASK_ID, parent: null, readWith: { tool: 'follow_up_task', params: {} } });
    const comment = memorySource({ type: 'comment', id: LEDGER_ID, parent: { type: 'task', id: TASK_ID }, readWith: { tool: 'task_controller_get_comments', params: {} } });
    expect(memoryDirectSourceHref(task)).toBeNull();
    expect(memorySourceTaskId(task)).toBe(TASK_ID);
    expect(memorySourceTaskId(comment)).toBe(TASK_ID);
    expect(memorySourceTaskId(message)).toBeNull();
  });
});

describe('Memory route identity normalization and missing anchors', () => {
  it('normalizes valid mixed-case UUIDs while preserving invalid route values', () => {
    const mixed = 'AAAAAAAA-aaaa-4AAA-8AAA-aaaaaaaaAAAA';
    expect(parseMemoryWorkbenchQuery(`?project=${mixed}`).project).toBe(LEDGER_ID);
    expect(parseMemoryWorkbenchQuery('?project=Not-A-UUID').project).toBe('Not-A-UUID');
    const mixedVersion = 'BBBBBBBB-bbbb-4BBB-8BBB-bbbbbbbbbBBB';
    expect(parseMemoryDetailVersion(mixedVersion)).toBe(LEDGER_ID_2);
    expect(parseMemoryDetailVersion('not-a-version')).toBe('not-a-version');
  });

  it('does not re-anchor a missing route A to an explicit cross-project version B', () => {
    const otherProjectRow = memoryFullRow({ id: LEDGER_ID_2, projectId: PROJECT_ID });
    const chain = buildMemoryCorrectionChain([otherProjectRow], LEDGER_ID, LEDGER_ID_2, false);
    expect(chain.anchorMissing).toBe(true);
    expect(chain.nodes).toEqual([]);
    expect(chain.withdrawn).toEqual([]);
    expect(chain.currentId).toBeNull();
  });
});

describe('Memory detail return context', () => {
  it('round-trips a complete valid workbench context', () => {
    const query = { project: PROJECT_ID, tab: 'nominations' as const, q: 'owner', mode: 'literal' as const, view: 'ledger' as const, page: 1, formation: 'failed' as const };
    const from = memoryWorkbenchHref(query);
    expect(parseMemoryDetailFrom(from)).toEqual(query);
  });

  it('fails closed for external, detail, protocol-relative, hash and invalid-project contexts', () => {
    for (const from of [
      'https://evil.example/memory?project=' + PROJECT_ID,
      `//evil.example/memory?project=${PROJECT_ID}`,
      `/memory/${LEDGER_ID}?project=${PROJECT_ID}`,
      `/memory?project=${PROJECT_ID}#outside`,
      '/memory?project=not-a-uuid',
    ]) expect(parseMemoryDetailFrom(from)).toBeNull();
  });
});
