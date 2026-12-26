/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Codex 消息附件
 * [代码职责] 区分对话图、原生文件链接、工具输出和来自 Web 的会话副本。
 * [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§9.3
 * [关键不变量] 文件只认已观察的消息引用，点击时才取正文。原生消息只在所有输入就绪后发送。
 * [修改检查]
 *   □ 已读权威文档并核对设计
 *   □ 核对重放、同名、撤权与失败
 *   □ 合同、行为或归属变化同步文档侧 AGENT-DOC-HOOK
 *   □ 核实失败原因并回归 media.test.cjs
 * =============================================================================
 */
import { join, relative, sep } from 'node:path';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  OUTPUT_CHUNK_BYTES,
  attachmentSchema,
  type NativeTarget,
  type RemoteAction,
  type RemoteAttachment,
  type RemoteMessage,
} from '@agent-chamber/remote-protocol';
import { allows, type WorkspaceGrant } from './pairing';
import {
  copyStamp,
  imageMime,
  localReference,
  mediaId,
  readMedia,
  safeName,
  saveCopy,
} from './media-files';
import type { CodexRpc } from './codex-rpc';
import type { MediaRelay } from './media-relay';
export type { MediaRelay } from './media-relay';

/** 只接受原生内容类型。文中裸路径、外部图片网址不能触发本机访问。 */
interface ImageRef {
  turnId: string;
  itemId: string;
  index: number;
  sourceKey?: string | null;
}
interface Content {
  imageRef?: ImageRef;
  type: string;
  text?: string;
  path?: string;
  url?: string;
}
export interface MediaItem {
  imageRef?: ImageRef;
  outputDeferred?: boolean;
  type: string;
  content?: Content[];
  aggregatedOutput?: string | null;
  result?: string;
  savedPath?: string;
  status?: string;
}

export type NativeInput = { type: 'text'; text: string } | { type: 'localImage'; path: string };
type Reference = { messageId: string; name: string } & (
  | { path: string }
  | { output: Buffer }
  | { turnId: string }
);

function decodeImage(raw: string) {
  const value = raw.replace(/^data:image\/(jpeg|png|webp|gif);base64,/i, '');
  if (
    !value ||
    value.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw new Error('Invalid image input');
  return Buffer.from(value, 'base64');
}

/** 投影与下载的映射只属于一个原生线程，任何浏览器输入均不能直接提供本地路径。 */
export class SessionMedia {
  private readonly folder: string;
  private readonly references = new Map<string, Reference>();
  private readonly images = new Map<string, RemoteAttachment>();
  private readonly waiting = new Map<string, RemoteMessage>();
  private buffered = 0;
  private lifetime = new AbortController();

  constructor(
    private readonly grant: WorkspaceGrant,
    private readonly target: NativeTarget,
    private readonly relay: MediaRelay,
    private readonly changed: (message: RemoteMessage) => void,
    private readonly reader?: Pick<CodexRpc, 'read'>,
  ) {
    this.folder = join(grant.cwd, '.chamber-attachments', this.identity('session', 0));
  }

  private identity(messageId: string, index: number) {
    const { installationId, workspaceId, nativeId } = this.target;
    return mediaId(installationId, workspaceId, nativeId, messageId, index);
  }

  private restored(path: string, kind: 'image' | 'file') {
    const parts = relative(this.folder, path).split(sep);
    if (parts.length !== 2) return;
    const [id, name] = parts;
    if (!attachmentSchema.safeParse({ id, name, kind }).success) return;
    const copy = this.relay.journal.mediaReceipt('input:' + this.folder + ':' + id);
    if (copy?.kind === kind && safeName(copy.name) === name) return copy;
  }

  private remember(id: string, item: Reference) {
    // 限制会话内存，只缓存原生命令已经给出的文本。清除或卸载即释放。
    const previous = this.references.get(id);
    if (previous && 'output' in previous) this.buffered -= previous.output.length;
    this.references.set(id, item);
    if ('output' in item) this.buffered += item.output.length;
    while (this.buffered > 32 * 1024 * 1024 || this.references.size > 4096) {
      const [old, ref] = this.references.entries().next().value!;
      if ('output' in ref) this.buffered -= ref.output.length;
      this.references.delete(old);
    }
  }

  project(message: RemoteMessage, item: MediaItem): RemoteMessage {
    const { messageId } = message;
    const attachments: RemoteAttachment[] = [];
    const add = (part: RemoteAttachment) => {
      if (attachments.length < MAX_ATTACHMENTS && !attachments.some((p) => p.id === part.id))
        attachments.push(part);
    };
    const image = (part: Content, index: number, nativeInput = false) => {
      if (part.path && nativeInput) {
        const copy = this.restored(part.path, 'image');
        if (copy) return add(copy);
      }
      const id = this.identity(messageId, index);
      const prior = this.images.get(id) ?? this.relay.journal.mediaReceipt('image:' + id);
      if (prior) return add(prior);
      const pending: RemoteAttachment = {
        id,
        name: part.path ? safeName(part.path) : 'image.png',
        kind: 'image',
        status: 'pending',
      };
      const generation = this.lifetime.signal;
      const finish = (result: RemoteAttachment) => {
        if (generation.aborted || !allows(this.grant, this.grant.cwd)) return;
        const current = this.waiting.get(messageId);
        if (!current) return;
        this.images.set(id, result);
        const next = {
          ...current,
          attachments: current.attachments!.map((p) => (p.id === id ? result : p)),
        };
        if (next.attachments.some((p) => p.status === 'pending')) this.waiting.set(messageId, next);
        else this.waiting.delete(messageId);
        this.changed(next);
      };
      const scheduled = this.relay.schedule(id, {
        bytes: (part.url?.length ?? 0) * 2,
        upload: async (lease) => {
          const signal = AbortSignal.any([lease, generation]);
          signal.throwIfAborted();
          if (!allows(this.grant, this.grant.cwd)) throw new Error('Invalid workspace');
          // 仅能取该条消息在原生分页结果里给出的图片。图片不随历史页内联，也不接受网页传入路径。
          let url = part.url;
          const ref = part.imageRef;
          if (ref) {
            if (
              !this.reader ||
              ref.turnId !== message.turnId ||
              ref.itemId !== messageId ||
              ref.index !== index
            )
              throw new Error('Invalid image reference');
            const data = await this.reader.read<{ url?: string; result?: string }>(
              'thread/images/read',
              {
                threadId: this.target.nativeId,
                turnId: ref.turnId,
                itemId: ref.itemId,
                index,
                ...(ref.sourceKey && { sourceKey: ref.sourceKey }),
              },
            );
            signal.throwIfAborted();
            url = data.url ?? data.result;
          }
          const bytes = part.path
            ? await readMedia(this.grant, part.path, nativeInput)
            : decodeImage(url ?? '');
          const mime = imageMime(bytes);
          if (!mime || !allows(this.grant, this.grant.cwd)) throw new Error('Invalid image');
          const name = part.path ? pending.name : 'image.' + mime.split('/')[1];
          const result = await this.relay.upload(this.target, id, name, mime, bytes, signal);
          signal.throwIfAborted();
          if (result.kind !== 'image') throw new Error('Image refused');
          this.relay.journal.rememberMedia('image:' + id, result);
          finish(result);
        },
        failed: () => finish({ ...pending, status: 'unavailable' }),
      });
      if (!scheduled) pending.status = 'unavailable';
      this.images.set(id, pending);
      add(pending);
    };

    if (item.type === 'userMessage') {
      for (const [index, part] of (item.content ?? []).entries()) {
        if (attachments.length >= MAX_ATTACHMENTS) break;
        if (part.type === 'localImage') image({ type: part.type, path: part.path }, index, true);
        if (part.type === 'image')
          image({ type: part.type, url: part.url, imageRef: part.imageRef }, index);
      }
    } else if (item.type === 'imageGeneration' && message.status !== 'streaming') {
      image(
        item.imageRef
          ? { type: 'image', imageRef: item.imageRef }
          : item.result
            ? { type: 'image', url: item.result }
            : { type: 'localImage', path: item.savedPath },
        0,
      );
    } else if (
      item.type === 'commandExecution' &&
      item.outputDeferred &&
      message.turnId &&
      this.reader
    ) {
      const id = this.identity(messageId, 0);
      this.remember(id, { messageId, name: 'output.txt', turnId: message.turnId });
      add({ id, name: 'output.txt', kind: 'output', mime: 'text/plain' });
    } else if (
      item.type === 'commandExecution' &&
      item.aggregatedOutput &&
      message.status !== 'streaming'
    ) {
      const id = this.identity(messageId, 0);
      const name = 'output.txt';
      const output = Buffer.from(item.aggregatedOutput);
      this.remember(id, { messageId, name, output });
      add({
        id,
        name,
        kind: 'output',
        size: output.length,
        mime: 'text/plain',
        ...(this.references.has(id) ? {} : { status: 'unavailable' }),
      });
    }

    if (
      item.type === 'userMessage' ||
      (message.status !== 'streaming' && item.type === 'agentMessage')
    ) {
      let text = message.text;
      const pattern = /\[[^\]\r\n]{0,256}\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))\s*\)/g;
      for (const match of message.text.matchAll(pattern)) {
        if (attachments.length >= MAX_ATTACHMENTS) break;
        const ref = localReference(this.grant.cwd, match[1] ?? match[2]);
        if (!ref) continue;
        const copy = item.type === 'userMessage' && this.restored(ref.path, 'file');
        if (copy) {
          add(copy);
          text = text.replace(match[0], '').trimEnd();
          continue;
        }
        if (ref.path.split(sep).some((segment) => segment.toLowerCase() === '.chamber-attachments'))
          continue;
        const id = this.identity(messageId, MAX_ATTACHMENTS + match.index!);
        const name = safeName(ref.path);
        this.remember(id, { messageId, name, path: ref.path });
        add({ id, kind: 'reference', name, ...(ref.line ? { line: ref.line } : {}) });
      }
      message = { ...message, text };
    }
    if (!attachments.length) return message;
    const projected = { ...message, attachments };
    if (attachments.some((p) => p.status === 'pending')) this.waiting.set(messageId, projected);
    return projected;
  }

  async fetch(
    commandId: string,
    action: Extract<RemoteAction, { kind: 'fetch' }>,
    live: () => boolean,
  ) {
    const ref = this.references.get(action.attachmentId);
    if (!ref || ref.messageId !== action.messageId || !live()) throw new Error('Unknown reference');
    const signal = AbortSignal.any([this.lifetime.signal, this.relay.signal]);
    let bytes: Buffer;
    let mime = 'application/octet-stream';
    if (!('path' in ref)) {
      let output: Buffer;
      if ('turnId' in ref) {
        if (!this.reader || !allows(this.grant, this.grant.cwd)) throw new Error('Invalid output');
        const { data } = await this.reader.read<{
          data: { turnId: string; item: MediaItem & { id: string } }[];
        }>('thread/items/read', {
          threadId: this.target.nativeId,
          turnId: ref.turnId,
          itemIds: [ref.messageId],
          deferImages: true,
        });
        const row = data?.[0];
        if (
          !row ||
          row.turnId !== ref.turnId ||
          row.item.id !== ref.messageId ||
          row.item.type !== 'commandExecution' ||
          !row.item.aggregatedOutput ||
          !live()
        )
          throw new Error('Output unavailable');
        output = Buffer.from(row.item.aggregatedOutput);
        this.remember(action.attachmentId, { messageId: ref.messageId, name: ref.name, output });
      } else output = ref.output;
      const offset = action.offset ?? 0;
      if (offset >= output.length) throw new Error('Invalid offset');
      bytes = output.subarray(offset, offset + OUTPUT_CHUNK_BYTES);
      mime = 'text/plain';
    } else {
      if (action.offset) throw new Error('Invalid offset');
      bytes = await readMedia(this.grant, ref.path);
      mime = imageMime(bytes) ?? mime;
    }
    if (!live() || !allows(this.grant, this.grant.cwd)) throw new Error('Expired');
    await this.relay.upload(this.target, commandId, ref.name, mime, bytes, signal);
  }

  async inputs(
    commandId: string,
    action: Extract<RemoteAction, { kind: 'send' }>,
    live: () => boolean,
  ) {
    const signal = AbortSignal.any([this.lifetime.signal, this.relay.signal]);
    const input: NativeInput[] = [];
    let text = action.text;
    for (const part of action.attachments ?? []) {
      if (!live()) throw new Error('Expired');
      const path = join(this.folder, part.id, safeName(part.name));
      const stamp = await copyStamp(this.grant, path).catch(() => undefined);
      const saved = stamp ? this.relay.journal.mediaReceipt('validated:' + stamp) : undefined;
      if (!saved || saved.id !== part.id || saved.kind !== part.kind || saved.size !== part.size) {
        const bytes = await this.relay.download(commandId, part, signal);
        if (!live() || signal.aborted) throw new Error('Expired');
        if (part.kind === 'image' && !imageMime(bytes)) throw new Error('Invalid image');
        await saveCopy(this.grant, this.folder, part, bytes);
        const valid = await copyStamp(this.grant, path);
        this.relay.journal.rememberMedia('input:' + this.folder + ':' + part.id, part);
        this.relay.journal.rememberMedia('validated:' + valid, part);
      }
      if (!live() || signal.aborted) throw new Error('Expired');
      if (part.kind === 'image') input.push({ type: 'localImage', path });
      else {
        const name = safeName(part.name).replace(/[[\]]/g, '_');
        const link =
          '[' +
          name +
          '](<' +
          path.split(sep).join('/').replace(/%/g, '%25').replace(/#/g, '%23') +
          '>)';
        text += (text ? '\n\n' : '') + link;
      }
    }
    if (text) input.unshift({ type: 'text', text });
    return input;
  }

  clear() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    for (const [id, part] of this.images) if (part.status === 'pending') this.relay.cancel(id);
    this.references.clear();
    this.waiting.clear();
    this.images.clear();
    this.buffered = 0;
  }
}
