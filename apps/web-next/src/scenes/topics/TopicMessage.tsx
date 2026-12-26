'use client';

import { localFormatter, uiLocale, uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import { API_PREFIX, ErrorCode, MessageType } from '@agent-chamber/shared';
import { clsx } from 'clsx';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { HttpError, resolveApiAssetUrl } from '../../lib/http';
import { deleteRoomMessage, type RoomMessage } from '../../lib/topic-room-api';
import { Avatar, Icon, IconButton, Tag, useToast } from '../../ui';
import { MessageAttachmentCard } from './MessageAttachmentCard';
import { TopicConfirmation } from './TopicContextDialogs';
import styles from './TopicMessage.module.css';
import { roomError, type RoomRequest } from './use-room-request';

const dateFormat = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'long' }),
);
const timeFormat = localFormatter(
  (locale) => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }),
);
const badgeSize = 'text-(length:--text-step-9-5)';
const collapsedBodyHeight = 82;
const messageLabels = localFormatter(
  () =>
    new Map<MessageType, string>([
      [MessageType.STATUS_UPDATE, uiText('topics.statusUpdate')],
      [MessageType.PROPOSAL, uiText('topics.proposal')],
      [MessageType.VOTE, uiText('topics.vote')],
      [MessageType.TASK, uiText('common.task')],
      [MessageType.ARTIFACT, uiText('topics.artifact')],
      [MessageType.SYSTEM, uiText('topics.systemNotice')],
    ]),
);

export const roomDay = (iso: string) => dateFormat().format(new Date(iso));

interface TopicMessageProps {
  message: RoomMessage;
  group: boolean;
  currentActorId: string;
  request: RoomRequest;
  /** 删除成功后的本地移除；由 use-topic-feed.drop 立即换锚点，不重拉整页。 */
  onDeleted: (id: string) => void;
}

function CopyMessageId({ id }: { id: string }) {
  const tr = useUiText();
  const { toast } = useToast();
  const shortId = id.slice(0, 8);

  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      toast(tr('topics.messageIdCopied'));
    } catch {
      toast(tr('topics.messageIdCopyFailed'), 'error');
    }
  }

  return (
    <button
      type="button"
      aria-label={tr('topics.copyMessageId', { value: shortId })}
      title={tr('topics.copyIdTitle', { value: id })}
      onClick={() => void copy()}
      className={clsx(
        'inline-flex min-h-6 shrink-0 cursor-pointer items-center font-mono text-caption text-ink2 hover:text-teal-d hover:underline',
        styles.copyId,
      )}
    >
      {shortId}
    </button>
  );
}

/** 复制正文必须等待 clipboard Promise 后再给出成功/失败提示，避免异步拒绝被吞。 */
function CopyMessageBody({ content, shortId }: { content: string; shortId: string }) {
  const tr = useUiText();
  const { toast } = useToast();

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      toast(tr('topics.messageCopied'));
    } catch {
      toast(tr('topics.messageCopyFailed'), 'error');
    }
  }

  return (
    <IconButton
      name="copy"
      size={14}
      aria-label={tr('topics.copyMessageById', { value: shortId })}
      title={tr('topics.copyMessage')}
      className="border-0"
      onClick={() => void copy()}
    />
  );
}

function MessageActions({
  message,
  canDelete,
  deleting,
  onDelete,
}: {
  message: RoomMessage;
  canDelete: boolean;
  deleting: boolean;
  onDelete?: () => void;
}) {
  const tr = useUiText();
  const shortId = message.id.slice(0, 8);
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      {message.content && <CopyMessageBody content={message.content} shortId={shortId} />}
      {canDelete && onDelete && (
        <IconButton
          name="trash"
          size={14}
          aria-label={tr('topics.deleteMessageById', { value: shortId })}
          title={tr('topics.deleteMessage')}
          disabled={deleting}
          className="border-0 hover:text-rose"
          onClick={onDelete}
        />
      )}
      <CopyMessageId id={message.id} />
    </div>
  );
}

/** 删除失败的可见文案：已知权限错误给明确中文，其余沿用服务端消息。 */
function deleteFailure(error: unknown) {
  if (
    error instanceof HttpError &&
    error.status === 403 &&
    error.code === ErrorCode.MESSAGE_CANNOT_DELETE
  ) {
    return uiText('topics.deleteOwnOnly');
  }
  return roomError(error, uiText('topics.deleteFailed'));
}

function FoldMessageText({ content, children }: { content: string; children: ReactNode }) {
  const tr = useUiText();
  const id = useId();
  const previewId = id + '-preview';
  const contentRef = useRef<HTMLDivElement>(null);
  const foldRef = useRef<HTMLButtonElement>(null);
  const revealControl = useRef(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const collapsed = preview !== null && !expanded;

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!node) return;

    const measure = () => {
      if (node.scrollHeight <= collapsedBodyHeight) {
        setPreview(null);
        return;
      }
      const text = (node.textContent ?? '').trim().replace(/\s+/g, ' ');
      setPreview(Array.from(text).slice(0, 100).join(''));
    };

    measure();
    // Observe the unconstrained Markdown rather than its clipped viewport.
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [content]);

  useLayoutEffect(() => {
    if (collapsed && revealControl.current) {
      revealControl.current = false;
      // If the control moved above the viewport, keep it reachable after closing.
      foldRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [collapsed]);

  return (
    <>
      {collapsed && preview && (
        <span id={previewId} className={clsx('sr-only', styles.previewText)}>
          {tr('topics.bodyPreview', { value: preview })}
        </span>
      )}
      <div
        id={id}
        className={collapsed ? styles.preview : undefined}
        style={collapsed ? { maxHeight: collapsedBodyHeight } : undefined}
      >
        {/* Hidden Markdown links must not become invisible stops in the tab order. */}
        <div ref={contentRef} inert={collapsed || undefined} className="flow-root min-w-0">
          {children}
        </div>
      </div>
      {preview !== null && (
        <button
          ref={foldRef}
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          aria-describedby={collapsed && preview ? previewId : undefined}
          className={clsx(
            'mt-1 inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-step-12',
            styles.toggle,
          )}
          onClick={() => {
            revealControl.current = expanded;
            setExpanded(!expanded);
          }}
        >
          {expanded ? tr('common.collapse') : tr('topics.expandFullText')}
          <Icon name="arrow" size={12} className={expanded ? '-rotate-90' : 'rotate-90'} />
        </button>
      )}
    </>
  );
}

/** 仅渲染受支持的 Markdown。附件由独立投影处理，正文不负责请求附件。 */
function MessageMarkdown({ message }: { message: RoomMessage }) {
  const tr = useUiText();
  return (
    <div
      className="min-w-0 space-y-2 [&_li]:ml-5 [&_ol]:list-decimal [&_ul]:list-disc
      [&_blockquote]:border-l [&_blockquote]:border-line [&_blockquote]:pl-3
      [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_p]:whitespace-pre-wrap
      [&_table]:block [&_table]:w-fit [&_table]:max-w-full [&_table]:overflow-x-auto
      [&_td]:border-line [&_td]:border [&_td]:p-1 [&_th]:border-line [&_th]:border [&_th]:p-1"
    >
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ alt, src }) =>
            typeof src === 'string' &&
            message.attachments.some(
              (item) => item.contentUrl === src || item.thumbnailContentUrl === src,
            ) ? null : (
              <span>{alt || tr('topics.image')}</span>
            ),
          a: ({ href, children }) =>
            href?.startsWith(API_PREFIX + '/attachments/') ? (
              <span>{children}</span>
            ) : (
              <a
                href={href}
                className="underline decoration-current underline-offset-2 hover:text-ink"
                rel="noopener noreferrer"
              >
                {children}
              </a>
            ),
          pre: ({ children }) => (
            <pre className="chamfer-tr max-w-full overflow-x-auto bg-inverse px-3 py-2 font-mono text-code text-code-text">
              {children}
            </pre>
          ),
          code: ({ children }) => (
            <code className="bg-ink/5 px-1 font-mono text-code in-[pre]:bg-transparent in-[pre]:px-0">
              {children}
            </code>
          ),
        }}
      >
        {message.content}
      </ReactMarkdown>
    </div>
  );
}

/**
 * AGENT-CODE-HOOK — DocSpace / docs/frontend/frontend-architecture.md
 * 「Web Next Topics：频道目录与聊天室」→「聊天室与消息」。
 * 服务端消息类型决定气泡配色，发送者类型决定头像和系统公告。
 * 正文折叠不截断载荷，附件、逐条消息 ID 与复制正文保持独立可访问。
 * 删除入口只对自己未删的普通消息出现；成功后交给 use-topic-feed.drop 本地换锚（相邻行同时承接焦点）。
 * [持久踩坑] A11Y-OFFSCREEN-PREVIEW：游离 sr-only 节点没有定位祖先，绝对定位按静态位置落到初始包含块，
 * 逃出消息 log 的裁剪并撑出主区滚动；预览须固定锚定，折叠时由展开按钮 aria-describedby 关联。
 */
export function TopicMessage({
  message,
  group,
  currentActorId,
  request,
  onDeleted,
}: TopicMessageProps) {
  const tr = useUiText();
  const { toast } = useToast();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletePending = useRef(false);
  const agent = message.senderType === 'agent';
  const system = message.senderType === 'system';
  const type = message.type ?? MessageType.CHAT;
  const isProcessRecord = !system && type === MessageType.THINKING;
  const label = messageLabels().get(type);
  const originalTime = new Date(message.createdAt);
  const time = (
    <time
      className="font-mono text-caption text-ink2"
      dateTime={message.createdAt}
      title={originalTime.toLocaleString(uiLocale())}
    >
      {timeFormat().format(originalTime)}
    </time>
  );
  const attachments = message.attachments.map((attachment) => (
    <MessageAttachmentCard key={attachment.id} attachment={attachment} request={request} />
  ));
  const markdown = <MessageMarkdown message={message} />;

  const canDelete = !system && !message.deletedAt && message.senderId === currentActorId;

  async function remove() {
    if (deletePending.current) return;
    deletePending.current = true;
    setDeleting(true);
    try {
      await request((token, signal) =>
        deleteRoomMessage(message.topicId, message.id, token, signal),
      );
      setConfirming(false);
      setDeleteError(null);
      onDeleted(message.id);
      toast(tr('topics.messageDeleted'));
    } catch (error) {
      // 服务端已提交软删但回执丢失：重试得到 404 MESSAGE_NOT_FOUND 即视为已删除，幂等收敛本地行。
      if (
        error instanceof HttpError &&
        error.status === 404 &&
        error.code === ErrorCode.MESSAGE_NOT_FOUND
      ) {
        setConfirming(false);
        setDeleteError(null);
        onDeleted(message.id);
        toast(tr('topics.messageDeleted'));
        return;
      }
      // 失败时保留整行，并在原消息处反馈；确认框收起，避免把行内状态藏进弹层。
      setConfirming(false);
      setDeleteError(deleteFailure(error));
    } finally {
      deletePending.current = false;
      setDeleting(false);
    }
  }

  if (system) {
    return (
      <article
        data-message-id={message.id}
        tabIndex={-1}
        className={clsx(styles.row, 'my-3 min-w-0 text-ink2')}
        aria-label={tr('topics.announcement')}
      >
        <header className="flex items-center gap-2 text-caption">
          <span aria-hidden="true" className="h-px flex-1 bg-line" />
          <span>{message.senderName || tr('common.system')}</span>
          {time}
          {message.deletedAt && <Tag className={badgeSize}>{tr('common.deleted')}</Tag>}
          <span aria-hidden="true" className="h-px flex-1 bg-line" />
          <MessageActions message={message} canDelete={false} deleting={false} />
        </header>
        {message.content && (
          <div className="mx-1 my-1 min-w-0 break-words text-center text-body-small">
            <FoldMessageText content={message.content}>{markdown}</FoldMessageText>
          </div>
        )}
        {attachments.length > 0 && <div className="grid justify-items-center">{attachments}</div>}
      </article>
    );
  }

  const displayType = label || isProcessRecord ? type : MessageType.CHAT;
  return (
    <article
      data-message-id={message.id}
      data-message-type={displayType}
      tabIndex={-1}
      className={clsx(
        styles.row,
        'grid min-w-0 grid-cols-[1.875rem_minmax(0,1fr)] gap-2 sm:grid-cols-[2.25rem_minmax(0,1fr)] sm:gap-3',
        group ? 'pt-1.5' : 'pt-4',
      )}
    >
      <div className="mt-px justify-self-center">
        {!group && (
          <Avatar
            size={30}
            identity={{
              id: message.senderId,
              name: message.senderName,
              kind: agent ? 'agent' : 'human',
              avatarUrl: resolveApiAssetUrl(message.senderAvatar),
            }}
          />
        )}
      </div>
      <div className="min-w-0">
        <header className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {!group && (
            <>
              <span
                className={clsx(
                  'min-w-0 break-all text-body-small font-medium text-ink',
                  agent && 'font-display tracking-wide',
                )}
              >
                {message.senderName}
              </span>
              <Tag tone={agent ? 'teal' : 'line'} className={badgeSize}>
                {agent
                  ? tr('common.agent')
                  : message.senderId === currentActorId
                    ? tr('topics.me')
                    : tr('common.membersLabel')}
              </Tag>
              {message.seatLabel && (
                <Tag tone="violet" className={badgeSize}>
                  {message.seatLabel}
                </Tag>
              )}
              {message.seatCoordinator && (
                <Tag tone="teal" className={badgeSize}>
                  {tr('topics.leadAgent')}
                </Tag>
              )}
              {time}
            </>
          )}
          {label && (
            <span
              className={clsx(
                'inline-flex shrink-0 items-center gap-1.5 border px-1.5 py-px text-caption',
                styles.typeLabel,
              )}
            >
              {label}
            </span>
          )}
          {message.deletedAt && <Tag className={badgeSize}>{tr('common.deleted')}</Tag>}
          <MessageActions
            message={message}
            canDelete={canDelete}
            deleting={deleting}
            onDelete={() => {
              setDeleteError(null);
              setConfirming(true);
            }}
          />
        </header>
        {deleteError && (
          <p role="alert" className="mb-1 text-caption text-rose">
            {deleteError}
          </p>
        )}
        {(message.content || attachments.length > 0) && (
          <div
            className={clsx(
              'min-w-0 break-words border px-2.5 text-body leading-relaxed sm:px-3',
              isProcessRecord ? 'py-0.5' : 'py-2',
              styles.bubble,
            )}
          >
            {message.content &&
              (isProcessRecord ? (
                <details>
                  <summary
                    className={clsx(
                      'flex w-fit min-h-8 cursor-pointer list-none items-center gap-1.5 text-step-12',
                      styles.toggle,
                    )}
                  >
                    {tr('topics.activityLog')}
                    <Icon name="arrow" size={12} className="rotate-90" />
                  </summary>
                  <div className="pb-2">{markdown}</div>
                </details>
              ) : (
                <FoldMessageText content={message.content}>{markdown}</FoldMessageText>
              ))}
            {attachments}
          </div>
        )}
      </div>
      {confirming && (
        <TopicConfirmation
          title={tr('topics.deleteMessage')}
          pending={deleting}
          error={null}
          close={() => {
            if (!deleting) setConfirming(false);
          }}
          confirm={() => void remove()}
        >
          {tr('topics.deleteWarning')}
        </TopicConfirmation>
      )}
    </article>
  );
}
