/**
 * AGENT-CODE-HOOK — DocSpace / docs/frontend/frontend-architecture.md
 * 「Web Next Topics：频道目录与聊天室」→「聊天室与消息」。详情、快照和已读游标独立。
 * HTTP 契约：docs/api-definition.md §6.3、§6.11–6.14、§6.16（DELETE 消息）、§7a.1、§16a。
 * [关键不变量] 删除仅 sender 本人可用；回执必须同时确认 messageId 与 deleted===true，
 *             上游 403 MESSAGE_CANNOT_DELETE / 404 MESSAGE_NOT_FOUND 原样保留，不改写状态。
 * [持久踩坑] DELETE-TAIL-CURSOR(删除尾消息游标): 消息窗口末条被删后，after 游标必须换到相邻有效消息。
 *             安全方向：删除成功后由 use-topic-feed.drop 本地移除并重选锚点；详见该文件 Hook。
 */
import { uiText } from '../i18n/format';
import {
  ErrorCode,
  ParticipantStatus,
  TopicKind,
  TopicStatus,
  Visibility,
  type Message,
  type MessageAttachment,
  type SendMessageInput,
  type TopicDetail,
  type TopicParticipant,
} from '@agent-chamber/shared';
import { HttpError, httpReadBlob, httpRequest, isRecord } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const roomFields = fieldsFor(() => uiText('topics.details'));
const messageFields = fieldsFor(() => uiText('topics.messages'));
const fileFields = fieldsFor(() => uiText('topics.attachments'));
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const roomPath = (id: string) => '/topics/' + encodeURIComponent(id);
export const MESSAGE_PAGE_SIZE = 30;
export const TOPIC_ATTACHMENT_LIMIT = 9;
export const TOPIC_FILE_SIZE_LIMIT = 10 * 1024 * 1024;

type RoomDetail = TopicDetail & { participants: TopicParticipant[]; agenda?: unknown };
type RoomMessage = Omit<Message, 'createdAt'> & { createdAt: string };
export type { RoomDetail, RoomMessage };

function parseParticipant(value: unknown): TopicParticipant {
  const raw = requireRecord(value, uiText('topics.participants'));
  const type = raw.participantType;
  if (type !== 'human' && type !== 'agent')
    throw roomFields.invalid(uiText('topics.invalidParticipantIdentity'));
  const status = raw.status as ParticipantStatus;
  if (!Object.values(ParticipantStatus).includes(status))
    throw roomFields.invalid(uiText('topics.invalidParticipantStatus'));
  return {
    participantId: roomFields.string(raw, 'participantId'),
    name: roomFields.string(raw, 'name'),
    participantType: type,
    status,
    role: roomFields.string(raw, 'role'),
    description: roomFields.nullableString(raw, 'description'),
    avatarUrl: roomFields.nullableString(raw, 'avatarUrl'),
    deletedAt: roomFields.nullableIso(raw, 'deletedAt'),
  };
}

export async function readRoom(
  topicId: string,
  token: string,
  signal: AbortSignal,
): Promise<RoomDetail> {
  if (!uuidPattern.test(topicId)) throw new HttpError('http', uiText('topics.unavailable'), 404);
  const result = await httpRequest({
    method: 'GET',
    path: roomPath(topicId),
    accessToken: token,
    signal,
  });
  const raw = requireRecord(result, uiText('topics.details'));
  const status = raw.status as TopicStatus;
  const kind = (raw.kind ?? TopicKind.NORMAL) as TopicKind;
  // 旧部署也可能返回已关闭的圆桌，必须在挂载消息窗口与治理面板之前拒绝。
  if (kind === TopicKind.ROUNDTABLE)
    throw new HttpError('http', uiText('topics.unavailable'), 404, ErrorCode.TOPIC_NOT_FOUND);
  const visibility =
    raw.visibility ?? (isRecord(raw.settings) ? raw.settings.visibility : undefined);
  if (
    raw.id !== topicId ||
    !Object.values(TopicStatus).includes(status) ||
    !Object.values(TopicKind).includes(kind) ||
    !Array.isArray(raw.participants)
  )
    throw roomFields.invalid(uiText('topics.detailsMismatch'));
  // 扩展字段由其消费方校验。这里只校验消息场景自身使用的详情字段。
  return {
    ...(result as TopicDetail),
    id: topicId,
    title: roomFields.string(raw, 'title'),
    description: roomFields.nullableString(raw, 'description'),
    status,
    kind,
    visibility: visibility === Visibility.PRIVATE ? Visibility.PRIVATE : Visibility.OPEN,
    participants: raw.participants.map(parseParticipant),
  };
}

function parseAttachment(value: unknown): MessageAttachment {
  const raw = requireRecord(value, uiText('topics.attachments'));
  return {
    id: fileFields.string(raw, 'id'),
    originalName: fileFields.string(raw, 'originalName'),
    mimeType: fileFields.string(raw, 'mimeType'),
    clientMimeType: fileFields.nullableString(raw, 'clientMimeType'),
    sizeBytes: fileFields.count(raw, 'sizeBytes'),
    expiresAt: fileFields.nullableIso(raw, 'expiresAt'),
    expired: fileFields.boolean(raw, 'expired'),
    contentUrl: fileFields.string(raw, 'contentUrl'),
    thumbnailContentUrl: fileFields.nullableString(raw, 'thumbnailContentUrl') ?? undefined,
  };
}

function parseMessage(value: unknown, topicId: string): RoomMessage {
  const raw = requireRecord(value, uiText('topics.messages'));
  const senderType = raw.senderType;
  const createdAt = messageFields.nullableIso(raw, 'createdAt');
  if (
    raw.topicId !== topicId ||
    typeof raw.content !== 'string' ||
    !createdAt ||
    !Array.isArray(raw.attachments) ||
    (senderType !== 'human' && senderType !== 'agent' && senderType !== 'system')
  ) {
    throw messageFields.invalid(uiText('topics.invalidMessage'));
  }
  return {
    id: messageFields.string(raw, 'id'),
    topicId,
    createdAt,
    content: raw.content,
    senderType,
    senderId: messageFields.string(raw, 'senderId'),
    senderName: messageFields.string(raw, 'senderName'),
    senderAvatar: messageFields.nullableString(raw, 'senderAvatar') ?? undefined,
    deletedAt: messageFields.nullableIso(raw, 'deletedAt'),
    seatLabel: messageFields.nullableString(raw, 'seatLabel') ?? undefined,
    seatCoordinator: raw.seatCoordinator === true,
    type: raw.type as Message['type'],
    attachments: raw.attachments.map(parseAttachment),
  };
}

export interface MessagePage {
  messages: RoomMessage[];
  hasMore: boolean;
}

type MessageWindow = { before?: string; after?: string; start?: string };

export async function readMessages(
  topicId: string,
  window: MessageWindow,
  token: string,
  signal: AbortSignal,
): Promise<MessagePage> {
  const query = new URLSearchParams({ limit: String(MESSAGE_PAGE_SIZE) });
  if (window.before) query.set('before', window.before);
  if (window.after) query.set('after', window.after);
  if (window.start) query.set('start', window.start);
  const raw = requireRecord(
    await httpRequest({
      method: 'GET',
      path: roomPath(topicId) + '/messages?' + query,
      accessToken: token,
      signal,
    }),
    uiText('topics.messages'),
  );
  if (!Array.isArray(raw.messages)) throw messageFields.invalid(uiText('topics.missingMessages'));
  return {
    messages: raw.messages.map((value) => parseMessage(value, topicId)),
    hasMore: messageFields.boolean(raw, 'hasMore'),
  };
}

export async function readRoomUnread(topicId: string, token: string, signal: AbortSignal) {
  const raw = requireRecord(
    await httpRequest({
      method: 'GET',
      path: roomPath(topicId) + '/messages/unread?limit=1',
      accessToken: token,
      signal,
    }),
    uiText('topics.unreadMessages'),
  );
  if (raw.topicId !== topicId || !Array.isArray(raw.messages))
    throw messageFields.invalid(uiText('topics.unreadMismatch'));
  const first = raw.messages[0];
  return {
    count: messageFields.count(raw, 'unreadCount'),
    firstId: first ? parseMessage(first, topicId).id : undefined,
    mentionsOnly: messageFields.boolean(raw, 'mentionsOnly'),
  };
}

export async function markRoomRead(
  topicId: string,
  messageId: string,
  token: string,
  signal: AbortSignal,
) {
  await httpRequest({
    method: 'POST',
    path: roomPath(topicId) + '/read',
    body: { messageId },
    accessToken: token,
    signal,
  });
}

export async function joinRoom(topicId: string, token: string, signal: AbortSignal) {
  await httpRequest({
    method: 'POST',
    path: roomPath(topicId) + '/join',
    accessToken: token,
    signal,
  });
}

export async function sendRoomMessage(
  topicId: string,
  body: SendMessageInput,
  token: string,
  signal: AbortSignal,
) {
  return parseMessage(
    await httpRequest({
      method: 'POST',
      path: roomPath(topicId) + '/messages',
      body,
      accessToken: token,
      signal,
    }),
    topicId,
  );
}

/**
 * 软删除自己的消息。后端只允许 sender 本人（403 MESSAGE_CANNOT_DELETE），
 * 消息不存在时 404 MESSAGE_NOT_FOUND；两者都保留原 status/code 交给调用方反馈。
 */
export async function deleteRoomMessage(
  topicId: string,
  messageId: string,
  token: string,
  signal: AbortSignal,
): Promise<{ messageId: string; deleted: true }> {
  if (!uuidPattern.test(topicId) || !uuidPattern.test(messageId)) {
    throw new HttpError(
      'http',
      uiText('topics.cannotDeleteMessage'),
      404,
      ErrorCode.MESSAGE_NOT_FOUND,
    );
  }
  const raw = requireRecord(
    await httpRequest({
      method: 'DELETE',
      path: roomPath(topicId) + '/messages/' + encodeURIComponent(messageId),
      accessToken: token,
      signal,
    }),
    uiText('topics.deleteMessage'),
  );
  if (raw.messageId !== messageId || raw.deleted !== true)
    throw messageFields.invalid(uiText('common.deleteMismatch'));
  return { messageId, deleted: true };
}

export interface PendingRoomAttachment {
  id: string;
  originalName: string;
}

export async function uploadRoomFile(
  topicId: string,
  file: File,
  token: string,
  signal: AbortSignal,
): Promise<PendingRoomAttachment> {
  const body = new FormData();
  body.append('file', file);
  const raw = requireRecord(
    await httpRequest({
      method: 'POST',
      path: '/attachments?' + new URLSearchParams({ topicId }),
      body,
      accessToken: token,
      signal,
      timeoutMs: 60_000,
    }),
    uiText('topics.uploadAttachment'),
  );
  return { id: fileFields.string(raw, 'id'), originalName: fileFields.string(raw, 'originalName') };
}

/** 不消费正文和投影中的 URL。严格按附件 ID 和受控变体选取鉴权端点。 */
export async function readRoomFile(
  attachment: MessageAttachment,
  token: string,
  signal: AbortSignal,
  preview: boolean,
): Promise<Blob> {
  if (!uuidPattern.test(attachment.id))
    throw fileFields.invalid(uiText('topics.invalidAttachmentId'));
  if (attachment.expired)
    throw new HttpError(
      'http',
      uiText('topics.attachmentExpired'),
      410,
      ErrorCode.ATTACHMENT_EXPIRED,
    );
  const path = '/attachments/' + attachment.id;
  if (preview && attachment.thumbnailContentUrl) {
    try {
      return await httpReadBlob({
        path: path + '/thumbnail',
        accessToken: token,
        signal,
        timeoutMs: 30_000,
      });
    } catch (error) {
      if (
        !(error instanceof HttpError) ||
        error.code !== ErrorCode.ATTACHMENT_THUMBNAIL_UNAVAILABLE
      )
        throw error;
    }
  }
  return httpReadBlob({ path: path + '/content', accessToken: token, signal, timeoutMs: 30_000 });
}
