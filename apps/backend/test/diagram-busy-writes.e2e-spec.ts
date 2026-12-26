/**
 * Owned PostgreSQL / real renderer admission / real DocService transactions and ZIP pipeline.
 * Only process execution and post-commit observations are stubbed. 库不可用（或 REQUIRE_DB=0）时
 * 本套件报 **skipped** 而不是红（收集期由 `describeDb` 读 globalSetup 探针结果判定）；
 * no schema synchronization, temp database creation or production credentials.
 */
import { createHash, randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { DataSource } from 'typeorm';
import {
  ActorType,
  DOC_SPACE_ARCHIVE_FORMAT,
  ErrorCode,
  UserRole,
  Visibility,
  type DocSpaceArchiveManifest,
} from '@agent-chamber/shared';
import * as entities from '../src/database/entities';
import {
  Actor,
  User,
  DocSpace,
  Doc,
  DocSection,
  DocVersion,
  DocCategory,
  AuditLog,
  Board,
  IdempotencyRecord,
  DocSpaceTransfer,
  DocSpaceTransferItem,
} from '../src/database/entities';
import { SnakeNamingStrategy } from '../src/database/snake-naming.strategy';
import { DocService } from '../src/modules/docspace/doc.service';
import { DiagramService } from '../src/modules/docspace/diagram.service';
import { DiagramRendererService } from '../src/modules/docspace/diagram-renderer.service';
import { HintDedupService } from '../src/modules/hints/hint-dedup.service';
import { DocTransferFileStore } from '../src/modules/docspace/transfer/transfer-file-store';
import { DocSpaceArchiveCodec } from '../src/modules/docspace/transfer/archive-codec';
import { DocTransferRuntime } from '../src/modules/docspace/transfer/transfer-runtime.service';
import { DocTransferPersistenceService } from '../src/modules/docspace/transfer/transfer-persistence.service';
import { DocTransferPipeline } from '../src/modules/docspace/transfer/transfer-pipeline.service';
import { DocTransferService } from '../src/modules/docspace/transfer/doc-transfer.service';
import { DocSpaceService } from '../src/modules/docspace/docspace.service';
import { DB_CONFIG, dbTargetOf, describeDb } from './require-db.guard';

/** Tiny valid IR; rendering is deterministic and local to the test. */
const IR = {
  schema_version: 1,
  diagram_type: 'architecture',
  meta: { title: 'Tiny', locale: 'en' },
  components: [],
  connections: [],
};
/** Exact bytes are hashed independently of the archived content revision. */
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

describeDb('Diagram busy writes / owned PG ZIP receipts', () => {
  let db: DataSource;
  let docs: DocService;
  let diagrams: DiagramService;
  let renderer: DiagramRendererService;
  let processSpy: jest.SpyInstance;
  let directory: string;
  const actor = { id: randomUUID(), type: ActorType.HUMAN, role: UserRole.EDITOR };
  const spaceIds: string[] = [];
  const event = {
    create: jest.fn(async () => ({})),
    persist: jest.fn(async () => ({})),
    publish: jest.fn(),
  };
  let unblock: (() => void) | null = null;
  let wait: Promise<void> | null = null;

  /** Create isolated knowledge scope; no foreign shared fixtures are read or mutated. */
  async function space(): Promise<string> {
    const row = await db.getRepository(DocSpace).save({
      name: 'Diagram busy fixture',
      slug: randomUUID(),
      creatorId: actor.id,
      settings: { visibility: Visibility.PRIVATE },
    });
    spaceIds.push(row.id);
    return row.id;
  }

  beforeAll(async () => {
    db = new DataSource({
      type: 'postgres',
      ...DB_CONFIG,
      entities: Object.values(entities).filter((e) => typeof e === 'function'),
      namingStrategy: new SnakeNamingStrategy(),
      synchronize: false,
      migrationsRun: false,
    });
    try {
      await db.initialize();
    } catch (err) {
      // 只有门探测为可用时本套件才会执行；失败说明探测后库变了——保留原始原因。
      throw new Error(
        `[diagram-busy-writes] 门探测为可用，本套件连接 ${dbTargetOf(DB_CONFIG)} 却失败：${(err as Error).message}`,
      );
    }
    expect(await db.showMigrations()).toBe(false);
    await db.getRepository(Actor).save({ id: actor.id, type: ActorType.HUMAN, status: 'active' });
    await db.getRepository(User).save({
      id: actor.id,
      username: `busy-${actor.id}`,
      email: `${actor.id}@test.invalid`,
      role: UserRole.EDITOR,
    });
    directory = await mkdtemp(join(tmpdir(), 'chamber-security-diagram-busy-'));
    renderer = new DiagramRendererService();
    processSpy = jest.spyOn(renderer as never, 'runProcess' as never) as jest.SpyInstance;
    processSpy.mockImplementation(async (script: string, args: string[]) => {
      if (script.includes('check-render-output'))
        return {
          code: 0,
          killed: false,
          signal: null,
          stderr: '',
          stdout: JSON.stringify({
            checks: [{ name: 'single_svg', ok: true }],
            composition: { summary: { errors: 0, warnings: 0 }, issues: [] },
          }),
        };
      const input = JSON.parse(await readFile(args[0], 'utf8'));
      if (input.meta.title === 'hold') await wait;
      await writeFile(args[1], '<html><svg></svg></html>');
      return { code: 0, killed: false, signal: null, stderr: '', stdout: '' };
    });
    docs = new DocService(
      db.getRepository(Doc),
      db.getRepository(DocSection),
      db.getRepository(DocCategory),
      db.getRepository(AuditLog),
      db.getRepository(DocSpace),
      db.getRepository(Board),
      db.getRepository(DocVersion),
      event as never,
      { recheckSpace: jest.fn(async () => ({})) } as never,
      db.getRepository(IdempotencyRecord),
      renderer,
      new HintDedupService(),
    );
    diagrams = new DiagramService(
      docs,
      renderer,
      db.getRepository(IdempotencyRecord),
      db.getRepository(Doc),
    );
    console.info(
      '[diagram-busy-writes] owned migrated PG, real admission/transactions/ZIP pipeline',
    );
  });

  afterAll(async () => {
    unblock?.();
    if (db?.isInitialized) {
      for (const id of spaceIds) {
        await db.getRepository(DocSpaceTransfer).delete({ spaceId: id });
        const rows = await db.getRepository(Doc).findBy({ spaceId: id });
        for (const doc of rows) {
          await db.getRepository(DocVersion).delete({ docId: doc.id });
          await db.getRepository(DocSection).delete({ docId: doc.id });
          await db.getRepository(Doc).delete(doc.id);
        }
        await db.getRepository(DocCategory).delete({ spaceId: id });
        await db.getRepository(DocSpace).delete(id);
      }
      await db.getRepository(IdempotencyRecord).delete({ actorId: actor.id });
      await db.getRepository(AuditLog).delete({ actorId: actor.id });
      await db.getRepository(User).delete(actor.id);
      await db.getRepository(Actor).delete(actor.id);
      await db.destroy();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  /** Occupy both real renderer slots without launching any OS processes. */
  async function occupy(): Promise<() => Promise<void>> {
    wait = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const pending = [
      renderer.validateAndRender({ ...IR, meta: { title: 'hold' } }),
      renderer.validateAndRender({ ...IR, meta: { title: 'hold' } }),
    ];
    return async () => {
      unblock?.();
      await Promise.all(pending);
      unblock = null;
      wait = null;
    };
  }

  /** Exact DB state of the target knowledge plus successful idempotency records. */
  async function assets(spaceId: string) {
    return {
      docs: await db.query('SELECT * FROM docs WHERE space_id=$1 ORDER BY id', [spaceId]),
      sections: await db.query(
        'SELECT * FROM doc_sections WHERE doc_id IN (SELECT id FROM docs WHERE space_id=$1) ORDER BY id',
        [spaceId],
      ),
      versions: await db.query(
        'SELECT * FROM doc_versions WHERE doc_id IN (SELECT id FROM docs WHERE space_id=$1) ORDER BY id',
        [spaceId],
      ),
      keys: await db
        .getRepository(IdempotencyRecord)
        .find({ where: { actorId: actor.id }, order: { id: 'ASC' } }),
    };
  }

  it('busy create/upsert/patch preserve all target assets and success idempotency; language fallback preserves snapshot', async () => {
    const id = await space();
    const existing = await diagrams.upsertDiagram(id, { path: 'existing.json', ir: IR }, actor);
    const before = await assets(id);
    event.create.mockClear();
    const release = await occupy();
    try {
      const busy = {
        status: 429,
        response: {
          code: ErrorCode.RATE_LIMITED,
          data: { reason: 'diagram_renderer_busy', retryAfterSeconds: 1 },
        },
      };
      await expect(
        diagrams.upsertDiagram(
          id,
          { path: 'new.json', ir: IR, clientRequestId: randomUUID() },
          actor,
        ),
      ).rejects.toMatchObject(busy);
      await expect(
        docs.upsert(
          id,
          { path: 'existing.json', content: JSON.stringify({ ...IR, meta: { title: 'changed' } }) },
          actor,
          randomUUID(),
        ),
      ).rejects.toMatchObject(busy);
      await expect(
        diagrams.patchDiagram(
          existing.id,
          {
            expectedContentHash: existing.contentHash!,
            patches: [{ op: 'replace', path: '/meta/title', value: 'changed' }],
            clientRequestId: randomUUID(),
          },
          actor,
        ),
      ).rejects.toMatchObject(busy);
      const html = await diagrams.getDiagramHtml(existing.id, 'zh-CN');
      expect(html).toMatchObject({ html: '<html><svg></svg></html>', langFallback: true });
      expect(await assets(id)).toEqual(before);
      expect(event.create).not.toHaveBeenCalled();
    } finally {
      await release();
    }
    expect((await diagrams.upsertDiagram(id, { path: 'new.json', ir: IR }, actor)).created).toBe(
      true,
    );
  });

  it('batch keeps independent successes and per-item error.code=429 without assets for the busy document', async () => {
    const id = await space();
    const release = await occupy();
    try {
      const result = await docs.batchUpsert(
        id,
        [
          { path: 'first.md', content: '# First' },
          {
            path: 'busy.json',
            content: JSON.stringify(IR),
            docType: 'diagram',
            clientRequestId: randomUUID(),
          },
          { path: 'last.md', content: '# Last' },
        ],
        actor,
      );
      expect(result.summary).toMatchObject({ total: 3, created: 2, failed: 1 });
      expect(result.results[1]).toMatchObject({
        path: 'busy.json',
        status: 'failed',
        error: { code: 429 },
      });
      expect(await db.getRepository(Doc).countBy({ spaceId: id, path: 'busy.json' })).toBe(0);
      expect(
        (await db.getRepository(Doc).findBy({ spaceId: id })).map((x) => x.path).sort(),
      ).toEqual(['first.md', 'last.md']);
    } finally {
      await release();
    }
  });

  it('ZIP retains prior successes, marks busy item retryable without success receipt/assets, explicit retry resumes', async () => {
    const id = await space();
    const store = new DocTransferFileStore(join(directory, randomUUID()), randomUUID());
    await store.initialize();
    const runtime = {
      store,
      limits: store.limits,
      codec: new DocSpaceArchiveCodec(store.limits),
      legacyPhysicalBytes: 32 * 1024 * 1024,
      legacyCompactBytes: 10 * 1024 * 1024,
      retentionMilliseconds: 600_000,
      origin: 'http://web.test',
      apiBaseUrl: 'http://api.test/api/v1',
    } as unknown as DocTransferRuntime;
    const persistence = new DocTransferPersistenceService(db);
    const pipeline = new DocTransferPipeline(
      db,
      persistence,
      runtime,
      docs,
      Object.create(DocSpaceService.prototype),
      {} as never,
      {} as never,
    );
    const transfer = new DocTransferService(db, persistence, runtime);
    const content = ['# Committed before busy\n', JSON.stringify(IR)];
    const manifest: DocSpaceArchiveManifest = {
      format: DOC_SPACE_ARCHIVE_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      sourceSpaceId: randomUUID(),
      completeness: 'complete',
      space: { name: 'Restored', description: null, visibility: Visibility.PRIVATE, settings: {} },
      categories: [],
      routes: [],
      attachments: [],
      omitted: [],
      externalReferences: [],
      documents: content.map((body, index) => ({
        sourceDocId: randomUUID(),
        logicalPath: index ? 'busy.json' : 'first.md',
        entryPath: index ? 'documents/busy.json' : 'documents/first.md',
        title: index ? 'Diagram' : 'First',
        summary: null,
        docType: index ? 'diagram' : null,
        tags: [],
        category: null,
        sourceRevision: sha(body),
        sizeBytes: Buffer.byteLength(body),
        sha256: sha(body),
        links: [],
      })),
    };
    const files = new Map<string, string>();
    for (const [index, descriptor] of manifest.documents.entries()) {
      const path = join(directory, `source-${randomUUID()}`);
      await writeFile(path, content[index]);
      files.set(descriptor.entryPath, path);
    }
    const zipPath = join(directory, `${randomUUID()}.zip`);
    await runtime.codec.write(manifest, files, createWriteStream(zipPath));
    const bytes = await readFile(zipPath);
    const job = await transfer.createImport(id, actor, {
      fileName: 'fixture.zip',
      sizeBytes: bytes.length,
      clientRequestId: randomUUID(),
    });
    await transfer.uploadPart(id, job.id, 0, actor, Readable.from([bytes]));
    await transfer.completeUpload(id, job.id, actor);
    const validation = (await persistence.claim(store.storageIdentity))!;
    await pipeline.validate(
      validation,
      { jobId: job.id, storageOwner: store.storageIdentity, token: validation.ownerToken! },
      () => undefined,
    );
    await transfer.confirm(id, job.id, actor);
    const importing = (await persistence.claim(store.storageIdentity))!;
    const release = await occupy();
    try {
      await pipeline.import(
        importing,
        { jobId: job.id, storageOwner: store.storageIdentity, token: importing.ownerToken! },
        () => undefined,
      );
      expect(await transfer.status(id, job.id, actor)).toMatchObject({
        status: 'completed_with_errors',
        error: { retryable: true },
      });
      const items = await db
        .getRepository(DocSpaceTransferItem)
        .findBy({ jobId: job.id, phase: 'documents' });
      const failed = items.find((item) => item.status === 'failed')!;
      expect(failed).toMatchObject({
        result: null,
        error: { code: 'infrastructure_unavailable', retryable: true },
      });
      expect(items.filter((item) => item.status === 'succeeded')).toHaveLength(1);
      const failedTargetId = (failed.metadata.target as { id: string }).id;
      expect(await db.getRepository(Doc).countBy({ id: failedTargetId })).toBe(0);
      expect(await db.getRepository(DocSection).countBy({ docId: failedTargetId })).toBe(0);
      expect(await db.getRepository(DocVersion).countBy({ docId: failedTargetId })).toBe(0);
      expect(await db.getRepository(IdempotencyRecord).countBy({ entityId: failedTargetId })).toBe(
        0,
      );
      expect(await db.getRepository(Doc).countBy({ spaceId: id, path: 'busy.json' })).toBe(0);
      const first = await db.getRepository(Doc).findOneByOrFail({ spaceId: id, path: 'first.md' });
      expect(await db.getRepository(DocSection).countBy({ docId: first.id })).toBe(1);
      expect(
        await db.getRepository(IdempotencyRecord).countBy({ actorId: actor.id }),
      ).toBeGreaterThan(0);
      const before = await assets(id);
      await release();
      // Explicit job retry uses the frozen target/receipts; successful document is replayed.
      await transfer.retry(id, job.id, 'import', actor);
      const retry = (await persistence.claim(store.storageIdentity))!;
      await pipeline.import(
        retry,
        { jobId: job.id, storageOwner: store.storageIdentity, token: retry.ownerToken! },
        () => undefined,
      );
      expect((await transfer.status(id, job.id, actor)).status).toBe('completed');
      expect((await db.getRepository(Doc).findOneByOrFail({ id: first.id })).contentHash).toBe(
        first.contentHash,
      );
      expect((await assets(id)).versions.filter((row: any) => row.doc_id === first.id)).toEqual(
        before.versions.filter((row: any) => row.doc_id === first.id),
      );
      expect(await db.getRepository(Doc).countBy({ spaceId: id, path: 'busy.json' })).toBe(1);
      expect(
        await db
          .getRepository(DocSpaceTransferItem)
          .countBy({ jobId: job.id, phase: 'documents', status: 'succeeded' }),
      ).toBe(2);
    } finally {
      if (unblock) await release();
    }
  });
});
