import type { AuthResponse, User } from '@agent-chamber/shared';
import { parseAuthResponse } from './auth-api';

/** One atomic record makes cross-tab replacement observable through a single storage event. */
export const AUTH_STORAGE_KEY = 'agent-chamber.web-next.auth.v1';
/** Refresh shortly before expiry so a restoration does not race the token's final seconds. */
export const ACCESS_REFRESH_SKEW_MS = 60_000;

export interface StoredAuthSession extends AuthResponse {
  /** Absolute local expiry in milliseconds; never supplied by an unvalidated JWT claim. */
  expiresAt: number;
}

/** Convert a validated response into the only persistable session shape. */
export function createStoredSession(response: AuthResponse, now = Date.now()): StoredAuthSession {
  const valid = parseAuthResponse(response);
  return { ...valid, expiresAt: now + valid.expiresIn * 1000 };
}

/** Parse untrusted localStorage content; corrupt or fabricated shapes never authenticate a user. */
export function parseStoredSession(raw: string | null): StoredAuthSession | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null || !('expiresAt' in value)) return null;
    const expiresAt = (value as { expiresAt: unknown }).expiresAt;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
    return { ...parseAuthResponse(value), expiresAt };
  } catch {
    return null;
  }
}

/** Update the user projection without changing token expiry or silently minting a session. */
export function withSessionUser(session: StoredAuthSession, user: User): StoredAuthSession {
  return { ...session, user };
}

/** Read storage defensively; browser privacy/security failures are treated as no persisted session. */
export function readSession(storage: Storage): StoredAuthSession | null {
  try {
    return parseStoredSession(storage.getItem(AUTH_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist atomically and report failure separately from the already-valid remote login. */
export function writeSession(storage: Storage, session: StoredAuthSession): boolean {
  try {
    storage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    return true;
  } catch {
    return false;
  }
}

/** Best-effort local cleanup; remote revocation is reported independently. */
export function clearSession(storage: Storage): void {
  try {
    storage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    /* Memory state is still cleared by the provider. */
  }
}
