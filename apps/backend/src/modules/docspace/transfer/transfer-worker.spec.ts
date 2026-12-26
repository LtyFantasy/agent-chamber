/** Worker recovery tests use no server, provider, database or production fixture. */
import { DocTransferWorker } from './transfer-worker.service';
import { DocTransferRuntime } from './transfer-runtime.service';
import { DocTransferPersistenceService } from './transfer-persistence.service';
import { DocTransferPipeline } from './transfer-pipeline.service';
import { DataSource } from 'typeorm';

describe('DocTransferWorker lease recovery', () => {
  const job = {
    id: 'job',
    kind: 'export',
    storageOwner: 'disk',
    ownerToken: 'current',
    parameters: {},
  };
  function setup() {
    const db = {
      transaction: jest.fn(async (work) =>
        work({ query: jest.fn(async () => []), update: jest.fn() }),
      ),
    };
    const persistence = {
      claim: jest.fn(async () => job),
      heartbeat: jest.fn(async () => true),
      fenced: jest.fn(async (_lease, work) => work({ save: jest.fn() }, job)),
    };
    const pipeline = {
      export: jest.fn(async (): Promise<void> => undefined),
      import: jest.fn(),
      validate: jest.fn(),
    };
    const worker = new DocTransferWorker(
      db as unknown as DataSource,
      persistence as unknown as DocTransferPersistenceService,
      { store: { storageIdentity: 'disk' } } as unknown as DocTransferRuntime,
      pipeline as unknown as DocTransferPipeline,
    );
    return { worker, persistence, pipeline };
  }
  it('does not mark a failed stale token or publish/cleanup anything after lease loss', async () => {
    const { worker, persistence, pipeline } = setup();
    pipeline.export.mockRejectedValueOnce(new Error('IO failed after ownership changed'));
    persistence.heartbeat.mockResolvedValueOnce(false);
    await worker.tick();
    expect(persistence.claim).toHaveBeenCalledWith('disk');
    expect(persistence.fenced).not.toHaveBeenCalled();
  });
  it('allows only one local in-flight execution and resumes unconfirmed imports at validation', async () => {
    const { worker, persistence, pipeline } = setup();
    let finish!: () => void;
    pipeline.export.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = worker.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await worker.tick();
    expect(persistence.claim).toHaveBeenCalledTimes(1);
    finish();
    await first;
    persistence.claim.mockResolvedValueOnce({ ...job, kind: 'import' });
    await worker.tick();
    expect(pipeline.validate).toHaveBeenCalledTimes(1);
    expect(pipeline.import).not.toHaveBeenCalled();
  });
});
