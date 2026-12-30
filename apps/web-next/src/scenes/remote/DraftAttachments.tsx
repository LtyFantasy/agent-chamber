import { useUiText } from '../../i18n/client';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  REMOTE_IMAGE_MIMES,
  supportsAttachments,
  type RemoteAttachment,
  type RemoteSession,
} from '@agent-chamber/remote-protocol';
import type { RemoteApi } from '../../lib/remote-api';
import { HttpError } from '../../lib/http';
import { Button, IconButton, Modal } from '../../ui';
import { newCommandId, type Commands } from './use-commands';

export interface Staged {
  key: string;
  file: File;
  uploaded?: RemoteAttachment;
}

export const isPicture = (type: string) => REMOTE_IMAGE_MIMES.some((m) => m === type);
export const fileSize = (bytes: number) =>
  bytes < 1024
    ? bytes + ' B'
    : bytes < 1024 * 1024
      ? Math.ceil(bytes / 1024) + ' KiB'
      : (bytes / 1024 / 1024).toFixed(1) + ' MiB';

/** 上传在用户发送时串行进行。作用域一旦变化就撤销剩余工作，不把旧轮次改投成下一轮。 */
export function useDraftAttachments(
  api: RemoteApi,
  s: RemoteSession,
  commands: Commands,
  antigravity: boolean,
  scope?: string,
) {
  const tr = useUiText();
  const files = commands.staged[s.id] ?? [];
  const media = s.capabilities.media;
  const upload = useRef<AbortController | null>(null);
  // A locale switch must not abort uploads or retain the previous language in the composer.
  const [uploading, setUploading] = useState<{ index: number; total: number; name: string } | null>(
    null,
  );
  const [issue, setIssue] = useState<Parameters<typeof tr> | null>(null);
  // RH-65 · 浏览器可能省略图片 MIME。Antigravity 读图需服务端确认图片副本，
  // 若按字节识别成普通文件，保留整批草稿，切换会话回来也不能按文件路径发送。
  const looksLikeImage = (file: File) =>
    /^image\//i.test(file.type) ||
    /\.(?:png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?|svg)$/i.test(file.name);
  const supported = (file: File) =>
    (antigravity ? looksLikeImage(file) : isPicture(file.type)) ? media?.images : media?.files;
  const imageAsFile = ({ file, uploaded }: Staged) =>
    antigravity && uploaded?.kind === 'file' && looksLikeImage(file);
  const invalidImage = files.find(imageAsFile);
  const compatible =
    !invalidImage &&
    files.every((f) =>
      f.uploaded ? supportsAttachments(s.capabilities, [f.uploaded]) : supported(f.file),
    );
  useLayoutEffect(
    () => () => {
      if (upload.current) {
        upload.current.abort();
        upload.current = null;
        setUploading(null);
        setIssue(['remote.sessionChangedBeforeSend']);
      }
    },
    [scope],
  );

  const add = (selected: FileList) => {
    if (!selected.length || upload.current) return;
    if (!scope) return setIssue(['remote.cannotAttach']);
    const incoming = Array.from(selected);
    if (files.length + incoming.length > MAX_ATTACHMENTS)
      return setIssue(['remote.attachmentCountLimit', { value: MAX_ATTACHMENTS }]);
    for (const file of incoming) {
      if (!file.size || file.size > MAX_ATTACHMENT_BYTES)
        return setIssue([
          'remote.attachmentSizeError',
          { value: file.name, value2: fileSize(MAX_ATTACHMENT_BYTES) },
        ]);
      if (media?.files && !media.images && looksLikeImage(file))
        return setIssue(['remote.fileOnlyImage']);
      if (!supported(file)) return setIssue(['remote.attachmentTypeError']);
    }
    setIssue(null);
    commands.setFiles(s.id, [...files, ...incoming.map((file) => ({ key: newCommandId(), file }))]);
  };
  const remove = (key: string) => {
    if (upload.current) return;
    commands.setFiles(
      s.id,
      files.filter((item) => item.key !== key),
    );
    setIssue(null);
  };
  const send = async (submit: (attachments: RemoteAttachment[]) => void) => {
    if (!scope || upload.current || !compatible) return;
    const controller = new AbortController();
    const { signal } = controller;
    upload.current = controller;
    setIssue(null);
    const staged = [...files];
    const attachments: RemoteAttachment[] = [];
    try {
      for (const [index, item] of staged.entries()) {
        if (item.uploaded) {
          attachments.push(item.uploaded);
          continue;
        }
        setUploading({ index: index + 1, total: files.length, name: item.file.name });
        const uploaded = await api.upload(s.id, item.file, signal);
        if (signal.aborted) return;
        const ready = { ...item, uploaded };
        staged[index] = ready;
        commands.setFiles(s.id, [...staged]);
        if (imageAsFile(ready)) return;
        attachments.push(uploaded);
      }
      if (supportsAttachments(s.capabilities, attachments)) submit(attachments);
    } catch (e) {
      if (!signal.aborted)
        setIssue([
          e instanceof HttpError && e.status === 413
            ? 'remote.attachmentServerLimit'
            : 'remote.uploadFailed',
        ]);
    } finally {
      if (upload.current === controller) {
        upload.current = null;
        setUploading(null);
      }
    }
  };
  const progress = uploading
    ? tr('remote.uploadProgress', {
        value: uploading.index,
        value2: uploading.total,
        value3: uploading.name,
      })
    : '';
  const error = invalidImage
    ? tr('remote.antigravityImageError', { value: invalidImage.file.name })
    : issue
      ? tr(...issue)
      : '';
  return { files, send, add, remove, progress, error, compatible };
}

export function AttachmentPicker({
  mobile,
  add,
  images,
  files,
  disabled,
}: {
  mobile?: boolean;
  add: (files: FileList) => void;
  images: boolean;
  files: boolean;
  disabled: boolean;
}) {
  const tr = useUiText();
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const select = (element: HTMLInputElement) => {
    if (element.files) add(element.files);
    element.value = '';
  };
  return (
    <>
      <input
        type="file"
        hidden
        multiple
        ref={input}
        aria-label={tr('remote.selectAttachments')}
        disabled={disabled}
        accept={files ? undefined : REMOTE_IMAGE_MIMES.join(',')}
        onChange={(e) => select(e.currentTarget)}
      />
      <IconButton
        name={mobile ? 'plus' : 'paperclip'}
        size={mobile ? 22 : 19}
        className="min-w-11 min-h-11 rounded-full border-transparent hover:border-transparent hover:bg-ink/5"
        aria-label={tr('common.addAttachment')}
        title={tr('remote.addOrDropAttachments')}
        onClick={() => (mobile && images && files ? setChoosing(true) : input.current?.click())}
        disabled={disabled}
      />
      {images && (
        <>
          <input
            type="file"
            hidden
            ref={camera}
            aria-label={tr('remote.selectPhotos')}
            accept="image/*"
            disabled={disabled}
            onChange={(e) => select(e.currentTarget)}
          />
          {mobile && choosing && files && (
            <Modal open title={tr('common.addAttachment')} onClose={() => setChoosing(false)}>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  size="sm"
                  icon="upload"
                  disabled={disabled}
                  onClick={() => {
                    setChoosing(false);
                    camera.current?.click();
                  }}
                >
                  {tr('remote.albumOrCamera')}
                </Button>
                <Button
                  size="sm"
                  icon="file"
                  disabled={disabled}
                  onClick={() => {
                    setChoosing(false);
                    input.current?.click();
                  }}
                >
                  {tr('remote.selectFiles')}
                </Button>
              </div>
            </Modal>
          )}
        </>
      )}
    </>
  );
}

export function DraftAttachments({
  draft,
  locked,
}: {
  draft: ReturnType<typeof useDraftAttachments>;
  locked: boolean;
}) {
  const tr = useUiText();
  return (
    <>
      {draft.files.map(({ file, key, uploaded }) => (
        <div
          key={key}
          className="flex items-center gap-2 bg-input border-l-2 border-teal pl-3 text-label"
        >
          <span className="min-w-0 flex-1 truncate" title={file.name}>
            {file.name}
          </span>
          <span className="text-mute-strong">
            {fileSize(file.size)} · {uploaded ? tr('remote.uploaded') : tr('remote.pendingUpload')}
          </span>
          <IconButton
            name="close"
            aria-label={tr('remote.removeAttachment', { value: file.name })}
            disabled={locked}
            onClick={() => draft.remove(key)}
          />
        </div>
      ))}
      {draft.progress && (
        <p role="status" className="text-teal-d text-label [overflow-wrap:anywhere]">
          {draft.progress}
        </p>
      )}
      {(draft.error || !draft.compatible) && (
        <p role="alert" className="text-label [overflow-wrap:anywhere]">
          {draft.error || tr('remote.removeUnsupported')}
        </p>
      )}
    </>
  );
}
