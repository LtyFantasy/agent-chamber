import { useUiText } from '../../i18n/client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  OUTPUT_CHUNK_BYTES,
  type RemoteAttachment,
  type RemoteMessage,
  type RemoteSession,
} from '@agent-chamber/remote-protocol';
import { HttpError } from '../../lib/http';
import type { RemoteApi } from '../../lib/remote-api';
import { Button, Icon, Modal } from '../../ui';
import { fileSize, isPicture } from './DraftAttachments';
import { executeOnce, newCommandId } from './use-commands';

export interface MediaTarget {
  api: RemoteApi;
  session: RemoteSession;
  /** 只禁用需要回源到设备的操作，不影响已经同步的会话副本。 */
  reason: string;
}

function Thumbnail({ target, id, name }: { target: MediaTarget; id: string; name: string }) {
  const tr = useUiText();
  const {
    api,
    session: { id: sessionId },
  } = target;
  const node = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState('');
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!node.current || typeof IntersectionObserver !== 'function') return;
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || signal.aborted) return;
      observer.disconnect();
      void api
        .content(sessionId, id, 'thumbnail', signal)
        .then((blob) => {
          if (signal.aborted) return;
          if (!isPicture(blob.type)) return setError(true);
          url = URL.createObjectURL(blob);
          setSrc(url);
        })
        .catch(() => {
          if (!signal.aborted) setError(true);
        });
    });
    observer.observe(node.current);
    return () => {
      observer.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, id, sessionId]);
  return (
    <span ref={node} className="grid place-items-center w-48 max-w-full h-32 bg-input">
      {error ? (
        tr('remote.thumbnailUnavailable')
      ) : src ? (
        <img
          src={src}
          className="w-full h-32 object-contain"
          alt={name}
          onError={() => setError(true)}
        />
      ) : (
        tr('remote.viewOriginal')
      )}
    </span>
  );
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Preview({ blob, name, close }: { blob: Blob; name: string; close: () => void }) {
  const tr = useUiText();
  const [src, setSrc] = useState('');
  const [text, setText] = useState('');
  useEffect(() => {
    if (isPicture(blob.type)) {
      const url = URL.createObjectURL(blob);
      setSrc(url);
      return () => URL.revokeObjectURL(url);
    }
    // 文本只渲染为纯文本，不执行 HTML、SVG 或脚本，也不让二进制占满阅读区。
    const reader = new FileReader();
    const fallback = tr('remote.previewUnsupported');
    reader.onload = () => {
      const value = String(reader.result);
      setText(
        Array.from(value.slice(0, 1024)).some((ch) => ch.charCodeAt(0) < 9 || ch === '\ufffd')
          ? fallback
          : (value || tr('remote.emptyFile')) +
              (blob.size > 65536 ? tr('remote.previewTruncated') : ''),
      );
    };
    reader.onerror = () => setText(fallback);
    reader.readAsText(blob.slice(0, 65536));
    return () => reader.abort();
  }, [blob]);
  return (
    <Modal open title={tr('remote.attachmentPreview')} onClose={close} className="min-w-0">
      <div className="space-y-3">
        <p className="text-body-small [overflow-wrap:anywhere]">
          {name} · {fileSize(blob.size)}
        </p>
        {src && !text ? (
          <img
            className="w-full max-h-[58dvh] object-contain"
            alt={name}
            src={src}
            onError={() => setText(tr('remote.originalUnavailable'))}
          />
        ) : (
          <pre className="mono text-code whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>
        )}
        <Button size="sm" icon="download" onClick={() => save(blob, name)}>
          {tr('remote.downloadCopy')}
        </Button>
      </div>
    </Modal>
  );
}

type Job = 'preview' | 'download' | 'output';
interface CardProps {
  file: RemoteAttachment;
  messageId: string;
  target: MediaTarget;
}

/** 按点击读取。工具行与独立附件共用同一条命令、字节偏移和取消路径。 */
export function useAttachment(target: MediaTarget, messageId: string, file?: RemoteAttachment) {
  const tr = useUiText();
  const { api, session: s } = target;
  const output = file?.kind === 'output';
  const live = output || file?.kind === 'reference';
  const reason =
    file?.status === 'unavailable'
      ? tr('remote.attachmentUnavailable')
      : file?.status === 'pending'
        ? tr('remote.syncingAttachment')
        : live
          ? target.reason
          : '';
  const active = useRef<AbortController | null>(null);
  const [job, setJob] = useState<Job>();
  const [failure, setFailure] = useState('');
  const [preview, setPreview] = useState<Blob>();
  const [partial, setPartial] = useState<{ text: string; bytes: number; more: boolean }>();
  const decoder = useRef<TextDecoder | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const reset = useCallback(() => {
    active.current?.abort();
    active.current = null;
    decoder.current = null;
    setJob(undefined);
    setPartial(undefined);
    setFailure('');
  }, []);
  // 同一调用后续可能补发或撤掉输出引用。原字节流不能拼到新引用上，也不自动重读。
  const source = useRef(file);
  useLayoutEffect(() => {
    if (source.current?.id !== file?.id || source.current?.status !== file?.status) reset();
    source.current = file;
  }, [file, reset]);
  const read = async (kind: Job) => {
    if (!file || active.current || reason) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setFailure('');
    setJob(kind);
    const offset = partial?.bytes ?? 0;
    try {
      let id = file.id;
      if (live) {
        // 只提交快照中服务端认可的引用，每次点击都用新编号取当时的副本。
        id = newCommandId();
        const result = await executeOnce(
          api,
          s.endpointId,
          {
            commandId: id,
            sessionId: s.id,
            expectedRuntimeId: s.runtimeId,
            action: { kind: 'fetch', messageId, attachmentId: file.id, ...(output && { offset }) },
          },
          signal,
        );
        if (signal.aborted) return;
        if (result.state !== 'applied' || (result.sessionId && result.sessionId !== s.id)) {
          setFailure(
            result.state === 'rejected'
              ? tr('remote.deviceCannotRead')
              : tr('remote.readUnconfirmed'),
          );
          return;
        }
      }
      const blob = await api.content(s.id, id, 'content', signal);
      if (signal.aborted) return;
      if (kind === 'download') save(blob, file.name);
      else if (kind === 'preview') setPreview(blob);
      else {
        const bytes = offset + blob.size;
        const more = file.size === undefined ? blob.size === OUTPUT_CHUNK_BYTES : bytes < file.size;
        if ((more && !blob.size) || blob.size > OUTPUT_CHUNK_BYTES) {
          setFailure(tr('remote.outputChunkUnavailable'));
          return;
        }
        // 字节偏移不可用字符串长度代替。流式解码保留段尾尚未收齐的 UTF-8 字节。
        const buffer = await blob.arrayBuffer();
        if (signal.aborted) return;
        const stream = (decoder.current ??= new TextDecoder());
        setPartial({
          text: (partial?.text ?? '') + stream.decode(buffer, { stream: more }),
          bytes,
          more,
        });
      }
    } catch (e) {
      if (!signal.aborted)
        setFailure(
          e instanceof HttpError && [404, 410].includes(e.status ?? 0)
            ? tr('remote.fileUnavailable')
            : tr('remote.fileReadFailed'),
        );
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setJob(undefined);
      }
    }
  };
  return { read, reset, job, reason, partial, failure, preview, setPreview };
}

function AttachmentCard({ file, messageId, target }: CardProps) {
  const tr = useUiText();
  const image = file.kind === 'image';
  const output = file.kind === 'output';
  const live = output || file.kind === 'reference';
  const state = useAttachment(target, messageId, file);
  const { job, reason, partial, read, preview, setPreview } = state;
  const title = file.name + (file.line ? tr('remote.lineNumber', { value: file.line }) : '');
  return (
    <figure className="my-2 border border-line bg-paper px-3 py-2 text-label space-y-2 min-w-0 max-w-full">
      {image && !reason && (
        <Button
          size="sm"
          variant="ghost"
          className="max-w-full [&>span]:p-0 [&>span>span]:min-w-0"
          disabled={!!job}
          aria-label={tr('remote.viewOriginalNamed', { value: file.name })}
          onClick={() => void read('preview')}
        >
          <Thumbnail target={target} id={file.id} name={file.name} />
        </Button>
      )}
      <figcaption className="flex flex-wrap items-center gap-2">
        <Icon
          name={output ? 'terminal' : live ? 'link' : 'file'}
          size={16}
          className="text-teal-d shrink-0"
        />
        <div className="min-w-0 flex-1 basis-32 [overflow-wrap:anywhere]">
          <p className="text-ink">{title}</p>
          <p className="text-mute-strong">
            {output
              ? tr('remote.toolOutput')
              : live
                ? tr('remote.computerFile')
                : tr('remote.sessionCopy')}
            {file.size !== undefined && ' · ' + fileSize(file.size)}
          </p>
        </div>
        {!reason && !output && (
          <>
            {!image && (
              <Button
                size="sm"
                variant="ghost"
                aria-label={tr('remote.previewFile', { value: file.name })}
                disabled={!!job}
                onClick={() => void read('preview')}
              >
                {tr('common.preview')}
              </Button>
            )}
            <Button
              size="sm"
              aria-label={tr('remote.downloadFile', { value: file.name })}
              disabled={!!job}
              onClick={() => void read('download')}
            >
              {tr('common.download')}
            </Button>
          </>
        )}
        {!reason && output && !partial && (
          <Button size="sm" disabled={!!job} onClick={() => void read('output')}>
            {tr('remote.expandOutput')}
          </Button>
        )}
      </figcaption>
      <AttachmentResult state={state} />
      {preview && <Preview blob={preview} name={file.name} close={() => setPreview(undefined)} />}
    </figure>
  );
}

export function AttachmentResult({
  state,
  inline,
}: {
  state: ReturnType<typeof useAttachment>;
  inline?: boolean;
}) {
  const tr = useUiText();
  const { partial, read, reset, reason, failure, job } = state;
  return (
    <>
      {partial && (
        <>
          <pre
            role="region"
            aria-label={tr('remote.chunkedOutput')}
            tabIndex={0}
            className="max-h-64 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] mono text-code"
          >
            {partial.text}
          </pre>
          <div className="flex items-center gap-2 flex-wrap">
            <span>{tr('remote.readAmount', { value: fileSize(partial.bytes) })}</span>
            {partial.more && (
              <Button size="sm" disabled={!!job || !!reason} onClick={() => void read('output')}>
                {tr('remote.nextSegment')}
              </Button>
            )}
            {!inline && (
              <Button size="sm" variant="ghost" disabled={!!job} onClick={reset}>
                {tr('remote.collapseOutput')}
              </Button>
            )}
          </div>
        </>
      )}
      {reason ? (
        <p>{reason}</p>
      ) : failure ? (
        <p role="alert">{failure}</p>
      ) : job ? (
        <p role="status">{tr('remote.reading')}</p>
      ) : null}
      {inline && !partial && !reason && !job && (
        <Button size="sm" variant="ghost" onClick={() => void read('output')}>
          {failure ? tr('remote.retryRead') : tr('remote.readOutput')}
        </Button>
      )}
    </>
  );
}

export function MessageAttachments({
  message,
  target,
}: {
  message: RemoteMessage;
  target: MediaTarget;
}) {
  return message.attachments?.map((file) => (
    <AttachmentCard
      key={JSON.stringify([target.session.runtimeId, file.id, file.status])}
      target={target}
      messageId={message.messageId}
      file={file}
    />
  ));
}
