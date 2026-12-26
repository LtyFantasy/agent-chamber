/**
 * AGENT-CODE-HOOK | Remote Harness §3.6、§9.3、§12.7、§12.16
 * KAP 2.10 的会话附件只通过已核准主会话访问。文件点击时读取，图片待消息 ACK 后同步。
 * 消息、命令与文件 ID 分开验证。控制帧不含原生媒体 ID、下载地址、凭据或图片正文。
 * 修改时核对 kimi-projection、kimi-channel、media-relay 和 kimi-media.test.cjs。
 */
import { sep } from 'node:path';
import {
  actionSchema,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  type NativeTarget,
  type RemoteAction,
  type RemoteAttachment,
  type RemoteMedia,
  type RemoteMessage,
} from '@agent-chamber/remote-protocol';
import { isKapFileId, type KapHost, type KapRecord } from './kimi-kap';
import { imageMime, localReference, mediaId, readMedia, safeName } from './media-files';
import type { MediaRelay } from './media-relay';
import { allows, type WorkspaceGrant } from './pairing';

type Reference = { messageId: string; name: string } & (
  | { path: string }
  | { fileId: string; size?: number }
);
type ImageSource = { fileId: string; size?: number } | { inline: string };
type Input =
  | { type: 'text'; text: string }
  | { type: 'image'; name: string; source: { kind: 'file'; file_id: string } }
  | { type: 'file'; name: string; file_id: string; media_type: string; size: number };

/** Per-channel, never shared by a second subscription or another installation. */
export class KimiMedia {
  private readonly target: NativeTarget;
  private readonly lifetime = new AbortController();
  private readonly references = new Map<string, Reference>();
  private readonly waiting = new Map<string, RemoteMessage>();
  private readonly toolMedia = new Map<string, KapRecord[]>();

  constructor(
    private readonly grant: WorkspaceGrant,
    initial: NativeTarget,
    private readonly host: Pick<
      KapHost,
      'supportsFiles' | 'uploadFile' | 'downloadFile' | 'verify'
    >,
    private readonly relay: MediaRelay,
    private readonly changed: (message: RemoteMessage) => void,
    private readonly alive: () => boolean,
  ) {
    // The initial catalog record also carries session metadata, which is not part of a binary request.
    const { installationId, workspaceId, nativeId, runtimeId } = initial;
    this.target = { installationId, workspaceId, nativeId, runtimeId };
  }

  get capabilities(): RemoteMedia {
    const enabled = this.host.supportsFiles;
    return { images: enabled, files: enabled, fetch: true };
  }

  private active() {
    return !this.lifetime.signal.aborted && this.alive() && allows(this.grant, this.grant.cwd);
  }

  private check(signal: AbortSignal, live?: () => boolean) {
    signal.throwIfAborted();
    if (!this.active() || (live && !live())) throw new Error('Expired Kimi media operation');
  }

  /** Stable across runtime changes, isolated by installation, granted workspace and native session. */
  private id(...parts: (string | number)[]) {
    const { installationId, workspaceId, nativeId } = this.target;
    return mediaId('kimi', installationId, workspaceId, nativeId, ...parts);
  }

  private remember(id: string, ref: Reference) {
    this.references.set(id, ref);
    if (this.references.size > 4096) this.references.delete(this.references.keys().next().value!);
  }

  /** A staged browser copy is reusable only for the exact native user prompt and uploaded file. */
  private receipt(commandId: string, fileId: string) {
    return 'kimi:input:' + this.id(commandId, fileId);
  }

  async inputs(
    commandId: string,
    action: Extract<RemoteAction, { kind: 'send' }>,
    live: () => boolean,
  ): Promise<Input[]> {
    if (!actionSchema.safeParse(action).success) throw new Error('Invalid Kimi input');
    const input: Input[] = action.text ? [{ type: 'text', text: action.text }] : [];
    const signal = AbortSignal.any([this.lifetime.signal, this.relay.signal]);
    this.check(signal, live);
    // Do not retain the combined contents of a nine-file submission. A failed part aborts the prompt.
    for (const part of action.attachments ?? []) {
      if (!this.host.supportsFiles) throw new Error('Kimi attachments disabled');
      const bytes = await this.relay.download(commandId, part, signal);
      this.check(signal, live);
      const image = part.kind === 'image';
      const mime = image ? imageMime(bytes) : (part.mime ?? 'application/octet-stream');
      if (!mime || !bytes.length || bytes.length > MAX_ATTACHMENT_BYTES)
        throw new Error('Invalid Kimi attachment');
      const name = safeName(part.name);
      const file = await this.host.uploadFile(name, mime, bytes, signal);
      this.check(signal, live);
      this.relay.journal.rememberMedia(this.receipt(commandId, file.id), part);
      input.push(
        image
          ? { type: 'image', name, source: { kind: 'file', file_id: file.id } }
          : { type: 'file', name, file_id: file.id, media_type: file.media_type, size: file.size },
      );
    }
    return input;
  }

  /** Only terminal native items can schedule media. Do not parse tool text or fetch any URL. */
  project(message: RemoteMessage, raw: KapRecord): RemoteMessage {
    if (this.lifetime.signal.aborted) return message;
    const { messageId, role } = message;
    // KAP item.updated.set has no type and may announce media before the terminal status.
    // The original role has already been validated by KimiProjection. Cache only bounded IDs.
    const tool = role === 'tool' && (raw.type === 'tool_call' || raw.type === undefined);
    const media = tool && Array.isArray(raw.media) ? raw.media : undefined;
    if (message.status === 'streaming') {
      if (media) {
        this.toolMedia.set(
          messageId,
          media
            .slice(0, MAX_ATTACHMENTS)
            .map((item) =>
              item?.kind === 'image' && isKapFileId(item.file_id)
                ? { kind: 'image', file_id: item.file_id }
                : {},
            ),
        );
        if (this.toolMedia.size > 256) this.toolMedia.delete(this.toolMedia.keys().next().value!);
      }
      return message;
    }
    if (!this.active()) return message;
    const user = role === 'user' && raw.type === 'user_message';
    const items = user
      ? raw.attachments
      : tool
        ? (media ?? this.toolMedia.get(messageId))
        : undefined;
    this.toolMedia.delete(messageId);
    const prompts = user && Array.isArray(raw.prompt_ids) ? raw.prompt_ids.slice(0, 32) : [];
    const attachments: RemoteAttachment[] = [];
    for (const [index, item] of (Array.isArray(items)
      ? items.slice(0, MAX_ATTACHMENTS)
      : []
    ).entries()) {
      const kind = item?.kind;
      if (kind !== 'image' && !(kind === 'file' && user)) continue;
      const fileId = isKapFileId(item.file_id) ? item.file_id : undefined;
      const size =
        Number.isSafeInteger(item.size) && item.size >= 0 ? Number(item.size) : undefined;
      const name =
        typeof item.name === 'string' && item.name && item.name.length <= 512
          ? safeName(item.name)
          : kind === 'image'
            ? 'image.png'
            : 'attachment';
      if (fileId && prompts.length) {
        // KAP ordinals count attachments, not text parts. Merged prompts can carry several IDs.
        const copy = this.restored(prompts, fileId, kind, size);
        if (copy) {
          if (!attachments.some((part) => part.id === copy.id)) attachments.push(copy);
          continue;
        }
      }
      const id = this.id('media', messageId, index, fileId ?? 'inline');
      const tooLarge = size !== undefined && size > MAX_ATTACHMENT_BYTES;
      if (kind === 'file') {
        const part: RemoteAttachment = { id, name, kind: 'reference', size };
        if (fileId && !tooLarge && this.host.supportsFiles)
          this.remember(id, { messageId, name, fileId, size });
        else part.status = 'unavailable';
        attachments.push(part);
      } else {
        const part: RemoteAttachment = { id, name, kind: 'image', status: 'pending' };
        const source: ImageSource | undefined =
          fileId && this.host.supportsFiles
            ? { fileId, size }
            : !fileId &&
                typeof item.url === 'string' &&
                item.url.length <= Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 32 &&
                /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(item.url)
              ? { inline: item.url }
              : undefined;
        attachments.push(
          !tooLarge && source && this.host.supportsFiles
            ? this.image(messageId, part, source)
            : { ...part, status: 'unavailable' },
        );
      }
    }
    if (role === 'user' || role === 'assistant') {
      // localReference is lexical only. Resolve symlinks and check actual file identity at click time.
      const pattern = /\[[^\]\r\n]{0,256}\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))\s*\)/g;
      for (const match of message.text.matchAll(pattern)) {
        if (attachments.length === MAX_ATTACHMENTS) break;
        const ref = localReference(this.grant.cwd, match[1] ?? match[2]);
        if (!ref || ref.path.split(sep).some((p) => p.toLowerCase() === '.chamber-attachments'))
          continue;
        const name = safeName(ref.path);
        const id = this.id('link', messageId, match.index!, ref.path);
        this.remember(id, { messageId, name, path: ref.path });
        attachments.push({ id, name, kind: 'reference', ...(ref.line && { line: ref.line }) });
      }
    }
    if (!attachments.length) return message;
    const result = { ...message, attachments };
    if (attachments.some((part) => part.status === 'pending')) this.waiting.set(messageId, result);
    return result;
  }

  private restored(prompts: unknown[], fileId: string, kind: string, size?: number) {
    for (const prompt of prompts) {
      if (typeof prompt !== 'string' || prompt.length > 128) continue;
      const copy = this.relay.journal.mediaReceipt(this.receipt(prompt, fileId));
      if (copy?.kind === kind && (size === undefined || copy.size === size)) return copy;
    }
  }

  private image(messageId: string, part: RemoteAttachment, source: ImageSource): RemoteAttachment {
    const { id } = part;
    const key = 'kimi:image:' + id;
    const saved = this.relay.journal.mediaReceipt(key);
    if (saved?.id === id && saved.kind === 'image') return saved;
    const finish = (file: RemoteAttachment) => {
      if (!this.active()) return;
      const message = this.waiting.get(messageId);
      if (!message?.attachments?.some((p) => p.id === id)) return;
      const attachments = message.attachments.map((p) => (p.id === id ? file : p));
      const next = { ...message, attachments };
      if (attachments.some((p) => p.status === 'pending')) this.waiting.set(messageId, next);
      else this.waiting.delete(messageId);
      this.changed(next);
    };
    const scheduled = this.relay.schedule(id, {
      bytes: 'inline' in source ? source.inline.length * 2 : 0,
      upload: async (lease) => {
        const signal = AbortSignal.any([lease, this.lifetime.signal]);
        this.check(signal);
        await this.host.verify();
        this.check(signal);
        const bytes =
          'inline' in source
            ? Buffer.from(source.inline.slice(source.inline.indexOf(',') + 1), 'base64')
            : await this.download(source, signal);
        this.check(signal);
        const mime = imageMime(bytes);
        if (!mime || bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('Invalid Kimi image');
        const result = await this.relay.upload(this.target, id, part.name, mime, bytes, signal);
        this.check(signal);
        if (result.kind !== 'image') throw new Error('Kimi image unavailable');
        this.relay.journal.rememberMedia(key, result);
        finish(result);
      },
      failed: () => finish({ ...part, status: 'unavailable' }),
    });
    return scheduled ? part : { ...part, status: 'unavailable' };
  }

  private async download(source: { fileId: string; size?: number }, signal: AbortSignal) {
    const bytes = await this.host.downloadFile(this.target.nativeId, source.fileId, signal);
    if (source.size !== undefined && bytes.length !== source.size)
      throw new Error('Incomplete Kimi media');
    return bytes;
  }

  async fetch(
    commandId: string,
    action: Extract<RemoteAction, { kind: 'fetch' }>,
    live: () => boolean,
  ) {
    const ref = this.references.get(action.attachmentId);
    if (!ref || ref.messageId !== action.messageId || action.offset)
      throw new Error('Unknown Kimi reference');
    const signal = AbortSignal.any([this.lifetime.signal, this.relay.signal]);
    this.check(signal, live);
    const bytes =
      'path' in ref ? await readMedia(this.grant, ref.path) : await this.download(ref, signal);
    this.check(signal, live);
    await this.relay.upload(
      this.target,
      commandId,
      ref.name,
      imageMime(bytes) ?? 'application/octet-stream',
      bytes,
      signal,
    );
    this.check(signal, live);
  }

  clear() {
    this.lifetime.abort();
    for (const message of this.waiting.values())
      for (const part of message.attachments ?? [])
        if (part.status === 'pending') this.relay.cancel(part.id);
    this.waiting.clear();
    this.references.clear();
    this.toolMedia.clear();
  }
}
