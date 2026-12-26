'use client';

import { useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import type { SendMessageInput } from '@agent-chamber/shared';
import {
  sendRoomMessage,
  TOPIC_ATTACHMENT_LIMIT,
  TOPIC_FILE_SIZE_LIMIT,
  uploadRoomFile,
  type PendingRoomAttachment,
} from '../../lib/topic-room-api';
import { Button, Icon, IconButton, Modal, Textarea } from '../../ui';
import styles from './TopicComposer.module.css';
import { hasBroadcastMention, mentionQuery } from './topic-mentions';
import { roomError, type RoomRequest } from './use-room-request';

interface TopicComposerProps {
  topicId: string;
  roundtable?: boolean;
  mentionTargets: string[];
  request: RoomRequest;
  onSent: () => void;
}

export function TopicComposer({
  topicId,
  roundtable,
  mentionTargets,
  request,
  onSent,
}: TopicComposerProps) {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<PendingRoomAttachment[]>([]);
  const [caret, setCaret] = useState<number | null>(null);
  const [selected, setSelected] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [operation, setOperation] = useState<'send' | 'upload' | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [sent, setSent] = useState(false);
  const busy = useRef(false);
  const retry = useRef<{ fingerprint: string; id: string } | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const listId = useId();
  const query = caret === null ? null : mentionQuery(draft, caret);
  const matches = query
    ? mentionTargets
        .filter((name) => name.toLowerCase().startsWith(query.query.toLowerCase()))
        .slice(0, 7)
    : [];
  const activeIndex = Math.min(selected, matches.length - 1);
  const canSend = !!draft.trim() || attachments.length > 0;

  function choose(name: string) {
    if (!query || caret === null) return;
    const inserted = '@' + name + ' ';
    const next = query.start + inserted.length;
    setDraft(draft.slice(0, query.start) + inserted + draft.slice(caret));
    setCaret(null);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(next, next);
    });
  }

  async function addFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length || busy.current) return;
    if (attachments.length + files.length > TOPIC_ATTACHMENT_LIMIT) {
      setFailure('每条消息最多添加 9 个附件。');
      return;
    }
    if (files.some((file) => file.size > TOPIC_FILE_SIZE_LIMIT)) {
      setFailure('单个附件最大 10 MiB。');
      return;
    }
    busy.current = true;
    setFailure(null);
    setSent(false);
    setOperation('upload');
    try {
      // 每个已成功的文件立即留在草稿，后一个失败时用户无需重复上传。
      for (const file of files) {
        const result = await request((token, signal) =>
          uploadRoomFile(topicId, file, token, signal),
        );
        setAttachments((items) => [...items, result]);
      }
    } catch (error) {
      setFailure(roomError(error, '添加附件失败。可重新选择未添加的文件。'));
    } finally {
      busy.current = false;
      setOperation(null);
    }
  }

  async function send(confirmed = false) {
    if (busy.current || !canSend) return;
    const content = draft.trim();
    if (roundtable && !confirmed && hasBroadcastMention(content)) {
      setConfirm(true);
      return;
    }
    const attachmentIds = attachments.map(({ id }) => id);
    const fingerprint = JSON.stringify([content, attachmentIds]);
    if (retry.current?.fingerprint !== fingerprint) {
      retry.current = {
        fingerprint,
        id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join(''),
      };
    }
    const body: SendMessageInput = { content, attachmentIds, clientRequestId: retry.current.id };
    busy.current = true;
    setConfirm(false);
    setOperation('send');
    setFailure(null);
    setSent(false);
    try {
      await request((token, signal) => sendRoomMessage(topicId, body, token, signal));
      retry.current = null;
      setDraft('');
      setCaret(null);
      setAttachments([]);
      setSent(true);
      onSent();
    } catch (error) {
      setFailure(roomError(error, '发送失败，草稿已保留。'));
    } finally {
      busy.current = false;
      setOperation(null);
    }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (matches.length) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setSelected(
          (activeIndex + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length,
        );
        return;
      }
      if (event.key === 'Escape') {
        setCaret(null);
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        event.preventDefault();
        choose(matches[activeIndex]);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <form
      className="relative shrink-0 space-y-2 border-t border-line bg-paper/90 p-3 sm:p-4"
      aria-label="发言"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {!!attachments.length && (
        <ul className="flex flex-wrap gap-2" aria-label="待发送附件">
          {attachments.map((attachment) => (
            <li
              key={attachment.id}
              className="flex max-w-full min-w-0 items-center gap-2 border border-line pl-2 text-caption"
            >
              <Icon name="file" size={14} />
              <span className="truncate">{attachment.originalName}</span>
              <IconButton
                name="close"
                aria-label={'移除附件 ' + attachment.originalName}
                className="shrink-0"
                disabled={!!operation}
                onClick={() =>
                  setAttachments((items) => items.filter(({ id }) => id !== attachment.id))
                }
              />
            </li>
          ))}
        </ul>
      )}
      {failure && (
        <p role="alert" className="text-body-small text-rose">
          {failure}
        </p>
      )}
      {sent && (
        <span role="status" className="sr-only">
          消息已发送
        </span>
      )}
      <div className="flex items-center gap-2 sm:gap-3">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          aria-label="上传附件"
          onChange={(event) => void addFiles(event)}
        />
        <div className="relative min-w-0 flex-1">
          {!!matches.length && (
            <ul
              id={listId}
              aria-label="提及候选"
              role="listbox"
              className="absolute z-10 bottom-full left-0 right-0 mb-2 max-h-40 overflow-auto border border-teal/40 bg-strong p-1"
            >
              {matches.map((name, index) => (
                <li key={name} role="presentation">
                  <button
                    type="button"
                    role="option"
                    id={listId + '-' + index}
                    aria-selected={index === activeIndex}
                    className="w-full truncate px-2 py-1.5 text-left text-body-small text-ink hover:bg-teal/10 aria-selected:bg-teal/10"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(name)}
                  >
                    {name}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className={styles.frame}>
            <IconButton
              name="paperclip"
              size={17}
              aria-label="添加附件"
              title="添加附件"
              className={`${styles.attachment} absolute -left-px top-1/2 h-11 w-11 -translate-y-1/2 border-0 enabled:hover:bg-teal/10 enabled:hover:text-teal-d focus-visible:bg-teal/10 focus-visible:text-teal-d sm:h-11 sm:w-11`}
              disabled={!!operation || attachments.length >= TOPIC_ATTACHMENT_LIMIT}
              onClick={() => fileInput.current?.click()}
            />
            <div className="relative min-w-0">
              {/* Same wrapping as the editor, including the empty line after a trailing newline. */}
              <div className={`${styles.editor} invisible select-none`} aria-hidden="true">
                {draft}
                {'\u200b'}
              </div>
              <Textarea
                ref={textarea}
                aria-label="消息内容"
                aria-autocomplete="list"
                aria-controls={matches.length ? listId : undefined}
                aria-activedescendant={matches.length ? listId + '-' + activeIndex : undefined}
                className={`${styles.editor} composite-control absolute inset-0 h-full min-h-0 resize-none border-0 bg-transparent focus:bg-transparent`}
                rows={1}
                disabled={operation === 'send'}
                maxLength={10_000}
                placeholder="输入消息，@ 提及成员"
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setCaret(event.target.selectionStart);
                  setSelected(0);
                  setSent(false);
                }}
                onSelect={(event) => {
                  setCaret(event.currentTarget.selectionStart);
                  setSelected(0);
                }}
                onKeyDown={keyDown}
              />
            </div>
          </div>
        </div>
        <Button
          type="submit"
          aria-label="发送消息"
          variant="primary"
          icon="send"
          size="sm"
          className="h-11 w-24 shrink-0 [&>span]:h-full [&>span]:gap-2 [&>span]:px-2 [&>span]:text-step-12 [&>span]:tracking-widest"
          disabled={!canSend || operation === 'upload'}
          loading={operation === 'send'}
          loadingLabel="正在发送"
        >
          发送
        </Button>
      </div>
      {operation === 'upload' && (
        <p role="status" className="text-caption text-mute">
          正在上传附件…
        </p>
      )}
      <Modal open={confirm} onClose={() => setConfirm(false)} title="确认发送 @all">
        <p className="text-body text-ink2">这条消息可能唤醒圆桌的全部座位。确认后发送。</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
            继续编辑
          </Button>
          <Button size="sm" variant="primary" onClick={() => void send(true)}>
            确认发送
          </Button>
        </div>
      </Modal>
    </form>
  );
}
