/**
 * =============================================================================
 * AGENT-CODE-HOOK | DocSpace ZIP transfer foundations
 * =============================================================================
 * [功能概念] Bounded portable archives and durable private artifacts, without business mutations.
 * [代码职责] Own sequential ZIP read/write, bounded extraction and file-identity verification.
 * [权威文档] DocSpace plans/docspace-unified-zip.md §1/§2/§5;
 *   docs/modules/docspace-transfer.md (DocSpace 大空间导入导出, 2fbe45ee-f019-4240-b148-d0620118e2a3).
 * [关键不变量] No whole-archive Buffer; source revisions and file checksums are different identities.
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与当前归档/文件存储/链接消费者的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 缺陷修复先核根因、影响面与风险匹配测试，再验证实际结果
 * =============================================================================
 */
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as yauzl from 'yauzl';
import * as yazl from 'yazl';
import type { DocSpaceArchiveManifest, DocSpaceTransferLimits } from '@agent-chamber/shared';
import { archivePayloadFiles, archiveReadme, assertArchiveManifest } from './archive-manifest';
import { assertArchiveEntryPath } from './archive-paths';
import {
  hashTransferFile,
  syncTransferDirectory,
  syncTransferFile,
  TransferByteMeter,
  transferLimits,
} from './transfer-file-store';
import { DocTransferError } from './transfer-error';

/** Private validated entry; local paths never belong in public job status. */
export interface ValidatedArchiveFile {
  /** Exact safe ZIP entry name. */
  entryPath: string;
  /** Random server-owned spool filename, unrelated to the untrusted entry path. */
  localPath: string;
  /** Actual uncompressed bytes. */
  sizeBytes: number;
  /** Actual uncompressed file checksum. */
  sha256: string;
}
/** Complete validated input, immutable until stage B consumes the attempt. */
export interface ValidatedDocSpaceArchive {
  /** Validated portable manifest. */
  manifest: DocSpaceArchiveManifest;
  /** All validated root/payload entry files keyed by exact ZIP path. */
  files: ReadonlyMap<string, ValidatedArchiveFile>;
  /** Owned private validation directory; cleanup belongs to the fenced caller. */
  directory: string;
}
/** Wait for exactly one lazy entry, so only one decompression stream is open at a time. */
function nextEntry(zip: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      zip.off('entry', entry);
      zip.off('end', end);
      zip.off('error', fail);
    };
    const entry = (value: yauzl.Entry) => {
      clean();
      resolve(value);
    };
    const end = () => {
      clean();
      resolve(null);
    };
    const fail = (error: Error) => {
      clean();
      reject(error);
    };
    zip.once('entry', entry);
    zip.once('end', end);
    zip.once('error', fail);
    zip.readEntry();
  });
}
/** Standalone sequential ZIP codec; no DB, MinIO, HTTP, worker or provider dependency. */
export class DocSpaceArchiveCodec {
  /** Single explicit limit configuration. */
  readonly limits: DocSpaceTransferLimits;
  /** Tests can inject small thresholds without manufacturing oversized fixtures. */
  constructor(limits: Partial<DocSpaceTransferLimits> = {}) {
    this.limits = transferLimits(limits);
  }

  /** Validate frozen disk inputs then pipeline ZIP bytes to a writable destination with backpressure. */
  async write(
    manifest: DocSpaceArchiveManifest,
    files: ReadonlyMap<string, string>,
    destination: Writable,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    try {
      assertArchiveManifest(manifest, this.limits);
      const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
      const readme = Buffer.from(archiveReadme(manifest));
      if (
        manifestBytes.length > this.limits.maxManifestBytes ||
        readme.length > this.limits.maxEntryBytes
      )
        throw new DocTransferError(
          'limit_exceeded',
          'Archive root metadata exceeds the configured limit.',
        );
      const descriptors = archivePayloadFiles(manifest);
      let expanded = manifestBytes.length + readme.length;
      if (files.size !== descriptors.length)
        throw new DocTransferError(
          'invalid_archive',
          'Archive payload set does not match manifest.',
        );
      for (const descriptor of descriptors) {
        const path = files.get(descriptor.entryPath);
        if (!path || !(await stat(path)).isFile())
          throw new DocTransferError('invalid_archive', 'Archive payload file is missing.');
        const identity = await hashTransferFile(path, this.limits.maxEntryBytes);
        if (identity.sizeBytes !== descriptor.sizeBytes || identity.sha256 !== descriptor.sha256)
          throw new DocTransferError(
            'invalid_archive',
            'Archive payload checksum or size does not match manifest.',
          );
        expanded += identity.sizeBytes;
        if (expanded > this.limits.maxExpandedBytes)
          throw new DocTransferError('limit_exceeded', 'Archive expanded byte limit exceeded.');
      }
      if (expanded > this.limits.maxExpandedBytes)
        throw new DocTransferError('limit_exceeded', 'Archive expanded byte limit exceeded.');
      const zip = new yazl.ZipFile();
      const output = zip.outputStream as Readable;
      const active = new Set<Readable>();
      let stopped = false;
      /** yazl does not cancel input streams on output destruction; explicitly own their lifecycle. */
      const stopInputs = () => {
        stopped = true;
        for (const input of active) input.destroy();
      };
      output.once('close', stopInputs);
      zip.on('error', (error: Error) => output.destroy(error));
      zip.addBuffer(manifestBytes, 'manifest.json');
      zip.addBuffer(readme, 'README.md');
      for (const file of descriptors) {
        // Open one stream only when yazl reaches the entry; no eager descriptor fan-out.
        zip.addReadStreamLazy(
          file.entryPath,
          { size: file.sizeBytes, mode: 0o100600 },
          (callback) => {
            if (stopped || output.destroyed) {
              callback(new Error('Archive output stopped.'), Readable.from([]));
              return;
            }
            void open(files.get(file.entryPath)!, constants.O_RDONLY | constants.O_NOFOLLOW)
              .then(async (handle) => {
                if (stopped || output.destroyed) {
                  await handle.close();
                  callback(new Error('Archive output stopped.'), Readable.from([]));
                  return;
                }
                const input = handle.createReadStream();
                active.add(input);
                input.once('close', () => active.delete(input));
                input.once('error', (error) => output.destroy(error));
                callback(null, input);
              })
              .catch((error) => callback(error, Readable.from([])));
          },
        );
      }
      const meter = new TransferByteMeter(this.limits.maxArchiveBytes);
      const completed = pipeline(output, meter, destination);
      zip.end();
      try {
        await completed;
        return { sizeBytes: meter.sizeBytes, sha256: meter.digest() };
      } finally {
        stopInputs();
      }
    } catch (error) {
      destination.destroy();
      throw error;
    }
  }

  /** Sequentially validate/extract to random private spool files; no business changes or remote fetches. */
  async validateAndSpool(
    archivePath: string,
    spoolParent: string,
  ): Promise<ValidatedDocSpaceArchive> {
    if ((await stat(archivePath)).size > this.limits.maxArchiveBytes)
      throw new DocTransferError(
        'limit_exceeded',
        'Compressed archive exceeds the configured limit.',
      );
    await mkdir(spoolParent, { recursive: true, mode: 0o700 });
    const directory = join(spoolParent, `validation-${randomUUID()}`);
    await mkdir(directory, { mode: 0o700 });
    let zip: yauzl.ZipFile | undefined;
    try {
      zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
        yauzl.open(
          archivePath,
          { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
          (error, value) =>
            error || !value ? reject(error ?? new Error('Missing ZIP handle')) : resolve(value),
        ),
      );
      let zipError: Error | undefined;
      zip.on('error', (error: Error) => {
        zipError = error;
      });
      if (zip.entryCount > this.limits.maxEntries)
        throw new DocTransferError(
          'limit_exceeded',
          'Archive entry count exceeds the configured limit.',
        );
      const files = new Map<string, ValidatedArchiveFile>();
      const portableNames = new Set<string>();
      const fileNames = new Set<string>();
      const directoryNames = new Set<string>();
      let total = 0;
      while (true) {
        if (zipError) throw zipError;
        const entry = await nextEntry(zip);
        if (!entry) break;
        const directoryEntry = entry.fileName.endsWith('/');
        const entryPath = directoryEntry ? entry.fileName.slice(0, -1) : entry.fileName;
        assertArchiveEntryPath(entryPath);
        const mode = entry.externalFileAttributes >>> 16;
        if (
          (mode & 0xf000) === 0xa000 ||
          ((mode & 0xf000) !== 0 && (mode & 0xf000) !== (directoryEntry ? 0x4000 : 0x8000)) ||
          (entry.generalPurposeBitFlag & 0x41) !== 0
        )
          throw new DocTransferError(
            'invalid_archive',
            'Symlink, non-regular or encrypted ZIP entries are not supported.',
          );
        if (directoryEntry && entry.uncompressedSize !== 0)
          throw new DocTransferError(
            'invalid_archive',
            'Archive directory entries must have no payload.',
          );
        const portable = entryPath.normalize('NFC').toLowerCase();
        if (portableNames.has(portable))
          throw new DocTransferError('invalid_archive', 'Duplicate archive entry path.');
        portableNames.add(portable);
        const segments = portable.split('/');
        for (let index = 1; index < segments.length; index++) {
          const parent = segments.slice(0, index).join('/');
          if (fileNames.has(parent))
            throw new DocTransferError(
              'invalid_archive',
              'Archive directory conflicts with a file.',
            );
          directoryNames.add(parent);
        }
        if (directoryEntry) {
          if (fileNames.has(portable))
            throw new DocTransferError(
              'invalid_archive',
              'Archive directory conflicts with a file.',
            );
          directoryNames.add(portable);
        } else {
          if (directoryNames.has(portable))
            throw new DocTransferError(
              'invalid_archive',
              'Archive file conflicts with a directory.',
            );
          fileNames.add(portable);
        }
        if (portableNames.size > this.limits.maxEntries)
          throw new DocTransferError(
            'limit_exceeded',
            'Archive entry count exceeds the configured limit.',
          );
        const maximum =
          entry.fileName === 'manifest.json'
            ? this.limits.maxManifestBytes
            : this.limits.maxEntryBytes;
        if (
          !Number.isSafeInteger(entry.uncompressedSize) ||
          entry.uncompressedSize > maximum ||
          total + entry.uncompressedSize > this.limits.maxExpandedBytes
        )
          throw new DocTransferError('limit_exceeded', 'Archive expanded byte limit exceeded.');
        const source = await new Promise<Readable>((resolve, reject) =>
          zip!.openReadStream(entry, (error, stream) =>
            error || !stream
              ? reject(error ?? new Error('Missing ZIP entry stream'))
              : resolve(stream),
          ),
        );
        if (directoryEntry) {
          // Re-zipping may add safe empty folders; verify actual bytes before skipping them.
          for await (const chunk of source) {
            if (chunk.length !== 0)
              throw new DocTransferError(
                'invalid_archive',
                'Archive directory entries must have no payload.',
              );
          }
          continue;
        }
        const localPath = join(directory, randomUUID());
        const meter = new TransferByteMeter(maximum, (bytes) => {
          total += bytes;
          if (total > this.limits.maxExpandedBytes)
            throw new DocTransferError('limit_exceeded', 'Archive expanded byte limit exceeded.');
        });
        await pipeline(source, meter, createWriteStream(localPath, { flags: 'wx', mode: 0o600 }));
        await syncTransferFile(localPath);
        if (meter.sizeBytes !== entry.uncompressedSize)
          throw new DocTransferError(
            'invalid_archive',
            'ZIP declared and actual entry sizes differ.',
          );
        files.set(entry.fileName, {
          entryPath: entry.fileName,
          localPath,
          sizeBytes: meter.sizeBytes,
          sha256: meter.digest(),
        });
      }
      if (zipError) throw zipError;
      const root = files.get('manifest.json');
      if (!root)
        throw new DocTransferError(
          'invalid_archive',
          'This ZIP is not restorable. Import the old JSON backup or export a new ZIP from the source space.',
        );
      if (!files.has('README.md'))
        throw new DocTransferError('invalid_archive', 'Archive root README.md is missing.');
      let manifest: unknown;
      try {
        manifest = JSON.parse(await readFile(root.localPath, 'utf8'));
      } catch {
        throw new DocTransferError('invalid_archive', 'Archive manifest.json is not valid JSON.');
      }
      assertArchiveManifest(manifest, this.limits);
      const descriptors = archivePayloadFiles(manifest);
      if (files.size !== descriptors.length + 2)
        throw new DocTransferError(
          'invalid_archive',
          'Archive contains unreferenced or missing entries.',
        );
      for (const descriptor of descriptors) {
        const actual = files.get(descriptor.entryPath);
        if (
          !actual ||
          actual.sizeBytes !== descriptor.sizeBytes ||
          actual.sha256 !== descriptor.sha256
        )
          throw new DocTransferError(
            'invalid_archive',
            'Archive payload checksum or size does not match manifest.',
          );
      }
      await syncTransferDirectory(directory);
      await syncTransferDirectory(spoolParent);
      return { manifest, files, directory };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      if (error instanceof DocTransferError) throw error;
      throw new DocTransferError(
        'invalid_archive',
        'ZIP could not be safely read or its declared sizes are invalid.',
      );
    } finally {
      zip?.close();
    }
  }
}
