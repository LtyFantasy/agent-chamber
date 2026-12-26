/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace ZIP transfer foundations
 * =============================================================================
 * [功能概念] Bounded portable archives and durable private artifacts, without business mutations.
 * [代码职责] Own persistent private artifact handles, actual byte hashes and immutable atomic publication.
 * [权威文档] DocSpace plans/docspace-unified-zip.md §1/§2/§5;
 *   docs/modules/docspace-transfer.md (DocSpace 大空间导入导出, 2fbe45ee-f019-4240-b148-d0620118e2a3).
 * [关键不变量] File flush precedes publication. POSIX also syncs directories. Windows verifies final bytes.
 *   Never acknowledge another storage identity or swallow a failed file flush.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与当前归档/文件存储/链接消费者的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复先核根因、影响面与风险匹配测试，再验证实际结果
 * =============================================================================
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DOC_SPACE_TRANSFER_LIMITS, type DocSpaceTransferLimits } from '@agent-chamber/shared';
import { DocTransferError } from './transfer-error';

/** Private artifact identity. The handle, not the absolute filesystem path, is persisted by jobs. */
export interface StoredTransferFile {
  /** Opaque relative disk handle; never include it in public job projections. */
  handle: string;
  /** Actual completed byte length. */
  sizeBytes: number;
  /** Actual completed SHA-256. */
  sha256: string;
  /** Identical immutable file already existed. */
  replayed: boolean;
}
/** Streaming byte/hash accounting shared by ZIP and durable parts; errors abort pipeline early. */
export class TransferByteMeter extends Transform {
  /** Actual bytes observed. */
  sizeBytes = 0;
  /** Incremental SHA-256 state. */
  private readonly hash = createHash('sha256');
  /** Positive maximum bytes and an optional total-accounting callback. */
  constructor(
    private readonly maximum: number,
    private readonly onBytes?: (bytes: number) => void,
  ) {
    super();
    if (!Number.isSafeInteger(maximum) || maximum <= 0)
      throw new DocTransferError('limit_exceeded', 'Invalid transfer byte limit.');
  }
  /** Count before forwarding; never forward a chunk that exceeds the cap. */
  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null, data?: Buffer) => void,
  ): void {
    try {
      this.sizeBytes += chunk.length;
      if (this.sizeBytes > this.maximum)
        throw new DocTransferError('limit_exceeded', 'Transfer byte limit exceeded.');
      this.onBytes?.(chunk.length);
      this.hash.update(chunk);
      callback(null, chunk);
    } catch (error) {
      callback(error as Error);
    }
  }
  /** Finalize only after the stream has completed; call once. */
  digest(): string {
    return this.hash.digest('hex');
  }
}
/** Flush completed files via a writable handle. Windows rejects a read-only
 *  FlushFileBuffers; an error on any platform must abort the checkpoint. */
export async function syncTransferFile(path: string): Promise<void> {
  const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile())
      throw new DocTransferError('storage_unavailable', 'Transfer artifact is not a file.');
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Node cannot fsync Windows directory handles. Validate the directory there
 *  and rely on flushed files plus publication checks for restart recovery.
 *  POSIX retains the stronger crash guarantee. Propagate every I/O error. */
export async function syncTransferDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new DocTransferError('storage_unavailable', 'Unsafe transfer directory.');
    return;
  }
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Hash a file without reading the whole file into memory. */
export async function hashTransferFile(
  path: string,
  maximum: number,
): Promise<{ sizeBytes: number; sha256: string }> {
  const meter = new TransferByteMeter(maximum);
  await pipeline(
    (await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream(),
    meter,
    new Transform({
      transform(_chunk, _encoding, callback) {
        callback();
      },
    }),
  );
  return { sizeBytes: meter.sizeBytes, sha256: meter.digest() };
}
/** Validate all configured caps at the boundary, preventing NaN/Infinity/negative bypasses. */
export function transferLimits(
  overrides: Partial<DocSpaceTransferLimits> = {},
): DocSpaceTransferLimits {
  const value = { ...DOC_SPACE_TRANSFER_LIMITS, ...overrides };
  for (const limit of Object.values(value))
    if (!Number.isSafeInteger(limit) || limit <= 0)
      throw new DocTransferError('limit_exceeded', 'Invalid transfer limit configuration.');
  return value;
}
/** Private persistent storage. No cleanup method may remove a live attempt on its own. */
export class DocTransferFileStore {
  /** Canonical configured root; deployment must choose durable storage outside dist/OS temp. */
  private readonly root: string;
  /** Whole transfer limit configuration. */
  readonly limits: DocSpaceTransferLimits;
  /** Root identity must match the job storage owner before claim/resume in stage B. */
  constructor(
    root: string,
    readonly storageIdentity: string,
    limits: Partial<DocSpaceTransferLimits> = {},
  ) {
    if (!isAbsolute(root) || !/^[A-Za-z0-9._:-]{1,128}$/.test(storageIdentity))
      throw new DocTransferError(
        'storage_unavailable',
        'Invalid persistent transfer storage configuration.',
      );
    this.root = resolve(root);
    this.limits = transferLimits(limits);
  }
  /** Create private root/identity, or fail closed if this root belongs to another storage owner. */
  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await lstat(this.root)).isSymbolicLink())
      throw new DocTransferError('storage_unavailable', 'Transfer root cannot be a symbolic link.');
    await chmod(this.root, 0o700);
    const identityPath = join(this.root, '.storage-identity');
    const file = await open(identityPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      return null;
    });
    if (file) {
      try {
        await file.writeFile(this.storageIdentity);
        await file.sync();
      } finally {
        await file.close();
      }
    }
    if (
      !(await lstat(identityPath)).isFile() ||
      (await readFile(identityPath, 'utf8')) !== this.storageIdentity
    )
      throw new DocTransferError(
        'storage_unavailable',
        'Persistent transfer storage identity does not match.',
      );
    // A previous attempt may have written the marker but failed during its flush.
    if (!file) await syncTransferFile(identityPath);
    await syncTransferDirectory(this.root);
  }
  /** Create an owned UUID attempt. Reopening the same attempt is safe after process restart. */
  async createAttempt(jobId: string, attemptId: string): Promise<string> {
    this.assertId(jobId);
    this.assertId(attemptId);
    const handle = `jobs/${jobId}/attempts/${attemptId}`;
    await this.privateDirectory(handle);
    return handle;
  }
  /** Resolve a private handle for server-side codec use only, checking every existing ancestor for symlinks. */
  async localPath(handle: string): Promise<string> {
    if (
      !/^jobs\/[a-f0-9-]{36}\//i.test(handle) ||
      handle.includes('\\') ||
      handle.split('/').some((s) => !s || s === '.' || s === '..' || !/^[A-Za-z0-9._-]+$/.test(s))
    )
      throw new DocTransferError('storage_unavailable', 'Invalid private transfer handle.');
    const path = resolve(this.root, handle);
    if (!path.startsWith(this.root + sep))
      throw new DocTransferError('storage_unavailable', 'Invalid private transfer handle.');
    let current = this.root;
    for (const segment of handle.split('/')) {
      current = join(current, segment);
      try {
        if ((await lstat(current)).isSymbolicLink())
          throw new DocTransferError(
            'storage_unavailable',
            'Transfer artifacts cannot be symbolic links.',
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return path;
  }
  /** Convert a codec-owned spool path to a private DB handle; public projections must omit both. */
  async handleForLocalPath(path: string): Promise<string> {
    const handle = relative(this.root, resolve(path)).split(sep).join('/');
    if ((await this.localPath(handle)) !== resolve(path))
      throw new DocTransferError('storage_unavailable', 'Invalid private transfer path.');
    return handle;
  }
  /** Persist one immutable sequential-upload part. Stage B controls nextPart and PG checkpoint ordering. */
  async writePart(jobId: string, partIndex: number, source: Readable): Promise<StoredTransferFile> {
    this.assertId(jobId);
    if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex >= this.limits.maxEntries)
      throw new DocTransferError('file_conflict', 'Invalid upload part index.');
    return this.writeImmutable(
      `jobs/${jobId}/parts`,
      String(partIndex).padStart(8, '0'),
      source,
      this.limits.maxPartBytes,
    );
  }
  /** Read only registered part handles supplied by PG; orphan directories never enter assembly. */
  async assembleParts(
    jobId: string,
    attemptId: string,
    parts: ReadonlyArray<Pick<StoredTransferFile, 'handle' | 'sizeBytes' | 'sha256'>>,
  ): Promise<StoredTransferFile> {
    this.assertId(jobId);
    this.assertId(attemptId);
    const resolvePartPath = (handle: string) => this.localPath(handle);
    const partMaximum = this.limits.maxPartBytes;
    const source = Readable.from(
      (async function* () {
        for (let index = 0; index < parts.length; index++) {
          const part = parts[index];
          if (part.handle !== `jobs/${jobId}/parts/${String(index).padStart(8, '0')}/data`)
            throw new DocTransferError(
              'file_conflict',
              'Registered upload parts are not sequential.',
            );
          const path = await resolvePartPath(part.handle);
          const actual = await hashTransferFile(path, partMaximum);
          if (actual.sizeBytes !== part.sizeBytes || actual.sha256 !== part.sha256)
            throw new DocTransferError('file_conflict', 'Registered upload part identity changed.');
          for await (const chunk of (
            await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
          ).createReadStream())
            yield chunk;
        }
      })(),
    );
    return this.writeArtifact(jobId, attemptId, 'upload', source, this.limits.maxArchiveBytes);
  }
  /** Write one immutable attempt file; ZIP output may opt into the compressed archive cap. */
  async writeArtifact(
    jobId: string,
    attemptId: string,
    name: string,
    source: Readable,
    maximum = this.limits.maxEntryBytes,
  ): Promise<StoredTransferFile> {
    await this.createAttempt(jobId, attemptId);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name))
      throw new DocTransferError('storage_unavailable', 'Invalid transfer artifact name.');
    return this.writeImmutable(`jobs/${jobId}/attempts/${attemptId}/files`, name, source, maximum);
  }
  /** Create private directories one segment at a time; never traverse an existing symlink. */
  private async privateDirectory(handle: string): Promise<string> {
    const path = await this.localPath(handle);
    let current = this.root;
    for (const segment of handle.split('/')) {
      current = join(current, segment);
      let created = true;
      await mkdir(current, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
        created = false;
      });
      if (created) {
        // Persist every ancestor before a future file/PG checkpoint can refer to it after a crash.
        await syncTransferDirectory(resolve(current, '..'));
      }
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new DocTransferError('storage_unavailable', 'Unsafe transfer directory.');
      await chmod(current, 0o700);
    }
    return path;
  }
  /** UUID namespaces isolate jobs/attempts; never accept a path supplied as an identifier. */
  private assertId(value: string): void {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value))
      throw new DocTransferError('storage_unavailable', 'Invalid transfer namespace UUID.');
  }
  /** Atomic directory rename prevents replacement of a nonempty final artifact, even in a replay race. */
  private async writeImmutable(
    parent: string,
    name: string,
    source: Readable,
    maximum: number,
  ): Promise<StoredTransferFile> {
    const parentPath = await this.privateDirectory(parent);
    const temporary = join(parentPath, `.partial-${randomUUID()}`);
    await mkdir(temporary, { mode: 0o700 });
    const meter = new TransferByteMeter(maximum);
    const handle = `${parent}/${name}/data`;
    try {
      await pipeline(
        source,
        meter,
        createWriteStream(join(temporary, 'data'), { flags: 'wx', mode: 0o600 }),
      );
      await syncTransferFile(join(temporary, 'data'));
      await syncTransferDirectory(temporary);
      const identity = { sizeBytes: meter.sizeBytes, sha256: meter.digest() };
      let replayed = false;
      try {
        await rename(temporary, join(parentPath, name));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
          // Win32 reports an occupied, nonempty destination as access denied.
          // Only treat this as replay when an actual immutable file is present.
          if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error;
          const existing = await lstat(await this.localPath(handle)).catch(
            (err: NodeJS.ErrnoException) => {
              if (err.code !== 'ENOENT') throw err;
              return null;
            },
          );
          if (!existing?.isFile()) throw error;
        }
        replayed = true;
      }
      if (replayed || process.platform === 'win32') {
        const actual = await hashTransferFile(await this.localPath(handle), maximum);
        if (actual.sizeBytes !== identity.sizeBytes || actual.sha256 !== identity.sha256)
          throw new DocTransferError(
            'file_conflict',
            'Immutable transfer artifact conflicts with existing bytes.',
          );
      }
      // Retry the directory barrier even for a replay of a previously failed checkpoint.
      await syncTransferDirectory(parentPath);
      return { handle, ...identity, replayed };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
