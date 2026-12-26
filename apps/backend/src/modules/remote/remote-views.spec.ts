import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { AuditService } from '../audit/audit.service';
import type { RemoteSignals } from './remote.signals';
import { RemoteTransaction, type RemoteStore } from './remote.store';
import { RemoteViewsService } from './remote-views.service';

const reader = randomUUID();
const sessionId = randomUUID();
const agentId = randomUUID();
const now = new Date('2026-12-20T10:00:00Z');
const at = now.toISOString();
const grant = {
  version: randomUUID(),
  sessionId,
  agentId,
  windowLimit: 5,
  phase: 'active',
  turnId: 'native-turn',
  endpoint: 'device',
  lease: 'lease',
  asOf: now,
  lastActivityAt: now,
  incomplete: true,
  activity: {
    turnId: 'native-turn',
    startedAt: at,
    steps: [
      { step: 'checking tests', status: 'inProgress' },
      { step: 'key: ask_hidden', status: 'pending' },
    ],
  },
};
const message = (text: string) => ({
  id: randomUUID(),
  role: 'assistant',
  at,
  status: 'completed',
  windowReached: false,
  text,
});

// Stage only the rows a projection may see. Real joins, filtering, upserts and
// revocation races are covered separately by the PostgreSQL remote E2E suite.
function fixture(...responses: unknown[][]) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const tx = new RemoteTransaction({
    async query<T>(sql: string, values: unknown[]) {
      calls.push({ sql, values });
      if (sql.startsWith('SET TRANSACTION')) return { rows: [] as T[] };
      const rows = responses.shift();
      if (!rows) throw new Error('Unexpected query');
      return { rows: rows as T[] };
    },
  });
  const store = { transaction: <T>(work: (t: RemoteTransaction) => Promise<T>) => work(tx) };
  const confirmedAt = jest.fn((): string | null => at);
  const log = jest.fn();
  const service = new RemoteViewsService(
    store as RemoteStore,
    { confirmedAt } as unknown as RemoteSignals,
    { log } as unknown as AuditService,
  );
  return { service, calls, confirmedAt, log };
}

describe('RemoteViewsService messages', () => {
  it('validates the two UUID components and page limits before reading a session', async () => {
    const { service, calls } = fixture();
    for (const n of [0, -1, 1.5, 51, NaN]) {
      await expect(service.messages(reader, sessionId, n)).rejects.toThrow(BadRequestException);
    }
    for (const bad of [
      '',
      sessionId,
      sessionId + '.' + sessionId + '.x',
      'x'.repeat(36) + '.' + sessionId,
      ...['0', '01', '-1', '1000000000', '0.5'].map((offset) =>
        [grant.version, sessionId, offset, 'a'.repeat(64)].join('.'),
      ),
      [grant.version, sessionId, 1, 'g'.repeat(64)].join('.'),
    ]) {
      await expect(service.messages(reader, sessionId, 1, bad)).rejects.toThrow(
        BadRequestException,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it('pages inside a re-authorized window and returns the oldest item first', async () => {
    const newest = {
      ...message('writing'),
      status: 'streaming',
      attachments: [{ id: 'private', name: '片段.ts', kind: 'reference', line: 3 }],
      turnId: 'native-turn',
    };
    const next = message('earlier');
    const oldest = { ...message('oldest'), truncated: true };
    const rows = [newest, next, oldest];
    const { service, calls, log } = fixture([grant], rows, [grant], rows);
    const first = await service.messages(reader, sessionId, 1);
    expect(first.items).toEqual([
      {
        id: newest.id,
        role: 'assistant',
        status: 'streaming',
        at,
        text: 'writing',
        attachments: [{ name: '片段.ts', kind: 'reference', line: 3 }],
        redacted: false,
        truncated: false,
      },
    ]);
    expect(first).toMatchObject({
      hasMore: true,
      incomplete: true,
      nextCursor: grant.version + '.' + newest.id,
    });
    const page = await service.messages(reader, sessionId, 50, first.nextCursor!);
    expect(page.items.map((row) => row.text)).toEqual(['oldest', 'earlier']);
    expect(page).toMatchObject({ truncated: true, hasMore: false, nextCursor: null });
    expect(calls[0].sql).toContain('REPEATABLE READ, READ ONLY');
    expect(calls[1].values).toEqual([reader, null, sessionId]);
    expect(calls[2].values).toEqual([sessionId, grant.windowLimit, null, 0, 16385]);
    expect(calls[5].values).toEqual([sessionId, grant.windowLimit, newest.id, 0, 16385]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/writing|earlier|native-turn|private/);
  });

  it('rejects old binding versions and shifted anchors without revealing an unauthorized session', async () => {
    const row = message('previous');
    const { service, log } = fixture([grant], [grant], [row], []);
    await expect(
      service.messages(reader, sessionId, 1, randomUUID() + '.' + row.id),
    ).rejects.toThrow(ConflictException);
    await expect(
      service.messages(reader, sessionId, 1, grant.version + '.' + randomUUID()),
    ).rejects.toThrow(ConflictException);
    await expect(
      service.messages(reader, sessionId, 1, grant.version + '.' + row.id),
    ).rejects.toThrow(NotFoundException);
    expect(log.mock.calls.map(([entry]) => entry.newData.outcome)).toEqual([
      'expired',
      'expired',
      'unavailable',
    ]);
  });

  it('defers whole messages when the page runs out of space without cutting a 4 KiB item', async () => {
    const rows = Array.from({ length: 5 }, () => ({
      ...message('🚀'.repeat(1024)),
      windowReached: true,
    }));
    rows[0].text = '中'.repeat(1365) + '🚀';
    const { service } = fixture([grant], rows, [grant], rows.slice(2));
    const page = await service.messages(reader, sessionId, 5);
    expect(page).toMatchObject({ windowReached: true, hasMore: true, truncated: true });
    expect(page.items).toHaveLength(3);
    expect(page.items[2].text).toBe(rows[0].text);
    expect(page.items.reduce((n, r) => n + Buffer.byteLength(r.text), 0)).toBe(12291);
    const last = await service.messages(reader, sessionId, 5, page.nextCursor!);
    expect(last.items.map((m) => m.id)).toEqual([rows[4].id, rows[3].id]);
    expect(last.hasMore).toBe(false);
  });

  it('resumes Unicode fragments of one tool before older rows, rejecting changed revisions', async () => {
    const prefix = '中'.repeat(5461);
    const suffix = '🚀\n {"args":"ask_partial"}';
    const row = { ...message(prefix + suffix), role: 'tool' };
    const tail = { ...row, text: suffix };
    const older = message('oldest');
    const v = [{ revision: 'a'.repeat(64) }];
    const { service, calls } = fixture(
      [grant],
      [row, older],
      v,
      [grant],
      [tail, older],
      v,
      [grant],
      [row, older],
      [grant],
      [tail, older],
      [{ revision: 'b'.repeat(64) }],
      [grant],
      [{ ...tail, text: '' }],
      v,
    );
    const first = await service.messages(reader, sessionId, 1);
    expect(first.items).toMatchObject([
      {
        id: row.id,
        text: prefix,
        truncated: false,
        fragment: { offset: 0, end: 5461, hasMore: true },
      },
    ]);
    const next = () => service.messages(reader, sessionId, 1, first.nextCursor!);
    const second = await next();
    expect(calls[6].values).toEqual([sessionId, grant.windowLimit, row.id, 5461, 16385]);
    expect(second.items).toMatchObject([
      {
        id: row.id,
        text: suffix,
        fragment: { offset: 5461, hasMore: false },
      },
    ]);
    expect(second.nextCursor).toBe(grant.version + '.' + row.id);
    const end = await service.messages(reader, sessionId, 1, second.nextCursor!);
    expect(end.items.map((item) => item.id)).toEqual([older.id]);
    expect(end.hasMore).toBe(false);
    await expect(next()).rejects.toThrow(ConflictException);
    await expect(next()).rejects.toThrow(ConflictException);
  });

  it('caps tool-only pages while preserving the dialog allowance and legacy summaries', async () => {
    const tools = Array.from({ length: 50 }, () => ({
      ...message('Command · completed'),
      role: 'tool',
    }));
    const oldest = message('anchor');
    const { service } = fixture([grant], [...tools, oldest], [grant], [tools[49], oldest]);
    const first = await service.messages(reader, sessionId, 1);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]).toMatchObject({ id: tools[49].id, summaryOnly: true });
    const next = await service.messages(reader, sessionId, 1, first.nextCursor!);
    expect(next.items.map((item) => item.id)).toEqual([oldest.id]);
    expect(next.hasMore).toBe(false);
  });

  it('keeps ordinary task identifiers visible to an authorized reader', async () => {
    const text = 'task_controller_get_task 已查询 task_id';
    const { service } = fixture([grant], [message(text)]);
    const result = await service.messages(reader, sessionId, 1);
    expect(result.items[0]).toMatchObject({ text, redacted: false });
  });

  it.each([
    'docs/internal/reference.md',
    'ask_partial',
    '凭据ask_partial',
    'prefixask_' + 'a'.repeat(32),
    'rh1_partial',
    'Authorization: Bearer sensitive',
    '[file](C:\\private\\a.md)',
    'data:image/png;base64,private',
    'https://example.test/file?sig=sensitive',
    '-----BEGIN PRIVATE KEY-----\nprivate',
    '<analysis>private</analysis>',
    '文'.repeat(2000) + ' access_token=hidden',
    '  【Agent Chamber · Topic 提醒】\n正文  ',
  ])('preserves an authorized stream, including formerly hidden text (%#)', async (text) => {
    const { service } = fixture([grant], [{ ...message(text), status: 'streaming' }]);
    const result = await service.messages(reader, sessionId, 1);
    expect(result.items[0]).toMatchObject({ text, redacted: false, truncated: false });
  });
});

describe('RemoteViewsService activity', () => {
  const old = { kind: 'File change', at, status: 'completed' };
  const active = { kind: 'MCP tool', at, status: 'streaming' };
  it('separates confirmed operations from history and preserves authorized plan and steps', async () => {
    const { service, calls, log } = fixture([grant], [old], [active], [{ text: 'Bearer hidden' }]);
    const view = await service.activity(reader, agentId);
    expect(calls[1].values).toEqual([reader, agentId, null]);
    expect(calls[3].values).toEqual([sessionId, grant.turnId]);
    expect(calls[4].sql).toContain("message->>'activityKind'='plan'");
    expect(view).toMatchObject({
      confirmedAt: at,
      phase: 'active',
      turnStartedAt: at,
      currentStep: 'checking tests',
      currentOperations: [active],
      recentTools: [old],
      plan: { text: 'Bearer hidden', redacted: false },
    });
    expect(view.steps?.[1]).toMatchObject({ step: 'key: ask_hidden', redacted: false });
    expect(JSON.stringify(view)).not.toMatch(/native-turn|lease|device/);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/native-turn|hidden|lease|device/);
  });

  it('never infers a current turn from a stale observation, even with a matching plan', async () => {
    const { service, confirmedAt, calls } = fixture([grant], [old]);
    confirmedAt.mockReturnValue(null);
    expect(await service.activity(reader, agentId, sessionId)).toMatchObject({
      confirmedAt: null,
      phase: 'unknown',
      turnStartedAt: null,
      currentOperations: null,
      currentStep: null,
      steps: null,
      plan: null,
      recentTools: [old],
    });
    expect(calls[1].values).toEqual([reader, agentId, sessionId]);
  });

  it.each(['input', 'approval'])(
    'returns only the waiting category for %s, never a prior turn plan',
    async (phase) => {
      const { service } = fixture([{ ...grant, phase, turnId: 'replacement' }], [old], []);
      expect(await service.activity(reader, agentId)).toMatchObject({
        pending: phase,
        phase,
        currentOperations: null,
        turnStartedAt: null,
        steps: null,
        plan: null,
      });
    },
  );
});
