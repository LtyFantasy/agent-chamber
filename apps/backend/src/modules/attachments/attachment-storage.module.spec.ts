import type { ConfigService } from '@nestjs/config';
import * as Minio from 'minio';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { RemoteAttachmentsService } from '../remote/remote-attachments.service';
import {
  newRemoteObjectKey,
  remoteBucketName,
  RemoteObjectStorage,
} from './attachment-storage.module';
import type { AttachmentStorageService } from './storage.service';

jest.mock('minio', () => ({ Client: jest.fn() }));

describe('Remote attachment bucket isolation', () => {
  const oldRoot = process.env.REMOTE_TEST_STORAGE_DIR;
  const base = 'test-attachments';
  const bucket = base + '-remote';
  const bytes = Buffer.from('fixture');
  const original = newRemoteObjectKey();
  const thumb = newRemoteObjectKey();
  const legacyKey = 'remote/' + randomUUID();

  beforeEach(() => {
    delete process.env.REMOTE_TEST_STORAGE_DIR;
  });
  afterEach(() => {
    if (oldRoot === undefined) delete process.env.REMOTE_TEST_STORAGE_DIR;
    else process.env.REMOTE_TEST_STORAGE_DIR = oldRoot;
    jest.clearAllMocks();
  });

  function fixture() {
    const client = {
      bucketExists: jest.fn().mockResolvedValue(false),
      makeBucket: jest.fn().mockResolvedValue(undefined),
      getBucketPolicy: jest.fn().mockRejectedValue({ code: 'NoSuchBucketPolicy' }),
      putObject: jest.fn(),
      getObject: jest.fn(),
      removeObject: jest.fn(),
      listObjectsV2: jest.fn(),
    };
    (Minio.Client as unknown as jest.Mock).mockImplementation(() => client);
    const legacy = {
      getBucket: () => base,
      putObject: jest.fn(),
      getObject: jest.fn(),
      removeObject: jest.fn(),
    };
    const config = { getOrThrow: () => ({ bucket: base, endPoint: '127.0.0.1' }) };
    const storage = new RemoteObjectStorage(
      legacy as unknown as AttachmentStorageService,
      config as unknown as ConfigService,
    );
    const rows = jest.fn().mockResolvedValue([{ original, thumb }]);
    const store = { transaction: (run: (tx: unknown) => Promise<unknown>) => run({ rows }) };
    const service = new RemoteAttachmentsService(store as never, storage, {} as never);
    return { client, storage, legacy, rows, service };
  }

  it('derives a distinct bucket even at the MinIO name length limit', () => {
    expect(remoteBucketName(base)).toBe(bucket);
    expect(remoteBucketName('a'.repeat(56))).toHaveLength(63);
    const long = 'a'.repeat(62);
    expect(remoteBucketName(long + 'a')).toMatch(/^rh-[a-f0-9]{60}$/);
    expect(remoteBucketName(long + 'a')).not.toBe(remoteBucketName(long + 'b'));
    expect(() => remoteBucketName('')).toThrow();
  });

  it('writes both variants to one private bucket, keeping old copies readable and removable in place', async () => {
    const { client, storage, legacy } = fixture();
    const readable = Readable.from([bytes]);
    legacy.getObject.mockResolvedValue(readable);
    await expect(storage.get(legacyKey)).resolves.toBe(readable);
    await storage.remove(legacyKey);
    expect(legacy.getObject).toHaveBeenCalledWith(legacyKey);
    expect(legacy.removeObject).toHaveBeenCalledWith(legacyKey);
    expect(client.bucketExists).not.toHaveBeenCalled();
    await expect(storage.put(legacyKey, bytes, 'image/png')).rejects.toThrow();
    expect(legacy.putObject).not.toHaveBeenCalled();

    await Promise.all([
      storage.put(original, bytes, 'image/png'),
      storage.put(thumb, bytes, 'image/webp'),
    ]);
    expect(client.makeBucket).toHaveBeenCalledTimes(1);
    expect(client.makeBucket).toHaveBeenCalledWith(bucket);
    expect(client.getBucketPolicy).toHaveBeenCalledWith(bucket);
    expect(client.putObject.mock.calls).toEqual([
      [bucket, original, bytes, bytes.length, { 'Content-Type': 'image/png' }],
      [bucket, thumb, bytes, bytes.length, { 'Content-Type': 'image/webp' }],
    ]);
    await storage.remove(thumb);
    expect(client.removeObject).toHaveBeenCalledWith(bucket, thumb);
    client.getObject.mockRejectedValue(new Error('Missing'));
    await expect(storage.get(original)).rejects.toThrow('Missing');
    expect(client.getObject).toHaveBeenCalledWith(bucket, original);
    expect(legacy.getObject).toHaveBeenCalledTimes(1);
  });

  it('refuses unknown or policy-managed buckets, retries transient failures and never falls back', async () => {
    const { client, storage, legacy } = fixture();
    client.bucketExists.mockResolvedValue(true);
    client.getBucketPolicy
      .mockResolvedValueOnce('{"Statement":[]}')
      .mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(storage.put(original, bytes, 'image/png')).rejects.toThrow('private bucket');
    await expect(storage.put(original, bytes, 'image/png')).rejects.toThrow('AccessDenied');
    expect(client.putObject).not.toHaveBeenCalled();
    expect(legacy.putObject).not.toHaveBeenCalled();
    await storage.put(original, bytes, 'image/png');
    expect(client.putObject).toHaveBeenCalledTimes(1);
    expect(client.makeBucket).not.toHaveBeenCalled();
  });

  it('sweeps only stale generated v2 orphans and protects both linked keys, new uploads and unknown ages', async () => {
    const { client, service, legacy, storage } = fixture();
    const stale = newRemoteObjectKey();
    const failed = newRemoteObjectKey();
    const foreign = [
      'other/' + randomUUID(),
      'remote/v2/unrelated',
      'remote/v3/' + randomUUID(),
      original + '/extra',
    ];
    for (const key of foreign) await expect(storage.remove(key)).rejects.toThrow();
    client.listObjectsV2.mockReturnValue(
      Readable.from([
        ...[...foreign, legacyKey, original, thumb, failed, stale].map((name) => ({
          name,
          lastModified: new Date(0),
        })),
        { name: newRemoteObjectKey(), lastModified: new Date() },
        { name: newRemoteObjectKey() },
        { name: newRemoteObjectKey(), lastModified: new Date(NaN) },
      ]),
    );
    client.removeObject.mockRejectedValueOnce(new Error('Busy'));
    await expect(service.sweepOrphans()).resolves.toEqual({
      scanned: 7,
      deleted: 1,
      skippedFresh: 1,
      skippedUnknownAge: 2,
      failures: 1,
    });
    expect(client.listObjectsV2).toHaveBeenCalledWith(bucket, 'remote/v2/', true);
    expect(client.removeObject.mock.calls).toEqual([
      [bucket, failed],
      [bucket, stale],
    ]);
    expect(legacy.removeObject).not.toHaveBeenCalled();
  });

  it('stops on a failed protection query without inspecting or deleting objects', async () => {
    const { client, service, rows } = fixture();
    rows.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(service.sweepOrphans()).rejects.toThrow('Unavailable');
    expect(client.listObjectsV2).not.toHaveBeenCalled();
    expect(client.removeObject).not.toHaveBeenCalled();
  });
});
