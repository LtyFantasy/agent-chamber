/** Real tiny ZIP fixtures exercise the streaming boundary without databases/MinIO or large workloads. */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as yazl from 'yazl';
import {
  DOC_SPACE_ARCHIVE_FORMAT,
  Visibility,
  type DocSpaceArchiveManifest,
} from '@agent-chamber/shared';
import { DocSpaceArchiveCodec } from './archive-codec';
import { assertArchiveManifest } from './archive-manifest';
import { rewriteArchiveLinks, restoreArchiveLinks } from './archive-links';
const SPACE = '11111111-1111-4111-8111-111111111111';
const DOC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEDIA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
/** File SHA is computed from exact transfer bytes, never from sourceRevision. */
function sha(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
/** One tiny plain-text document, with optional binary attachment and thumbnail. */
function manifest(withMedia = false): DocSpaceArchiveManifest {
  return {
    format: DOC_SPACE_ARCHIVE_FORMAT,
    version: 1,
    exportedAt: '2026-10-27T00:00:00.000Z',
    sourceSpaceId: SPACE,
    completeness: 'complete',
    space: { name: '测试空间', description: null, visibility: Visibility.PRIVATE, settings: {} },
    categories: [],
    routes: [],
    documents: [
      {
        sourceDocId: DOC,
        logicalPath: 'guides/读我.md',
        entryPath: 'documents/guides/读我.md',
        title: '读我',
        summary: null,
        docType: null,
        tags: ['tag'],
        category: null,
        sourceRevision: 'f'.repeat(64),
        sizeBytes: Buffer.byteLength('# Hello\n'),
        sha256: sha('# Hello\n'),
        links: [],
      },
    ],
    attachments: withMedia
      ? [
          {
            sourceAttachmentId: MEDIA,
            sourceDocId: DOC,
            entryPath: `attachments/${MEDIA}/data.bin`,
            originalName: 'data.bin',
            mimeType: 'application/octet-stream',
            sizeBytes: 4,
            sha256: sha(Buffer.from([0, 1, 254, 255])),
            thumbnail: {
              entryPath: `attachments/${MEDIA}/thumb.png`,
              sizeBytes: 3,
              sha256: sha('png'),
            },
          },
        ]
      : [],
    omitted: [],
    externalReferences: [],
  };
}
describe('DocSpaceArchiveCodec and manifest v1', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'doc-archive-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  /** All data is tiny and synthetic; no production fixture content is read into test logs. */
  async function sources(value: DocSpaceArchiveManifest): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const document = join(directory, 'document');
    await writeFile(document, '# Hello\n');
    files.set(value.documents[0].entryPath, document);
    if (value.attachments.length) {
      const attachment = join(directory, 'binary');
      await writeFile(attachment, Buffer.from([0, 1, 254, 255]));
      files.set(value.attachments[0].entryPath, attachment);
      const thumbnail = join(directory, 'thumbnail');
      await writeFile(thumbnail, 'png');
      files.set(value.attachments[0].thumbnail!.entryPath, thumbnail);
    }
    return files;
  }
  it('roundtrips a stored legacy category with an empty slug without rewriting it', async () => {
    const value = manifest();
    value.categories = [{ name: '历史中文分类', slug: '', description: null, sortOrder: 0 }];
    value.documents[0].category = '历史中文分类';
    const path = join(directory, 'legacy-category.zip');
    const codec = new DocSpaceArchiveCodec();
    await codec.write(value, await sources(value), createWriteStream(path));
    const restored = await codec.validateAndSpool(path, directory);
    expect(restored.manifest.categories).toEqual(value.categories);
  });

  /** Raw ZIP builder bypasses the production validator to manufacture malformed small inputs. */
  async function rawZip(
    entries: Array<{ name: string; bytes: string | Buffer; mode?: number; directory?: boolean }>,
  ): Promise<string> {
    const path = join(directory, `raw-${(await readdir(directory)).length}.zip`);
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      if (entry.directory)
        zip.addEmptyDirectory(entry.name, entry.mode ? { mode: entry.mode } : undefined);
      else
        zip.addBuffer(
          Buffer.from(entry.bytes),
          entry.name,
          entry.mode ? { mode: entry.mode } : undefined,
        );
    }
    const completion = pipeline(zip.outputStream, createWriteStream(path));
    zip.end();
    await completion;
    return path;
  }
  /** Archive v1 tiny raw file list. */
  function entries(value: DocSpaceArchiveManifest) {
    return [
      { name: 'manifest.json', bytes: JSON.stringify(value) },
      { name: 'README.md', bytes: 'read me' },
      { name: value.documents[0].entryPath, bytes: '# Hello\n' },
    ];
  }
  it.each([false, true])(
    'writes one readable restorable ZIP, binary media=%s; no MinIO dependency',
    async (withMedia) => {
      const value = manifest(withMedia);
      const files = await sources(value);
      const path = join(directory, 'archive.zip');
      const actual = await new DocSpaceArchiveCodec().write(value, files, createWriteStream(path));
      expect(actual).toEqual({
        sizeBytes: (await readFile(path)).length,
        sha256: sha(await readFile(path)),
      });
      const validated = await new DocSpaceArchiveCodec().validateAndSpool(
        path,
        join(directory, 'spool'),
      );
      expect(validated.manifest).toEqual(value);
      expect(
        await readFile(validated.files.get(value.documents[0].entryPath)!.localPath, 'utf8'),
      ).toBe('# Hello\n');
      expect(await readFile(validated.files.get('README.md')!.localPath, 'utf8')).toContain(
        'Do not rename files',
      );
      expect(value.documents[0].sourceRevision).not.toBe(value.documents[0].sha256);
      if (withMedia)
        expect(
          await readFile(validated.files.get(value.attachments[0].entryPath)!.localPath),
        ).toEqual(Buffer.from([0, 1, 254, 255]));
    },
  );
  it('autolink syntax and following occurrence survive ZIP write, validation and target restoration', async () => {
    const value = manifest();
    const source = `<https://platform.example.com/docs/${SPACE}?doc=${DOC}#auto>\n[after](/docs/${SPACE}?doc=${DOC}#ordinary)`;
    const result = rewriteArchiveLinks(source, {
      document: value.documents[0],
      documents: value.documents,
      attachments: [],
      sourceSpaceId: SPACE,
      platformOrigin: 'https://platform.example.com',
    });
    value.documents[0].links = result.links;
    value.documents[0].sizeBytes = Buffer.byteLength(result.content);
    value.documents[0].sha256 = sha(result.content);
    const body = join(directory, 'autolink.md');
    await writeFile(body, result.content);
    const zip = join(directory, 'autolink.zip');
    const codec = new DocSpaceArchiveCodec();
    await codec.write(
      value,
      new Map([[value.documents[0].entryPath, body]]),
      createWriteStream(zip),
    );
    const validated = await codec.validateAndSpool(zip, join(directory, 'spool'));
    const archived = await readFile(
      validated.files.get(value.documents[0].entryPath)!.localPath,
      'utf8',
    );
    expect(
      restoreArchiveLinks(archived, validated.manifest.documents[0].links, {
        documentHref: () => 'https://target.example.com/docs/new?doc=new-id',
        attachmentHref: () => undefined,
      }),
    ).toBe(
      '<https://target.example.com/docs/new?doc=new-id#auto>\n[after](https://target.example.com/docs/new?doc=new-id#ordinary)',
    );
  });
  it('accepts root manifest after payload entries; no wrapper directory guessing', async () => {
    const value = manifest();
    const path = await rawZip(entries(value).reverse());
    expect(
      (await new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 'spool'))).manifest
        .documents,
    ).toHaveLength(1);
  });
  it('legacy human ZIP gets an actionable non-restorable error', async () => {
    const path = await rawZip([
      { name: 'README.md', bytes: 'old' },
      { name: 'docs/a.md', bytes: 'old' },
    ]);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 'spool')),
    ).rejects.toThrow('Import the old JSON backup or export a new ZIP');
  });
  it('rejects file/directory namespace collisions and case-equivalent source UUID aliases', () => {
    const value = manifest();
    value.documents[0].entryPath = 'documents/guide';
    value.documents.push({
      ...value.documents[0],
      sourceDocId: MEDIA,
      logicalPath: 'other.md',
      entryPath: 'documents/guide/start.md',
    });
    expect(() => assertArchiveManifest(value)).toThrow();
    const alias = manifest();
    alias.documents.push({
      ...alias.documents[0],
      sourceDocId: DOC.toUpperCase(),
      logicalPath: 'other.md',
      entryPath: 'documents/other.md',
    });
    expect(() => assertArchiveManifest(alias)).toThrow();
  });
  it.each(['before', 'after'])(
    'ordinary re-zipping with safe empty directories %s payload remains restorable',
    async (order) => {
      const value = manifest();
      const directories = [
        { name: 'documents/', bytes: '', directory: true },
        { name: 'documents/guides/', bytes: '', directory: true },
      ];
      const list =
        order === 'before'
          ? [...directories, ...entries(value)]
          : [...entries(value), ...directories];
      const valid = await new DocSpaceArchiveCodec().validateAndSpool(
        await rawZip(list),
        join(directory, 'spool'),
      );
      expect(valid.manifest).toEqual(value);
      expect(valid.files.size).toBe(3);
      expect([...valid.files.keys()].some((path) => path.endsWith('/'))).toBe(false);
    },
  );
  it('empty directory entries still count toward the ZIP entry cap', async () => {
    const list = [...entries(manifest()), { name: 'documents/', bytes: '', directory: true }];
    await expect(
      new DocSpaceArchiveCodec({ maxEntries: 3 }).validateAndSpool(
        await rawZip(list),
        join(directory, 'spool'),
      ),
    ).rejects.toMatchObject({ code: 'limit_exceeded' });
  });
  it.each(['before', 'after'])(
    'directory/file same-name and ancestor conflicts are rejected with directory %s file',
    async (order) => {
      for (const directoryName of ['documents/blocked/', 'documents/blocked/child/']) {
        const folder = { name: directoryName, bytes: '', directory: true };
        const file = { name: 'documents/blocked', bytes: 'file' };
        const pair = order === 'before' ? [folder, file] : [file, folder];
        await expect(
          new DocSpaceArchiveCodec().validateAndSpool(
            await rawZip([...pair, ...entries(manifest())]),
            join(directory, 'spool'),
          ),
        ).rejects.toMatchObject({ code: 'invalid_archive' });
      }
    },
  );
  it.each([0, 1])(
    'directory payload is rejected even with declared uncompressed size %s',
    async (declared) => {
      const path = await rawZip([{ name: 'folderX', bytes: 'x' }, ...entries(manifest())]);
      const bytes = await readFile(path);
      let index = bytes.indexOf(Buffer.from('folderX'));
      while (index >= 0) {
        Buffer.from('folder/').copy(bytes, index);
        index = bytes.indexOf(Buffer.from('folderX'), index + 7);
      }
      const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      bytes.writeUInt32LE((0o40700 << 16) >>> 0, central + 38);
      bytes.writeUInt32LE(declared, central + 24);
      await writeFile(path, bytes);
      await expect(
        new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 'spool')),
      ).rejects.toMatchObject({ code: 'invalid_archive' });
    },
  );
  it('encrypted empty directory entries remain rejected', async () => {
    const path = await rawZip([
      { name: 'documents/', bytes: '', directory: true },
      ...entries(manifest()),
    ]);
    const bytes = await readFile(path);
    bytes.writeUInt16LE(bytes.readUInt16LE(6) | 1, 6);
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt16LE(bytes.readUInt16LE(central + 8) | 1, central + 8);
    await writeFile(path, bytes);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 'spool')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
  });
  it('traversal or symlink directory entries remain rejected', async () => {
    const symlink = await rawZip([
      { name: 'link/', bytes: '', directory: true, mode: 0o120777 },
      ...entries(manifest()),
    ]);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(symlink, join(directory, 's1')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
    const path = await rawZip([
      { name: 'safeX/', bytes: '', directory: true },
      ...entries(manifest()),
    ]);
    const bytes = await readFile(path);
    let index = bytes.indexOf(Buffer.from('safeX/'));
    while (index >= 0) {
      Buffer.from('../xx/').copy(bytes, index);
      index = bytes.indexOf(Buffer.from('safeX/'), index + 6);
    }
    await writeFile(path, bytes);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 's2')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
  });
  it('unknown archive version is rejected explicitly', async () => {
    const value = { ...manifest(), version: 2 };
    const path = await rawZip([
      { name: 'manifest.json', bytes: JSON.stringify(value) },
      { name: 'README.md', bytes: 'read me' },
    ]);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 'spool')),
    ).rejects.toMatchObject({ code: 'unsupported_version' });
  });
  it.each([
    'duplicate',
    'case-duplicate',
    'unexpected',
    'missing-readme',
    'checksum',
    'declared-size',
  ])('rejects %s entries before business use', async (kind) => {
    const value = manifest();
    const list = entries(value);
    if (kind === 'duplicate') list.push(list[2]);
    if (kind === 'case-duplicate') list.push({ name: list[2].name.toUpperCase(), bytes: 'copy' });
    if (kind === 'unexpected') list.push({ name: 'unreferenced.txt', bytes: 'extra' });
    if (kind === 'missing-readme') list.splice(1, 1);
    if (kind === 'checksum') list[2].bytes = 'changed!';
    if (kind === 'declared-size') {
      value.documents[0].sizeBytes++;
      list[0].bytes = JSON.stringify(value);
    }
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(await rawZip(list), join(directory, 'spool')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
    expect(await readdir(join(directory, 'spool'))).toEqual([]);
  });
  it('rejects symlink entries and encrypted flags', async () => {
    const symlinkZip = await rawZip([{ name: 'link', bytes: '/etc/passwd', mode: 0o120777 }]);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(symlinkZip, join(directory, 's1')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
    const path = await rawZip(entries(manifest()));
    const bytes = await readFile(path);
    bytes.writeUInt16LE(bytes.readUInt16LE(6) | 1, 6);
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt16LE(bytes.readUInt16LE(central + 8) | 1, central + 8);
    await writeFile(path, bytes);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 's2')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
  });
  it('rejects unsafe traversal names and false uncompressed size from ZIP metadata', async () => {
    const path = await rawZip([{ name: 'safeX.md', bytes: 'payload' }]);
    let bytes = await readFile(path);
    let index = bytes.indexOf(Buffer.from('safeX.md'));
    while (index >= 0) {
      Buffer.from('../xx.md').copy(bytes, index);
      index = bytes.indexOf(Buffer.from('safeX.md'), index + 8);
    }
    await writeFile(path, bytes);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(path, join(directory, 's1')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
    const other = await rawZip(entries(manifest()));
    bytes = await readFile(other);
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(1, central + 24);
    await writeFile(other, bytes);
    await expect(
      new DocSpaceArchiveCodec().validateAndSpool(other, join(directory, 's2')),
    ).rejects.toMatchObject({ code: 'invalid_archive' });
  });
  it.each(['compressed', 'expanded', 'entry', 'manifest', 'entries'])(
    'enforces injectable small %s cap',
    async (kind) => {
      const value = manifest();
      const path = await rawZip(entries(value));
      const physical = (await readFile(path)).length;
      const limits =
        kind === 'compressed'
          ? { maxArchiveBytes: physical - 1 }
          : kind === 'expanded'
            ? { maxExpandedBytes: JSON.stringify(value).length }
            : kind === 'entry'
              ? { maxEntryBytes: 4 }
              : kind === 'manifest'
                ? { maxManifestBytes: 10 }
                : { maxEntries: 2 };
      await expect(
        new DocSpaceArchiveCodec(limits).validateAndSpool(path, join(directory, 'spool')),
      ).rejects.toMatchObject({ code: 'limit_exceeded' });
    },
  );
  it('output failure aborts the writer pipeline rather than exposing a complete archive', async () => {
    const value = manifest();
    const files = await sources(value);
    const sink = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        callback(new Error('destination aborted'));
      },
    });
    await expect(new DocSpaceArchiveCodec().write(value, files, sink)).rejects.toThrow(
      'destination aborted',
    );
    expect(sink.destroyed).toBe(true);
  });
  it('writer verifies exact file bytes; source revision is deliberately not substituted for checksum', async () => {
    const value = manifest();
    const files = await sources(value);
    value.documents[0].sha256 = value.documents[0].sourceRevision!;
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    await expect(new DocSpaceArchiveCodec().write(value, files, sink)).rejects.toMatchObject({
      code: 'invalid_archive',
    });
  });
  it.each([
    'duplicate-source',
    'duplicate-path',
    'bad-hash',
    'unknown-key',
    'complete-omission',
    'bad-space',
    'diagram-links',
  ])('manifest rejects %s', (kind) => {
    const value = manifest();
    if (kind === 'duplicate-source')
      value.documents.push({
        ...value.documents[0],
        entryPath: 'documents/other.md',
        logicalPath: 'other.md',
      });
    if (kind === 'duplicate-path')
      value.documents.push({ ...value.documents[0], sourceDocId: MEDIA });
    if (kind === 'bad-hash') value.documents[0].sha256 = 'no';
    if (kind === 'unknown-key')
      (value as unknown as Record<string, unknown>).content = 'must not inline payload';
    if (kind === 'complete-omission')
      value.omitted.push({
        sourceDocId: DOC,
        sourceAttachmentId: null,
        href: null,
        reason: 'unavailable',
      });
    if (kind === 'bad-space') (value.space as unknown as Record<string, unknown>).settings = [];
    if (kind === 'diagram-links') {
      value.documents[0].docType = 'diagram';
      value.documents[0].links.push({
        occurrence: 0,
        originalHref: '/docs/a',
        archiveHref: 'a.md',
        targetType: 'document',
        sourceTargetId: DOC,
        style: 'platform',
        anchor: '',
      });
    }
    expect(() => assertArchiveManifest(value)).toThrow();
  });
});
