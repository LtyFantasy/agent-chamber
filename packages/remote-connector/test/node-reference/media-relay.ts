/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · 设备附件中转
 * [代码职责] 在已配对的 Chamber 源上单独传输二进制，按 ACK 释放图片上传。
 * [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§6.1、§12.18
 * [关键不变量] 不跟随重定向，旧租约断线即停止传输，下载和确认原生投递分开。
 * [修改检查]
 *   □ 已读权威文档，核对设计
 *   □ 核对设备租约、撤权、大小与待传队列上限
 *   □ 合同、行为或归属变化同步文档侧 AGENT-DOC-HOOK
 *   □ 核实失败原因并回归 media.test.cjs
 * =============================================================================
 */
import { setTimeout as delay } from 'node:timers/promises';
import {
  attachmentSchema,
  MAX_ATTACHMENT_BYTES,
  type NativeTarget,
  type RemoteAttachment,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { chamberOrigin } from './origin';
import type { DeviceConfig } from './pairing';
import type { Scope } from './discovery';
import type { Journal } from './journal';

interface PendingImage {
  seq?: number;
  scope?: Scope;
  bytes: number;
  upload: (signal: AbortSignal) => Promise<void>;
  failed: () => void;
}

/** 只把当前运行实例中的待传图片保留在内存。原生重启时从会话历史重建。 */
export class MediaRelay {
  private readonly url: URL;
  private readonly authorization: string;
  private readonly pending = new Map<string, PendingImage>();
  private pendingBytes = 0;
  private ack = 0;
  private draining = false;
  private connection?: AbortController;
  private allowed?: (scope: Scope) => boolean;

  constructor(
    config: Pick<DeviceConfig, 'server' | 'token'>,
    readonly journal: Pick<Journal, 'rememberMedia' | 'mediaReceipt'>,
  ) {
    this.url = new URL('/api/v1/remote/device/attachments', chamberOrigin(config.server));
    this.authorization = 'Bearer ' + config.token;
  }

  online(allowed?: (scope: Scope) => boolean) {
    this.offline();
    this.allowed = allowed;
    // 旧消息可能只补传 skip，不能因对应序号被确认而上传被排除项目的图片。
    if (allowed)
      for (const [id, job] of this.pending) if (job.scope && !allowed(job.scope)) this.cancel(id);
    this.connection = new AbortController();
    void this.drain();
  }

  offline() {
    this.connection?.abort();
    this.connection = undefined;
  }

  /** 暂存中的候传图片不可通过重启重建，必须先完成或由原生取消。 */
  get idle() {
    return !this.draining && this.pending.size === 0;
  }

  get signal(): AbortSignal {
    if (!this.connection) throw new Error('Device offline');
    return this.connection.signal;
  }

  schedule(id: string, job: PendingImage) {
    if (this.pending.has(id)) return true;
    // 大型历史不能让转码中的图片耗尽本机内存。
    if (this.pending.size >= 128 || this.pendingBytes + job.bytes > 128 * 1024 * 1024) return false;
    this.pendingBytes += job.bytes;
    this.pending.set(id, job);
    return true;
  }

  cancel(id: string) {
    const job = this.pending.get(id);
    if (job) this.pendingBytes -= job.bytes;
    this.pending.delete(id);
  }

  /** 等待消息与会话在服务端同事务提交。先前未确认的帧由原有日志重放。 */
  committed(update: SessionUpdate, seq: number) {
    for (const message of update.messages)
      for (const part of message.attachments ?? []) {
        const job = this.pending.get(part.id);
        if (job && job.seq === undefined) {
          if (update.session) {
            const { installationId, workspaceId } = update.session;
            job.scope = { installationId, workspaceId };
          }
          job.seq = seq;
        }
      }
  }

  acknowledged(seq: number) {
    this.ack = Math.max(this.ack, seq);
    void this.drain();
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.connection) {
        const next = Array.from(this.pending).find(([, job]) => job.seq && job.seq <= this.ack);
        if (!next) break;
        const [id, job] = next;
        if (this.allowed && (!job.scope || !this.allowed(job.scope))) {
          this.cancel(id);
          continue;
        }
        const { signal } = this.connection;
        for (
          let attempt = 0;
          attempt < 3 && !signal.aborted && this.pending.get(id) === job;
          attempt++
        ) {
          try {
            await job.upload(signal);
            break;
          } catch (error) {
            if (signal.aborted) break;
            if (!(error instanceof TemporaryFailure) || attempt === 2) {
              if (this.pending.get(id) === job) job.failed();
              break;
            }
            await delay(300 * (attempt + 1), undefined, { signal }).catch(() => undefined);
          }
        }
        if (!signal.aborted && this.pending.get(id) === job) this.cancel(id);
      }
    } finally {
      this.draining = false;
    }
  }

  async upload(
    target: NativeTarget,
    id: string,
    name: string,
    mime: string,
    bytes: Buffer,
    signal: AbortSignal,
  ) {
    if (this.allowed && !this.allowed(target)) throw new Error('Workspace unavailable');
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('Attachment too large');
    const form = new FormData();
    form.append('target', JSON.stringify(target));
    form.append('attachmentId', id);
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), name);
    const response = await fetch(this.url, {
      method: 'POST',
      body: form,
      redirect: 'error',
      headers: { authorization: this.authorization },
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    }).catch(() => {
      throw new TemporaryFailure();
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 500) throw new TemporaryFailure();
      throw new Error('Upload refused');
    }
    const { data } = (await response.json()) as { data: unknown };
    const result = attachmentSchema.parse(data);
    if (result.id !== id || (result.size !== undefined && result.size !== bytes.length))
      throw new Error('Unexpected media receipt');
    return result;
  }

  async download(commandId: string, part: RemoteAttachment, signal: AbortSignal) {
    const url = new URL(this.url.href + '/' + encodeURIComponent(part.id) + '/content');
    url.searchParams.set('commandId', commandId);
    const response = await fetch(url, {
      redirect: 'error',
      headers: { authorization: this.authorization },
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    });
    const length = Number(response.headers.get('content-length'));
    if (!response.ok || !response.body || length > MAX_ATTACHMENT_BYTES) {
      await response.body?.cancel();
      throw new Error('Attachment not available');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > MAX_ATTACHMENT_BYTES) {
        await reader.cancel();
        throw new Error('Attachment too large');
      }
      chunks.push(chunk.value);
    }
    if (part.size !== undefined && bytes !== part.size) throw new Error('Incomplete attachment');
    return Buffer.concat(chunks);
  }
}
class TemporaryFailure extends Error {}
