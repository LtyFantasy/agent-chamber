/** Actual tiny disk/ZIP operations with a deterministic read-only snapshot connection; no PG/MinIO. */
import { mkdtemp, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID, createHash } from 'crypto';
import { Readable } from 'stream';
import { DataSource } from 'typeorm';
import { Visibility } from '@agent-chamber/shared';
import { Doc } from '../../../database/entities/doc.entity';
import { DocSection } from '../../../database/entities/doc-section.entity';
import { DocCategory } from '../../../database/entities/doc-category.entity';
import { DocRoute } from '../../../database/entities/doc-route.entity';
import { Attachment } from '../../../database/entities/attachment.entity';
import { DocSpaceTransfer } from '../../../database/entities/doc-space-transfer.entity';
import { DocTransferFileStore } from './transfer-file-store';
import { DocSpaceArchiveCodec } from './archive-codec';
import { DocTransferPipeline } from './transfer-pipeline.service';
import { DocTransferPersistenceService } from './transfer-persistence.service';
import { DocTransferRuntime } from './transfer-runtime.service';
import { DocService } from '../doc.service';
import { DocSpaceService } from '../docspace.service';
import { DocRouteService } from '../doc-route.service';
import { AttachmentService } from '../../attachments/attachment.service';

describe('transfer snapshot/freeze pipeline', () => {
  let directory: string;
  const spaceId = '11111111-1111-4111-8111-111111111111';
  const actorId = '22222222-2222-4222-8222-222222222222';
  const first = '33333333-3333-4333-8333-333333333333';
  const second = '44444444-4444-4444-8444-444444444444';
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snapshot-transfer-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function setup(
    candidateRows: Array<{
      id: string;
      docId: string;
      originalName: string;
      mimeType: string;
      thumbKey: string | null;
    }> = [],
  ) {
    const store = new DocTransferFileStore(directory, 'tiny-disk', {
      maxEntryBytes: 32768,
      maxArchiveBytes: 131072,
      maxManifestBytes: 32768,
      maxExpandedBytes: 131072,
      maxEntries: 100,
      maxPartBytes: 1024,
    });
    await store.initialize();
    const value = [
      { id: first, path: 'first.md', title: 'First' },
      { id: second, path: 'second.md', title: 'Second' },
    ].map((doc) => ({
      ...doc,
      summary: null,
      docType: null,
      categoryId: null,
      contentHash: 'a'.repeat(64),
      tags: [],
    }));
    const runners: Array<{
      isReleased: boolean;
      isTransactionActive: boolean;
      query: jest.Mock;
      release: jest.Mock;
    }> = [];
    const db = {
      createQueryRunner: jest.fn(() => {
        let pages = 0;
        const query = (entity: unknown) => {
          const builder = {
            select: jest.fn(),
            where: jest.fn(),
            andWhere: jest.fn(),
            orderBy: jest.fn(),
            take: jest.fn(),
            innerJoin: jest.fn(),
            getMany: jest.fn(async () =>
              entity === Attachment ? candidateRows : pages++ === 0 ? value : [],
            ),
          };
          for (const method of [
            'select',
            'where',
            'andWhere',
            'orderBy',
            'take',
            'innerJoin',
          ] as const)
            builder[method].mockReturnValue(builder);
          return builder;
        };
        const manager = {
          query: jest.fn(async () => [
            { id: actorId, type: 'agent', role: null, owner_id: actorId },
          ]),
          getRepository: jest.fn((_entity: unknown) => ({
            findOne: jest.fn(async () => ({
              id: spaceId,
              name: 'Tiny',
              creatorId: actorId,
              description: null,
              settings: { visibility: Visibility.PRIVATE },
            })),
          })),
          find: jest.fn(async (entity: unknown) =>
            entity === DocSection
              ? [{ content: 'body', headingLevel: 0, headingPath: null }]
              : entity === DocCategory || entity === DocRoute
                ? []
                : [],
          ),
        };
        manager.getRepository.mockImplementation((entity: unknown) =>
          entity === Doc || entity === Attachment
            ? ({ createQueryBuilder: () => query(entity) } as never)
            : ({
                findOne: jest.fn(async () => ({
                  id: spaceId,
                  name: 'Tiny',
                  creatorId: actorId,
                  description: null,
                  settings: { visibility: Visibility.PRIVATE },
                })),
              } as never),
        );
        const runner = {
          manager,
          isReleased: false,
          isTransactionActive: false,
          connect: jest.fn(),
          query: jest.fn(),
          startTransaction: jest.fn(async () => {
            runner.isTransactionActive = true;
          }),
          commitTransaction: jest.fn(async () => {
            runner.isTransactionActive = false;
          }),
          rollbackTransaction: jest.fn(async () => {
            runner.isTransactionActive = false;
          }),
          release: jest.fn(async () => {
            runner.isReleased = true;
          }),
        };
        runners.push(runner);
        return runner;
      }),
    };
    const job = {
      id: randomUUID(),
      spaceId,
      actorId,
      freezeComplete: false,
      artifacts: {},
      counters: { totalItems: 0 },
    } as unknown as DocSpaceTransfer;
    const persistence = {
      fenced: jest.fn(async (_lease, work) => {
        expect(runners.every((runner) => runner.isReleased)).toBe(true);
        return work({ save: jest.fn(async (current) => current) }, job);
      }),
    };
    const docs = {
      reconstructContent: jest.fn((doc: { id: string }): string =>
        doc.id === first
          ? `[second](/docs/${spaceId}?doc=${second})`
          : `<http://web.test/docs/${spaceId}?doc=${first}>`,
      ),
    };
    const attachments = {
      openTransferOriginal: jest.fn<
        Promise<{ attachment: Record<string, unknown>; stream: Readable }>,
        unknown[]
      >(),
    };
    const pipeline = new DocTransferPipeline(
      db as unknown as DataSource,
      persistence as unknown as DocTransferPersistenceService,
      {
        store,
        limits: store.limits,
        codec: new DocSpaceArchiveCodec(store.limits),
        origin: 'http://web.test',
        apiBaseUrl: 'http://api.test/api/v1',
      } as unknown as DocTransferRuntime,
      docs as unknown as DocService,
      {} as DocSpaceService,
      {} as DocRouteService,
      attachments as unknown as AttachmentService,
    );
    return { pipeline, job, runners, docs, db, persistence, store, attachments };
  }

  it('captures on the RR read-only manager, releases before freeze, and exports text without MinIO including forward/circular links', async () => {
    const { pipeline, job, runners, store, attachments } = await setup();
    await pipeline.export(
      job,
      { jobId: job.id, token: randomUUID(), storageOwner: 'tiny-disk' },
      () => undefined,
    );
    expect(runners[0].query).toHaveBeenCalledWith('SET TRANSACTION READ ONLY');
    expect(job.freezeComplete).toBe(true);
    expect(job.status).toBe('completed');
    expect(attachments.openTransferOriginal).not.toHaveBeenCalled();
    const output = job.artifacts.output as { handle: string };
    const validationDirectory = await store.createAttempt(job.id, randomUUID());
    const validated = await new DocSpaceArchiveCodec(store.limits).validateAndSpool(
      await store.localPath(output.handle),
      await store.localPath(validationDirectory),
    );
    expect(validated.manifest.documents.map((doc) => doc.links.length)).toEqual([1, 1]);
    expect(validated.manifest.documents[1].links[0].sourceSyntax).toBe('autolink');
    expect(
      await readFile(
        validated.files.get(validated.manifest.documents[0].entryPath)!.localPath,
        'utf8',
      ),
    ).toBe('[second](second.md)');
  });

  it('recaptures the whole snapshot after a pre-freeze crash, using a new immutable attempt', async () => {
    const { pipeline, job, docs, db } = await setup();
    docs.reconstructContent
      .mockImplementationOnce(() => '# captured once')
      .mockImplementationOnce(() => {
        throw new Error('simulated capture crash');
      });
    await expect(
      pipeline.export(
        job,
        { jobId: job.id, token: randomUUID(), storageOwner: 'tiny-disk' },
        () => undefined,
      ),
    ).rejects.toThrow('simulated capture crash');
    expect(job.freezeComplete).toBe(false);
    await pipeline.export(
      job,
      { jobId: job.id, token: randomUUID(), storageOwner: 'tiny-disk' },
      () => undefined,
    );
    expect(db.createQueryRunner).toHaveBeenCalledTimes(2);
    expect(docs.reconstructContent).toHaveBeenCalledTimes(4);
    expect(job.status).toBe('completed');
  });
  it.each(['corrupt-original', 'truncated-original', 'corrupt-thumbnail'])(
    'omits %s using the row byte evidence without buffering media',
    async (mode) => {
      const media = '55555555-5555-4555-8555-555555555555';
      const { pipeline, job, store, attachments } = await setup([
        {
          id: media,
          docId: first,
          originalName: 'tiny.bin',
          mimeType: 'application/octet-stream',
          thumbKey: mode === 'corrupt-thumbnail' ? 'thumb' : null,
        },
      ]);
      const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
      attachments.openTransferOriginal.mockImplementation(async (...args) => ({
        attachment: {
          docId: first,
          sizeBytes: '3',
          sha256: sha('abc'),
          thumbSizeBytes: '3',
          thumbSha256: sha('xyz'),
        },
        stream: Readable.from([
          args[3] === 'thumbnail'
            ? 'bad'
            : mode === 'corrupt-original'
              ? 'bad'
              : mode === 'truncated-original'
                ? 'ab'
                : 'abc',
        ]),
      }));
      await pipeline.export(
        job,
        { jobId: job.id, token: randomUUID(), storageOwner: 'tiny-disk' },
        () => undefined,
      );
      const handle = (job.artifacts.output as { handle: string }).handle;
      const spool = await store.createAttempt(job.id, randomUUID());
      const validated = await new DocSpaceArchiveCodec(store.limits).validateAndSpool(
        await store.localPath(handle),
        await store.localPath(spool),
      );
      expect(validated.manifest.completeness).toBe('partial');
      expect(validated.manifest.attachments).toHaveLength(mode === 'corrupt-thumbnail' ? 1 : 0);
      expect(
        validated.manifest.omitted.some(
          (entry) =>
            entry.reason ===
            (mode === 'corrupt-thumbnail'
              ? 'thumbnail_integrity_mismatch'
              : 'original_integrity_mismatch'),
        ),
      ).toBe(true);
      if (mode === 'corrupt-thumbnail')
        expect(validated.manifest.attachments[0].thumbnail).toBeUndefined();
    },
  );
});
