import { AUTH_STORAGE_KEY, clearSession, createStoredSession, parseStoredSession, readSession, withSessionUser, writeSession } from '../src/lib/auth-session';
import { authResponse, testUser } from './auth-fixtures';

beforeEach(() => window.localStorage.clear());

it('stores an atomic session with computed expiry and no password', () => {
  const session = createStoredSession(authResponse(), 1000);
  expect(session.expiresAt).toBe(1000 + 7200 * 1000);
  expect(writeSession(window.localStorage, session)).toBe(true);
  expect(readSession(window.localStorage)).toEqual(session);
  expect(window.localStorage.getItem(AUTH_STORAGE_KEY)).not.toContain('password');
});

it.each([null, '', '{bad json', '{}', JSON.stringify({ ...authResponse(), expiresAt: 'tomorrow' }), JSON.stringify({ ...authResponse(), expiresAt: 1, accessToken: '' })])('never authenticates corrupt or fabricated storage: %s', (raw) => {
  expect(parseStoredSession(raw)).toBeNull();
});

it('updates only the verified user projection', () => {
  const session = createStoredSession(authResponse(), 1000);
  const updated = withSessionUser(session, { ...testUser, name: '新名字' });
  expect(updated.user.name).toBe('新名字');
  expect(updated.accessToken).toBe(session.accessToken);
  expect(updated.expiresAt).toBe(session.expiresAt);
});

it('reports persistence denial separately and still clears best-effort', () => {
  const storage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } } as unknown as Storage;
  expect(readSession(storage)).toBeNull();
  expect(writeSession(storage, createStoredSession(authResponse()))).toBe(false);
  expect(() => clearSession(storage)).not.toThrow();
});
