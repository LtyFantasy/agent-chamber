import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { parseDirectoryQuery, readRemoteDirectory } from './remote-directory';
import type { RemoteSignals } from './remote.signals';
import type { RemoteTransaction } from './remote.store';
import { directoryLabel } from './remote-views.service';

describe('Remote directory filters and projections', () => {
  it('keeps exact path spelling for comparison on the reporting OS', () => {
    const endpointId = randomUUID();
    const cwd = 'D:\\代码\\100%_match';
    expect(parseDirectoryQuery({ endpointId: endpointId.toUpperCase(), cwd })).toEqual({
      endpointId,
      cwd,
      limit: 20,
    });
    expect(parseDirectoryQuery({ cwd: '/tmp/project\\test', limit: '50' }).cwd).toBe(
      '/tmp/project\\test',
    );
    for (const query of [
      { limit: '001' },
      { limit: ['1'] },
      { cwd: 'D:relative' },
      { cwd: '/tmp/a\0b' },
      { projectRoot: '../home' },
      { cursor: [endpointId] },
      { endpoint: endpointId },
      { cursor: [endpointId, endpointId, '1.2'].join('.') },
      { cursor: [endpointId, endpointId, 'NaN'].join('.') },
    ])
      expect(() => parseDirectoryQuery(query)).toThrow(BadRequestException);
  });

  it('withholds sensitive metadata, including hidden suffixes and control characters', () => {
    for (const value of [
      undefined,
      '',
      '\u202ehidden',
      'docs/project/secret',
      'ask_partial',
      'https://example.invalid',
      'C:\\projects\\app',
      'title\nignored',
      'a'.repeat(450) + ' Bearer token',
    ])
      expect(directoryLabel(value)).toBeNull();
    expect(directoryLabel('task_controller_get_task')).toBe('task_controller_get_task');
  });

  it('a live device with a replaced session lease cannot vouch for the old runtime', async () => {
    const value = {
      sessionId: randomUUID(),
      version: randomUUID(),
      rank: 'x',
      endpointId: randomUUID(),
      endpointLease: randomUUID(),
      sameLease: false,
      directory: null,
      phase: 'idle',
      title: 'first user prompt',
      nativeId: 'hidden',
      wake: true,
      steer: true,
    };
    const rows = jest.fn().mockResolvedValueOnce([value, value]).mockResolvedValueOnce([]);
    const tx = { rows } as unknown as RemoteTransaction;
    const signals = { online: () => true } as unknown as RemoteSignals;
    const reader = randomUUID();
    const result = await readRemoteDirectory(
      tx,
      signals,
      reader,
      parseDirectoryQuery({ limit: '1' }),
    );
    expect(result.items).toMatchObject([
      {
        sessionId: value.sessionId,
        phase: 'unknown',
        lastKnownPhase: 'idle',
        loaded: null,
        online: true,
        confirmedAt: null,
        canNotifyNow: false,
        canWaitForIdle: false,
        originSupported: null,
        title: value.title,
        cwd: null,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('hidden');
    expect(result.hasMore).toBe(true);
    const next = parseDirectoryQuery({ cursor: result.nextCursor });
    await expect(readRemoteDirectory(tx, signals, reader, next)).rejects.toThrow(ConflictException);
    expect(rows.mock.calls[1][1].slice(-4)).toEqual([value.sessionId, value.version, 'x', 21]);
  });
});
