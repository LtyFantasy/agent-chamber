'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { useEffect, useRef, useState } from 'react';
import type { MessageAttachment } from '@agent-chamber/shared';
import { HttpError } from '../../lib/http';
import { readRoomFile } from '../../lib/topic-room-api';
import { Button, Icon, Loading } from '../../ui';
import { roomError, type RoomRequest } from './use-room-request';

const previewTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function attachmentFailure(error: unknown): string | null {
  if (error instanceof HttpError && error.status === 410) return uiText('topics.expiredAttachment');
  if (error instanceof HttpError && error.status === 404) return uiText('topics.attachmentRemoved');
  return roomError(error, uiText('topics.attachmentUnavailable'));
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function MessageAttachmentCard({
  attachment,
  request,
}: {
  attachment: MessageAttachment;
  request: RoomRequest;
}) {
  const tr = useUiText();
  const preview = previewTypes.has(attachment.mimeType);
  const [inView, setInView] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string>();
  const [failure, setFailure] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const node = useRef<HTMLElement>(null);
  const busy = useRef(false);

  useEffect(() => {
    if (!preview || attachment.expired || !node.current) return;
    if (typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(node.current);
    return () => observer.disconnect();
  }, [attachment.expired, preview]);

  useEffect(() => {
    if (!inView || !preview || attachment.expired) return;
    let alive = true;
    let generatedUrl: string | undefined;
    void request((token, signal) => readRoomFile(attachment, token, signal, true))
      .then((blob) => {
        if (!alive) return;
        if (!previewTypes.has(blob.type)) {
          setPreviewUnavailable(true);
          return;
        }
        generatedUrl = URL.createObjectURL(blob);
        setObjectUrl(generatedUrl);
      })
      .catch((error: unknown) => {
        if (alive) setPreviewUnavailable(true);
        if (alive && error instanceof HttpError && (error.status === 404 || error.status === 410)) {
          setFailure(attachmentFailure(error));
        }
      });
    return () => {
      alive = false;
      if (generatedUrl) URL.revokeObjectURL(generatedUrl);
    };
  }, [attachment, inView, preview, request]);

  async function download() {
    if (busy.current || attachment.expired) return;
    busy.current = true;
    setDownloading(true);
    setFailure(null);
    try {
      const blob = await request((token, signal) => readRoomFile(attachment, token, signal, false));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.originalName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setFailure(attachmentFailure(error));
    } finally {
      busy.current = false;
      setDownloading(false);
    }
  }

  return (
    <figure
      ref={node}
      className="my-2 w-fit max-w-full border border-line bg-paper/80"
      data-attachment-id={attachment.id}
    >
      {preview &&
        !attachment.expired &&
        !previewUnavailable &&
        (objectUrl ? (
          <img
            src={objectUrl}
            alt={attachment.originalName}
            className="max-h-64 w-auto max-w-full object-contain"
          />
        ) : (
          <div className="grid min-h-16 place-items-center px-3">
            {inView && <Loading variant="shimmer" label={tr('topics.loadingImage')} />}
          </div>
        ))}
      <figcaption className="flex max-w-full items-center gap-2 px-2.5 py-1.5 text-caption">
        <Icon name="file" size={15} />
        <span className="min-w-0 break-all text-ink">{attachment.originalName}</span>
        <span className="shrink-0 text-mute">{formatSize(attachment.sizeBytes)}</span>
        {attachment.expired ? (
          <span className="shrink-0 text-rose">{tr('common.expiredStatus')}</span>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0"
            aria-label={tr('topics.downloadAttachment', { value: attachment.originalName })}
            loading={downloading}
            onClick={() => void download()}
          >
            {tr('common.download')}
          </Button>
        )}
      </figcaption>
      {failure && (
        <p role="status" className="px-2.5 pb-2 text-caption text-rose">
          {failure}
        </p>
      )}
    </figure>
  );
}
