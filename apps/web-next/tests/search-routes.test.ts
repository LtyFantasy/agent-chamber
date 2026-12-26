import { boardTaskHref, normalizeSearchText, parseSearchQuery, searchHref, truncateSearchText } from '../src/lib/search-routes';
import { parseTopicMessageId, topicMessageHref } from '../src/lib/topic-routes';

const messageId = 'A1b2c3d4-0000-4000-8000-0000000000ab';
const topicId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const boardId = '33333333-3333-4333-8333-333333333333';

describe('global search URL state', () => {
  it('drops type/page for an empty q and omits explicit all', () => {
    expect(parseSearchQuery('q=%20%20&type=messages&page=4')).toEqual({ q: '', type: 'all', page: 1 });
    expect(searchHref({ q: '  ', type: 'docs', page: 8 })).toBe('/search');
    expect(parseSearchQuery('q=hello&type=all&page=8')).toEqual({ q: 'hello', type: 'all', page: 1 });
    expect(searchHref({ q: ' hello ', type: 'all', page: 8 })).toBe('/search?q=hello');
  });

  it('normalizes unknown types, ignores docs/all pages and retains legal empty pages', () => {
    expect(parseSearchQuery('q=hello&type=unknown&page=3')).toEqual({ q: 'hello', type: 'all', page: 1 });
    expect(parseSearchQuery('q=hello&type=docs&page=3')).toEqual({ q: 'hello', type: 'docs', page: 1 });
    expect(searchHref({ q: 'hello', type: 'docs', page: 3 })).toBe('/search?q=hello&type=docs');
    expect(parseSearchQuery('q=hello&type=messages&page=99')).toEqual({ q: 'hello', type: 'messages', page: 99 });
    expect(searchHref({ q: 'hello', type: 'messages', page: 99 })).toBe('/search?q=hello&type=messages&page=99');
  });

  it.each(['0', '-1', '1.5', '01', 'Infinity', '1000001', '9007199254740992'])('normalizes invalid page %s to one', (page) => {
    expect(parseSearchQuery(`q=hello&type=tasks&page=${page}`).page).toBe(1);
  });

  it('uses the backend UTF-16 budget without splitting surrogate pairs', () => {
    const value = '😀'.repeat(201);
    const normalized = normalizeSearchText(value);
    expect(normalized).toHaveLength(200);
    expect(normalized).toBe('😀'.repeat(100));
    expect(parseSearchQuery(new URLSearchParams({ q: value })).q).toBe(normalized);
    expect(truncateSearchText('a'.repeat(199) + '😀')).toBe('a'.repeat(199));
    expect(truncateSearchText('a'.repeat(198) + '😀')).toBe('a'.repeat(198) + '😀');
    expect(normalizeSearchText('  port  ')).toBe('port');
  });

  it('accepts only UUID message anchors and builds fixed internal deep links', () => {
    expect(parseTopicMessageId(messageId)).toBe(messageId.toLowerCase());
    expect(parseTopicMessageId([messageId])).toBe(messageId.toLowerCase());
    expect(parseTopicMessageId('not-a-uuid')).toBeUndefined();
    expect(parseTopicMessageId('')).toBeUndefined();
    expect(topicMessageHref(topicId, messageId.toLowerCase())).toBe(`/topics/${topicId}?message=${messageId.toLowerCase()}`);
    expect(boardTaskHref(boardId, taskId)).toBe(`/boards/${boardId}?taskId=${taskId}`);
  });
});
