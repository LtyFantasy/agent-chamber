/** Tiny file-based transfer tests: no database, MinIO, HTTP server or provider calls. */
import { createHash } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { AttachmentService } from './attachment.service';

const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');

describe('AttachmentService controlled transfer file facade', () => {
  let directory: string;
  let service: AttachmentService;
  let storage: { putObjectStream: jest.Mock; putObject: jest.Mock; removeObject: jest.Mock };
  let received: Buffer;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'attachment-transfer-'));
    received = Buffer.alloc(0);
    storage = {
      putObjectStream: jest.fn(async (_key, stream) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        received = Buffer.concat(chunks);
      }),
      putObject: jest.fn(),
      removeObject: jest.fn(async () => {}),
    };
    service = new AttachmentService(
      {} as any,
      {} as any,
      {} as any,
      storage as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  async function input(bytes = Buffer.from('ordinary binary\0bytes')) {
    const localPath = join(directory, 'immutable-file');
    await writeFile(localPath, bytes);
    return {
      localPath,
      sizeBytes: bytes.length,
      sha256: sha(bytes),
      originalName: 'file.bin',
      mimeType: 'application/octet-stream',
    };
  }

  it('streams an ordinary binary original and returns actual attested identity without metadata writes', async () => {
    const value = await input();
    const result = await service.prepareTransferFile(value);
    expect(received.length).toBe(value.sizeBytes);
    expect(sha(received)).toBe(value.sha256);
    expect(result).toMatchObject({
      sizeBytes: value.sizeBytes,
      sha256: value.sha256,
      mimeType: 'application/octet-stream',
      originalName: 'file.bin',
    });
    expect(result.objectKey).toMatch(/^[a-f0-9-]+\.bin$/);
    expect(storage.putObjectStream).toHaveBeenCalledWith(
      result.objectKey,
      expect.anything(),
      value.sizeBytes,
      'application/octet-stream',
    );
  });
  it('rejects a false image declaration before putting any object', async () => {
    const value = await input(Buffer.from('<script>not an image</script>'));
    await expect(service.prepareTransferFile({ ...value, mimeType: 'image/png' })).rejects.toThrow(
      'byte evidence',
    );
    expect(storage.putObjectStream).not.toHaveBeenCalled();
  });
  it('rejects checksum tampering before storage', async () => {
    await expect(
      service.prepareTransferFile({ ...(await input()), sha256: 'f'.repeat(64) }),
    ).rejects.toThrow('checksum');
    expect(storage.putObjectStream).not.toHaveBeenCalled();
  });
  it('cleans only its unpublished object after stream failure', async () => {
    storage.putObjectStream.mockImplementation(async (_key, stream) => {
      stream.destroy();
      throw new Error('storage unavailable');
    });
    await expect(service.prepareTransferFile(await input())).rejects.toThrow('storage unavailable');
    expect(storage.removeObject).toHaveBeenCalledTimes(1);
  });
  it('rejects inconsistent thumbnail bytes without publishing a successful attachment', async () => {
    const value = await input();
    await expect(
      service.prepareTransferFile({
        ...value,
        thumbnail: {
          localPath: value.localPath,
          sizeBytes: value.sizeBytes,
          sha256: value.sha256,
          width: 1,
          height: 1,
        },
      }),
    ).rejects.toThrow('thumbnail byte evidence');
    expect(storage.putObjectStream).not.toHaveBeenCalled();
  });
});
