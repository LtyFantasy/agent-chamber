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
  scope?: string,
) {
  const files = commands.staged[s.id] ?? [];
  const media = s.capabilities.media;
  const upload = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const supported = (file: File) => (isPicture(file.type) ? media?.images : media?.files);
  const compatible = files.every((f) =>
    f.uploaded ? supportsAttachments(s.capabilities, [f.uploaded]) : supported(f.file),
  );
  useLayoutEffect(
    () => () => {
      if (upload.current) {
        upload.current.abort();
        upload.current = null;
        setProgress('');
        setError('轮次或连接已变化，消息未发送。请核对原会话后重试。');
      }
    },
    [scope],
  );

  const add = (selected: FileList) => {
    if (!selected.length || upload.current) return;
    if (!scope) return setError('暂时无法添加附件，请核对会话状态。');
    const incoming = Array.from(selected);
    if (files.length + incoming.length > MAX_ATTACHMENTS)
      return setError('每条消息最多添加 ' + MAX_ATTACHMENTS + ' 个附件。');
    for (const file of incoming) {
      if (!file.size || file.size > MAX_ATTACHMENT_BYTES)
        return setError(
          file.name + ' 为空或超过 ' + fileSize(MAX_ATTACHMENT_BYTES) + '，本批未添加。',
        );
      if (!supported(file)) return setError('设备不支持此类附件，本批未添加。');
    }
    setError('');
    commands.setFiles(s.id, [...files, ...incoming.map((file) => ({ key: newCommandId(), file }))]);
  };
  const remove = (key: string) => {
    if (upload.current) return;
    commands.setFiles(
      s.id,
      files.filter((item) => item.key !== key),
    );
    setError('');
  };
  const send = async (submit: (attachments: RemoteAttachment[]) => void) => {
    if (!scope || upload.current || !compatible) return;
    const controller = new AbortController();
    const { signal } = controller;
    upload.current = controller;
    setError('');
    const staged = [...files];
    const attachments: RemoteAttachment[] = [];
    try {
      for (const [index, item] of staged.entries()) {
        if (item.uploaded) {
          attachments.push(item.uploaded);
          continue;
        }
        setProgress(
          '正在上传至 Chamber · ' + (index + 1) + ' / ' + files.length + ' · ' + item.file.name,
        );
        const uploaded = await api.upload(s.id, item.file, signal);
        if (signal.aborted) return;
        staged[index] = { ...item, uploaded };
        commands.setFiles(s.id, [...staged]);
        attachments.push(uploaded);
      }
      if (supportsAttachments(s.capabilities, attachments)) submit(attachments);
    } catch (e) {
      if (!signal.aborted)
        setError(
          e instanceof HttpError && e.status === 413
            ? '附件超过服务端大小限制，请移除后重试。'
            : '附件上传失败，消息未发送。重新发送会复用已上传的附件。',
        );
    } finally {
      if (upload.current === controller) {
        upload.current = null;
        setProgress('');
      }
    }
  };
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
        aria-label="选择附件"
        disabled={disabled}
        accept={files ? undefined : REMOTE_IMAGE_MIMES.join(',')}
        onChange={(e) => select(e.currentTarget)}
      />
      <IconButton
        name={mobile ? 'plus' : 'paperclip'}
        size={mobile ? 22 : 19}
        className="min-w-11 min-h-11 rounded-full border-transparent hover:border-transparent hover:bg-ink/5"
        aria-label="添加附件"
        title="添加附件，也可粘贴或拖放"
        onClick={() => (mobile && images && files ? setChoosing(true) : input.current?.click())}
        disabled={disabled}
      />
      {images && (
        <>
          <input
            type="file"
            hidden
            ref={camera}
            aria-label="选择相片"
            accept="image/*"
            disabled={disabled}
            onChange={(e) => select(e.currentTarget)}
          />
          {mobile && choosing && files && (
            <Modal open title="添加附件" onClose={() => setChoosing(false)}>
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
                  相册或拍照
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
                  选择文件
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
            {fileSize(file.size)} · {uploaded ? '已上传' : '待上传'}
          </span>
          <IconButton
            name="close"
            aria-label={'移除 · ' + file.name}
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
          {draft.error || '当前设备不支持这些附件，请先移除。'}
        </p>
      )}
    </>
  );
}
