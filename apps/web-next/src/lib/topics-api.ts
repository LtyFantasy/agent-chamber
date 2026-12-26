/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Web Next Topics 目录读取与创建边界。
 * [代码职责] 基于统一 HTTP 信封读取目录与未读，创建成功后只取服务端返回的实体 ID。
 * [权威文档] DocSpace / docs/frontend/frontend-architecture.md
 *           「Web Next Topics：频道目录与聊天室」→「频道目录与新建」。
 *           docs/api-definition.md §5.10 及 §6.1–6.2。
 * [关键不变量] 目录采用轻量投影。账号未读是有上限的独立快照。创建重试使用调用方提供的幂等键。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import {
  TopicKind,
  TopicStatus,
  Visibility,
  type CreateTopicInput,
  type PaginatedResponse,
  type Topic,
  type TopicUnreadCount,
} from '@agent-chamber/shared';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const topicFields = fieldsFor(() => uiText('common.topic'));
const unreadFields = fieldsFor(() => uiText('topics.unreadTopics'));

type TopicCardFields = Pick<
  Topic,
  'id' | 'title' | 'status' | 'descriptionSnippet' | 'messageCount' | 'participantCount'
>;

export type TopicCardRecord = Required<TopicCardFields> & {
  kind: TopicKind;
  lastMessageAt: string | null;
  visibility?: Visibility;
};

export interface TopicListQuery {
  q?: string;
  mine?: boolean;
  page?: number;
  pageSize?: number;
}

function parseTopicCard(value: unknown, index: number): TopicCardRecord {
  const label = `items[${index}]`;
  const raw = requireRecord(value, uiText('topics.topicList'), label);
  const status = raw.status as TopicStatus;
  const kind = (raw.kind ?? TopicKind.NORMAL) as TopicKind;
  const visibility = raw.visibility as Visibility | undefined;
  if (!Object.values(TopicStatus).includes(status))
    throw topicFields.invalid(uiText('topics.unknownStatus', { value: label }));
  if (!Object.values(TopicKind).includes(kind))
    throw topicFields.invalid(uiText('topics.unknownKind', { value: label }));
  if (visibility !== undefined && !Object.values(Visibility).includes(visibility)) {
    throw topicFields.invalid(uiText('topics.unknownVisibility', { value: label }));
  }

  return {
    id: topicFields.string(raw, 'id', `${label}.id`),
    title: topicFields.string(raw, 'title', `${label}.title`),
    status,
    kind,
    visibility,
    descriptionSnippet: topicFields.nullableString(
      raw,
      'descriptionSnippet',
      `${label}.descriptionSnippet`,
    ),
    messageCount: topicFields.count(raw, 'messageCount', `${label}.messageCount`),
    participantCount: topicFields.count(raw, 'participantCount', `${label}.participantCount`),
    lastMessageAt: topicFields.nullableIso(raw, 'lastMessageAt', `${label}.lastMessageAt`),
  };
}

export function parseTopicList(value: unknown): PaginatedResponse<TopicCardRecord> {
  const raw = requireRecord(value, uiText('topics.topicList'));
  if (!Array.isArray(raw.items)) throw topicFields.invalid(uiText('common.invalidItems'));
  return {
    items: raw.items.map(parseTopicCard).filter((topic) => topic.kind !== TopicKind.ROUNDTABLE),
    total: topicFields.count(raw, 'total'),
    page: topicFields.count(raw, 'page'),
    pageSize: topicFields.count(raw, 'pageSize'),
    totalPages: topicFields.count(raw, 'totalPages'),
    hasNext: topicFields.boolean(raw, 'hasNext'),
    hasPrev: topicFields.boolean(raw, 'hasPrev'),
  };
}

export function parseTopicUnread(value: unknown): TopicUnreadCount[] {
  if (!Array.isArray(value)) throw unreadFields.invalid(uiText('topics.payloadNotArray'));
  return value.map((item, index) => {
    const label = `items[${index}]`;
    const raw = requireRecord(item, uiText('topics.unreadTopics'), label);
    const unreadCount = unreadFields.count(raw, 'unreadCount', `${label}.unreadCount`);
    if (unreadCount === 0)
      throw unreadFields.invalid(uiText('topics.unreadCountInvalid', { value: label }));
    return {
      topicId: unreadFields.string(raw, 'topicId', `${label}.topicId`),
      topicName: unreadFields.string(raw, 'topicName', `${label}.topicName`),
      unreadCount,
    };
  });
}

export async function readTopicList(
  token: string,
  query: TopicListQuery = {},
  signal?: AbortSignal,
): Promise<PaginatedResponse<TopicCardRecord>> {
  const params = new URLSearchParams({
    page: String(query.page ?? 1),
    pageSize: String(query.pageSize ?? 12),
    status: 'all',
  });
  const q = query.q?.trim();
  if (q) params.set('q', q);
  if (query.mine) params.set('mine', 'true');
  const result = await httpRequest({
    method: 'GET',
    path: `/topics?${params}`,
    accessToken: token,
    signal,
  });
  return parseTopicList(result);
}

export async function readTopicUnread(
  token: string,
  signal?: AbortSignal,
): Promise<TopicUnreadCount[]> {
  const result = await httpRequest({
    method: 'GET',
    path: '/agents/me/unread',
    accessToken: token,
    signal,
  });
  return parseTopicUnread(result);
}

/** 仅消费路由所需的 ID，创建的幂等重放只保证同一实体。 */
export async function createTopic(
  token: string,
  input: CreateTopicInput,
  signal?: AbortSignal,
): Promise<string> {
  const result = await httpRequest({
    method: 'POST',
    path: '/topics',
    body: input,
    accessToken: token,
    signal,
  });
  return topicFields.string(requireRecord(result, uiText('topics.newTopic')), 'id');
}
