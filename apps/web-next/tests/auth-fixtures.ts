import type { AuthResponse, User } from '@agent-chamber/shared';

export const testUser: User = {
  id: 'user-test-1',
  email: 'owner@example.test',
  name: '测试用户',
  role: 'admin',
  avatar: null,
};
export const testAuthResponse: AuthResponse = {
  accessToken: 'access-test',
  refreshToken: 'refresh-test',
  tokenType: 'Bearer',
  expiresIn: 7200,
  user: testUser,
};

export function authResponse(overrides: Partial<AuthResponse> = {}): AuthResponse {
  return { ...testAuthResponse, ...overrides, user: overrides.user ?? { ...testUser } };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
