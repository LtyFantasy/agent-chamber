/** Tiny physical/compact limits exercise the historical contract without large fixtures. */
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ImportDocBundleDto } from '../dto/import-doc-bundle.dto';
import { parseLegacyTransfer, normalizeLegacyTransfer } from './legacy-transfer';
import { DocTransferFileStore } from './transfer-file-store';
import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';

describe('legacy transfer boundary', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'legacy-transfer-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  it('accepts BOM/pretty physical bytes above compact cap when actual compact JSON fits', async () => {
    const value = {
      formatVersion: 1,
      space: { name: 'Tiny' },
      docs: [{ path: 'a.md', content: '# A' }],
    };
    const compact = Buffer.byteLength(JSON.stringify(value));
    const path = join(directory, 'bundle.json');
    await writeFile(path, '\uFEFF' + JSON.stringify(value, null, 8));
    expect((await parseLegacyTransfer(path, 2048, compact)).docs?.[0].content).toBe('# A');
    await expect(parseLegacyTransfer(path, 2048, compact - 1)).rejects.toMatchObject({
      code: 'limit_exceeded',
    });
    await expect(parseLegacyTransfer(path, compact, 2048)).rejects.toMatchObject({
      code: 'limit_exceeded',
    });
  });
  it('accepts 32 and 33 skipped markers including too_large metadata; still rejects 33 actual payloads', async () => {
    for (const count of [32, 33]) {
      const value = plainToInstance(ImportDocBundleDto, {
        formatVersion: 2,
        space: { name: 'Tiny' },
        media: Array.from({ length: count }, () => ({
          docPath: 'a.md',
          skipped: 'too_large',
          sizeBytes: 7 * 1024 * 1024,
        })),
      });
      expect(await validate(value, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
    }
    const included = (count: number) =>
      plainToInstance(ImportDocBundleDto, {
        formatVersion: 2,
        space: { name: 'Tiny' },
        media: Array.from({ length: count }, () => ({ docPath: 'a.md' })),
      });
    expect(await validate(included(32))).toEqual([]);
    expect((await validate(included(33))).some((error) => error.property === 'media')).toBe(true);
  });
  it('accepts existing unsupported-media omission markers and keeps an empty category slug', async () => {
    const path = join(directory, 'bundle.json');
    await writeFile(
      path,
      JSON.stringify({
        formatVersion: 2,
        space: { name: 'Tiny' },
        categories: [{ name: '架构', slug: '' }],
        mediaOmitted: [{ docPath: 'a.md', attachmentId: 'file', reason: 'unsupported_media_type' }],
      }),
    );
    expect((await parseLegacyTransfer(path)).categories?.[0].slug).toBe('');
  });
  it.each([1, 2])(
    'keeps legacy v%s raw IR/body and exact optional-field masks until target format resolution',
    async (formatVersion) => {
      const path = join(directory, 'bundle.json');
      const body = JSON.stringify({ note: '[do not rewrite](second.md)' });
      await writeFile(
        path,
        JSON.stringify({
          formatVersion,
          space: { name: 'Tiny' },
          docs: [
            { path: 'ir.json', content: body },
            { path: 'second.md', content: '# Next', summary: null, tags: [] },
          ],
        }),
      );
      const bundle = await parseLegacyTransfer(path);
      const store = new DocTransferFileStore(join(directory, 'store'), 'mask-test');
      await store.initialize();
      const pack = await normalizeLegacyTransfer(bundle, store, randomUUID(), randomUUID());
      const first = pack.manifest.documents[0];
      expect(
        await readFile(await store.localPath(pack.files[first.entryPath].handle), 'utf8'),
      ).toBe(body);
      expect(first.links).toEqual([]);
      expect(pack.legacyPresence?.[first.sourceDocId]).toEqual({
        title: false,
        summary: false,
        docType: false,
        tags: false,
        categoryId: false,
      });
      expect(pack.legacyPresence?.[pack.manifest.documents[1].sourceDocId]).toMatchObject({
        summary: true,
        tags: true,
      });
    },
  );
});
