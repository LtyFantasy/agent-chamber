import {
  MEMORY_CONTEXT_EPOCH_MAX, memoryContextEpoch, memoryContextIdentity, parseMemoryNomination, parseMemoryProjectPage,
  parseMemoryRecall, parseMemoryView, readMemoryCorrectionChain, readMemoryHistory, readMemoryNomination, readMemoryNominations,
  readMemoryRepresentation, readMemorySourceTask, readMemoryView,
  recallMemory,
} from '../src/lib/memory-api';
import { httpRequest } from '../src/lib/http';
import { memoryFullRow, memoryHistoryWire, memoryMetadataRow, memoryNominationPage, memoryProjectPage, memoryRecall, memoryViewWire, representationBody, LEDGER_ID, LEDGER_ID_2, PROJECT_ID, TASK_ID, BOARD_ID } from './memory-fixtures';

jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));
const request = httpRequest as jest.MockedFunction<typeof httpRequest>;

describe('Memory strict runtime contracts', () => {
  beforeEach(() => request.mockReset());

  it('keeps metadata absent keys distinct from explicit null and requires detail content', () => {
    expect(parseMemoryNomination(memoryMetadataRow())).toEqual(memoryMetadataRow());
    expect(() => parseMemoryNomination({ ...memoryMetadataRow(), subject: null })).toThrow('metadata 档不得包含 subject');
    for (const key of ['hint', 'hintCode', 'currentExecution']) {
      expect(() => parseMemoryNomination({ ...memoryMetadataRow(), [key]: null })).toThrow(`metadata 档不得包含 ${key}`);
    }
    expect(() => parseMemoryNomination({ ...memoryFullRow(), content: undefined }, 'nomination', true)).toThrow('content');
    expect(parseMemoryNomination(memoryFullRow(), 'nomination', true)).toMatchObject({ projection: 'full', content: expect.stringContaining('<script>') });
  });

  it('fails closed on broken pagination and enum values while allowing legacy missing provisioning', () => {
    const legacy = memoryProjectPage();
    delete legacy.provisioningAvailable;
    expect(parseMemoryProjectPage(legacy).provisioningAvailable).toBeUndefined();
    expect(() => parseMemoryProjectPage({ ...memoryProjectPage(), total: -1 })).toThrow('total');
    expect(() => parseMemoryProjectPage({ ...memoryProjectPage(), items: [{ ...memoryProjectPage().items[0], engine: 'fake' }] })).toThrow('engine');
    expect(() => parseMemoryProjectPage({ ...memoryProjectPage(), pageSize: 0 })).toThrow('pageSize');
  });

  it('accepts a missing score but rejects a broken trust frame or contradictory emptyReason', () => {
    const response = memoryRecall();
    const { score, ...item } = response.items[0];
    expect(score).toBe(0);
    const parsed = parseMemoryRecall({ ...response, items: [item] });
    expect(parsed.items[0]).not.toHaveProperty('score');
    expect(() => parseMemoryRecall({ ...response, trustLevel: 'trusted' })).toThrow('信任框');
    expect(() => parseMemoryRecall({ ...response, emptyReason: 'no_matches' })).toThrow('emptyReason');
    expect(() => parseMemoryRecall({ ...response, items: [], emptyReason: 'none' })).toThrow('emptyReason');
  });

  it('requires all five unique ladder slots and does not merge missing with beyond', () => {
    const parsed = parseMemoryView(memoryViewWire());
    expect(parsed.representations.ladder.map((slot) => slot.state)).toEqual([
      'current_materialized', 'historical_only', 'missing_within_available', 'beyond_available', 'beyond_available',
    ]);
    const wire = memoryViewWire();
    wire.engine.sections.representations.ladder[2].state = 'unknown';
    expect(() => parseMemoryView(wire)).toThrow('state');
    const shortened = memoryViewWire();
    shortened.engine.sections.representations.ladder = shortened.engine.sections.representations.ladder.slice(0, 4);
    expect(() => parseMemoryView(shortened)).toThrow('五个唯一槽位');
  });

  it('matches server pagination to the request instead of accepting a different page', async () => {
    request.mockResolvedValue({ ...memoryNominationPage(), page: 2 });
    await expect(readMemoryNominations('token', PROJECT_ID, { page: 1, pageSize: 20 }, new AbortController().signal)).rejects.toThrow('分页与请求不符');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', path: expect.stringContaining('page=1') }));
  });

  it('sends only the explicit recall payload and uses a bounded relative epoch', async () => {
    request.mockResolvedValue(memoryRecall());
    const query = '不可泄露到 identity 的查询正文';
    const input = {
      query, view: 'current' as const, maxItems: 20,
      contextIdentity: memoryContextIdentity('user-id', PROJECT_ID), contextEpoch: memoryContextEpoch(),
    };
    await recallMemory('token', PROJECT_ID, input, new AbortController().signal);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', body: input }));
    expect(Object.keys(request.mock.calls[0][0].body as object)).toEqual(['query', 'view', 'maxItems', 'contextIdentity', 'contextEpoch']);
    expect(input.contextIdentity).not.toContain(query);
    expect(input.contextEpoch).toBeGreaterThanOrEqual(0);
    expect(input.contextEpoch).toBeLessThanOrEqual(MEMORY_CONTEXT_EPOCH_MAX);
    expect(memoryContextEpoch(0)).toBe(0);
    expect(memoryContextEpoch(Date.UTC(2100, 0, 1))).toBe(MEMORY_CONTEXT_EPOCH_MAX);
  });

  it('caps correction-chain reads at five pages and stops early on a complete total', async () => {
    request.mockImplementation(async ({ path }) => {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return { ...memoryNominationPage(), items: [], total: 501, page, pageSize: 100 };
    });
    const capped = await readMemoryCorrectionChain('token', PROJECT_ID, new AbortController().signal);
    expect(capped.truncated).toBe(true);
    expect(request).toHaveBeenCalledTimes(5);
    request.mockClear();
    request.mockResolvedValue({ ...memoryNominationPage(), items: [], total: 0, pageSize: 100 });
    expect(await readMemoryCorrectionChain('token', PROJECT_ID, new AbortController().signal)).toEqual({ rows: [], truncated: false });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('validates the real task identity before exposing its board route', async () => {
    request.mockResolvedValue({ id: TASK_ID, boardId: BOARD_ID });
    await expect(readMemorySourceTask('token', TASK_ID, new AbortController().signal)).resolves.toEqual({ id: TASK_ID, boardId: BOARD_ID });
    request.mockResolvedValue({ id: TASK_ID, boardId: 'not-a-uuid' });
    await expect(readMemorySourceTask('token', TASK_ID, new AbortController().signal)).rejects.toThrow('boardId');
  });
});

describe('Memory API review regressions', () => {
  beforeEach(() => request.mockReset());

  it('fails closed when the nomination response ID differs from the requested ledger ID', async () => {
    request.mockResolvedValue(memoryFullRow({ id: LEDGER_ID_2 }));
    await expect(readMemoryNomination('token', LEDGER_ID, new AbortController().signal)).rejects.toThrow('nomination.id 与请求 ID 不符');
    request.mockResolvedValue(memoryFullRow({ id: LEDGER_ID }));
    await expect(readMemoryNomination('token', LEDGER_ID, new AbortController().signal)).resolves.toMatchObject({ id: LEDGER_ID });
  });

  it.each(['web', 'user', 'project'])('accepts the ordinary short recall word %s even when it occurs in contextIdentity', async (query) => {
    request.mockResolvedValue(memoryRecall());
    const input = {
      query, view: 'current' as const, maxItems: 20,
      contextIdentity: memoryContextIdentity('user-id', PROJECT_ID), contextEpoch: 1,
    };
    await expect(recallMemory('token', PROJECT_ID, input, new AbortController().signal)).resolves.toMatchObject({ recallId: 'recall_test_1' });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ body: input }));
  });

  it('still rejects empty, overlong, out-of-range and incomplete recall inputs', async () => {
    const valid = {
      query: 'valid', view: 'current' as const, maxItems: 20,
      contextIdentity: memoryContextIdentity('user-id', PROJECT_ID), contextEpoch: 1,
    };
    for (const input of [
      { ...valid, query: ' ' }, { ...valid, query: 'x'.repeat(16385) },
      { ...valid, contextEpoch: MEMORY_CONTEXT_EPOCH_MAX + 1 }, { ...valid, contextEpoch: -1 },
      { ...valid, contextIdentity: '' }, { ...valid, contextIdentity: 'x'.repeat(257) },
      { ...valid, maxItems: 0 },
    ]) {
      await expect(recallMemory('token', PROJECT_ID, input, new AbortController().signal)).rejects.toThrow('召回请求不符合合同');
    }
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Memory bounded reads and response identity', () => {
  beforeEach(() => request.mockReset());

  it('reads exactly five complete pages for 500 chain rows without marking truncation', async () => {
    request.mockImplementation(async ({ path }) => {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return { ...memoryNominationPage(), items: Array.from({ length: 100 }, () => memoryFullRow()), total: 500, page, pageSize: 100 };
    });
    const result = await readMemoryCorrectionChain('token', PROJECT_ID, new AbortController().signal);
    expect(result.rows).toHaveLength(500);
    expect(result.truncated).toBe(false);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('rejects mismatched view, history and representation response identities', async () => {
    const wrongView = memoryViewWire();
    wrongView.engine.memory.memory_id = 'mem_other';
    request.mockResolvedValue(wrongView);
    await expect(readMemoryView('token', PROJECT_ID, 'mem_1', new AbortController().signal)).rejects.toThrow('view.memory_id 与请求不符');

    const wrongHistory = memoryHistoryWire();
    wrongHistory.engine.memory_id = 'mem_other';
    request.mockResolvedValue(wrongHistory);
    await expect(readMemoryHistory('token', PROJECT_ID, 'mem_1', 'R0', new AbortController().signal)).rejects.toThrow('history 响应目标与请求不符');

    request.mockResolvedValue({
      engine: { representation: representationBody({ representation_id: 'rep_other' }) },
      trustLevel: 'untrusted_advisory', decisionAuthority: 'none', usageNote: 'advisory',
    });
    await expect(readMemoryRepresentation('token', PROJECT_ID, 'mem_1', 'rep_1', new AbortController().signal)).rejects.toThrow('representation 响应 ID 与请求不符');
  });

  it('rejects a source task response whose ID differs from the requested task', async () => {
    request.mockResolvedValue({ id: LEDGER_ID, boardId: BOARD_ID });
    await expect(readMemorySourceTask('token', TASK_ID, new AbortController().signal)).rejects.toThrow('sourceTask.id 与请求不符');
  });
});
