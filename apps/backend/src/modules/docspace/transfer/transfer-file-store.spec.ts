/** Small disk-only contracts: no database, object store, provider, or synthetic large fixture. */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DocTransferFileStore } from './transfer-file-store';

const JOB = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '22222222-2222-4222-8222-222222222222';
describe('DocTransferFileStore private immutable artifacts', () => {
  let directory: string;
  let store: DocTransferFileStore;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'doc-transfer-store-'));
    store = new DocTransferFileStore(directory, 'test-storage');
    await store.initialize();
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  it('private modes and stable identity survive restart, another disk identity is refused', async () => {
    const identity = join(directory, '.storage-identity');
    expect(await readFile(identity, 'utf8')).toBe('test-storage');
    if (process.platform !== 'win32') {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(identity)).mode & 0o777).toBe(0o600);
    }
    await new DocTransferFileStore(directory, 'test-storage').initialize();
    await expect(
      new DocTransferFileStore(directory, 'other-storage').initialize(),
    ).rejects.toMatchObject({ code: 'storage_unavailable' });
  });
  it('part rename before PG checkpoint reconciles identical replay after restart', async () => {
    const first = await store.writePart(JOB, 0, Readable.from(['abc']));
    const reopened = new DocTransferFileStore(directory, 'test-storage');
    await reopened.initialize();
    expect(await reopened.writePart(JOB, 0, Readable.from(['a', 'bc']))).toEqual({
      ...first,
      replayed: true,
    });
    expect(first.handle).not.toContain(directory);
    if (process.platform !== 'win32')
      expect((await stat(await store.localPath(first.handle))).mode & 0o777).toBe(0o600);
    await expect(store.writePart(JOB, 0, Readable.from(['xyz']))).rejects.toMatchObject({
      code: 'file_conflict',
    });
    expect(await readFile(await store.localPath(first.handle), 'utf8')).toBe('abc');
  });
  it('concurrent immutable parts never replace the winner', async () => {
    const results = await Promise.allSettled([
      store.writePart(JOB, 0, Readable.from(['abc'])),
      store.writePart(JOB, 0, Readable.from(['xyz'])),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({ code: 'file_conflict' });
  });
  it('never returns a receipt after a failed file flush, including on retry', async () => {
    // Create parents first so the injected failure hits file sync on every OS.
    await mkdir(join(directory, 'jobs', JOB, 'parts'), { recursive: true });
    const probe = await open(join(directory, '.storage-identity'), 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const error = Object.assign(new Error('injected file flush failure'), { code: 'EPERM' });
    const sync = jest.spyOn(prototype, 'sync').mockRejectedValue(error);
    try {
      await expect(store.initialize()).rejects.toBe(error);
      await expect(store.writePart(JOB, 0, Readable.from(['x']))).rejects.toBe(error);
      expect(await readdir(join(directory, 'jobs', JOB, 'parts'))).toEqual([]);
    } finally {
      sync.mockRestore();
    }
    await store.initialize();
    expect(await store.writePart(JOB, 0, Readable.from(['x']))).toMatchObject({ replayed: false });
  });
  it('same-name files in distinct attempts cannot overwrite each other', async () => {
    const a = await store.writeArtifact(JOB, ATTEMPT, 'snapshot', Readable.from(['one']));
    const b = await store.writeArtifact(JOB, randomUUID(), 'snapshot', Readable.from(['two']));
    expect(a.handle).not.toBe(b.handle);
    expect(await readFile(await store.localPath(a.handle), 'utf8')).toBe('one');
  });
  it('streaming part cap aborts and removes only its partial file', async () => {
    const small = new DocTransferFileStore(directory, 'test-storage', { maxPartBytes: 4 });
    await expect(small.writePart(JOB, 0, Readable.from(['123', '45']))).rejects.toMatchObject({
      code: 'limit_exceeded',
    });
    expect(await readdir(join(directory, 'jobs', JOB, 'parts'))).toEqual([]);
  });
  it('assembly streams only registered sequential parts; orphan files are excluded', async () => {
    const p0 = await store.writePart(JOB, 0, Readable.from(['abc']));
    const p1 = await store.writePart(JOB, 1, Readable.from(['def']));
    await store.writePart(JOB, 2, Readable.from(['orphan']));
    const assembled = await store.assembleParts(JOB, ATTEMPT, [p0, p1]);
    expect(await readFile(await store.localPath(assembled.handle), 'utf8')).toBe('abcdef');
    await expect(store.assembleParts(JOB, randomUUID(), [p1])).rejects.toMatchObject({
      code: 'file_conflict',
    });
    await expect(
      store.assembleParts(JOB, randomUUID(), [{ ...p0, sha256: '0'.repeat(64) }]),
    ).rejects.toMatchObject({ code: 'file_conflict' });
  });
  it.each(['../outside', '/etc/passwd', `jobs/${JOB}/../evil`, `jobs/${JOB}/file\\escape`])(
    'rejects unsafe private handle %s',
    async (handle) => {
      await expect(store.localPath(handle)).rejects.toMatchObject({ code: 'storage_unavailable' });
    },
  );
  it('codec spool paths convert to checked opaque handles for durable restart', async () => {
    const file = await store.writeArtifact(JOB, ATTEMPT, 'body', Readable.from(['text']));
    expect(await store.handleForLocalPath(await store.localPath(file.handle))).toBe(file.handle);
    await expect(
      store.handleForLocalPath(join(tmpdir(), 'outside-transfer-root')),
    ).rejects.toMatchObject({ code: 'storage_unavailable' });
  });
  it('rejects symlink job namespaces before writing bytes', async () => {
    await store.createAttempt(JOB, ATTEMPT);
    const other = randomUUID();
    const target = join(directory, 'attempt-target');
    await mkdir(target);
    await symlink(
      target,
      join(directory, 'jobs', other),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(store.writePart(other, 0, Readable.from(['x']))).rejects.toMatchObject({
      code: 'storage_unavailable',
    });
  });
});
