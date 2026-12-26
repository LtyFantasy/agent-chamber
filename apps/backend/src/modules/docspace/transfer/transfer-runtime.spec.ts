/** Stable disk identity and separate relative/absolute public URL configuration, with tiny private temp state. */
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DocTransferRuntime } from './transfer-runtime.service';

describe('DocTransferRuntime configuration', () => {
  let directory: string;
  const saved = { ...process.env };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'transfer-runtime-'));
  });
  afterEach(async () => {
    process.env = { ...saved };
    await rm(directory, { recursive: true, force: true });
  });
  it('recovers the durable identity on restart instead of rotating it', async () => {
    process.env.DOC_TRANSFER_DIR = directory;
    delete process.env.DOC_TRANSFER_STORAGE_OWNER;
    const first = new DocTransferRuntime();
    await first.onModuleInit();
    const second = new DocTransferRuntime();
    await second.onModuleInit();
    expect(first.store.storageIdentity).toBe(second.store.storageIdentity);
  });
  it.each(['/api/v1', 'http://api.test:18743/api/v1'])(
    'resolves API base %s independently of the Web origin',
    (api) => {
      process.env.DOC_TRANSFER_PUBLIC_ORIGIN = 'http://web.test:18742';
      process.env.DOC_TRANSFER_PUBLIC_API_BASE_URL = api;
      const runtime = new DocTransferRuntime();
      expect(runtime.origin).toBe('http://web.test:18742');
      expect(runtime.apiBaseUrl).toBe(api.startsWith('/') ? 'http://web.test:18742/api/v1' : api);
    },
  );
});
