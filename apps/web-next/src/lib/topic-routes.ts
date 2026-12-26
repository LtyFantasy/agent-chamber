export type TopicDirectoryView = 'all' | 'mine' | 'unread';

export interface TopicDirectoryQuery {
  view: TopicDirectoryView;
  q: string;
  page: number;
}

type QueryRecord = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 详情页与目录共用同一组搜索参数。返回链接仅由白名单字段重建。 */
export function parseTopicDirectoryQuery(params: QueryRecord): TopicDirectoryQuery {
  const view = first(params.view);
  const rawPage = first(params.page);
  const page = rawPage && /^\d+$/.test(rawPage) ? Number(rawPage) : 1;
  return {
    view: view === 'mine' || view === 'unread' ? view : 'all',
    q: Array.from(first(params.q)?.trim() ?? '').slice(0, 200).join(''),
    page: view !== 'unread' && Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

function directorySearch(query?: TopicDirectoryQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.view !== 'all') params.set('view', query.view);
  if (query.q) params.set('q', query.q);
  if (query.view !== 'unread' && query.page > 1) params.set('page', String(query.page));
  const search = params.toString();
  return search ? '?' + search : '';
}

export function topicDirectoryHref(query?: TopicDirectoryQuery): string {
  return '/topics' + directorySearch(query);
}

export function topicDetailHref(id: string, query?: TopicDirectoryQuery): string {
  return `/topics/${encodeURIComponent(id)}${directorySearch(query)}`;
}

/** Search deep links accept only UUID anchors; arbitrary query text never becomes a message cursor. */
export function parseTopicMessageId(value: string | string[] | undefined): string | undefined {
  const id = first(value);
  return id && UUID.test(id) ? id.toLowerCase() : undefined;
}

export function topicMessageHref(topicId: string, messageId: string): string {
  return `/topics/${encodeURIComponent(topicId)}?message=${encodeURIComponent(messageId)}`;
}
