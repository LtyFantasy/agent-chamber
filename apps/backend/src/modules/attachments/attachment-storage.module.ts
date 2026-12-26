/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有附件
 * [代码职责] 按对象键版本选择远程专用私有桶或旧共享桶，普通附件仍通过 AttachmentService 授权。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§12.7
 * [关键不变量] 新对象仅写独立桶，旧键不改桶。测试目录必须显式指定且仅用于 test。
 * [关联代码] remote-attachments.service.ts 负责新桶孤儿回收，attachment-gc.service.ts 保护旧键。
 * [持久踩坑] RH-12e 回退旧后端时，普通桶清扫只认 attachments 表，前缀不能隔离新副本。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Minio from 'minio';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import type minioConfig from '../../config/minio.config';
import { AttachmentStorageService, type StoredObjectInfo } from './storage.service';

// The key is the persisted routing decision. Never retry a missing v2 object in the legacy bucket.
const PREFIX = 'remote/v2/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const newRemoteObjectKey = () => PREFIX + randomUUID();
const owned = (key: string) => key.startsWith(PREFIX) && UUID.test(key.slice(PREFIX.length));

/** Stay within MinIO's 63-character limit without truncating long names to a common prefix. */
export function remoteBucketName(base: string): string {
  const bucket =
    base.length <= 56
      ? base + '-remote'
      : 'rh-' + createHash('sha256').update(base).digest('hex').slice(0, 60);
  if (!base || bucket === base) throw new Error('Invalid remote bucket');
  return bucket;
}

@Injectable()
export class RemoteObjectStorage {
  private readonly testRoot: string | undefined;
  private ready?: Promise<{ client: Minio.Client; bucket: string }>;

  constructor(
    private readonly legacy: AttachmentStorageService,
    private readonly config: ConfigService,
  ) {
    const root = process.env.REMOTE_TEST_STORAGE_DIR;
    if (process.env.NODE_ENV === 'test' && root) {
      if (!isAbsolute(root)) throw new Error('Remote test storage requires an absolute directory');
      this.testRoot = root;
    }
  }

  /** Lazy, single-flight bootstrap. An unreachable or policy-managed bucket must never trigger a shared-bucket write. */
  private async bootstrap() {
    const { bucket: base, ...options } =
      this.config.getOrThrow<ReturnType<typeof minioConfig>>('minio');
    if (base !== this.legacy.getBucket()) throw new Error('Inconsistent storage configuration');
    const bucket = remoteBucketName(base);
    const client = new Minio.Client(options);
    if (!(await client.bucketExists(bucket))) await client.makeBucket(bucket);
    // No bucket policy means MinIO's default private ACL. Never change an existing policy.
    const policy = await client.getBucketPolicy(bucket).catch((error: unknown) => {
      if ((error as { code?: string })?.code !== 'NoSuchBucketPolicy') throw error;
      return '';
    });
    if (policy !== '') throw new Error('Remote storage requires a private bucket without a policy');
    return { client, bucket };
  }

  private remote() {
    return (this.ready ??= this.bootstrap().catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    }));
  }

  private path(key: string): string {
    if (!owned(key) && !(key.startsWith('remote/') && UUID.test(key.slice('remote/'.length))))
      throw new Error('Invalid remote object key');
    return this.testRoot ? join(this.testRoot, key) : key;
  }

  async put(key: string, bytes: Buffer, mime: string): Promise<void> {
    if (!owned(key)) throw new Error('Expected a versioned remote object key');
    const path = this.path(key);
    if (!this.testRoot) {
      const { client, bucket } = await this.remote();
      await client.putObject(bucket, key, bytes, bytes.length, { 'Content-Type': mime });
      return;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }

  async get(key: string): Promise<Readable> {
    const path = this.path(key);
    if (this.testRoot) return (await open(path, 'r')).createReadStream();
    if (!owned(key)) return this.legacy.getObject(key);
    const { client, bucket } = await this.remote();
    return client.getObject(bucket, key);
  }

  async remove(key: string): Promise<void> {
    const path = this.path(key);
    if (this.testRoot) return rm(path, { force: true });
    if (!owned(key)) return this.legacy.removeObject(key);
    const { client, bucket } = await this.remote();
    await client.removeObject(bucket, key);
  }

  /** The private sweep owns only generated v2 keys. Other prefixes and malformed names are out of scope. */
  async *listObjects(): AsyncGenerator<StoredObjectInfo> {
    if (this.testRoot) return;
    const { client, bucket } = await this.remote();
    for await (const item of client.listObjectsV2(bucket, PREFIX, true)) {
      if (typeof item.name !== 'string' || !owned(item.name)) continue;
      yield {
        key: item.name,
        size: item.size ?? 0,
        lastModified: item.lastModified instanceof Date ? item.lastModified : null,
      };
    }
  }
}

/** Shared only by the two domains. AttachmentModule still exports just its business facade. */
@Module({
  providers: [AttachmentStorageService, RemoteObjectStorage],
  exports: [AttachmentStorageService, RemoteObjectStorage],
})
export class AttachmentStorageModule {}
