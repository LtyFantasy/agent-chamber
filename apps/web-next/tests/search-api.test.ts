import { httpRequest, HttpError } from '../src/lib/http';
import { parseGlobalSearch, readGlobalSearch } from '../src/lib/search-api';

jest.mock('../src/lib/http', () => ({ ...jest.requireActual('../src/lib/http'), httpRequest: jest.fn() }));

const request = jest.mocked(httpRequest);
const messageId = '11111111-1111-4111-8111-111111111111';
const topicId = '22222222-2222-4222-8222-222222222222';
const taskId = '33333333-3333-4333-8333-333333333333';
const boardId = '44444444-4444-4444-8444-444444444444';
const docId = '55555555-5555-4555-8555-555555555555';
const spaceId = '66666666-6666-4666-8666-666666666666';
const assigneeId = '77777777-7777-4777-8777-777777777777';

const message = {
  id: messageId, topicId, senderName: 'ATLAS', senderType: 'agent', senderDeletedAt: null,
  createdAt: '2026-11-23T01:00:00.000Z', contentSnippet: 'release <<<window>>>', highlight: '<<<release>>> window',
};
const task = {
  id: taskId, boardId, title: 'Release task', status: 'doing', priority: 'high', assigneeId,
  createdAt: '2026-11-23T02:00:00.000Z', descriptionSnippet: 'Ship it', highlight: '<<<Release>>> task',
};
const doc = {
  docId, spaceId, docPath: 'guides/release.md', docTitle: 'Release guide', headingPath: 'Release § Window',
  position: 3, snippet: 'Open the release window',
};
const page = (items: unknown[], overrides: Record<string, unknown> = {}) => ({
  items, total: items.length, page: 1, pageSize: 20, totalPages: items.length ? 1 : 0,
  hasNext: false, hasPrev: false, ...overrides,
});
const all = () => ({ messages: page([message]), tasks: page([task]), docs: [doc] });

beforeEach(() => request.mockReset());

it('parses every requested face and preserves null versus empty results', () => {
  const result = parseGlobalSearch(all(), 'all');
  expect(result.messages?.items[0]).toMatchObject({ id: messageId, topicId, highlight: '<<<release>>> window' });
  expect(result.tasks?.items[0]).toMatchObject({ id: taskId, boardId, hasAssignee: true });
  expect(result.docs?.[0]).toMatchObject({ docId, spaceId, position: 3 });
  expect(parseGlobalSearch({ messages: page([]), tasks: null, docs: null }, 'messages')).toEqual({
    messages: page([]), tasks: null, docs: null,
  });
  expect(parseGlobalSearch({ messages: null, tasks: page([]), docs: null }, 'tasks').tasks?.items).toEqual([]);
  expect(parseGlobalSearch({ messages: null, tasks: null, docs: [] }, 'docs')).toEqual({ messages: null, tasks: null, docs: [] });
});

it('allows an unavailable task board without manufacturing a link', () => {
  const result = parseGlobalSearch({ messages: null, tasks: page([{ ...task, boardId: null, assigneeId: null }]), docs: null }, 'tasks');
  expect(result.tasks?.items[0]).toMatchObject({ boardId: null, hasAssignee: false });
});

it('projects only the known empty doc space as stale ownership and keeps other faces', () => {
  const result = parseGlobalSearch({ ...all(), docs: [{ ...doc, spaceId: '' }, { ...doc, docId: '88888888-8888-4888-8888-888888888888', position: 4 }] }, 'all');
  expect(result.docs?.[0].spaceId).toBeNull();
  expect(result.docs?.[1].spaceId).toBe(spaceId);
  expect(result.messages?.items).toHaveLength(1);
  expect(result.tasks?.items).toHaveLength(1);
});

it.each([
  ['message UUID', { ...all(), messages: page([{ ...message, id: 'bad' }]) }, 'all'],
  ['topic UUID', { ...all(), messages: page([{ ...message, topicId: 'bad' }]) }, 'all'],
  ['board UUID', { ...all(), tasks: page([{ ...task, boardId: '' }]) }, 'all'],
  ['doc UUID', { ...all(), docs: [{ ...doc, docId: 'bad' }] }, 'all'],
  ['space UUID', { ...all(), docs: [{ ...doc, spaceId: 'bad' }] }, 'all'],
  ['null space ownership', { ...all(), docs: [{ ...doc, spaceId: null }] }, 'all'],
  ['position number', { ...all(), docs: [{ ...doc, position: '3' }] }, 'all'],
  ['hasNext boolean', { ...all(), messages: page([message], { hasNext: 0 }) }, 'all'],
] as const)('rejects malformed %s fail-closed', (_label, payload, type) => {
  expect(() => parseGlobalSearch(payload, type)).toThrow(HttpError);
});

it('requires all seven pagination keys and rejects an unexpected requested face', () => {
  const incomplete = page([message]) as Record<string, unknown>;
  delete incomplete.totalPages;
  expect(() => parseGlobalSearch({ ...all(), messages: incomplete }, 'all')).toThrow(/totalPages/);
  expect(() => parseGlobalSearch({ ...all(), tasks: null }, 'all')).toThrow(/tasks/);
  expect(() => parseGlobalSearch({ messages: null, tasks: null, docs: null }, 'docs')).toThrow(/docs/);
});

it('keeps XSS-shaped strings as inert data', () => {
  const xss = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const result = parseGlobalSearch({ messages: null, tasks: null, docs: [{ ...doc, docTitle: xss, docPath: xss, snippet: xss }] }, 'docs');
  expect(result.docs?.[0]).toMatchObject({ docTitle: xss, docPath: xss, snippet: xss });
});

it('uses httpRequest with fixed page size and no docs pseudo-pagination', async () => {
  request.mockResolvedValue({ messages: null, tasks: null, docs: [doc] });
  await readGlobalSearch('token', { q: 'release', type: 'docs', page: 1 });
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', path: '/search?q=release&type=docs', accessToken: 'token' }));
  request.mockResolvedValue({ messages: page([message], { page: 4 }), tasks: null, docs: null });
  await readGlobalSearch('token', { q: 'release', type: 'messages', page: 4 });
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ path: '/search?q=release&type=messages&page=4&pageSize=20' }));
});


it('rejects more than the fixed 20 docs section hits', () => {
  const docs = Array.from({ length: 21 }, (_, position) => ({ ...doc, position }));
  expect(() => parseGlobalSearch({ messages: null, tasks: null, docs }, 'docs')).toThrow(/20/);
});

it('guards whitespace-only direct API calls before transport', async () => {
  await expect(readGlobalSearch('token', { q: '   ', type: 'all', page: 1 })).rejects.toThrow(HttpError);
  expect(request).not.toHaveBeenCalled();
});
