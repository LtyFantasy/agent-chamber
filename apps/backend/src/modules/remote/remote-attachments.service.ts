/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有附件
 * [代码职责] 私有附件上传、按需副本、设备取件、按用户配额、到期回收与独立桶孤儿清扫。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§12.7、§12.34
 * [关键不变量] 对象操作在锁外。入库前复查归属和租约。普通附件、Agent、公开签名 URL 均不能读取。
 * [关联代码] attachment-storage.module.ts 按键版本固定桶位置，attachment-gc.service.ts 保护旧桶双键。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ErrorCode } from '@agent-chamber/shared';
import { Cron } from '@nestjs/schedule';
import { createHash, randomUUID } from 'node:crypto';
import {
  attachmentSchema,
  MAX_ATTACHMENT_BYTES,
  OUTPUT_CHUNK_BYTES,
  supportsAttachments,
  type NativeTarget,
  type RemoteAttachment,
  type RemoteCapabilities,
} from '@agent-chamber/remote-protocol';
import {
  ATTACHMENT_FALLBACK_MIME,
  ATTACHMENT_MAX_DIMENSION_PX,
  ATTACHMENT_MAX_TOTAL_PIXELS,
} from '../attachments/attachment.constants';
import { sanitizeOriginalName } from '../attachments/filename-sanitize';
import { newRemoteObjectKey, RemoteObjectStorage } from '../attachments/attachment-storage.module';
import {
  ATTACHMENT_ORPHAN_GRACE_MS,
  type OrphanSweepResult,
} from '../attachments/attachment-gc.service';
import {
  exceedsDimensionLimits,
  readImageDimensions,
  sniffImageMime,
} from '../attachments/image-sniffer';
import { generateWebpThumbnail } from '../attachments/thumbnail-generator';
import { RemoteStore, type Lease, type RemoteTransaction } from './remote.store';
import { RemoteSignals } from './remote.signals';

const QUOTA_BYTES = 1024 * 1024 * 1024;
const NOT_FOUND = 'Remote attachment not found';
// Only an owner reading an existing cloud copy may use the frozen old workspace.
function scope(allowArchive = false) {
  return `JOIN remote_endpoints e ON s.endpoint_id=e.id
 WHERE e.owner_user_id=$1 AND e.revoked_at IS NULL AND s.cleared_at IS NULL
 AND ((NOT s.retired AND EXISTS(SELECT FROM jsonb_array_elements(e.workspaces) w
 WHERE w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id))
 ${allowArchive ? 'OR s.archived_workspace IS NOT NULL' : ''})`;
}
const SCOPE = scope();

export interface RemoteUpload {
  buffer: Buffer;
  originalname: string;
}
type UploadTarget =
  | { ownerId: string; sessionId: string }
  | (Lease & { target: NativeTarget; attachmentId: string });
interface Keys {
  original: string | null;
  thumb: string | null;
}
interface UploadScope {
  id: string;
  capabilities: RemoteCapabilities;
  source: 'browser' | 'device' | 'fetch';
  output?: boolean;
  duplicate?: RemoteAttachment;
}

/** Multipart fields are untrusted. Only sniffed, dimension-checked, decodable images are inline. */
async function prepare(file: RemoteUpload, id: string, scope: UploadScope) {
  const bytes = file.buffer;
  if (bytes.length > MAX_ATTACHMENT_BYTES || (scope.output && bytes.length > OUTPUT_CHUNK_BYTES))
    throw new PayloadTooLargeException({
      message: 'Remote attachment too large',
      code: ErrorCode.ATTACHMENT_TOO_LARGE,
    });
  const image = scope.output ? null : sniffImageMime(bytes);
  if (!image && scope.source === 'device')
    throw new BadRequestException('Expected a conversation image');
  const mime = image?.mime ?? ATTACHMENT_FALLBACK_MIME;
  const parsed = attachmentSchema.safeParse({
    id,
    name: sanitizeOriginalName(file.originalname),
    kind: image ? 'image' : 'file',
    size: bytes.length,
    mime,
    status: 'ready',
  });
  if (!parsed.success) throw new BadRequestException('Invalid attachment name');
  if (scope.source !== 'fetch' && !supportsAttachments(scope.capabilities, [parsed.data]))
    throw new ConflictException('Remote attachment type unavailable');
  let thumb: Buffer | undefined;
  if (image) {
    const dim = readImageDimensions(bytes, image.mime);
    if (
      !dim ||
      exceedsDimensionLimits(dim, ATTACHMENT_MAX_DIMENSION_PX, ATTACHMENT_MAX_TOTAL_PIXELS)
    )
      throw new BadRequestException('Invalid remote image dimensions');
    try {
      thumb = (await generateWebpThumbnail(bytes)).data;
    } catch {
      throw new BadRequestException('Invalid remote image');
    }
  }
  return { descriptor: parsed.data, mime, thumb };
}

@Injectable()
export class RemoteAttachmentsService {
  private readonly logger = new Logger(RemoteAttachmentsService.name);
  constructor(
    private readonly store: RemoteStore,
    private readonly storage: RemoteObjectStorage,
    private readonly signals: RemoteSignals,
  ) {}

  /** Check before object I/O and again under the endpoint lock before publishing any bytes. */
  private async scope(
    tx: RemoteTransaction,
    dest: UploadTarget,
    digest: string | null,
  ): Promise<UploadScope> {
    const device = 'target' in dest;
    if (device) await this.assertDevice(tx, dest);
    else {
      const [session] = await tx.rows('SELECT endpoint_id AS id FROM remote_sessions WHERE id=$1', [
        dest.sessionId,
      ]);
      if (!session) throw new NotFoundException('Remote session not found');
      await tx.lockEndpoint(dest.ownerId, session.id);
    }
    const [row] = await tx.rows<{ id: string; capabilities: RemoteCapabilities; leaseId: string }>(
      `SELECT s.id,s.capabilities,e.lease_id AS "leaseId" FROM remote_sessions s ${SCOPE}
       ${
         device
           ? `AND s.endpoint_id=$2 AND s.installation_id=$3 AND s.workspace_id=$4 AND s.native_id=$5
        AND s.runtime_id=$6 AND s.lease_id=e.lease_id AND e.lease_id=$7`
           : 'AND s.id=$2'
       }`,
      device
        ? [
            dest.ownerId,
            dest.endpointId,
            dest.target.installationId,
            dest.target.workspaceId,
            dest.target.nativeId,
            dest.target.runtimeId,
            dest.leaseId,
          ]
        : [dest.ownerId, dest.sessionId],
    );
    if (!row) throw new NotFoundException('Remote session not found');
    if (!device) return { ...row, source: 'browser' };
    const [prior] = await tx.rows<{
      source: string;
      descriptor: RemoteAttachment | null;
      expired: boolean;
      digest: string | null;
      fetchable: boolean;
    }>(
      `SELECT a.source,a.descriptor,a.digest,a.expires_at<=clock_timestamp() AS expired,
       EXISTS(SELECT FROM remote_commands c WHERE c.session_id=$1 AND c.command_id=$2 AND c.kind='fetch'
         AND c.state IN ('pending','accepted') AND c.lease_id=$3 AND c.expires_at>clock_timestamp()
         AND a.runtime_id=$4) AS fetchable
       FROM remote_attachments a WHERE a.session_id=$1 AND a.attachment_id=$2`,
      [row.id, dest.attachmentId, dest.leaseId, dest.target.runtimeId],
    );
    if (!prior) return { ...row, source: 'device' };
    if (prior.source === 'browser') throw new ConflictException('Remote attachment ID conflict');
    if (prior.expired || !prior.descriptor) throw new GoneException('Remote attachment expired');
    if (prior.digest) {
      if (prior.digest !== digest) throw new ConflictException('Remote attachment ID conflict');
      return { ...row, source: 'device', duplicate: prior.descriptor };
    }
    if (prior.source !== 'fetch' || !prior.fetchable || !row.capabilities.media?.fetch)
      throw new ConflictException('Remote fetch unavailable');
    return { ...row, source: 'fetch', output: prior.descriptor.kind === 'output' };
  }

  private async assertDevice(tx: RemoteTransaction, lease: Lease) {
    const row = await tx.lockEndpoint(lease.ownerId, lease.endpointId);
    if (
      !row.live ||
      row.leaseId !== lease.leaseId ||
      !this.signals.online(lease.endpointId, lease.leaseId)
    )
      throw new ConflictException('Stale remote lease');
  }

  async upload(dest: UploadTarget, file?: RemoteUpload): Promise<RemoteAttachment> {
    if (!file?.buffer) throw new BadRequestException('Expected a remote attachment');
    const id = 'attachmentId' in dest ? dest.attachmentId : randomUUID();
    // Device-chosen IDs are replayable. Compare their payloads, never deduplicate across sessions.
    const digest =
      'attachmentId' in dest ? createHash('sha256').update(file.buffer).digest('hex') : null;
    const before = await this.store.transaction((tx) => this.scope(tx, dest, digest));
    if (before.duplicate) return before.duplicate;
    const { descriptor, thumb, mime } = await prepare(file, id, before);
    const key = newRemoteObjectKey();
    const thumbKey = thumb ? newRemoteObjectKey() : null;
    const size = file.buffer.length + (thumb?.length ?? 0);
    let committed = false;
    try {
      try {
        await this.storage.put(key, file.buffer, mime);
        if (thumb && thumbKey) await this.storage.put(thumbKey, thumb, 'image/webp');
      } catch {
        throw new ServiceUnavailableException('Remote attachment storage unavailable');
      }
      const saved = await this.store.transaction(async (tx) => {
        // Owner first (same order as revoke-all), serializing concurrent uploads across devices.
        await tx.lockOwner(dest.ownerId);
        const scope = await this.scope(tx, dest, digest);
        if (scope.duplicate) return scope.duplicate;
        if (
          scope.id !== before.id ||
          scope.source !== before.source ||
          (scope.source !== 'fetch' && !supportsAttachments(scope.capabilities, [descriptor]))
        )
          throw new ConflictException('Remote target changed');
        const [quota] = await tx.rows<{ bytes: string }>(
          `SELECT COALESCE(sum(a.size_bytes),0) AS bytes FROM remote_attachments a
           JOIN remote_sessions s ON s.id=a.session_id JOIN remote_endpoints e ON e.id=s.endpoint_id
           WHERE e.owner_user_id=$1 AND a.expires_at>clock_timestamp() AND a.descriptor IS NOT NULL`,
          [dest.ownerId],
        );
        if (Number(quota.bytes) + size > QUOTA_BYTES)
          throw new PayloadTooLargeException({
            message: 'Remote storage quota exceeded',
            code: ErrorCode.ATTACHMENT_QUOTA_EXCEEDED,
          });
        const params = [scope.id, id, descriptor, key, thumbKey, size, digest];
        const [written] =
          scope.source === 'fetch'
            ? await tx.rows(
                `UPDATE remote_attachments SET descriptor=$3,object_key=$4,thumb_key=$5,size_bytes=$6,digest=$7
            WHERE session_id=$1 AND attachment_id=$2 AND source='fetch' AND object_key IS NULL
            AND expires_at>clock_timestamp() RETURNING id`,
                params,
              )
            : await tx.rows(
                `INSERT INTO remote_attachments(session_id,attachment_id,descriptor,object_key,thumb_key,size_bytes,digest,source,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '24 hours')
            ON CONFLICT DO NOTHING RETURNING id`,
                [...params, scope.source],
              );
        if (!written) throw new ConflictException('Remote attachment unavailable');
        return descriptor;
      });
      committed = saved === descriptor;
      return saved;
    } finally {
      if (!committed) await this.discard([{ original: key, thumb: thumbKey }]);
    }
  }

  /** An offline endpoint may still have retained human-readable copies. Device reads are command-bound. */
  async read(
    source: { ownerId: string; sessionId: string } | (Lease & { commandId: string }),
    id: string,
    thumbnail = false,
  ) {
    const device = 'commandId' in source;
    const row = await this.store.transaction(async (tx) => {
      if (device) await this.assertDevice(tx, source);
      const [copy] = await tx.rows<
        Keys & { descriptor: RemoteAttachment | null; expired: boolean }
      >(
        `SELECT a.object_key AS original,a.thumb_key AS thumb,a.descriptor,a.expires_at<=clock_timestamp() AS expired
         FROM remote_attachments a JOIN remote_sessions s ON s.id=a.session_id
         LEFT JOIN remote_commands c ON c.session_id=a.session_id AND c.command_id=a.command_id
         ${scope(!device)} AND a.attachment_id=$2
         ${
           device
             ? `AND s.endpoint_id=$3 AND s.lease_id=e.lease_id AND s.runtime_id=a.runtime_id
           AND s.turn_id IS NOT DISTINCT FROM a.turn_id AND a.source='browser' AND c.command_id=$4
           AND c.lease_id=e.lease_id AND c.kind='send' AND c.expires_at>clock_timestamp()
           AND c.state IN ('pending','accepted')`
             : `AND s.id=$3 AND (a.source<>'fetch' OR c.state='applied')`
         }`,
        device
          ? [source.ownerId, id, source.endpointId, source.commandId]
          : [source.ownerId, id, source.sessionId],
      );
      if (!copy) throw new NotFoundException(NOT_FOUND);
      if (copy.expired || !copy.descriptor) throw new GoneException('Remote attachment expired');
      const key = thumbnail ? copy.thumb : copy.original;
      if (!key) throw new NotFoundException(NOT_FOUND);
      return { descriptor: copy.descriptor, key };
    });
    try {
      return { descriptor: row.descriptor, stream: await this.storage.get(row.key) };
    } catch {
      throw new ServiceUnavailableException('Remote attachment storage unavailable');
    }
  }

  clear(tx: RemoteTransaction, id: string): Promise<Keys[]> {
    return tx.rows<Keys>(
      'DELETE FROM remote_attachments WHERE session_id=$1 RETURNING object_key AS original,thumb_key AS thumb',
      [id],
    );
  }

  /** Failed deletions are retried by the weekly sweep for the corresponding bucket. */
  async discard(rows: Keys[]): Promise<void> {
    for (const row of rows)
      for (const key of [row.original, row.thumb]) {
        if (!key) continue;
        try {
          await this.storage.remove(key);
        } catch {
          this.logger.warn('Remote attachment cleanup deferred');
        }
      }
  }

  /** Only the dedicated bucket is listed here. The ordinary weekly sweep continues protecting legacy copies. */
  @Cron('52 4 * * 0', { disabled: process.env.NODE_ENV === 'test' })
  async sweepOrphans(): Promise<OrphanSweepResult> {
    // Capture the cutoff before the DB snapshot. Protect both variants, including expired copies awaiting retirement.
    const cutoff = Date.now() - ATTACHMENT_ORPHAN_GRACE_MS;
    const rows = await this.store.transaction((tx) =>
      tx.rows<Keys>(`SELECT object_key AS original,thumb_key AS thumb FROM remote_attachments
        WHERE object_key IS NOT NULL OR thumb_key IS NOT NULL`),
    );
    const protectedKeys = new Set<string>();
    for (const row of rows) {
      if (row.original) protectedKeys.add(row.original);
      if (row.thumb) protectedKeys.add(row.thumb);
    }
    const counts = { scanned: 0, deleted: 0, skippedFresh: 0, skippedUnknownAge: 0, failures: 0 };
    for await (const object of this.storage.listObjects()) {
      counts.scanned++;
      if (protectedKeys.has(object.key)) continue;
      const modified = object.lastModified?.getTime();
      if (modified === undefined || !Number.isFinite(modified)) {
        counts.skippedUnknownAge++;
        continue;
      }
      if (modified > cutoff) {
        counts.skippedFresh++;
        continue;
      }
      try {
        await this.storage.remove(object.key);
        counts.deleted++;
      } catch {
        counts.failures++;
      }
    }
    this.logger.log(`Remote orphan sweep: ${JSON.stringify(counts)}`);
    return counts;
  }

  /** Hard-expire drafts and temporary downloads. Only linked copies need a replay tombstone. */
  @Cron('*/5 * * * *', { disabled: process.env.NODE_ENV === 'test' })
  async sweep(sessionId?: string): Promise<void> {
    const rows = await this.store.transaction((tx) =>
      tx.rows<Keys>(
        `WITH expired AS MATERIALIZED (
        SELECT id,message_id,object_key AS original,thumb_key AS thumb FROM remote_attachments
        WHERE descriptor IS NOT NULL AND expires_at<=now() AND ($1::uuid IS NULL OR session_id=$1)
        ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
       ), retired AS (
        UPDATE remote_attachments a SET descriptor=NULL,object_key=NULL,thumb_key=NULL,digest=NULL,size_bytes=0,
         command_id=NULL,runtime_id=NULL,turn_id=NULL FROM expired x WHERE a.id=x.id AND x.message_id IS NOT NULL
       ), purged AS (
        DELETE FROM remote_attachments a USING expired x WHERE a.id=x.id AND x.message_id IS NULL
       ) SELECT original,thumb FROM expired`,
        [sessionId ?? null],
      ),
    );
    await this.discard(rows);
  }
}
